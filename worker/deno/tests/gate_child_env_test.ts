/**
 * Tests the allowlist check in support/gate_child_env.ts for the names the
 * platform sets (Issue #5741). Both platforms' contracts are asserted on every
 * host, because CI is Linux only.
 */

import { assertThrows } from "@std/assert";
import {
  assertOnlyAllowlistedNames,
  PARENT_CREDENTIAL,
} from "./support/gate_child_env.ts";

const MACOS_NAME = "__CF_USER_TEXT_ENCODING";

/** A probe report shaped like NAMES_PROBE's output, with `extra` names added. */
function probeOutput(...extra: string[]): string {
  return `ENV PATH HOME ${extra.join(" ")} \nSUDO  501 someone`;
}

Deno.test("assertOnlyAllowlistedNames - macOS may set __CF_USER_TEXT_ENCODING in the child itself (Issue #5741)", () => {
  assertOnlyAllowlistedNames(probeOutput(MACOS_NAME), "darwin");
});

Deno.test("assertOnlyAllowlistedNames - __CF_USER_TEXT_ENCODING is refused on Linux, where nothing but the worker could have put it there (Issue #5741)", () => {
  assertOnlyAllowlistedNames(probeOutput(), "linux");
  assertThrows(
    () => assertOnlyAllowlistedNames(probeOutput(MACOS_NAME), "linux"),
    Error,
    `names the allowlist never granted: ${MACOS_NAME}`,
  );
});

Deno.test("assertOnlyAllowlistedNames - the macOS exception covers that one name only (Issue #5741)", () => {
  for (const name of [PARENT_CREDENTIAL, "__CF_OTHER"]) {
    assertThrows(
      () => assertOnlyAllowlistedNames(probeOutput(MACOS_NAME, name), "darwin"),
      Error,
      `names the allowlist never granted: ${name}`,
    );
  }
});
