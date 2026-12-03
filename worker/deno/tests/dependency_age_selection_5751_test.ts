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
      "newest **eligible** version",
      "keep the current version or drop the optional refresh",
      "lower the configured age",
      "emergency override",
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
      "an external release inside it, including one that clears an advisory, is a blocking finding unless the PR records a maintainer's explicit emergency authorisation for that exact package and version",
      "Keeping an eligible existing version, or dropping an optional refresh because no upgrade is eligible yet, is not a finding",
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
