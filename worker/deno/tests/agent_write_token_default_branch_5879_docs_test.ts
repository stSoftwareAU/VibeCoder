/**
 * Issue #5879 — docs/AGENT-ACCOUNTABILITY.md (Rule of Two section) and the R11
 * row of docs/THREAT-MODEL.md promise that GitHub's `pull_request` rule, not
 * the worker, keeps the coding agent's per-run write token off the default
 * branch, and name the branches that rule leaves uncovered.
 *
 * Only prose holds that promise: the worker does not check the branch's rules
 * before launch. The pins below fail if the text is dropped or reworded; the
 * live checks fail if the facts it cites stop holding (VibeCoder's committed
 * ruleset loses its pull request rule or gains bypass actors, or an agent role
 * ceiling gains `administration` or loses `contents: write`).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  assertPins,
  flat,
  flatWholeFile,
  readRepoDoc,
  section,
  withoutSection,
} from "./support/markdown_docs.ts";
import {
  AGENT_DISCUSSION_ROLE_PERMISSIONS,
  AGENT_ISSUE_ROLE_PERMISSIONS,
  AGENT_READ_ROLE_PERMISSIONS,
} from "../lib/agent_run_credential.ts";

const THEME3 = "Theme 3 — Rule of Two (capability concentration)";

Deno.test("the Rule of Two section and R11 record that GitHub's pull_request rule, not the worker, keeps the agent's write token off the default branch, and name the branches it leaves uncovered (Issue #5879)", async () => {
  const doc = await readRepoDoc("docs/AGENT-ACCOUNTABILITY.md");
  const body = section(doc, THEME3);

  assertPins(body, [
    "Default-branch protection for the agent's write token",
    "GitHub, not the worker, keeps it off the default branch",
    "not verified live",
    "GHA-PERM-004",
    "`infra/rulesets/main.json`",
    "grants `administration`",
    "does not check the branch's rules before launch",
    "can push to the default branch directly",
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
  const rows = threatModel.split("\n").filter((line) =>
    line.startsWith("| **R11** |")
  );
  assertEquals(rows.length, 1, "expected exactly one R11 row");
  const cells = (rows[0] ?? "").split(" | ");
  assert(cells.length >= 3, "the R11 row does not have id, risk and status");
  const risk = flatWholeFile(cells[1] ?? "");
  for (
    const phrase of [
      "Default-branch writes",
      "GitHub, not the worker, decides whether it can push to the default branch",
      "not verified live",
      "GHA-PERM-004",
      "`infra/rulesets/main.json`",
      "does not check the branch's rules before launch",
      "can push to the default branch directly",
    ]
  ) {
    assertStringIncludes(risk, phrase, `R11 risk cell is missing "${phrase}"`);
  }
});

Deno.test("the facts the default-branch record cites hold: VibeCoder's committed ruleset requires a pull request with no bypass actors, and no agent token ceiling grants administration (Issue #5879)", async () => {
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
