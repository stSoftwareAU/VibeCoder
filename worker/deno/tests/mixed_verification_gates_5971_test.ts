/**
 * End-to-end gate fixture for mixed verification (Issue #5971).
 *
 * Chains the real exported functions over one mixed issue body, with no stubs
 * of the code under test: the intake classifies and splits the criteria, the
 * evidence successor is routed through the real dependency gate, and the code
 * parent's PR summary is checked by the real acceptance-closure gate. Each test
 * asserts literal expected values.
 *
 * - The evidence successor waits for the parent's *deployed* revision, not for
 *   the parent's closure.
 * - The code parent never depends on its own verification or deployment.
 * - Post-release verification cannot hold the code PR's merge; admitting the
 *   mixed issue unchanged would put it on that gate (the failure check).
 *
 * Uses Australian English throughout (behaviour, recognised, organisation, etc.).
 */

import { assert, assertEquals, assertNotEquals } from "@std/assert";
import {
  extractAcceptanceCriteria,
  validateAcceptanceClosure,
} from "../lib/acceptance_criteria_gate.ts";
import { extractDeploymentPrerequisites } from "../lib/deployment_prerequisites.ts";
import type { IssueFetcher, IssueState } from "../lib/issue_dependencies.ts";
import {
  isDependencyBlocked,
  type MilestoneScope,
} from "../lib/issue_finder_common.ts";
import {
  assessMixedVerification,
  buildEvidenceSuccessorDraft,
  classifyCriterion,
  splitCriteriaFromBody,
} from "../lib/mixed_verification_intake.ts";

const REPO = "stSoftwareAU/VibeCoder";
const PARENT = 5971;
const SUCCESSOR = 5972;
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

/** The intake's evidence criteria for {@link MIXED_BODY}. */
function evidenceOf(body: string): string[] {
  return assessMixedVerification(body).evidence;
}

/** The evidence successor drafted from {@link MIXED_BODY}. */
function successorDraft(): { title: string; body: string } {
  return buildEvidenceSuccessorDraft(
    PARENT,
    "Add the margin column",
    evidenceOf(MIXED_BODY),
  );
}

/** {@link MIXED_BODY} with its evidence criteria split out to the successor. */
function splitParentBody(): string {
  const split = splitCriteriaFromBody(
    MIXED_BODY,
    evidenceOf(MIXED_BODY),
    SUCCESSOR,
  );
  assert(split !== null, "the mixed body must split");
  return split;
}

// ---------------------------------------------------------------------------
// A. The evidence successor waits for the parent's deployed revision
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

Deno.test("the evidence successor declares a deployment prerequisite on the parent and keeps every evidence criterion", () => {
  const successor = successorDraft();
  assertEquals(extractDeploymentPrerequisites(successor.body), [PARENT]);
  assertEquals(extractAcceptanceCriteria(successor.body), [IBKR_EVIDENCE]);
});

Deno.test("the evidence successor is held until the parent's revision is deployed, not merely closed", async () => {
  const successor = successorDraft();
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
    const fetcher = makeFetcher(successor.body, {
      [`${REPO}#${PARENT}`]: { state: c.state, milestone: PARENT_MILESTONE },
    });
    // The successor runs outside the parent's milestone (no milestone).
    const scope = makeScope("", [PARENT_MILESTONE], c.landed, c.deployed);
    assertEquals(
      await isDependencyBlocked(REPO, SUCCESSOR, fetcher, undefined, scope),
      c.blocked,
      c.name,
    );
  }
});

// ---------------------------------------------------------------------------
// B. The code parent is not held by its own verification
// ---------------------------------------------------------------------------

Deno.test("the split code parent carries no deployment prerequisite and is no longer mixed", () => {
  const split = splitParentBody();
  assertEquals(extractDeploymentPrerequisites(split), []);
  assertEquals(assessMixedVerification(split), {
    mixed: false,
    executable: [UNIT_TESTS, PWA_COLUMN],
    evidence: [],
  });
});

// ---------------------------------------------------------------------------
// C. Verification cannot hold the code PR's merge
// ---------------------------------------------------------------------------

Deno.test("the code PR closes the split parent with only the executable criteria met", () => {
  const result = validateAcceptanceClosure({
    issueBody: splitParentBody(),
    prSummaryContent: CODE_PR_SUMMARY,
  });
  assertEquals(result.problems, []);
  assertEquals(result.valid, true);
  assertEquals(result.criteria, [UNIT_TESTS, PWA_COLUMN]);
  assert(!result.criteria.includes(IBKR_EVIDENCE));
});

Deno.test("failure check: a mixed issue admitted unsplit puts post-release verification on the code PR gate", () => {
  const result = validateAcceptanceClosure({
    issueBody: MIXED_BODY,
    prSummaryContent: CODE_PR_SUMMARY,
  });
  assertEquals(result.valid, false);
  assertEquals(result.criteria, [UNIT_TESTS, PWA_COLUMN, IBKR_EVIDENCE]);
  assertNotEquals(result.problems, []);
});
