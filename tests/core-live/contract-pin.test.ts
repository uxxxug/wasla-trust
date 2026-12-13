/**
 * الغرض: أمامَ Core الحقيقيِّ الذي سحبَته الوظيفة (`CORE_LIVE_DIR`، عند `WASLA_CORE_SHA`): كلُّ ملفٍّ في
 *   `contracts/core-pin.json` يطابقُ بصمتَه بايتاً ببايت، والحقولُ الإلزاميّةُ التي يشترطُها مُحلِّلُ Trust هي نفسُها
 *   `required:` في core-v1.yaml لـ`AccountLink` و`AccountLinkResult` و`AccountLinkReviewCase`.
 * الحالة: منفَّذ. بلا `CORE_LIVE_DIR` يُتخطّى، و`TRUST_REQUIRE_CORE_LIVE=1` يجعلُ التخطّي فشلاً.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ACCOUNT_LINK_REQUIRED, ACCOUNT_LINK_RESULT_REQUIRED, REVIEW_CASE_REQUIRED, CORE_REVIEW_STATUSES, CORE_CONFLICT_KINDS } from "../../src/verification/core-links.js";

const DIR = process.env.CORE_LIVE_DIR;
const REQUIRED = process.env.TRUST_REQUIRE_CORE_LIVE === "1";
const pin = JSON.parse(readFileSync(new URL("../../contracts/core-pin.json", import.meta.url), "utf8")) as { core_sha: string; capabilities: { trust_event_ingress: boolean }; files: Record<string, string> };

it("CORE_LIVE_DIR is set when the job requires real Core", () => {
  if (REQUIRED) expect(DIR, "TRUST_REQUIRE_CORE_LIVE=1 without CORE_LIVE_DIR").toBeTruthy();
});

/** يستخرجُ `required: [...]` و`enum` من مخطّطٍ مسمّى في components/schemas (YAML بنمطِ Core المضغوط). */
function schemaBlock(yaml: string, name: string): string {
  const start = yaml.indexOf(`\n    ${name}:\n`);
  if (start < 0) throw new Error(`no schema ${name}`);
  const rest = yaml.slice(start + 1);
  const next = rest.slice(1).search(/\n    [A-Za-z]+:\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}
const list = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);
function requiredOf(block: string): string[] {
  return [...block.matchAll(/required: \[([^\]]*)\]/g)].flatMap((m) => list(m[1]!));
}
function enumOf(block: string, field: string): string[] {
  const m = new RegExp(`\\n\\s+${field}: \\{[^}]*enum: \\[([^\\]]*)\\]`).exec(block);
  if (!m) throw new Error(`no enum for ${field}`);
  return list(m[1]!);
}

describe.skipIf(!DIR)("Core contract pin against the real Core checkout", () => {
  it("the checkout is the pinned commit", () => {
    expect(execFileSync("git", ["-C", DIR!, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()).toBe(pin.core_sha);
  });

  it("every fingerprinted file matches byte for byte", () => {
    for (const [file, digest] of Object.entries(pin.files)) {
      const actual = `sha256:${createHash("sha256").update(readFileSync(join(DIR!, file))).digest("hex")}`;
      expect(actual, file).toBe(digest);
    }
  });

  it("Trust's parser requires exactly the fields core-v1.yaml requires, and knows its enums", () => {
    const yaml = readFileSync(join(DIR!, "contracts/openapi/core-v1.yaml"), "utf8");
    expect(requiredOf(schemaBlock(yaml, "AccountLink"))).toEqual([...ACCOUNT_LINK_REQUIRED]);
    expect([...requiredOf(schemaBlock(yaml, "AccountLink")), ...requiredOf(schemaBlock(yaml, "AccountLinkResult"))]).toEqual([...ACCOUNT_LINK_RESULT_REQUIRED]);
    const review = schemaBlock(yaml, "AccountLinkReviewCase");
    expect(requiredOf(review)).toEqual([...REVIEW_CASE_REQUIRED]);
    expect(enumOf(review, "status")).toEqual([...CORE_REVIEW_STATUSES]);
    expect(enumOf(review, "conflict_kind")).toEqual([...CORE_CONFLICT_KINDS]);
    expect(enumOf(review, "system")).toContain("wasla-trust");
  });

  it("capabilities.trust_event_ingress is true exactly when the pinned Core envelope admits wasla-trust and trust.*", () => {
    const envelope = JSON.parse(readFileSync(join(DIR!, "contracts/events/envelope.schema.json"), "utf8")) as {
      properties: { producer: { enum: string[] }; event_type: { pattern: string } };
    };
    const admits =
      envelope.properties.producer.enum.includes("wasla-trust") && new RegExp(envelope.properties.event_type.pattern).test("trust.verification.changed");
    expect(pin.capabilities.trust_event_ingress).toBe(admits);
  });
});
