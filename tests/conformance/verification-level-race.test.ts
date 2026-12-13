/**
 * الغرض: تدقيقُ TR-9 (2026-12-13) — حدثُ تغيّرِ المستوى تحتَ التزامن. قضيّتانِ للصاحبِ نفسِه تُعتمَدانِ معاً
 *   (هويّةٌ يقرّرُها مراجعٌ وقناةُ اتّصالٍ يعتمدُها النظام): كانت الخدمةُ تحسبُ المستوى «قبلُ» و«بعدُ» خارجَ
 *   معاملةِ الكتابة، فيرى الانتقالانِ «قبلُ = none» كلاهما ويصدرُ حدثانِ لا يتسلسلان (`none→contact_verified`
 *   و`none→identity_verified`). الآن يُحسَبانِ داخلَ المعاملةِ تحتَ قفلِ الصاحب.
 * الثابت: أحداثُ الصاحبِ سلسلةٌ — `previous` كلِّ حدثٍ هو `level` الذي قبلَه، تبدأُ من `none` وتنتهي بالمستوى
 *   المحسوبِ الآن. على المخزنين.
 */
import { expect, it } from "vitest";
import { verificationConformance, type VerificationWorld } from "./verification-backends.js";
import {
  createVerificationService,
  type LevelChange,
  type Principal,
  type VerificationService,
} from "../../src/verification/service.js";
import type { VerificationStore } from "../../src/verification/store.js";

const EVIDENCE = { document_type: "national_id", issuing_country: "SA", document_last4: "1234" };

function value<T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.error)}`);
  return r.value;
}

async function identityAssigned(w: VerificationWorld, subject: Principal, reviewer: Principal): Promise<string> {
  const opened = value(await w.service.open(subject, { kind: "identity", evidence: EVIDENCE }));
  value(await w.service.submit(subject, opened.case_id, { document_number: "AB991234" }));
  value(await w.service.collectProviderResult("system", opened.case_id));
  value(await w.service.assign(reviewer, opened.case_id, {}));
  return opened.case_id;
}

/**
 * خدمتانِ على مخزنٍ ملفوف: أوّلُ نداءِ `transition` لاعتمادٍ ينتظرُ وصولَ الثاني، فيبلغُ الاعتمادانِ الكتابةَ
 * معاً — أيُّ حسابٍ للمستوى قبلَ الكتابةِ يرى الحالةَ نفسَها. حتميٌّ، لا يعتمدُ على حظِّ الجدولة.
 */
function racingServices(w: VerificationWorld, changes: LevelChange[]): [VerificationService, VerificationService] {
  let waiting: (() => void) | null = null;
  const gate = (): Promise<void> =>
    new Promise((resolve) => {
      if (waiting === null) {
        waiting = resolve;
      } else {
        const first = waiting;
        waiting = null;
        first();
        resolve();
      }
    });
  const store: VerificationStore = {
    ...w.store,
    async transition(input) {
      if (input.log.action === "approve") await gate();
      return w.store.transition(input);
    },
  };
  const make = (): VerificationService =>
    createVerificationService({
      store,
      provider: null,
      now: () => w.clock.at,
      accountRole: async (id) => {
        const found = await w.accounts.accountById(id);
        if (!found.ok || found.value === null) return null;
        return { role: found.value.role, active: found.value.status === "active" };
      },
      onLevelChange: (change) => {
        changes.push(change);
        return [];
      },
    });
  return [make(), make()];
}

verificationConformance("verification level events under concurrency", (backend) => {
  it("emits a consistent chain of level changes when two cases of one subject are approved at once", async () => {
    const w = await backend.world();
    const reviewer = await w.account("reviewer");
    const changes: LevelChange[] = [];
    const [one, other] = racingServices(w, changes);
    for (let round = 0; round < 3; round++) {
      const subject = await w.account();
      const identityCase = await identityAssigned(w, subject, reviewer);
      const [decided, contact] = await Promise.all([
        one.decide(reviewer, identityCase, { decision: "approved", reason_code: "provider_clear_confirmed" }),
        other.approveContactBySystem(subject.account_id, "email"),
      ]);
      expect(decided.ok, JSON.stringify(decided)).toBe(true);
      expect(contact.ok, JSON.stringify(contact)).toBe(true);

      const final = value(await w.service.level(subject.account_id)).level;
      expect(final).toBe("identity_verified");
      const mine = changes.filter((c) => c.account_id === subject.account_id);
      let previous = "none";
      for (const change of mine) {
        expect(change.previous, `round ${round}: ${JSON.stringify(mine)}`).toBe(previous);
        expect(change.level).not.toBe(change.previous);
        previous = change.level;
      }
      expect(previous).toBe(final);
    }
  });
});
