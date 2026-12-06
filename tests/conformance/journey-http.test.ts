/**
 * الغرض: مقياسُ القبولِ الأوّلُ في `docs/MVP.md §٥` — الرحلةُ المرجعيّةُ (TM-2) تمرُّ كاملةً
 *   **عبرَ HTTP** على المخزنينِ (الذاكرة وPostgreSQL): دعوةٌ ← قبولٌ ← بطاقةٌ ← تزكيةٌ ←
 *   عرضُها ← تقييدٌ ← مغادرةٌ ← حظر، بلا أيِّ قاعدةِ منتجٍ آخر.
 * الحالة: منفَّذ (TR-4، الجزءُ الثاني). كلُّ خطوةٍ تُنفَّذُ بنداءِ الشبكةِ نفسِه الذي تنفّذُه
 *   الواجهةُ (`web/`)، ولا تُستدعى طبقةُ الثقةِ مباشرةً إلّا لقراءةِ عضويّةِ الدائرةِ للتحقّق.
 * ينتمي إلى: tests/conformance
 */

import { expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { conformance } from "./backends.js";
import { createTrustServer } from "../../src/http/app.js";
import { unsafeDevHeaderAuthenticator } from "../../src/http/auth.js";
import { createHmacQrSigner } from "../../src/trust/qr.js";
import type { DevEnrollment } from "../../src/trust/enrollment.js";
import type { TrustNetworkStore } from "../../src/trust/contracts.js";
import { person } from "../helpers.js";

const signer = createHmacQrSigner("j".repeat(32));

interface Served {
  readonly base: string;
  close(): Promise<void>;
}

async function serve(store: TrustNetworkStore & DevEnrollment): Promise<Served> {
  const server = createTrustServer({
    deps: { store, signer: () => signer },
    authenticate: unsafeDevHeaderAuthenticator(),
    devEnrollment: store,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function get(base: string, who: string, path: string) {
  const response = await fetch(`${base}${path}`, { headers: { "x-identity-id": who } });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function command(base: string, who: string, payload: Record<string, unknown>) {
  const response = await fetch(`${base}/v1/network/commands`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-identity-id": who },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

conformance("TM-2 reference journey over HTTP", (backend) => {
  it("runs invite → accept → card → endorsement → display → restrict → leave → block", async () => {
    const nura = person({ full_name: "نورة العتيبي" });
    const salem = person({ full_name: "سالم أحمد" });
    const w = await backend.world(nura, salem);
    const server = await serve(w.store);

    try {
      // ١ — بطاقتي: معرّفٌ ورمزٌ يوقّعُه الخادمُ نفسُه.
      const myCard = await get(server.base, nura.identity_id, "/v1/me/card");
      expect(myCard.status).toBe(200);
      expect(myCard.body.wasla_code).toBe(nura.wasla_code);
      const qr = myCard.body.qr as { token: string; version: number };
      expect(signer.verifySignature(qr.token)).toEqual({ waslaCode: nura.wasla_code, version: 1 });

      // ٢ — دائرةٌ باسمٍ حقيقيّ.
      const created = await command(server.base, nura.identity_id, {
        command: "circle.create",
        name: "العائلة",
      });
      expect(created.status).toBe(200);
      const circleId = created.body.circle_id as string;
      expect(circleId).toMatch(/^[0-9a-f-]{36}$/);

      // ٣ — دعوةٌ بملاحظة.
      const invited = await command(server.base, nura.identity_id, {
        command: "circle.invite",
        circle_id: circleId,
        wasla_code: salem.wasla_code,
        note: "أهلًا يا سالم",
      });
      expect(invited.status).toBe(200);
      expect(invited.body.ok).toBe(true);

      // ٤ — المدعوُّ يرى الدعوةَ في نظرتِه: لا يُكشَفُ له اسمُ الدائرةِ فقط، بل مَن دعاه.
      const invitedOverview = await get(server.base, salem.identity_id, "/v1/network/overview");
      expect(invitedOverview.status).toBe(200);
      const invites = invitedOverview.body.incoming_invites as Record<string, unknown>[];
      expect(invites.map((i) => i.circle_id)).toContain(circleId);
      expect(invites[0]?.inviter_first_name).toBe("نورة");
      expect(invites[0]?.note).toBe("أهلًا يا سالم");

      // ٥ — قبولٌ.
      const accepted = await command(server.base, salem.identity_id, {
        command: "circle.respond",
        circle_id: circleId,
        action: "accept",
      });
      expect(accepted.status).toBe(200);
      expect(accepted.body.ok).toBe(true);
      expect(await w.membersOf(circleId)).toHaveLength(1);

      // ٦ — الدائرةُ تُقرأُ عبرَ HTTP بعضوٍ واحدٍ نشط.
      const circle = await get(server.base, nura.identity_id, `/v1/network/circles/${circleId}`);
      expect(circle.status).toBe(200);
      const members = circle.body.members as Record<string, unknown>[];
      expect(members).toHaveLength(1);
      expect(members[0]?.wasla_code).toBe(salem.wasla_code);

      // ٧ — «من هذا؟» برمزِ QR لا بالمعرّفِ المكتوب: البطاقةُ تعودُ بمستوًى وطبقتَي ثقة.
      const byQr = await fetch(`${server.base}/v1/network/people`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-identity-id": salem.identity_id },
        body: JSON.stringify({ qr_token: qr.token }),
      });
      expect(byQr.status).toBe(200);
      const cardOfNura = (await byQr.json()) as {
        found: boolean;
        relationship: { level: string; can_endorse: boolean };
        trust: { identity: { verified: boolean }; endorsement: { opt_in_endorsed_by_viewer: boolean } } | null;
      };
      expect(cardOfNura.found).toBe(true);
      expect(cardOfNura.relationship.level).toBe("CIRCLE_MEMBER");
      expect(cardOfNura.relationship.can_endorse).toBe(true);
      expect(cardOfNura.trust?.identity.verified).toBe(true);

      // ٨ — تزكيةٌ من العضوِ لصاحبةِ الدائرة، ثمّ موافقتُها على عرضِها.
      const given = await command(server.base, salem.identity_id, {
        command: "endorsement.give",
        wasla_code: nura.wasla_code,
      });
      expect(given.status).toBe(200);
      expect(given.body.ok).toBe(true);

      const beforeDisplay = await get(server.base, nura.identity_id, "/v1/network/overview");
      const received = beforeDisplay.body.endorsements_received as Record<string, unknown>[];
      expect(received).toHaveLength(1);
      expect(received[0]?.displayed).toBe(false);

      const displayed = await command(server.base, nura.identity_id, {
        command: "endorsement.display",
        wasla_code: salem.wasla_code,
      });
      expect(displayed.status).toBe(200);
      expect(displayed.body.ok).toBe(true);

      const displayedCard = await fetch(`${server.base}/v1/network/people`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-identity-id": salem.identity_id },
        body: JSON.stringify({ wasla_code: nura.wasla_code }),
      });
      const seen = (await displayedCard.json()) as {
        trust: { endorsement: { opt_in_endorsed_by_viewer: boolean; disclaimer_key: string } };
      };
      expect(seen.trust.endorsement.opt_in_endorsed_by_viewer).toBe(true);
      expect(seen.trust.endorsement.disclaimer_key).toBe("trust.endorsement.disclaimer");

      // ٩ — التقييدُ لا يمنعُ الرؤيةَ لكنّه يمنعُ الكتابة، ولا يُعلِمُ المقيَّدَ أنّه قُيِّد.
      const restricted = await command(server.base, nura.identity_id, {
        command: "relationship.set",
        wasla_code: salem.wasla_code,
        state: "restricted",
      });
      expect(restricted.status).toBe(200);
      const nuraSeesSalem = await fetch(`${server.base}/v1/network/people`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-identity-id": nura.identity_id },
        body: JSON.stringify({ wasla_code: salem.wasla_code }),
      });
      const restrictedCard = (await nuraSeesSalem.json()) as {
        relationship: { level: string; writable: boolean; visibility: string; can_endorse: boolean };
      };
      expect(restrictedCard.relationship).toEqual({
        level: "RESTRICTED",
        writable: false,
        visibility: "card",
        can_endorse: false,
      });
      const salemOverview = await get(server.base, salem.identity_id, "/v1/network/overview");
      const salemContacts = salemOverview.body.contacts as Record<string, unknown>[];
      expect(salemContacts.map((c) => c.state ?? c.level)).not.toContain("RESTRICTED");

      // ١٠ — مغادرةٌ: العضويّةُ تنتهي، والدعوةُ لا تعودُ تظهرُ للمالكِ كعضو.
      const left = await command(server.base, salem.identity_id, {
        command: "circle.leave",
        circle_id: circleId,
      });
      expect(left.status).toBe(200);
      expect(left.body.ok).toBe(true);
      expect(await w.membersOf(circleId)).toHaveLength(0);

      // ١١ — حظرٌ: لا بطاقةَ ولا سببَ — `No Block Oracle` عبرَ HTTP.
      const blocked = await command(server.base, salem.identity_id, {
        command: "relationship.set",
        wasla_code: nura.wasla_code,
        state: "blocked",
      });
      expect(blocked.status).toBe(200);
      const hidden = await fetch(`${server.base}/v1/network/people`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-identity-id": nura.identity_id },
        body: JSON.stringify({ wasla_code: salem.wasla_code }),
      });
      expect(hidden.status).toBe(200);
      expect(await hidden.json()).toEqual({ found: false });
      const hiddenOverview = await get(server.base, nura.identity_id, "/v1/network/overview");
      const hiddenContacts = hiddenOverview.body.contacts as Record<string, unknown>[];
      expect(hiddenContacts.map((c) => c.wasla_code)).not.toContain(salem.wasla_code);
    } finally {
      await server.close();
    }
  });
});
