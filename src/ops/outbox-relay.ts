/**
 * الغرض: دورٌ واحدٌ لناقلِ الصادرِ من المجدوِل (كلَّ دقيقةٍ مثلاً): يسلّمُ المستحقَّ من `trust_outbox` إلى Core.
 * الحالة: منفَّذٌ ومغلقٌ افتراضيّاً — انظر `src/events/outbox-relay.ts`.
 * ينتمي إلى: ops
 *
 * الاستعمال: `DATABASE_URL=… TRUST_OUTBOX_RELAY=on TRUST_CORE_EVENTS_URL=… TRUST_CORE_SERVICE_TOKEN=… node dist/ops/outbox-relay.js`
 * المخرجُ سطرُ JSON: `{"status":"disabled"}`، أو `{"status":"busy",…}` (دورٌ آخرُ يحملُ القفل)، أو `{"status":"ran",…}`.
 * رمزُ الخروج: 0 نجاح (ومنه المعطَّلُ والمشغول) · 1 تعذّرُ القاعدة · 2 استعمالٌ أو إعدادٌ مرفوض (منه: Core المثبَّتُ لا
 * يقبلُ `trust.*`) · 3 توقّفَ الدورُ لأنَّ Core رفضَ الاعتماد (`401/403`) — كي يراه المراقب.
 */

import pg from "pg";
import { createCoreEventsClient, createOutboxRelay, OutboxRelayRefused, outboxRelayConfigFromEnv, CORE_PIN_TRUST_EVENT_INGRESS } from "../events/outbox-relay.js";
import { createPgOutboxRelayStore } from "../events/outbox-relay-pg.js";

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
  } = {},
): Promise<number> {
  const out = options.out ?? ((l) => process.stdout.write(`${l}\n`));
  const errOut = options.errOut ?? ((l) => process.stderr.write(`${l}\n`));
  let config;
  try {
    config = outboxRelayConfigFromEnv(env, options.ingressAdmitted ?? CORE_PIN_TRUST_EVENT_INGRESS);
  } catch (error) {
    if (error instanceof OutboxRelayRefused) {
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
    errOut("usage: DATABASE_URL=… TRUST_OUTBOX_RELAY=on … outbox-relay");
    return 2;
  }
  const pool = new pg.Pool({ ...options.poolExtra, connectionString: env.DATABASE_URL, max: 1 });
  try {
    const relay = createOutboxRelay({
      store: createPgOutboxRelayStore(pool),
      core: createCoreEventsClient({ baseUrl: config.baseUrl, serviceToken: config.serviceToken, ...(options.fetch ? { fetch: options.fetch } : {}) }),
      ...(options.now ? { now: options.now } : {}),
    });
    const result = await relay.runOnce();
    if (!result.ok) {
      errOut("outbox-relay: outbox store unavailable");
      return 1;
    }
    out(JSON.stringify(result.value));
    return result.value.halted ? 3 : 0;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] !== undefined && /outbox-relay\.(js|ts)$/.test(process.argv[1])) {
  outboxRelayMain(process.env).then(
    (code) => process.exit(code),
    () => process.exit(1),
  );
}
