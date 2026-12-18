/**
 * الغرض: عمليّةُ الخادمِ لا تسقطُ حينَ تنقطعُ اتّصالاتُ PostgreSQL الخاملة (إعادةُ تشغيلِ القاعدة، تبديلُ الخادم، إنهاءُ
 *   المدير). كانَ `pg.Pool` في `src/http/boot.ts` بلا مستمعِ `error`، فحدثُ `error` من عميلٍ خاملٍ يصيرُ استثناءً غيرَ ملتقَط
 *   ويُسقِطُ العمليّة — كشفَه إثباتُ الاستضافةِ المحلّيّة (#107) بإعادةِ تشغيلِ PostgreSQL.
 * الحالة: منفَّذ. يُتخطّى بلا `DATABASE_URL`؛ وظيفةُ CI «Verify against PostgreSQL» تجعلُ الغيابَ فشلاً.
 */
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bootFromEnv } from "../../src/http/boot.js";
import { DATABASE_URL, scratchSchema, type Scratch } from "./harness.js";

describe.skipIf(!DATABASE_URL)("HTTP pool survives terminated idle connections [postgres]", () => {
  let scratch: Scratch;
  let server: Server;
  let base = "";
  const app = `trust-pool-${randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    scratch = await scratchSchema();
    const url = new URL(DATABASE_URL as string);
    url.searchParams.set("options", `-c search_path=${scratch.schema},public`);
    url.searchParams.set("application_name", app);
    ({ server } = bootFromEnv({ TRUST_AUTH_MODE: "native", DATABASE_URL: url.toString() }));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const a = server.address();
    if (a === null || typeof a === "string") throw new Error("no port");
    base = `http://127.0.0.1:${a.port}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await scratch?.close();
  });

  const register = (email: string) =>
    fetch(`${base}/v1/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "correct horse battery staple 9" }),
    });

  it("keeps serving after every idle pool connection is terminated", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect((await register(`a-${randomUUID()}@example.test`)).status).toBe(201);
      const killer = new pg.Client({ connectionString: DATABASE_URL });
      await killer.connect();
      try {
        const { rows } = await killer.query<{ n: string }>(
          "select count(*) filter (where pg_terminate_backend(pid)) as n from pg_stat_activity where application_name = $1",
          [app],
        );
        // Positive control: the pool really held an idle connection that was killed.
        expect(Number(rows[0]?.n)).toBeGreaterThan(0);
      } finally {
        await killer.end();
      }
      // Give the idle client time to receive the termination and emit `error`.
      await new Promise((r) => setTimeout(r, 300));
      expect((await register(`b-${randomUUID()}@example.test`)).status).toBe(201);
      const logged = stderr.mock.calls.map((c) => String(c[0])).join("");
      expect(logged).toMatch(/database connection error \(57P01\)/);
      // The line carries the SQLSTATE only: no connection string, no password.
      expect(logged).not.toContain(DATABASE_URL as string);
    } finally {
      stderr.mockRestore();
    }
  });
});
