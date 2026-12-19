/**
 * Purpose: Trust's Core-erasure ledger on real PostgreSQL (migrations/0013_core_erasure_ledger.sql,
 *   src/verification/core-erasure-pg.ts, src/ops/core-erasure-retry.ts): the database refuses raw
 *   values, `complete` without `completed_at`, leaving `complete`, deletes and truncates; events are
 *   append-only; `claimDue` never hands one row to two workers (lease + row lock).
 * Status: implemented.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { DATABASE_URL, REQUIRE_DATABASE, scratchSchema, type Scratch } from "./harness.js";
import { createPgCoreErasureStore } from "../../src/verification/core-erasure-pg.js";
import { createCoreErasureService, parseAccountBasisErasure, type CoreErasureClient } from "../../src/verification/core-erasure.js";
import { coreErasureRetryMain } from "../../src/ops/core-erasure-retry.js";

const RUN = Boolean(DATABASE_URL) || REQUIRE_DATABASE;
const LINK = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const uuid = (): string => crypto.randomUUID();

function answer(accountId: string, retained = false) {
  return parseAccountBasisErasure(
    {
      account_id: accountId,
      system: "wasla-trust",
      link_ended: true,
      erased_account_links: 1,
      erased_review_cases: 0,
      erasure_complete: !retained,
      erased_identity_links: [],
      retained_identity_links: retained ? [{ identity_link_id: LINK, channel_type: "phone", reason: "active_link:wasla-market" }] : [],
    },
    accountId,
  )!;
}
function core(script: (id: string, n: number) => Awaited<ReturnType<CoreErasureClient["erase"]>>): CoreErasureClient & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async erase(id) {
      calls.push(id);
      return script(id, calls.filter((c) => c === id).length);
    },
  };
}

describe.skipIf(!RUN)("core erasure ledger [postgres]", () => {
  let s: Scratch;
  let pool: pg.Pool;
  beforeAll(async () => {
    s = await scratchSchema();
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 4, options: `-c search_path=${s.schema},public` });
  });
  afterAll(async () => {
    await pool?.end();
    await s?.close();
  });

  it("has no column that could hold a destination, hash or token", async () => {
    const { rows } = await s.client.query<{ column_name: string }>(
      `select column_name from information_schema.columns where table_schema = $1 and table_name in ('trust_core_erasure', 'trust_core_erasure_event')`,
      [s.schema],
    );
    const names = rows.map((r) => r.column_name);
    expect(names.length).toBeGreaterThan(10);
    for (const n of names) expect(n).not.toMatch(/destination|external|phone|email|hash|token|code$|otp/);
  });

  it("request → retained → retry → complete, with an append-only event trail", async () => {
    const id = uuid();
    const store = createPgCoreErasureStore(pool);
    let t = Date.parse("2026-12-01T00:00:00Z");
    const c = core((acc, n) => ({ ok: true, value: answer(acc, n === 1) }));
    const svc = createCoreErasureService({ store, core: c, now: () => new Date(t), cadence: { baseBackoffMs: 1000, maxBackoffMs: 8000, retainedRecheckMs: 60_000 } });
    const first = await svc.request(id);
    expect(first.ok && first.value).toMatchObject({ state: "retained", complete: false, retained: [{ identity_link_id: LINK, channel_type: "phone", reason: "active_link:wasla-market" }] });
    t += 60_000;
    const pass = await svc.retryDue(500);
    expect(pass.ok && pass.value.complete).toBeGreaterThanOrEqual(1);
    const v = await svc.status(id);
    expect(v.ok && v.value).toMatchObject({ state: "complete", complete: true, attempts: 2, retained: [], erased: { account_links: 2 } });
    const ev = await store.events(id);
    expect(ev.ok && ev.value.map((e) => `${e.from_state}->${e.to_state}`)).toEqual(["null->pending", "pending->retained", "retained->complete"]);
    // Repeat request: no new Core call, still complete.
    const again = await svc.request(id);
    expect(again.ok && again.value.state).toBe("complete");
    expect(c.calls.filter((x) => x === id)).toHaveLength(2);
  });

  it("the database refuses raw values, inconsistent states, leaving complete, delete and truncate", async () => {
    const id = uuid();
    const store = createPgCoreErasureStore(pool);
    await createCoreErasureService({ store, core: core((acc) => ({ ok: true, value: answer(acc) })) }).request(id);
    const q = (sql: string, params: unknown[] = []) => s.client.query(sql, params).then(() => "ok", (e: { code?: string }) => e.code ?? "error");
    const other = uuid();
    await s.client.query(`insert into trust_core_erasure (account_id, state, requested_at, updated_at, next_attempt_at) values ($1, 'pending', now(), now(), now())`, [other]);
    // Raw value smuggled into retained.
    expect(
      await q(`update trust_core_erasure set state = 'retained', retained = $2::jsonb where account_id = $1`, [
        other,
        JSON.stringify([{ identity_link_id: LINK, channel_type: "phone", reason: "active_link:wasla-market", external_id: "+966500004321" }]),
      ]),
    ).toBe("23514");
    expect(await q(`update trust_core_erasure set retained = '[{"identity_link_id":"+966500004321","channel_type":"phone","reason":"active_link:wasla-market"}]' where account_id = $1`, [other])).toBe("23514");
    // complete without completed_at, or complete with something retained.
    expect(await q(`update trust_core_erasure set state = 'complete', next_attempt_at = null where account_id = $1`, [other])).toBe("23514");
    expect(await q(`update trust_core_erasure set state = 'retained' where account_id = $1`, [other])).toBe("23514");
    expect(await q(`update trust_core_erasure set last_error = 'whatever' where account_id = $1`, [other])).toBe("23514");
    // Terminal complete; no delete; no truncate; attempts never go back.
    expect(await q(`update trust_core_erasure set state = 'pending', completed_at = null, next_attempt_at = now() where account_id = $1`, [id])).toBe("P0001");
    expect(await q(`delete from trust_core_erasure where account_id = $1`, [other])).toBe("P0001");
    expect(await q(`truncate trust_core_erasure cascade`)).toBe("P0001");
    expect(await q(`update trust_core_erasure set attempts = 5 where account_id = $1`, [other])).toBe("ok");
    expect(await q(`update trust_core_erasure set attempts = 4 where account_id = $1`, [other])).toBe("P0001");
    // Events are append-only.
    expect(await q(`update trust_core_erasure_event set error = null where account_id = $1`, [id])).toBe("P0001");
    expect(await q(`delete from trust_core_erasure_event where account_id = $1`, [id])).toBe("P0001");
    expect(await q(`truncate trust_core_erasure_event`)).toBe("P0001");
    expect(await q(`insert into trust_core_erasure_event (account_id, to_state, attempt, error, retained, at) values ($1, 'pending', 0, 'leak +966500004321', 0, now())`, [id])).toBe("23514");
  });

  it("a late concurrent write cannot downgrade complete (row lock + re-read)", async () => {
    const id = uuid();
    const store = createPgCoreErasureStore(pool);
    await createCoreErasureService({ store, core: core((acc) => ({ ok: true, value: answer(acc) })) }).request(id);
    const cur = await store.get(id);
    if (!cur.ok || cur.value === null) throw new Error("missing");
    const late = await store.record({ ...cur.value, state: "pending", completed_at: null, next_attempt_at: new Date().toISOString(), last_error: "CORE_UNAVAILABLE" }, { ...cur.value, state: "pending", completed_at: null });
    expect(late.ok && late.value.state).toBe("complete");
  });

  it("a stale attempt (inline request racing the retry worker) cannot downgrade retained or lose counts", async () => {
    const id = uuid();
    const store = createPgCoreErasureStore(pool);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let inFlight!: () => void;
    const started = new Promise<void>((r) => (inFlight = r));
    let n = 0;
    const c: CoreErasureClient = {
      async erase(acc) {
        if (acc !== id) return { ok: true, value: answer(acc) };
        n += 1;
        if (n === 1) {
          inFlight();
          await gate;
          return { ok: false, error: { code: "CORE_UNAVAILABLE" } };
        }
        return { ok: true, value: answer(acc, true) };
      },
    };
    const svc = createCoreErasureService({ store, core: c, cadence: { baseBackoffMs: 1000, maxBackoffMs: 8000, retainedRecheckMs: 60_000 } });
    const inline = svc.request(id);
    await started;
    const pass = await svc.retryDue(500);
    expect(pass.ok).toBe(true);
    release();
    await inline;
    const v = await svc.status(id);
    expect(v.ok && v.value).toMatchObject({ state: "retained", attempts: 2, erased: { account_links: 1 }, retained: [{ identity_link_id: LINK }] });
    const ev = await store.events(id);
    expect(ev.ok && ev.value.map((e) => `${e.from_state}->${e.to_state}:${e.error ?? "-"}`)).toEqual([
      "null->pending:-",
      "pending->retained:-",
      "retained->retained:CORE_UNAVAILABLE",
    ]);
  });

  it("two workers claiming at once never get the same row (lease + row lock; skip locked only avoids waiting)", async () => {
    const store = createPgCoreErasureStore(pool);
    const at = "2030-01-01T00:00:00.000Z";
    const ids = Array.from({ length: 6 }, uuid);
    for (const id of ids) {
      await s.client.query(`insert into trust_core_erasure (account_id, state, requested_at, updated_at, next_attempt_at) values ($1, 'pending', $2, $2, $2)`, [id, "2029-12-31T00:00:00Z"]);
    }
    const [a, b] = await Promise.all([store.claimDue(at, 500, 60_000), store.claimDue(at, 500, 60_000)]);
    if (!a.ok || !b.ok) throw new Error("claim failed");
    const mine = (r: readonly { account_id: string }[]) => r.map((x) => x.account_id).filter((x) => ids.includes(x));
    const overlap = mine(a.value).filter((x) => mine(b.value).includes(x));
    expect(overlap).toEqual([]);
    expect(new Set([...mine(a.value), ...mine(b.value)]).size).toBe(6);
    // Claimed rows are leased: an immediate second pass does not return them.
    const again = await store.claimDue(at, 500, 60_000);
    expect(again.ok && mine(again.value)).toEqual([]);
  });

  it("ops:core-erasure-retry prints counts only, exits 2 without a Core client, and is safe to repeat", async () => {
    const id = uuid();
    await s.client.query(`insert into trust_core_erasure (account_id, state, requested_at, updated_at, next_attempt_at, last_error) values ($1, 'pending', $2, $2, $2, 'CORE_ERASURE_DISABLED')`, [id, "2020-01-01T00:00:00Z"]);
    const out: string[] = [];
    const errs: string[] = [];
    const w = vi.spyOn(process.stdout, "write").mockImplementation((c) => (out.push(String(c)), true));
    const e = vi.spyOn(process.stderr, "write").mockImplementation((c) => (errs.push(String(c)), true));
    const extra = { options: `-c search_path=${s.schema},public` };
    try {
      expect(await coreErasureRetryMain({ DATABASE_URL }, [], extra)).toBe(2);
      expect(await coreErasureRetryMain({ DATABASE_URL, TRUST_CORE_LINKS_URL: "https://core.example" }, [], extra)).toBe(2);
      expect(await coreErasureRetryMain({ DATABASE_URL }, ["--limit", "0"], extra)).toBe(2);
      const c = core((acc) => ({ ok: true, value: answer(acc) }));
      expect(await coreErasureRetryMain({ DATABASE_URL }, ["--limit", "500"], extra, { core: c })).toBe(0);
      expect(await coreErasureRetryMain({ DATABASE_URL }, ["--limit", "500"], extra, { core: c })).toBe(0);
      expect(c.calls.filter((x) => x === id)).toHaveLength(1);
    } finally {
      w.mockRestore();
      e.mockRestore();
    }
    expect(Object.keys(JSON.parse(out[0]!)).sort()).toEqual(["attempted", "complete", "failed", "pending", "retained"]);
    expect(JSON.parse(out[1]!).attempted).toBe(0);
    expect(errs.join("")).not.toContain("core.example");
    const row = await s.client.query(`select state from trust_core_erasure where account_id = $1`, [id]);
    expect(row.rows[0].state).toBe("complete");
  });
});
