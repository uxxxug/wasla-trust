/**
 * الغرض: `GET /v1/admin/outbox/status` على PostgreSQL حقيقيّ — الحساباتُ ومخزنُ الصادرِ في القاعدةِ نفسِها كما في
 *   الإقلاع: حدثٌ ميّتٌ يظهرُ `dead:1` وحكمَ `failing` لمدير، وطلبُ إعادةٍ يجعلُه `requeued` ولا يبقى ميّتاً؛ وغيرُ المديرِ `403`.
 * الحالة: منفَّذ. يُتخطّى بلا `DATABASE_URL`؛ وظيفةُ CI «Verify against PostgreSQL» تجعلُ الغيابَ فشلاً.
 */
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTrustServer } from "../../src/http/app.js";
import { unsafeDevHeaderAuthenticator } from "../../src/http/auth.js";
import { createPgOutboxOps } from "../../src/events/outbox-relay-pg.js";
import { verificationChangedEvent } from "../../src/events/trust-verification.js";
import { createAccountService } from "../../src/trust/accounts.js";
import { createPgTrustStore } from "../../src/trust/store/pg.js";
import { writeTrustOutbox } from "../../src/verification/contact-pg.js";
import { DATABASE_URL, scratchSchema, type Scratch } from "./harness.js";

describe.skipIf(!DATABASE_URL)("admin outbox status over HTTP [postgres]", () => {
  let scratch: Scratch;
  let pool: pg.Pool;
  let server: Server;
  let base = "";
  let store: ReturnType<typeof createPgTrustStore>;

  beforeAll(async () => {
    scratch = await scratchSchema();
    pool = new pg.Pool({ connectionString: DATABASE_URL, options: `-c search_path=${scratch.schema},public`, max: 4 });
    store = createPgTrustStore(pool);
    const accounts = createAccountService({ store, deliverRecovery: () => undefined });
    server = createTrustServer({
      deps: { store, signer: () => null },
      authenticate: unsafeDevHeaderAuthenticator(),
      accounts,
      outbox: createPgOutboxOps(pool),
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const a = server.address();
    if (a === null || typeof a === "string") throw new Error("no port");
    base = `http://127.0.0.1:${a.port}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await pool?.end();
    await scratch?.close();
  });

  async function token(email: string, role: "member" | "admin"): Promise<string> {
    const reg = await fetch(`${base}/v1/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "a-long-enough-password" }),
    });
    expect(reg.status).toBe(201);
    const body = (await reg.json()) as { token: string; account: { account_id: string } };
    if (role === "admin") {
      const u = await store.updateAccount({
        accountId: body.account.account_id,
        role,
        at: new Date(),
        audit: { event: "account.role_changed", account_id: body.account.account_id, actor_account_id: null, detail: role },
      });
      expect(u.ok).toBe(true);
    }
    return body.token;
  }
  const get = async (t: string) => {
    const res = await fetch(`${base}/v1/admin/outbox/status`, { headers: { authorization: `Bearer ${t}` } });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  it("reports a dead event as failing to an admin, and a requeue clears it", async () => {
    const admin = await token("pg-admin@example.com", "admin");
    const member = await token("pg-member@example.com", "member");
    expect((await get(member)).status).toBe(403);
    const ok = await get(admin);
    expect(ok.status).toBe(200);
    expect(ok.body.status).toMatchObject({ pending: 0, dead: 0 });
    expect(ok.body.health.health).toBe("ok");

    const e = verificationChangedEvent({
      account_id: randomUUID(),
      previous: "none",
      level: "contact_verified",
      cause: { case_id: randomUUID(), kind: "identity", action: "approve" },
      at: "2026-12-13T03:00:00.000Z",
    });
    const c = scratch.client;
    await writeTrustOutbox(c as unknown as Parameters<typeof writeTrustOutbox>[0], [e]);
    await c.query(
      `insert into trust_outbox_delivery (event_id, attempts, last_attempt_at, next_attempt_at, last_outcome, last_status, dead_at)
       values ($1::uuid, 3, '2026-12-13T04:00:00Z', null, 'rejected', 400, '2026-12-13T04:00:00Z')`,
      [e.event_id],
    );
    const dead = await get(admin);
    expect(dead.status).toBe(200);
    expect(dead.body.status).toMatchObject({ pending: 1, dead: 1 });
    expect(dead.body.health.health).toBe("failing");
    expect(JSON.stringify(dead.body)).not.toContain(e.event_id);

    const rq = await createPgOutboxOps(pool).requeue({
      event_id: e.event_id,
      actor: "ops:test",
      reason: "fixed upstream schema",
      at: new Date("2026-12-13T05:00:00Z"),
    });
    expect(rq.ok).toBe(true);
    const after = await get(admin);
    expect(after.body.status).toMatchObject({ dead: 0, requeued: 1 });
    expect(after.body.health.health).not.toBe("failing");
  });

  it("exposes only allow-listed counts and times, and no method under the prefix mutates the outbox", async () => {
    const admin = await token("pg-admin-2@example.com", "admin");
    const c = scratch.client;
    const snapshot = async () =>
      JSON.stringify([
        (await c.query("select event_id, published_at from trust_outbox order by seq")).rows,
        (await c.query("select * from trust_outbox_delivery order by event_id")).rows,
        (await c.query("select * from trust_outbox_requeue order by id")).rows,
      ]);
    const before = await snapshot();
    const res = await get(admin);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(["health", "status"]);
    expect(Object.keys(res.body.status).sort()).toEqual(
      [
        "blocked_behind_dead",
        "dead",
        "due",
        "last_attempt_at",
        "last_delivered_at",
        "oldest_pending_at",
        "pending",
        "refused",
        "requeued",
        "retrying",
      ].sort(),
    );
    expect(Object.keys(res.body.health).sort()).toEqual(["health", "oldest_pending_age_ms", "reasons"]);
    // لا ظرفَ ولا معرّفاتٍ ولا مشغّلَ ولا سببَ إعادة (المكتوبُ في الاختبارِ السابق) في الجواب.
    const text = JSON.stringify(res.body);
    for (const leak of ["ops:test", "fixed upstream schema", "envelope", "payload", "account_id", "case_id", "event_id", "signature"]) {
      expect(text).not.toContain(leak);
    }
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      for (const path of ["/v1/admin/outbox/status", "/v1/admin/outbox/requeue"]) {
        const r = await fetch(`${base}${path}`, {
          method,
          headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
          body: JSON.stringify({ event_id: randomUUID(), actor: "x", reason: "attempted over http" }),
        });
        expect(r.status, `${method} ${path}`).toBe(404);
      }
    }
    expect(await snapshot()).toBe(before);
  });
});
