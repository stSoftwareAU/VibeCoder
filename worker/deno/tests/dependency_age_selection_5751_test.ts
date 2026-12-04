/**
 * Doc-drift test for Issue #5751: minimum release age is a version-selection
 * rule (newest eligible release, or keep the current version), not a reason to
 * stall a PR, adopt an immature release or lower the configured age.
 */

import { assert, assertStringIncludes } from "@std/assert";
import { CANONICAL_MINIMUM_DEPENDENCY_AGE_HOURS } from "../lib/deno_minimum_dependency_age.ts";
import { flat, readRepoDoc, section } from "./support/markdown_docs.ts";

const SUPPLY_CHAIN = "Dependency Bumps and Supply Chain";

Deno.test("Issue #5751 - guidelines state the selection rule", async () => {
  const doc = await readRepoDoc("prompts/coding_guidelines/prompt.md");
  const text = flat(section(doc, SUPPLY_CHAIN));
  for (
    const phrase of [
      "newest compatible, verified, non-yanked release",
      "Keep the existing eligible version if no suitable upgrade exists",
      "Never automatically waive the age",
      "release-age selection rule",
    ]
  ) {
    assertStringIncludes(text, phrase);
  }
  assert(!text.includes("Default to the latest version of every dependency"));
});

Deno.test("Issue #5751 - Deno bullet passes the 24h flag only without a configured age", async () => {
  const doc = await readRepoDoc("prompts/coding_guidelines/prompt.md");
  const text = flat(section(doc, SUPPLY_CHAIN));
  const flag =
    `--minimum-dependency-age=${CANONICAL_MINIMUM_DEPENDENCY_AGE_HOURS}h`;
  assertStringIncludes(
    text,
    `Only when \`deno.json\` sets no \`minimumDependencyAge\`, add \`${flag}\``,
  );
  assert(
    !text.includes(`Run \`deno outdated --update --latest ${flag}\``),
  );
});

Deno.test("Issue #5751 - review brief blocks an immature external release without authorisation", async () => {
  const doc = await readRepoDoc("prompts/pr_review_brief/prompt.md");
  const text = flat(section(doc, "Review Mode"));
  for (
    const phrase of [
      "Reject automatic age bypasses, unverified or yanked pins, or fake green checks",
      "Prefer the previous eligible version over an immature optional upgrade; do not demand waiting for the newest release",
    ]
  ) {
    assertStringIncludes(text, phrase);
  }
});

Deno.test("Issue #5751 - general bucket flags automation adopting an in-window release", async () => {
  const doc = await readRepoDoc("prompts/best_practices/buckets/general.md");
  const text = flat(section(doc, "Checks"));
  assertStringIncludes(
    text,
    "flag automation that adopts an external release inside the window on its own judgement",
  );
});
