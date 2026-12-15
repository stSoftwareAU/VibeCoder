/**
 * Issue #5879 — docs/AGENT-ACCOUNTABILITY.md (Rule of Two section) and the R11
 * row of docs/THREAT-MODEL.md (under its Residual risks section) promise that
 * GitHub's `pull_request` rule, not the worker, keeps the coding agent's
 * per-run write token off the default branch, and name the branches that rule
 * leaves uncovered.
 *
 * Only prose holds that promise: the worker checks the branch's rules before
 * launch and warns when no pull request rule applies, but GitHub's rule is
 * still what refuses a direct push. The pins below fail if the text is dropped
 * or reworded; the
 * live checks fail if the facts it cites stop holding (VibeCoder's committed
 * ruleset loses its pull request rule or gains bypass actors, or an agent role
 * ceiling gains `administration` or loses `contents: write`).
 */

import { assert, assertEquals } from "@std/assert";
import {
  assertPins,
  excerpt,
  flat,
  readRepoDoc,
  section,
  splitSection,
  withoutSection,
} from "./support/markdown_docs.ts";
import {
  AGENT_DEFAULT_BRANCH_UNCHECKED_MARKER,
  AGENT_DEFAULT_BRANCH_UNPROTECTED_MARKER,
  AGENT_DISCUSSION_ROLE_PERMISSIONS,
  AGENT_ISSUE_ROLE_PERMISSIONS,
  AGENT_READ_ROLE_PERMISSIONS,
} from "../lib/agent_run_credential.ts";
import { DEFAULT_BRANCH_REVIEW_CONTROL_ID } from "../lib/repo_settings_scanner.ts";

const THEME3 = "Theme 3 — Rule of Two (capability concentration)";

Deno.test("the Rule of Two section and R11 record that GitHub, not the worker, keeps the agent write token off the default branch, and name the gaps (Issue #5879)", async () => {
  const doc = await readRepoDoc("docs/AGENT-ACCOUNTABILITY.md");
  const body = section(doc, THEME3);

  assertPins(body, [
    "Default-branch protection for the agent's write token",
    "the issue-role write token carries `contents: write`",
    "GitHub, not the worker, keeps it off the default branch",
    "not verified live",
    DEFAULT_BRANCH_REVIEW_CONTROL_ID,
    "`infra/rulesets/main.json`",
    "grants `administration`",
    AGENT_DEFAULT_BRANCH_UNPROTECTED_MARKER,
    AGENT_DEFAULT_BRANCH_UNCHECKED_MARKER,
    "still launches the agent",
    "classic branch protection reads as unprotected",
    "can push to the default branch directly",
    "nor the audit checks a ruleset's bypass actors",
  ]);

  // Negative control: the record lives only in the Rule of Two section.
  assert(
    !flat(withoutSection(doc, THEME3)).includes(
      "Default-branch protection for the agent's write token",
    ),
    "the default-branch record appears outside the Rule of Two section",
  );

  // R11: the risk text is the second cell of the single R11 table row.
  const threatModel = await readRepoDoc("docs/THREAT-MODEL.md");
  const residual = section(threatModel, "Residual risks");
  const rows = residual.split("\n").filter((line) =>
    line.startsWith("| **R11** |")
  );
  assertEquals(rows.length, 1, "expected exactly one R11 row");
  const row = rows[0] ?? "";
  const rowStart = residual.indexOf(row);
  const cells = splitSection(
    excerpt(residual, rowStart, rowStart + row.length),
    " | ",
  );
  assert(cells.length >= 3, "the R11 row does not have id, risk and status");
  const risk = cells[1];
  assert(risk !== undefined, "the R11 row has no risk cell");
  assertPins(risk, [
    "Default-branch writes",
    "the issue-role write token carries `contents: write`",
    "GitHub, not the worker, decides whether it can push to the default branch",
    "not verified live",
    DEFAULT_BRANCH_REVIEW_CONTROL_ID,
    "`infra/rulesets/main.json`",
    AGENT_DEFAULT_BRANCH_UNPROTECTED_MARKER,
    AGENT_DEFAULT_BRANCH_UNCHECKED_MARKER,
    "still launches the agent",
    "classic branch protection reads as unprotected",
    "can push to the default branch directly",
    "nor the audit checks a ruleset's bypass actors",
  ]);
});

Deno.test("the cited facts hold: the VibeCoder ruleset requires a pull request with no bypass actors, and no agent token ceiling grants administration (Issue #5879)", async () => {
  const rulesetUrl = new URL(
    "../../../infra/rulesets/main.json",
    import.meta.url,
  );
  const ruleset = JSON.parse(await Deno.readTextFile(rulesetUrl));
  assert(
    Array.isArray(ruleset.rules) &&
      ruleset.rules.some((rule: { type?: string }) =>
        rule.type === "pull_request"
      ),
    "infra/rulesets/main.json has no pull_request rule",
  );
  assert(
    Array.isArray(ruleset.bypass_actors),
    "infra/rulesets/main.json bypass_actors is not an array",
  );
  assertEquals(ruleset.bypass_actors.length, 0);

  for (
    const [name, ceiling] of Object.entries({
      AGENT_ISSUE_ROLE_PERMISSIONS,
      AGENT_DISCUSSION_ROLE_PERMISSIONS,
      AGENT_READ_ROLE_PERMISSIONS,
    })
  ) {
    assert(
      !Object.hasOwn(ceiling, "administration"),
      `${name} grants administration`,
    );
  }
  assertEquals(AGENT_ISSUE_ROLE_PERMISSIONS.contents, "write");
});
