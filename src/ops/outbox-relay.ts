/**
 * الغرض: تشغيلُ ناقلِ الصادر: دورٌ واحدٌ من مجدوِل (افتراضيّ)، أو **عاملٌ مستمرٌّ** بـ`--loop` (خدمةُ systemd في
 *   `deploy/systemd/`)، يسلّمُ المستحقَّ من `trust_outbox` إلى Core.
 * الحالة: منفَّذٌ ومغلقٌ افتراضيّاً — انظر `src/events/outbox-relay.ts` و`src/events/outbox-ops.ts`. لم يُنشَر.
 * ينتمي إلى: ops
 *
 * الاستعمال: `DATABASE_URL=… TRUST_OUTBOX_RELAY=on TRUST_CORE_EVENTS_URL=… TRUST_CORE_SERVICE_TOKEN=… node dist/ops/outbox-relay.js [--loop]`
 *
 * **دورٌ واحد:** سطرُ JSON: `{"status":"disabled"}`، أو `{"status":"busy",…}` (دورٌ آخرُ يحملُ القفل)، أو `{"status":"ran",…}`.
 * رمزُ الخروج: 0 نجاح (ومنه المعطَّلُ والمشغول) · 1 تعذّرُ القاعدة · 2 استعمالٌ أو إعدادٌ مرفوض (منه: Core المثبَّتُ لا
 * يقبلُ `trust.*`) · 3 توقّفَ الدورُ لأنَّ Core رفضَ الاعتماد (`401/403`) — كي يراه المراقب.
 *
 * **`--loop`:** سطرُ JSON لكلِّ دور (`{"tick":…}`)، فاصلُه `TRUST_OUTBOX_RELAY_INTERVAL_MS` (افتراضيُّه 5000، 1000–600000)،
 * ويتضاعفُ عندَ تعذّرِ القاعدةِ أو رفضِ الاعتمادِ حتّى 5 دقائق. `SIGTERM`/`SIGINT` يوقفُه بعدَ الدورِ الجاري ويخرجُ بـ0.
 * الإعدادُ المرفوضُ يخرجُ بـ2 فوراً (لا حلقةَ على إعدادٍ خاطئ)، والمعطَّلُ يطبعُ `disabled` ويخرجُ بـ0.
 * `TRUST_OUTBOX_RELAY_HEALTH_PORT` (اختياريّ) يفتحُ على **127.0.0.1 وحدَه**:
 *   - `GET /healthz` ⇒ `200` إن نجحَ آخرُ دورٍ ولم يتأخّرْ عن ثلاثةِ فواصل (+ مهلةِ الطلب)، وإلّا `503` — حياةُ العامل.
 *   - `GET /status` ⇒ حالةُ الصادر (`ops:outbox-status`) و`200` لـ`ok`/`degraded` و`503` لـ`failing`.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { createCoreEventsClient, createOutboxRelay, OutboxRelayRefused, outboxRelayConfigFromEnv, CORE_PIN_TRUST_EVENT_INGRESS, RELAY_LIMITS } from "../events/outbox-relay.js";
import { createPgOutboxOps, createPgOutboxRelayStore } from "../events/outbox-relay-pg.js";
import { DEFAULT_STALE_AFTER_MS, evaluateOutboxHealth, runRelayWorker, type WorkerTick } from "../events/outbox-ops.js";

export class UsageError extends Error {}

export function intervalFromEnv(raw: string | undefined, fallback: number, name: string, min = 1000, max = 600_000): number {
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new UsageError(`${name} must be an integer number of milliseconds.`);
  const n = Number(raw);
  if (n < min || n > max) throw new UsageError(`${name} must be between ${min} and ${max}.`);
  return n;
}

/** `TRUST_OUTBOX_STALE_AFTER_MS`: عمرُ أقدمِ منتظِرٍ الذي يجعلُ الحالةَ `degraded` (افتراضيُّه 15 دقيقة، حتّى أسبوع). */
export function staleAfterFromEnv(raw: string | undefined): number {
  return intervalFromEnv(raw, DEFAULT_STALE_AFTER_MS, "TRUST_OUTBOX_STALE_AFTER_MS", 1000, 7 * 24 * 60 * 60 * 1000);
}

export function healthPortFromEnv(raw: string | undefined): number | null {
  if (raw === undefined || raw === "") return null;
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535) throw new UsageError("TRUST_OUTBOX_RELAY_HEALTH_PORT must be a TCP port (1-65535).");
  return Number(raw);
}

