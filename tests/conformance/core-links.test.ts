/**
 * الغرض: ربطُ حسابِ Trust بهويّةِ Core (TR-10) أمامَ Core مزيَّفٍ على HTTP يطابقُ عقدَ core-v1.yaml عندَ الدبّوس.
 *   Core يملكُ قضايا مراجعةِ التعارض (قرارُ المالك): Trust يقرأُ القضيّةَ ويعرضُها للقراءةِ فقط، ولا يطلبُ إلّا
 *   `POST /v1/account-links` و`GET /v1/account-link-review-cases/{id}` — لا إسناد ولا قرار ولا استئناف ولا فكّ ربط.
 *   ولا يُخزَّنُ معرّفُ هويّةِ Core ولا يُعاد. الحالة: منفَّذ، على المخزنين.
 * والتحقّقُ أمامَ Core حقيقيٍّ في tests/core-live/account-links.test.ts.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { verificationConformance, type VerificationWorld } from "./verification-backends.js";
import { createContactService, createFakeOtpSender, createMemoryContactStore, type ContactStore } from "../../src/verification/contact.js";
import { createPgContactStore, createPgCoreLinkStore } from "../../src/verification/contact-pg.js";
import {
  coreLinksClientFromEnv,
  createCoreAccountLinksClient,
  createCoreLinkService,
  createMemoryCoreLinkStore,
  parseReviewCase,
  CoreLinksConfigRefused,
} from "../../src/verification/core-links.js";
import type { Principal } from "../../src/verification/service.js";

const SECRET = "test-otp-secret-0123456789abcdef0123456789";
const TOKEN = "fake-core-service-token";

interface Seen {
  readonly method: string;
  readonly path: string;
  readonly auth: string | undefined;
  readonly body: unknown;
}

/** Core مزيَّف: سلوكُه مأخوذٌ من core-v1.yaml (AccountLinkResult، Error 409 بـ details.review_case_id، AccountLinkReviewCase). */
class FakeCore {
  server!: Server;
  url = "";
  seen: Seen[] = [];
  /** account_id ⇒ external_id مرتبطٌ سلفاً بهويّةٍ أخرى ⇒ تعارض. */
  conflicts = new Set<string>();
  cases = new Map<string, Record<string, unknown>>();
  mode: "ok" | "down" | "bad-link" | "bad-case" | "409-no-case" | "foreign-case" = "ok";

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  private async body(req: IncomingMessage): Promise<unknown> {
    let s = "";
    for await (const chunk of req) s += chunk;
    return s ? JSON.parse(s) : null;
  }

  private async handle(req: IncomingMessage, res: import("node:http").ServerResponse): Promise<void> {
    const body = await this.body(req);
    this.seen.push({ method: req.method!, path: req.url!, auth: req.headers.authorization, body });
    const send = (status: number, json: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(json));
    };
    if (this.mode === "down") return send(503, { code: "unavailable", message: "down", retryable: true, correlation_id: "c" });
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { code: "unauthenticated", message: "no", retryable: false, correlation_id: "c" });
    if (req.method === "POST" && req.url === "/v1/account-links") {
      const b = body as { account_id: string; channel_type: string; external_id: string; verified_at: string };
      if (this.conflicts.has(b.account_id)) {
        if (this.mode === "409-no-case") return send(409, { code: "conflict", message: "linked elsewhere", retryable: false, correlation_id: "c" });
        const id = randomUUID();
        const at = new Date().toISOString();
        this.cases.set(id, {
          review_case_id: id,
          system: "wasla-trust",
          account_id: this.mode === "foreign-case" ? "someone-else" : b.account_id,
          conflict_kind: "account_linked_elsewhere",
          status: "open",
          decision: null,
          decision_reason: null,
          assigned: false,
          opened_at: at,
          updated_at: at,
          resolved_at: null,
        });
        return send(409, { code: "conflict", message: "linked elsewhere", details: { review_case_id: id, account_link_id: randomUUID() }, retryable: false, correlation_id: "c" });
      }
      if (this.mode === "bad-link") return send(201, { account_link_id: randomUUID(), account_id: b.account_id });
      return send(201, {
        account_link_id: randomUUID(),
        identity_id: randomUUID(),
        system: "wasla-trust",
        account_id: b.account_id,
        basis_channel_type: b.channel_type,
        basis_verified_at: b.verified_at,
        status: "active",
        linked_at: new Date().toISOString(),
        unlinked_at: null,
        created: true,
        identity_created: true,
      });
    }
    const m = /^\/v1\/account-link-review-cases\/([0-9a-f-]{36})$/.exec(req.url ?? "");
    if (req.method === "GET" && m) {
      const found = this.cases.get(m[1]!);
      if (!found) return send(404, { code: "not_found", message: "no", retryable: false, correlation_id: "c" });
      if (this.mode === "bad-case") return send(200, { ...found, status: "merged_by_trust" });
      return send(200, { ...found, identity_id: randomUUID() });
    }
    send(404, { code: "not_found", message: "no route", retryable: false, correlation_id: "c" });
  }

  /** يحاكي مراجِعاً في Core يقرّرُ القضيّة (لا يفعلُه Trust أبداً). */
  decide(id: string, decision: "upheld" | "dismissed", reason: string): void {
    const c = this.cases.get(id)!;
    const at = new Date().toISOString();
    this.cases.set(id, { ...c, status: decision === "upheld" ? "resolved_upheld" : "resolved_dismissed", decision, decision_reason: reason, assigned: true, updated_at: at, resolved_at: at });
  }
}

