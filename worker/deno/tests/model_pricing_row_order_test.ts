/**
 * `MODEL_PRICING` row order (Issue #747).
 *
 * The map's documented rule: more specific prefixes must appear before broader
 * ones. Because `"claude-fable-5-1".includes("claude-fable-5")` is true, a
 * `claude-fable-5` row placed above `claude-fable-5-1` would swallow every 5.1
 * id in a prefix walk. These tests pin that rule.
 *
 * Uses Australian English throughout (behaviour, organisation).
 */

import { assertEquals } from "@std/assert";
import { MODEL_PRICING } from "../lib/token_usage.ts";

/**
 * The row a first-contained-key prefix walk would select for `model`.
 *
 * A stand-in for any consumer that walks `MODEL_PRICING` in insertion order
 * and takes the first key the id contains, so a reordering of the map fails
 * here rather than silently mispricing a cost.
 */
function firstContainedKey(model: string): string | null {
  for (const key of MODEL_PRICING.keys()) {
    if (model.includes(key)) return key;
  }
  return null;
}

Deno.test("MODEL_PRICING row order - the Fable 5.1 row precedes Fable 5, so a 5.1 id does not match Fable 5 first (Issue #747)", () => {
  assertEquals(firstContainedKey("claude-fable-5-1"), "claude-fable-5-1");
  assertEquals(
    firstContainedKey("claude-fable-5-1-20260901"),
    "claude-fable-5-1",
  );
});

Deno.test("MODEL_PRICING row order - a dated Fable 5 id still selects the Fable 5 row (Issue #747)", () => {
  // The 5.1 key is only reachable by an id whose next character after
  // `claude-fable-5-` is a `1`; a release date starts `2026…`.
  assertEquals(firstContainedKey("claude-fable-5-20260115"), "claude-fable-5");
  assertEquals(firstContainedKey("claude-fable-5"), "claude-fable-5");
});
