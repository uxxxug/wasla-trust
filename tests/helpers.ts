/**
 * الغرض: بناءُ عالمٍ صغيرٍ حاسمٍ للاختبار — ساعةٌ ثابتةٌ وشخصٌ لكلِّ دور.
 * الحالة: منفَّذ — النسخةُ المستقلّة الأولى.
 */
import { createMemoryTrustStore, type MemoryTrustStore, type Person } from "../src/trust/store/memory.js";
import { formatWaslaCode } from "../src/domain/wasla-code.js";

export const T0 = new Date("2026-12-04T09:00:00.000Z");

let seq = 0;
export function uuid(): string {
  seq += 1;
  const tail = seq.toString(16).padStart(12, "0");
  return `00000000-0000-4000-8000-${tail}`;
}

export function person(overrides: Partial<Person> & { identity_id?: string; wasla_code?: string } = {}): Person {
  const id = overrides.identity_id ?? uuid();
  const payload = (id.replace(/[^0-9a-f]/gi, "").slice(-8) || "AAAAAAAA").toUpperCase();
  return {
    identity_id: id,
    wasla_code: overrides.wasla_code ?? formatWaslaCode(payload.slice(0, 8)),
    full_name: overrides.full_name ?? "سالم أحمد",
    role: overrides.role ?? "rider",
    city_id: overrides.city_id ?? "jeddah",
    city_name_ar: overrides.city_name_ar ?? "جدة",
    city_name_en: overrides.city_name_en ?? "Jeddah",
    qr_token_version: overrides.qr_token_version ?? 1,
    erased_at: overrides.erased_at ?? null,
    is_blocked: overrides.is_blocked ?? false,
    is_staff: overrides.is_staff ?? false,
    driver:
      overrides.driver ??
      (overrides.role === "driver"
        ? { verification_status: "verified", vehicle_type: "sedan", rating_average: 4.8, rating_count: 12 }
        : null),
    rider: overrides.rider ?? (overrides.role === "rider" ? { rating_average: 4.9, rating_count: 3 } : null),
  };
}

export interface World {
  readonly store: MemoryTrustStore;
  readonly clock: { at: Date };
}

export function world(...people: Person[]): World {
  const clock = { at: T0 };
  const store = createMemoryTrustStore({ now: () => clock.at });
  for (const p of people) store.seedPerson(p);
  return { store, clock };
}

export async function row(
  store: MemoryTrustStore,
  viewer: string,
  code: string,
): Promise<Record<string, unknown>> {
  const result = await store.person(viewer, code);
  if (!result.ok) throw new Error("store failed");
  return result.value as Record<string, unknown>;
}

export async function overview(
  store: MemoryTrustStore,
  viewer: string,
): Promise<Record<string, unknown>> {
  const result = await store.overview(viewer);
  if (!result.ok) throw new Error("store failed");
  return result.value as Record<string, unknown>;
}

export async function command(
  store: MemoryTrustStore,
  viewer: string,
  name: string,
  args: Record<string, unknown>,
) {
  const result = await store.command(viewer, name as never, args);
  if (!result.ok) throw new Error("store failed");
  return result.value;
}
