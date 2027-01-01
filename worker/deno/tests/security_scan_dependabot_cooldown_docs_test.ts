/**
 * The security scan accepts Dependabot's `cooldown` as a release quarantine.
 *
 * The scan's quarantine audit used to report every repository that updates
 * with Dependabot alone. The NEAT-AI repositories now do that, with a
 * `cooldown` longer than the fleet's own window, so each would have drawn a
 * false finding on every scan. No module holds the rule: the agent applies it
 * from the prompt, and an operator reads it in `docs/SECURITY-SCAN.md`.
 *
 * Uses Australian English spelling (behaviour, organisation, etc.)
 */

import { assertFalse } from "@std/assert";
import {
  assertPins,
  flatWholeFile,
  readRepoDoc,
  section,
} from "./support/markdown_docs.ts";

const PROMPT = "prompts/security_scan/prompt.md";
const OPERATOR_DOC = "docs/SECURITY-SCAN.md";

Deno.test("security_scan - a long enough Dependabot cooldown is a valid quarantine", async () => {
  // The audit's own heading is indented, so `section` sees only its parent.
  const audit = section(
    await readRepoDoc(PROMPT),
    "Software Supply Chain Failures",
  );
  assertPins(audit, [
    "Accept its `cooldown` as a **valid** quarantine",
    "a `default-days` below the window, `0` included",
    "an `exclude` pattern that matches the package",
    "an `include` list that leaves it out",
    "Security updates skip `cooldown` by design",
    "`open-pull-requests-limit: 0` raises no version updates",
  ]);
});

Deno.test("SECURITY-SCAN.md - gives operators the same Dependabot rule", async () => {
  const inspects = section(await readRepoDoc(OPERATOR_DOC), "What it inspects");
  assertPins(inspects, [
    "`cooldown` is a valid quarantine when",
    "Security updates skip `cooldown` by design",
  ]);
});

Deno.test("no page still reports a repository for using Dependabot alone", async () => {
  for (const page of [PROMPT, OPERATOR_DOC]) {
    const text = flatWholeFile(await readRepoDoc(page));
    assertFalse(text.includes("Dependabot-only"), page);
    assertFalse(text.includes("in-preview `cooldown`"), page);
  }
});
