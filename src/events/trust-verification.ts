/**
 * الغرض: إنتاجُ `trust.verification.changed` v1 (TR-10) — ظرفُ الحدثِ الذي يُكتَبُ في صادرِ Trust حينَ يتغيّرُ
 *   مستوى التحقّقِ لحساب، ومدقِّقٌ حرفيٌّ للعقد `contracts/events/trust.verification.changed.v1.schema.json`.
 * الحالة: منفَّذ. الكتابةُ في `trust_outbox` بمعاملةِ الانتقالِ نفسِها (`src/verification/store-pg.ts`)؛ والناقلُ
 *   `src/events/outbox-relay.ts` يسلّمُه إلى Core (المثبَّتُ `0453cb3` يقبلُ `trust.*`) حينَ يُشغَّلُ بـ`TRUST_OUTBOX_RELAY=on`؛
 *   لم يُنشَر، ولا مشتركَ في Core يعملُ به (يُحفَظُ ويُعلَّمُ معالَجاً) — فلا يُدّعى تكامل.
 * ينتمي إلى: events
 *
 * ## `grants_permissions: false`
 *
 * قرارُ المالك: التحقّقُ لا يمنحُ صلاحيّة. الحقلُ ثابتٌ `false` في العقد، والمنتِجُ لا يملكُ أن يكتبَ غيرَه (النوعُ
 * حرفيّ)، والمدقِّقُ يرفضُ ظرفاً يغيّرُه — والاختبارُ `tests/trust-verification-event.test.ts` يثبّتُ الثلاثة.
 *
 * ## ما لا يحملُه
 *
 * لا دليلَ ولا رقمَ وثيقةٍ ولا بريدَ ولا هاتفَ ولا معرّفَ هويّةٍ من Core: معرّفُ حسابِ Trust وحدَه والمستويانِ والسبب.
 */

import { randomUUID } from "node:crypto";
import type { OutboxEventInput } from "../verification/store.js";
import type { LevelChange } from "../verification/service.js";
import { TRUST_LEVELS, type TrustLevel } from "../verification/model.js";

export const TRUST_VERIFICATION_CHANGED = "trust.verification.changed";
export const TRUST_PRODUCER = "wasla-trust";
/** الأفعالُ الوحيدةُ التي تمسُّ قضيّةً معتمَدة (جدولُ `TRANSITIONS`). */
export const LEVEL_CAUSE_ACTIONS = ["approve", "revoke", "expire"] as const;

export interface VerificationChangedPayload {
  readonly account_id: string;
  readonly previous_level: TrustLevel;
  readonly level: TrustLevel;
  readonly cause: { readonly case_id: string; readonly kind: "account" | "identity" | "provider"; readonly action: (typeof LEVEL_CAUSE_ACTIONS)[number] };
  readonly changed_at: string;
  readonly grants_permissions: false;
}

export interface VerificationChangedEnvelope {
  readonly event_id: string;
  readonly event_type: typeof TRUST_VERIFICATION_CHANGED;
  readonly version: 1;
  readonly producer: typeof TRUST_PRODUCER;
  readonly occurred_at: string;
  readonly correlation_id: string;
  readonly causation_id: string | null;
  readonly entity_type: "trust_account";
  readonly entity_id: string;
  readonly payload: VerificationChangedPayload;
}

export function verificationChangedEvent(change: LevelChange, newId: () => string = randomUUID): OutboxEventInput {
  const action = change.cause.action;
  if (!(LEVEL_CAUSE_ACTIONS as readonly string[]).includes(action)) {
    // لا يُنتَجُ حدثٌ لا يطابقُ العقد: فعلٌ آخرُ لا يغيّرُ مستوى، فوصولُه هنا عيب.
    throw new Error(`level change caused by unexpected action ${action}`);
  }
  const envelope: VerificationChangedEnvelope = {
    event_id: newId(),
    event_type: TRUST_VERIFICATION_CHANGED,
    version: 1,
    producer: TRUST_PRODUCER,
    occurred_at: change.at,
    correlation_id: `trust-verification-${change.cause.case_id}`,
    causation_id: null,
    entity_type: "trust_account",
    entity_id: change.account_id,
    payload: {
      account_id: change.account_id,
      previous_level: change.previous,
      level: change.level,
      cause: { case_id: change.cause.case_id, kind: change.cause.kind, action: action as (typeof LEVEL_CAUSE_ACTIONS)[number] },
      changed_at: change.at,
      grants_permissions: false,
    },
  };
  return {
    event_id: envelope.event_id,
    event_type: envelope.event_type,
    version: envelope.version,
    entity_id: envelope.entity_id,
    occurred_at: envelope.occurred_at,
    envelope,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const ENVELOPE_KEYS = ["event_id", "event_type", "version", "producer", "occurred_at", "correlation_id", "causation_id", "entity_type", "entity_id", "payload"];
const PAYLOAD_KEYS = ["account_id", "previous_level", "level", "cause", "changed_at", "grants_permissions"];
const CAUSE_KEYS = ["case_id", "kind", "action"];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const exactKeys = (o: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k));

/** مدقِّقٌ حرفيٌّ للعقد (`additionalProperties: false` في كلِّ مستوى). يعيدُ سببَ الرفضِ أو `null`. */
export function verificationChangedViolation(value: unknown): string | null {
  if (!isObject(value) || !exactKeys(value, ENVELOPE_KEYS)) return "envelope keys";
  if (typeof value.event_id !== "string" || !UUID.test(value.event_id)) return "event_id";
  if (value.event_type !== TRUST_VERIFICATION_CHANGED) return "event_type";
  if (value.version !== 1) return "version";
  if (value.producer !== TRUST_PRODUCER) return "producer";
  if (typeof value.occurred_at !== "string" || !DATE_TIME.test(value.occurred_at)) return "occurred_at";
  if (typeof value.correlation_id !== "string" || value.correlation_id.length === 0) return "correlation_id";
  if (value.causation_id !== null && typeof value.causation_id !== "string") return "causation_id";
  if (value.entity_type !== "trust_account") return "entity_type";
  if (typeof value.entity_id !== "string" || !UUID.test(value.entity_id)) return "entity_id";
  const p = value.payload;
  if (!isObject(p) || !exactKeys(p, PAYLOAD_KEYS)) return "payload keys";
  if (p.account_id !== value.entity_id) return "payload.account_id";
  if (!(TRUST_LEVELS as readonly unknown[]).includes(p.previous_level)) return "payload.previous_level";
  if (!(TRUST_LEVELS as readonly unknown[]).includes(p.level)) return "payload.level";
  if (typeof p.changed_at !== "string" || !DATE_TIME.test(p.changed_at)) return "payload.changed_at";
  if (p.grants_permissions !== false) return "payload.grants_permissions";
  const c = p.cause;
  if (!isObject(c) || !exactKeys(c, CAUSE_KEYS)) return "payload.cause keys";
  if (typeof c.case_id !== "string" || !UUID.test(c.case_id)) return "payload.cause.case_id";
  if (!["account", "identity", "provider"].includes(c.kind as string)) return "payload.cause.kind";
  if (!(LEVEL_CAUSE_ACTIONS as readonly unknown[]).includes(c.action)) return "payload.cause.action";
  return null;
}