export async function outboxRelayMain(
  env: Readonly<Record<string, string | undefined>>,
  options: {
    /** للاختبار فقط: إعداداتُ اتّصالٍ إضافيّة (مثلَ `search_path`). */
    readonly poolExtra?: Readonly<pg.PoolConfig>;
    readonly now?: () => Date;
    readonly fetch?: typeof fetch;
    /** للاختبار فقط: افتراضيُّه مرآةُ التثبيت. */
    readonly ingressAdmitted?: boolean;
    readonly out?: (line: string) => void;
    readonly errOut?: (line: string) => void;
    readonly args?: readonly string[];
    /** يوقفُ `--loop` (والأمرُ نفسُه يربطُه بـSIGTERM/SIGINT). */
    readonly signal?: AbortSignal;
    /** للاختبار: يُنادى بمنفذِ الصحّةِ الفعليّ (`0` في البيئة ⇒ منفذٌ حرّ). */
    readonly onHealthListening?: (port: number) => void;
    readonly allowEphemeralHealthPort?: boolean;
    readonly onTick?: (tick: WorkerTick) => void;
  } = {},
): Promise<number> {
  const out = options.out ?? ((l) => process.stdout.write(`${l}\n`));
  const errOut = options.errOut ?? ((l) => process.stderr.write(`${l}\n`));
  const args = options.args ?? [];
  const unknown = args.filter((a) => a !== "--loop");
  if (unknown.length > 0) {
    errOut(`outbox-relay: unknown argument ${unknown[0]}; usage: outbox-relay [--loop]`);
    return 2;
  }
  const loop = args.includes("--loop");
  let config;
  let intervalMs = 0;
  let healthPort: number | null = null;
  let staleAfterMs = DEFAULT_STALE_AFTER_MS;
  try {
    config = outboxRelayConfigFromEnv(env, options.ingressAdmitted ?? CORE_PIN_TRUST_EVENT_INGRESS);
    if (loop) {
      intervalMs = intervalFromEnv(env.TRUST_OUTBOX_RELAY_INTERVAL_MS, 5000, "TRUST_OUTBOX_RELAY_INTERVAL_MS");
      staleAfterMs = staleAfterFromEnv(env.TRUST_OUTBOX_STALE_AFTER_MS);
      healthPort = env.TRUST_OUTBOX_RELAY_HEALTH_PORT === "0" && options.allowEphemeralHealthPort ? 0 : healthPortFromEnv(env.TRUST_OUTBOX_RELAY_HEALTH_PORT);
    }
  } catch (error) {
    if (error instanceof OutboxRelayRefused || error instanceof UsageError) {
      errOut(`outbox-relay: refused: ${error.message}`);
      return 2;
    }
    throw error;
  }
  if (!config.enabled) {
    out(JSON.stringify({ status: "disabled" }));
    return 0;
  }
  if (!env.DATABASE_URL) {
    errOut("usage: DATABASE_URL=… TRUST_OUTBOX_RELAY=on … outbox-relay [--loop]");
    return 2;
  }
  const pool = new pg.Pool({ ...options.poolExtra, connectionString: env.DATABASE_URL, max: loop ? 2 : 1 });
  pool.on("error", () => undefined);
  const now = options.now ?? (() => new Date());
  const relay = createOutboxRelay({
    store: createPgOutboxRelayStore(pool),
    core: createCoreEventsClient({ baseUrl: config.baseUrl, serviceToken: config.serviceToken, ...(options.fetch ? { fetch: options.fetch } : {}) }),
    now,
  });
  try {
    if (!loop) {
      const result = await relay.runOnce();
      if (!result.ok) {
        errOut("outbox-relay: outbox store unavailable");
        return 1;
      }
      out(JSON.stringify(result.value));
      return result.value.halted ? 3 : 0;
    }
    return await worker();
  } finally {
    await pool.end();
  }

  async function worker(): Promise<number> {
    const controller = new AbortController();
    const stop = () => controller.abort();
    options.signal?.addEventListener("abort", stop, { once: true });
    if (options.signal?.aborted) controller.abort();
    const ownSignals = options.signal === undefined;
    if (ownSignals) {
      process.once("SIGTERM", stop);
      process.once("SIGINT", stop);
    }
    let last: WorkerTick | null = null;
    const ops = createPgOutboxOps(pool);
    let server: Server | null = null;
    if (healthPort !== null) {
      server = createServer((req, res) => {
        const send = (code: number, body: unknown) => {
          res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify(body));
        };
        if (req.method !== "GET") return send(405, { error: "method_not_allowed" });
        if (req.url === "/healthz") {
          const age = last === null ? null : now().getTime() - Date.parse(last.at);
          const fresh = age !== null && age <= 3 * intervalMs + RELAY_LIMITS.requestTimeoutMs + last!.next_wait_ms;
          const healthy = last !== null && last.result.ok && !last.result.value.halted && fresh;
          return send(healthy ? 200 : 503, {
            worker: healthy ? "ok" : "failing",
            last_tick_at: last?.at ?? null,
            consecutive_failures: last?.consecutive_failures ?? 0,
            last_run: last === null ? null : last.result.ok ? last.result.value : { error: last.result.error.code },
          });
        }
        if (req.url === "/status") {
          void ops.status(now()).then((s) => {
            if (!s.ok) return send(503, { health: "failing", reasons: ["outbox_store_unavailable"] });
            const h = evaluateOutboxHealth(s.value, now(), staleAfterMs);
            send(h.health === "failing" ? 503 : 200, { ...h, status: s.value });
          });
          return;
        }
        send(404, { error: "not_found" });
      });
      await new Promise<void>((resolve, reject) => {
        server!.once("error", reject);
        server!.listen(healthPort!, "127.0.0.1", () => resolve());
      }).catch((error: unknown) => {
        errOut(`outbox-relay: health port unavailable: ${(error as Error).message}`);
        server = null;
      });
      if (server === null) return 2;
      options.onHealthListening?.((server as Server).address() !== null ? ((server as Server).address() as AddressInfo).port : 0);
    }
    try {
      await runRelayWorker({
        runOnce: () => relay.runOnce(),
        intervalMs,
        signal: controller.signal,
        now,
        onRun: (tick) => {
          last = tick;
          options.onTick?.(tick);
          out(JSON.stringify({ tick: tick.at, ...(tick.result.ok ? tick.result.value : { error: tick.result.error.code }), consecutive_failures: tick.consecutive_failures, next_wait_ms: tick.next_wait_ms }));
        },
      });
      return 0;
    } finally {
      if (ownSignals) {
        process.off("SIGTERM", stop);
        process.off("SIGINT", stop);
      }
      const s = server as Server | null;
      if (s !== null) await new Promise<void>((r) => s.close(() => r()));
    }
  }
}

if (process.argv[1] !== undefined && /outbox-relay\.(js|ts)$/.test(process.argv[1])) {
  outboxRelayMain(process.env, { args: process.argv.slice(2) }).then(
    (code) => process.exit(code),
    () => process.exit(1),
  );
}
