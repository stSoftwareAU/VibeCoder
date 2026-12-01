/**
 * Code-owner review stays off on every fleet repository except VibeCoder,
 * whose own main ruleset requires it (Issue #5676). The fleet reviewer is a
 * GitHub App, which can never be a code owner, so elsewhere its approval is
 * the gate (THREAT-MODEL R14). `repo-settings-harden` turns the ruleset flag
 * off on those repositories; nothing that scans the fleet may ask for it back
 * there, or the two oscillate.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */
import { assert, assertEquals } from "@std/assert";
import {
  CODE_OWNER_REVIEW_REPOS,
  keepsCodeOwnerReview,
  planRepoSettingsHardening,
} from "../lib/repo_settings_harden.ts";
import { flat, readRepoDoc, section } from "./support/markdown_docs.ts";

Deno.test("code-owner policy - the best-practice prompt forbids recommending code-owner review", async () => {
  const prompt = await readRepoDoc("prompts/best_practices/buckets/general.md");
  const text = flat(section(prompt, "Branch protection and CODEOWNERS depth"));
  assert(
    text.includes(
      "**Never** recommend enabling code-owner review on any other fleet repository",
    ),
    "the Branch protection check must carry the fleet policy",
  );
  // The prompt calls VibeCoder "the one exception", so the list must hold
  // exactly one repository, and the prompt must name each one in it.
  assertEquals(CODE_OWNER_REVIEW_REPOS.length, 1);
  for (const repo of CODE_OWNER_REVIEW_REPOS) {
    assert(
      text.includes(`\`${repo}\` is the one exception (${repo}#5676)`),
      `the policy must name ${repo} as the one exception`,
    );
  }
  // The old guidance promoted a missing CODEOWNERS rule to high severity as
  // if it were a merge gate.
  assert(
    !/promote to `severity:high`\s+when the repo has \*\*privileged workflows/
      .test(prompt),
  );
});

Deno.test("code-owner policy - no scanner files a code-owner finding", async () => {
  for (
    const path of [
      "worker/deno/lib/repo_settings_scanner.ts",
      "worker/deno/setup/repo_settings_audit_close.ts",
    ]
  ) {
    const source = await readRepoDoc(path);
    assertEquals(
      [...source.matchAll(/"BP-REPO-[A-Z-]*CODEOWNER[A-Z-]*"/g)].map((m) =>
        m[0]
      ),
      [],
      path,
    );
  }
});

Deno.test("code-owner policy - VibeCoder's own main ruleset requires code-owner review (Issue #5676)", async () => {
  const ruleset = JSON.parse(await readRepoDoc("infra/rulesets/main.json")) as {
    rules: Array<{ type: string; parameters?: Record<string, unknown> }>;
  };
  const pr = ruleset.rules.find((r) => r.type === "pull_request");
  assertEquals(pr?.parameters?.require_code_owner_review, true);
});

Deno.test("code-owner policy - the harden planner exempts VibeCoder, whose main ruleset requires code-owner review (Issue #5676)", async () => {
  const ruleset = JSON.parse(await readRepoDoc("infra/rulesets/main.json")) as {
    rules: Array<{ type: string; parameters?: Record<string, unknown> }>;
  };
  const pr = ruleset.rules.find((r) => r.type === "pull_request");
  assertEquals(pr?.parameters?.require_code_owner_review, true);
  // The planner, fed main.json's own pull_request rule, plans no code-owner
  // step for VibeCoder, and still plans one for any other repository.
  const snapshot = { rules: [pr!] };
  const kinds = (repo: string) =>
    planRepoSettingsHardening(snapshot, {
      thirdPartyPatterns: [],
      defaultBranch: "main",
      keepCodeOwnerReview: keepsCodeOwnerReview(repo),
    }).map((s) => s.kind);
  assert(!kinds("stSoftwareAU/VibeCoder").includes("ruleset-reviews"));
  assert(kinds("stSoftwareAU/GRQ-AutoTrader").includes("ruleset-reviews"));
});
