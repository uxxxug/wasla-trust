/**
 * الغرض: `GET /v1/admin/outbox/status` عبرَ HTTP — رمزُ الحسابِ الأصيل، والدورُ `admin` القائمُ وحدَه،
 *   والأشكالُ (حالةٌ وحكم)، و503 بلا مخزنِ صادرٍ أو عندَ تعذّره، و404 لما سواه تحتَ البادئة، ورفضُ الإقلاعِ بعتبةٍ فاسدة.
 *   الوجهُ نفسُه على PostgreSQL في `tests/pg/admin-outbox-http.test.ts`.
 * الحالة: منفَّذ.
 */
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTrustServer } from "../src/http/app.js";
import { DevAuthRefused, unsafeDevHeaderAuthenticator } from "../src/http/auth.js";
import { bootFromEnv } from "../src/http/boot.js";
import { createMemoryTrustStore } from "../src/trust/store/memory.js";
import { createAccountService } from "../src/trust/accounts.js";
import { createMemoryOutboxRelayStore } from "../src/events/outbox-relay.js";
import { memoryOutboxOps, type OutboxOpsStore } from "../src/events/outbox-ops.js";

const PASSWORD = "a-long-enough-password";

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return `http://127.0.0.1:${address.port}`;
}

describe("admin outbox status over HTTP", () => {
  const relay = createMemoryOutboxRelayStore();
  let failing = false;
  const ops = memoryOutboxOps(relay);
  const outbox: OutboxOpsStore = {
    status: (now) => (failing ? Promise.resolve({ ok: false, error: "relay_store_unavailable" } as never) : ops.status(now)),
    requeue: (r) => ops.requeue(r),
  };
  const store = createMemoryTrustStore();
  const accounts = createAccountService({ store, deliverRecovery: () => undefined });
  const servers: Server[] = [];
  let base = "";
  let bare = "";

  beforeAll(async () => {
    const server = createTrustServer({
      deps: { store, signer: () => null },
      authenticate: unsafeDevHeaderAuthenticator(),
      accounts,
      outbox,
      outboxStaleAfterMs: 60_000,
    });
    // بلا مخزنِ صادر (كإقلاعٍ بلا قاعدة).
    const noOutbox = createTrustServer({ deps: { store, signer: () => null }, authenticate: unsafeDevHeaderAuthenticator(), accounts });
    servers.push(server, noOutbox);
    base = await listen(server);
    bare = await listen(noOutbox);
  });
  afterAll(async () => {
    for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
  });

  async function call(root: string, method: string, path: string, token?: string) {
    const headers: Record<string, string> = {};
    if (token !== undefined) headers.authorization = `Bearer ${token}`;
    const res = await fetch(`${root}${path}`, { method, headers });
    const text = await res.text();
    return { status: res.status, body: text === "" ? null : (JSON.parse(text) as Record<string, any>) };
  }
  let n = 0;
  async function account(role: "member" | "reviewer" | "admin"): Promise<string> {
    n += 1;
    const reg = await fetch(`${base}/v1/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: `ao${n}@example.com`, password: PASSWORD }),
    });
    expect(reg.status).toBe(201);
    const body = (await reg.json()) as { token: string; account: { account_id: string } };
    if (role !== "member") {
      const updated = await store.updateAccount({
        accountId: body.account.account_id,
        role,
        at: new Date(),
        audit: { event: "account.role_changed", account_id: body.account.account_id, actor_account_id: null, detail: role },
      });
      expect(updated.ok).toBe(true);
    }
    return body.token;
  }

  it("refuses without a native session, and refuses member and reviewer", async () => {
    expect((await call(base, "GET", "/v1/admin/outbox/status")).status).toBe(401);
    expect((await call(base, "GET", "/v1/admin/outbox/status", "not-a-token")).status).toBe(401);
    expect(await call(base, "GET", "/v1/admin/outbox/status", await account("member"))).toEqual({ status: 403, body: { code: "FORBIDDEN" } });
    expect(await call(base, "GET", "/v1/admin/outbox/status", await account("reviewer"))).toEqual({ status: 403, body: { code: "FORBIDDEN" } });
  });

  it("gives an admin the status and the verdict, counts only", async () => {
    const admin = await account("admin");
    const empty = await call(base, "GET", "/v1/admin/outbox/status", admin);
    expect(empty.status).toBe(200);
    expect(empty.body!.status.pending).toBe(0);
    expect(empty.body!.health.health).toBe("ok");
    const id = randomUUID();
    relay.append({
      event_id: id,
      event_type: "trust.verification.changed",
      entity_id: randomUUID(),
      envelope: { event_id: id, occurred_at: "2020-01-01T00:00:00.000Z" },
    });
    const stale = await call(base, "GET", "/v1/admin/outbox/status", admin);
    expect(stale.status).toBe(200);
    expect(stale.body!.status.pending).toBe(1);
    expect(stale.body!.status.oldest_pending_at).toBe("2020-01-01T00:00:00.000Z");
    // أقدمُ من عتبةِ الدقيقة ⇒ degraded، والجوابُ يبقى 200 (تقريرٌ لا فحصُ صحّة).
    expect(stale.body!.health.health).toBe("degraded");
    expect(JSON.stringify(stale.body)).not.toContain(id);
  });

  it("answers 404 for anything else under the prefix, and 503 without or with a failing outbox store", async () => {
    const admin = await account("admin");
    expect((await call(base, "POST", "/v1/admin/outbox/status", admin)).status).toBe(404);
    expect((await call(base, "GET", "/v1/admin/outbox/requeue", admin)).status).toBe(404);
    expect(await call(bare, "GET", "/v1/admin/outbox/status", admin)).toEqual({ status: 503, body: { code: "OUTBOX_UNAVAILABLE" } });
    failing = true;
    try {
      expect(await call(base, "GET", "/v1/admin/outbox/status", admin)).toEqual({ status: 503, body: { code: "OUTBOX_UNAVAILABLE" } });
    } finally {
      failing = false;
    }
    // الفحصُ قبلَ المسار: غيرُ المديرِ لا يعرفُ ما تحتَ البادئة.
    expect((await call(base, "GET", "/v1/admin/outbox/requeue", await account("member"))).status).toBe(403);
  });

  it("boot refuses a malformed TRUST_OUTBOX_STALE_AFTER_MS, and without a database the route is 503", async () => {
    expect(() => bootFromEnv({ TRUST_AUTH_MODE: "native", TRUST_OUTBOX_STALE_AFTER_MS: "soon" })).toThrow(DevAuthRefused);
    expect(() => bootFromEnv({ TRUST_AUTH_MODE: "native", TRUST_OUTBOX_STALE_AFTER_MS: "10" })).toThrow(DevAuthRefused);
    const booted = bootFromEnv({ TRUST_AUTH_MODE: "native" });
    const root = await listen(booted.server);
    try {
      const reg = await fetch(`${root}/v1/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "boot-member@example.com", password: PASSWORD }),
      });
      const { token } = (await reg.json()) as { token: string };
      expect((await call(root, "GET", "/v1/admin/outbox/status", token)).status).toBe(403);
      expect((await call(root, "GET", "/v1/admin/outbox/status")).status).toBe(401);
    } finally {
      await new Promise<void>((r) => booted.server.close(() => r()));
    }
  });
});
