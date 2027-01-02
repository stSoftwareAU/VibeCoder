/**
 * End-to-end gate fixture for mixed verification (Issue #5971).
 *
 * Chains the real exported functions over one mixed issue body, with no stubs
 * of the code under test: the intake classifies the criteria, a verification
 * issue is routed through the real dependency gate, and the PR summary is
 * checked by the real acceptance-closure gate.
 *
 * Uses Australian English throughout (behaviour, recognised, organisation, etc.).
 */

import { assertEquals, assertNotEquals } from "@std/assert";
import { validateAcceptanceClosure } from "../lib/acceptance_criteria_gate.ts";
import { extractDeploymentPrerequisites } from "../lib/deployment_prerequisites.ts";
import type { IssueFetcher, IssueState } from "../lib/issue_dependencies.ts";
import {
  isDependencyBlocked,
  type MilestoneScope,
} from "../lib/issue_finder_common.ts";
import {
  assessMixedVerification,
  classifyCriterion,
} from "../lib/mixed_verification_intake.ts";

const REPO = "stSoftwareAU/VibeCoder";
const PARENT = 5971;
const VERIFICATION = 5972;
const PARENT_MILESTONE = "Rust PWA";

const UNIT_TESTS = "Unit tests cover the parser";
const PWA_COLUMN = "PWA shows the new margin column";
const IBKR_EVIDENCE =
  "After deployment, the owner confirms on the real IBKR account that the margin figure matches";

const MIXED_BODY = [
  "Add the margin column to the PWA.",
  "",
  "## Acceptance Criteria",
  `- [ ] ${UNIT_TESTS}`,
  `- [ ] ${PWA_COLUMN}`,
  `- [ ] ${IBKR_EVIDENCE}`,
].join("\n");

/** The code PR's closure block: only the executable criteria, each `met`. */
const CODE_PR_SUMMARY = [
  "## Summary",
  "Adds the margin column.",
  "",
  "## Acceptance Criteria",
  `- **met** — ${UNIT_TESTS} — evidence: \`tests/parser_test.ts::parses margin\` — reviewer: met`,
  `- **met** — ${PWA_COLUMN} — evidence: \`tests/pwa_test.ts::margin column\` — reviewer: met`,
].join("\n");

/** One row of the fetcher's fixed dependency table. */
interface StateRow {
  state: "OPEN" | "CLOSED";
  milestone?: string | null;
}

/** Fetcher over a fixed `repo#number → state/milestone` table. */
function makeFetcher(
  body: string,
  states: Record<string, StateRow>,
): IssueFetcher {
  return {
    getIssueBody: () => Promise.resolve(body),
    getSubIssues: () => Promise.resolve([]),
    getIssueState: (repo: string, issueNumber: number) => {
      const key = `${repo}#${issueNumber}`;
      const row = states[key];
      if (!row) return Promise.reject(new Error(`no such issue: ${key}`));
      const value: IssueState = {
        number: issueNumber,
        state: row.state,
        title: key,
        ...(row.milestone === undefined ? {} : { milestone: row.milestone }),
      };
      return Promise.resolve(value);
    },
  };
}

/**
 * A milestone scope over a fixed open-milestone set, with fixed answers for
 * whether the dependency's code has landed and been deployed.
 */
function makeScope(
  candidateMilestone: string,
  openMilestones: string[],
  landed: boolean,
  deployed: boolean,
): MilestoneScope {
  return {
    candidateMilestone,
    isMilestoneOpen: (title: string) =>
      Promise.resolve(openMilestones.includes(title)),
    isDependencyLanded: () => Promise.resolve(landed),
    isDependencyDeployed: () => Promise.resolve(deployed),
  };
}

/** A hand-written verification issue that waits on the parent's deployment. */
const VERIFICATION_BODY = [
  `Requires deployment of #${PARENT}`,
  "",
  "## Acceptance Criteria",
  `- ${IBKR_EVIDENCE}`,
].join("\n");

// ---------------------------------------------------------------------------
// A. A verification-only issue waits for the parent's deployed revision
// ---------------------------------------------------------------------------

Deno.test("the intake classifies the fixture as mixed with one evidence criterion", () => {
  assertEquals(classifyCriterion(UNIT_TESTS), "executable");
  assertEquals(classifyCriterion(PWA_COLUMN), "executable");
  assertEquals(classifyCriterion(IBKR_EVIDENCE), "post_release_evidence");
  assertEquals(assessMixedVerification(MIXED_BODY), {
    mixed: true,
    executable: [UNIT_TESTS, PWA_COLUMN],
    evidence: [IBKR_EVIDENCE],
  });
});

Deno.test("a verification issue is held until the parent's revision is deployed, not merely closed", async () => {
  assertEquals(extractDeploymentPrerequisites(VERIFICATION_BODY), [PARENT]);
  const cases: Array<{
    name: string;
    state: "OPEN" | "CLOSED";
    landed: boolean;
    deployed: boolean;
    blocked: boolean;
  }> = [
    {
      name: "parent open",
      state: "OPEN",
      landed: false,
      deployed: false,
      blocked: true,
    },
    {
      name: "parent closed and landed, not deployed",
      state: "CLOSED",
      landed: true,
      deployed: false,
      blocked: true,
    },
    {
      name: "parent closed, landed and deployed",
      state: "CLOSED",
      landed: true,
      deployed: true,
      blocked: false,
    },
  ];
  for (const c of cases) {
    const fetcher = makeFetcher(VERIFICATION_BODY, {
      [`${REPO}#${PARENT}`]: { state: c.state, milestone: PARENT_MILESTONE },
    });
    // The verification issue runs outside the parent's milestone (no milestone).
    const scope = makeScope("", [PARENT_MILESTONE], c.landed, c.deployed);
    assertEquals(
      await isDependencyBlocked(REPO, VERIFICATION, fetcher, undefined, scope),
      c.blocked,
      c.name,
    );
  }
});

// ---------------------------------------------------------------------------
// B. The mixed issue's gate
// ---------------------------------------------------------------------------

Deno.test("the PR gate still names an outstanding verification criterion that the summary omits", () => {
  const result = validateAcceptanceClosure({
    issueBody: MIXED_BODY,
    prSummaryContent: CODE_PR_SUMMARY,
  });
  assertEquals(result.valid, false);
  assertEquals(result.criteria, [UNIT_TESTS, PWA_COLUMN, IBKR_EVIDENCE]);
  assertNotEquals(result.problems, []);
});
