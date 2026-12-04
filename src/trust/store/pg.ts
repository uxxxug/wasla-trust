/**
 * الغرض: مخزنُ شبكةِ الثقة — أربعُ عباراتٍ، كلٌّ منها نداءٌ واحدٌ لدالّةٍ في القاعدة
 *   (`network_person` و`network_overview` و`network_circle` و`network_command`، `WR-64` · ADR 0326).
 * الحالة: منفّذ فعلياً — `WR-64` (المرحلة 1A، PR 3).
 * ينتمي إلى: infrastructure/network
 * يُستخدم من: `apps/gateway/src/index.ts` عبرَ حقنِ التبعيات.
 *
 * عبارةٌ واحدةٌ لكلِّ نداءٍ في كلِّ فرع: لا يختلفُ عددُ الاستعلاماتِ بينَ «غيرُ موجودٍ» و«حظرَك»
 * (`No Block Oracle`)، والحكمُ كلُّه داخلَ الدالّة.
 */

import type {
  NetworkCommandName,
  NetworkCommandOutcome,
  NetworkStoreFailure,
  TrustNetworkStore,
} from "../contracts.js";
import { err, ok, type Result } from "../../domain/result.js";
import type { Sql } from "./db.js";

export const NETWORK_PERSON_SQL = "select network_person($1::uuid, $2::text) as r";
export const NETWORK_OVERVIEW_SQL = "select network_overview($1::uuid) as r";
export const NETWORK_CIRCLE_SQL = "select network_circle($1::uuid, $2::uuid) as r";
export const NETWORK_COMMAND_SQL =
  "select network_command($1::uuid, $2::text, $3::text::jsonb) as r";

const FAILED: NetworkStoreFailure = { code: "NETWORK_STORE_FAILED" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createTrustNetworkStore(sql: Sql): TrustNetworkStore {
  const one = async (
    statement: string,
    params: readonly unknown[],
  ): Promise<Result<unknown, NetworkStoreFailure>> => {
    try {
      const rows = await sql.unsafe<{ r: unknown }[]>(statement, params as never[]);
      const value = rows[0]?.r;
      return value === undefined || value === null ? err(FAILED) : ok(value);
    } catch {
      return err(FAILED);
    }
  };
  return {
    person: (viewerId, waslaCode) =>
      UUID.test(viewerId)
        ? one(NETWORK_PERSON_SQL, [viewerId, waslaCode])
        : Promise.resolve(err(FAILED)),
    overview: (viewerId) =>
      UUID.test(viewerId) ? one(NETWORK_OVERVIEW_SQL, [viewerId]) : Promise.resolve(err(FAILED)),
    circle: (viewerId, circleId) =>
      UUID.test(viewerId) && UUID.test(circleId)
        ? one(NETWORK_CIRCLE_SQL, [viewerId, circleId])
        : Promise.resolve(ok({ found: false })),
    command: async (
      viewerId: string,
      command: NetworkCommandName,
      args: Readonly<Record<string, unknown>>,
    ): Promise<Result<NetworkCommandOutcome, NetworkStoreFailure>> => {
      if (!UUID.test(viewerId)) return err(FAILED);
      const result = await one(NETWORK_COMMAND_SQL, [viewerId, command, JSON.stringify(args)]);
      if (!result.ok) return result;
      const value = result.value;
      if (
        typeof value !== "object" ||
        value === null ||
        typeof (value as { ok?: unknown }).ok !== "boolean"
      ) {
        return err(FAILED);
      }
      return ok(value as NetworkCommandOutcome);
    },
  };
}
