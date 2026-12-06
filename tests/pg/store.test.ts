/**
 * مخزنُ PostgreSQL نفسُه (TR-3): يطابقُ مخزنَ الذاكرةِ حرفاً في سيناريو كامل، ويُرجِعُ المعاملةَ
 * كلَّها عندَ أيِّ عطل، ولا يختلفُ عددُ عباراتِه بينَ «غيرِ موجود» و«حظرَك» (No Block Oracle).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import { DATABASE_URL, scratchSchema, type Scratch } from "./harness.js";
import { T0, person } from "../helpers.js";
import { createMemoryTrustStore, type Person } from "../../src/trust/store/memory.js";
import { createPgTrustStore } from "../../src/trust/store/pg.js";
import type { PgPool } from "../../src/trust/store/db.js";
import type { TrustNetworkStore } from "../../src/trust/contracts.js";
import { isCanonicalWaslaCode, waslaCodeFromBytes } from "../../src/domain/wasla-code.js";

describe.skipIf(!DATABASE_URL)("postgres trust store", () => {
  let scratch: Scratch;
  let pool: pg.Pool;

  beforeAll(async () => {
    scratch = await scratchSchema();
    pool = new pg.Pool({ connectionString: DATABASE_URL, options: `-c search_path=${scratch.schema},public`, max: 4 });
  });
  afterAll(async () => {
    await pool?.end();
    await scratch?.close();
  });
  beforeEach(async () => {
    await pool.query(
      "truncate circle_consent_log, circle_members, circles, network_endorsements, network_relationships, trust_engagement, wasla_code_tombstones, trust_person restart identity cascade",
    );
  });

  const seed = async (people: Person[]) => {
    for (const p of people) {
      await pool.query(
        "insert into trust_person (identity_id, wasla_code, full_name, qr_token_version, identity_verified, erased_at, is_blocked, is_staff) values ($1,$2,$3,$4,$5,$6,$7,$8)",
        [p.identity_id, p.wasla_code, p.full_name, p.qr_token_version, p.identity_verified, p.erased_at, p.is_blocked, p.is_staff],
      );
    }
  };

  /** عدّادُ العبارات: يغلّفُ الحوضَ ويحصي ما يُرسَلُ إلى القاعدة. */
  const counting = (inner: PgPool, onQuery: (text: string) => void): PgPool => ({
    async connect() {
      const client = await inner.connect();
      return {
        query: ((text: string, params?: readonly unknown[]) => {
          onQuery(text);
          return client.query(text, params as unknown[]);
        }) as typeof client.query,
        release: (e?: Error | boolean) => client.release(e),
      };
    },
  });

  it("matches the memory store exactly across a full scenario", async () => {
    const [noura, salem, huda, omar] = [
      person({ full_name: "نورة أحمد" }),
      person({ full_name: "سالم علي", identity_verified: true }),
      person({ full_name: "هدى" }),
      person({ full_name: "عمر", identity_verified: false }),
    ] as [Person, Person, Person, Person];
    const everyone = [noura, salem, huda, omar];
    await seed(everyone);
    const clock = { at: T0 };
    const ids = () => {
      let n = 0;
      return () => `00000000-0000-4000-9000-${(++n).toString(16).padStart(12, "0")}`;
    };
    const mem = createMemoryTrustStore({ now: () => clock.at, newCircleId: ids() });
    for (const p of everyone) mem.seedPerson(p);
    const sql = createPgTrustStore(pool, { now: () => clock.at, newCircleId: ids() });

    const script: [Person, string, Record<string, unknown>][] = [
      [noura, "relationship.set", { wasla_code: salem.wasla_code, state: "saved" }],
      [noura, "relationship.set", { wasla_code: omar.wasla_code, state: "restricted" }],
      [noura, "circle.create", { name: "العائلة" }],
      [noura, "circle.create", { name: "العمل" }],
      [noura, "circle.invite", { circle_id: "00000000-0000-4000-9000-000000000001", wasla_code: salem.wasla_code, note: "أهلاً" }],
      [noura, "circle.invite", { circle_id: "00000000-0000-4000-9000-000000000001", wasla_code: huda.wasla_code }],
      [noura, "circle.invite", { circle_id: "00000000-0000-4000-9000-000000000002", wasla_code: huda.wasla_code }],
      [salem, "circle.respond", { circle_id: "00000000-0000-4000-9000-000000000001", action: "accept" }],
      [huda, "circle.respond", { circle_id: "00000000-0000-4000-9000-000000000001", action: "accept" }],
      [huda, "circle.respond", { circle_id: "00000000-0000-4000-9000-000000000002", action: "decline" }],
      [salem, "endorsement.give", { wasla_code: huda.wasla_code }],
      [noura, "endorsement.give", { wasla_code: huda.wasla_code }],
      [huda, "endorsement.display", { wasla_code: salem.wasla_code }],
      [salem, "circle.notification_policy", { circle_id: "00000000-0000-4000-9000-000000000001", policy: "important" }],
      [omar, "circle.create", { name: "x" }],
      [omar, "circle.invite", { circle_id: "00000000-0000-4000-9000-000000000003", wasla_code: noura.wasla_code }],
      [huda, "relationship.set", { wasla_code: omar.wasla_code, state: "blocked" }],
      [noura, "circle.invite", { circle_id: "00000000-0000-4000-9000-000000000001", wasla_code: noura.wasla_code }],
      [noura, "endorsement.display", { wasla_code: omar.wasla_code }],
    ];
    for (const [i, [actor, name, args]] of script.entries()) {
      clock.at = new Date(T0.getTime() + (i % 3) * 1000); // ثوانٍ متكرّرة: يُختبَرُ ترتيبُ التعادل أيضاً
      const a = await mem.command(actor.identity_id, name as never, args);
      const b = await sql.command(actor.identity_id, name as never, args);
      expect(b, `${name} by ${actor.full_name}`).toEqual(a);
    }
    clock.at = new Date(T0.getTime() + 60_000);
    const read = async (store: TrustNetworkStore) => {
      const out: unknown[] = [];
      for (const viewer of everyone) {
        out.push(await store.overview(viewer.identity_id));
        for (const other of everyone) out.push(await store.person(viewer.identity_id, other.wasla_code));
        for (const n of [1, 2, 3]) out.push(await store.circle(viewer.identity_id, `00000000-0000-4000-9000-00000000000${n}`));
      }
      return out;
    };
    expect(await read(sql)).toEqual(await read(mem));
  });

  it("rolls the whole command back when any statement fails", async () => {
    const [a, b] = [person(), person()];
    await seed([a, b]);
    const failing: PgPool = {
      async connect() {
        const client = await pool.connect();
        return {
          query: ((text: string, params?: readonly unknown[]) =>
            text.includes("insert into circle_consent_log")
              ? Promise.reject(new Error("boom"))
              : client.query(text, params as unknown[])) as typeof client.query,
          release: (e?: Error | boolean) => client.release(e),
        };
      },
    };
    const store = createPgTrustStore(failing, { now: () => T0 });
    const result = await store.command(a.identity_id, "relationship.set", { wasla_code: b.wasla_code, state: "saved" });
    expect(result).toEqual({ ok: false, error: { code: "NETWORK_STORE_FAILED" } });
    const { rows } = await pool.query("select count(*)::int as n from network_relationships");
    expect(rows[0].n).toBe(0);
  });

  it("fails closed when the database is unreachable", async () => {
    const down: PgPool = { connect: () => Promise.reject(new Error("ECONNREFUSED")) };
    const store = createPgTrustStore(down);
    const viewer = "00000000-0000-4000-8000-0000000000aa";
    expect(await store.overview(viewer)).toEqual({ ok: false, error: { code: "NETWORK_STORE_FAILED" } });
    expect(await store.person(viewer, "WSL-0000-0000-0")).toEqual({ ok: false, error: { code: "NETWORK_STORE_FAILED" } });
  });

  it("sends the same statements for an unknown code and for someone who blocked the viewer", async () => {
    const [viewer, blocker] = [person(), person()];
    await seed([viewer, blocker]);
    await createPgTrustStore(pool, { now: () => T0 }).command(blocker.identity_id, "relationship.set", {
      wasla_code: viewer.wasla_code,
      state: "blocked",
    });
    const trace = async (code: string) => {
      const seen: string[] = [];
      const store = createPgTrustStore(counting(pool, (t) => seen.push(t.replace(/\s+/g, " ").trim())), { now: () => T0 });
      const read = await store.person(viewer.identity_id, code);
      const cmd = await store.command(viewer.identity_id, "relationship.set", { wasla_code: code, state: "saved" });
      return { read, cmd, seen };
    };
    const unknown = await trace("WSL-0000-0000-0");
    const blocked = await trace(blocker.wasla_code);
    expect(blocked.read).toEqual(unknown.read);
    expect(blocked.cmd).toEqual(unknown.cmd);
    expect(blocked.seen).toEqual(unknown.seen);
  });

  it("enrolls people with canonical codes and never reissues an erased code", async () => {
    const fixed = [new Uint8Array([9, 9, 9, 9, 9]), new Uint8Array([8, 8, 8, 8, 8])];
    let i = 0;
    await pool.query("insert into wasla_code_tombstones (wasla_code) values ($1)", [waslaCodeFromBytes(fixed[0]!)]);
    const store = createPgTrustStore(pool, { codeBytes: () => fixed[Math.min(i++, 1)]! });
    const first = await store.enroll({ display_name: "نورة", identity_verified: true });
    expect(first.ok && first.value.wasla_code).toBe(waslaCodeFromBytes(fixed[1]!));
    expect(first.ok && isCanonicalWaslaCode(first.value.wasla_code)).toBe(true);
    const again = await store.enroll({ display_name: "سالم", identity_verified: false });
    expect(again).toEqual({ ok: false, error: { code: "ENROLLMENT_FAILED" } });
    const { rows } = await pool.query("select full_name, identity_verified from trust_person");
    expect(rows).toEqual([{ full_name: "نورة", identity_verified: true }]);
  });
});