const core = new FakeCore();
beforeAll(() => core.start());
afterAll(() => core.stop());

function value<T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.error)}`);
  return r.value;
}

async function world(w: VerificationWorld) {
  core.mode = "ok";
  const contactStore: ContactStore = w.backend === "memory" ? createMemoryContactStore() : createPgContactStore(w.pool!);
  const links = w.backend === "memory" ? createMemoryCoreLinkStore() : createPgCoreLinkStore(w.pool!);
  const email = createFakeOtpSender("email");
  const contact = createContactService({ store: contactStore, verification: w.service, senders: { email, sms: null }, secret: SECRET, now: () => w.clock.at });
  const client = createCoreAccountLinksClient({ baseUrl: core.url, serviceToken: TOKEN });
  const service = createCoreLinkService({ contact: contactStore, links, core: client, now: () => w.clock.at });
  async function verifiedAccount(): Promise<Principal> {
    const p = await w.account();
    const issued = value(await contact.issue(p.account_id, { channel: "email", destination: `l-${p.account_id.slice(0, 8)}@example.com` }));
    value(await contact.confirm(p.account_id, { otp_id: issued.otp_id, code: email.sent.at(-1)!.code }));
    return p;
  }
  return { service, verifiedAccount, links, w };
}

const ALLOWED = /^(POST \/v1\/account-links|GET \/v1\/account-link-review-cases\/[0-9a-f-]{36})$/;

verificationConformance("Core account links (fake Core per contract)", (backend) => {
  it("links through a verified channel with Trust's service credential, and stores no identity id", async () => {
    const x = await world(await backend.world());
    const p = await x.verifiedAccount();
    const before = core.seen.length;
    const view = value(await x.service.link(p.account_id, { channel: "email" }));
    expect(view).toMatchObject({ status: "linked", channel: "email", review_case: null, review_owner: "wasla-core", read_only: true, grants_permissions: false });
    const call = core.seen[before]!;
    expect(call).toMatchObject({ method: "POST", path: "/v1/account-links", auth: `Bearer ${TOKEN}` });
    expect(call.body).toEqual({ account_id: p.account_id, channel_type: "email", external_id: `l-${p.account_id.slice(0, 8)}@example.com`, verified_at: x.w.clock.at.toISOString() });
    expect(JSON.stringify(view)).not.toContain("identity_id");
    expect(JSON.stringify(value(await x.links.get(p.account_id)))).not.toContain("identity");
  });

  it("refuses to link an unverified channel without calling Core", async () => {
    const x = await world(await backend.world());
    const p = await x.w.account();
    const before = core.seen.length;
    expect(await x.service.link(p.account_id, { channel: "email" })).toEqual({ ok: false, error: "CHANNEL_NOT_VERIFIED" });
    expect(await x.service.link(p.account_id, { channel: "telegram" })).toEqual({ ok: false, error: "INVALID_REQUEST" });
    expect(core.seen.length).toBe(before);
  });

  it("shows Core's conflict review case read-only, then Core's reviewer decision — and never acts on the case", async () => {
    const x = await world(await backend.world());
    const p = await x.verifiedAccount();
    core.conflicts.add(p.account_id);
    const before = core.seen.length;
    const opened = value(await x.service.link(p.account_id, { channel: "email" }));
    expect(opened).toMatchObject({ status: "conflict", review_case_fresh: true, read_only: true, review_owner: "wasla-core", grants_permissions: false });
    expect(opened.review_case).toMatchObject({ conflict_kind: "account_linked_elsewhere", status: "open", decision: null, assigned: false });
    expect(JSON.stringify(opened)).not.toContain("identity_id");

    core.decide(opened.review_case!.review_case_id, "dismissed", "same person, documents match");
    const decided = value(await x.service.status(p.account_id));
    expect(decided.review_case).toMatchObject({ status: "resolved_dismissed", decision: "dismissed", decision_reason: "same person, documents match" });
    // قرارُ Core لا يغيّرُ الربطَ (ADR 0031) ولا يمنحُ صلاحية.
    expect(decided).toMatchObject({ status: "conflict", grants_permissions: false });

    const calls = core.seen.slice(before).map((s) => `${s.method} ${s.path}`);
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c).toMatch(ALLOWED);
    expect(calls.join("\n")).not.toMatch(/assign|decision|appeal|information|unlink/);
  });

  it("keeps the last snapshot, marked stale, when Core is down — and does not invent a case", async () => {
    const x = await world(await backend.world());
    const p = await x.verifiedAccount();
    core.conflicts.add(p.account_id);
    const opened = value(await x.service.link(p.account_id, { channel: "email" }));
    core.mode = "down";
    const stale = value(await x.service.status(p.account_id));
    expect(stale).toMatchObject({ status: "conflict", review_case_fresh: false });
    expect(stale.review_case).toMatchObject({ review_case_id: opened.review_case!.review_case_id, status: "open" });
    expect(await x.service.link(p.account_id, { channel: "email" })).toEqual({ ok: false, error: "CORE_UNAVAILABLE" });
  });

  it("treats Core answers outside the contract as violations, not as data", async () => {
    const x = await world(await backend.world());
    const p = await x.verifiedAccount();
    core.mode = "bad-link";
    expect(await x.service.link(p.account_id, { channel: "email" })).toEqual({ ok: false, error: "CORE_CONTRACT_VIOLATION" });
    expect(value(await x.links.get(p.account_id))).toBeNull();

    core.mode = "409-no-case";
    core.conflicts.add(p.account_id);
    const noCase = value(await x.service.link(p.account_id, { channel: "email" }));
    expect(noCase).toMatchObject({ status: "conflict", review_case: null });

    const q = await x.verifiedAccount();
    core.conflicts.add(q.account_id);
    core.mode = "foreign-case";
    const foreign = value(await x.service.link(q.account_id, { channel: "email" }));
    expect(foreign).toMatchObject({ status: "conflict", review_case: null, review_case_fresh: false });

    const r = await x.verifiedAccount();
    core.conflicts.add(r.account_id);
    core.mode = "ok";
    const good = value(await x.service.link(r.account_id, { channel: "email" }));
    core.mode = "bad-case";
    const kept = value(await x.service.status(r.account_id));
    expect(kept).toMatchObject({ review_case_fresh: false });
    expect(kept.review_case?.status).toBe(good.review_case!.status);
  });
});

it("a service credential Core does not accept is CORE_REFUSED, and the token never reaches the answer", async () => {
  const client = createCoreAccountLinksClient({ baseUrl: core.url, serviceToken: "wrong" });
  core.mode = "ok";
  const r = await client.link({ account_id: "a", channel_type: "email", external_id: "x@example.com", verified_at: new Date().toISOString() });
  expect(r).toEqual({ ok: false, error: "CORE_REFUSED" });
});

it("parseReviewCase drops Core's identity fields and rejects unknown statuses", () => {
  const base = {
    review_case_id: randomUUID(),
    system: "wasla-trust",
    account_id: "acc",
    conflict_kind: "identity_linked_elsewhere",
    status: "in_review",
    decision: null,
    decision_reason: null,
    assigned: true,
    opened_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    resolved_at: null,
  };
  const parsed = parseReviewCase({ ...base, identity_id: randomUUID() }, "acc");
  expect(parsed).not.toBeNull();
  expect(Object.keys(parsed!)).not.toContain("identity_id");
  expect(parseReviewCase({ ...base, status: "merged" }, "acc")).toBeNull();
  expect(parseReviewCase({ ...base, system: "wasla-market" }, "acc")).toBeNull();
  expect(parseReviewCase(base, "other")).toBeNull();
});

it("coreLinksClientFromEnv: off unless both set, both or neither, https in production", () => {
  expect(coreLinksClientFromEnv({})).toBeNull();
  expect(() => coreLinksClientFromEnv({ TRUST_CORE_LINKS_URL: "https://core.example" })).toThrow(CoreLinksConfigRefused);
  expect(() => coreLinksClientFromEnv({ TRUST_CORE_SERVICE_TOKEN: "t" })).toThrow(CoreLinksConfigRefused);
  expect(() => coreLinksClientFromEnv({ NODE_ENV: "production", TRUST_CORE_LINKS_URL: "http://core.example", TRUST_CORE_SERVICE_TOKEN: "t" })).toThrow(CoreLinksConfigRefused);
  expect(coreLinksClientFromEnv({ NODE_ENV: "production", TRUST_CORE_LINKS_URL: "https://core.example", TRUST_CORE_SERVICE_TOKEN: "t" })).not.toBeNull();
});
