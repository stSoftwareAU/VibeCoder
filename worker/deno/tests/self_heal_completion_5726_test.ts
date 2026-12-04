/**
 * Tests for Issue #5726 restart and second-host idempotence of the self-heal
 * planning hand-off, and final completion retaining every original criterion.
 *
 * Australian English throughout (behaviour, organisation).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  buildSelfHealPlanningReason,
  decideSelfHealFromThread,
  decideSelfHealRecovery,
} from "../lib/self_heal_recovery.ts";
import { handOffOversizedIssueToPlanning } from "../lib/context_budget_guard.ts";
import { buildPlanningHandoffMarker } from "../lib/planning_handoff.ts";
import {
  describeAttemptOutcome,
  formatAttemptBlock,
  type ReleaseAttempt,
} from "../lib/heartbeat_storage.ts";
import type { RunOutcome } from "../lib/run_outcome.ts";
import { createLogger } from "../lib/logger.ts";
import { type ClosedPR, mergedPrNamesIssue } from "../lib/issue_query.ts";
import { validateAcceptanceClosure } from "../lib/acceptance_criteria_gate.ts";
import type { GitHubClient } from "../types.ts";

const FP1 = "0123456789ab";

const TIMEOUT_OUTCOME: RunOutcome = {
  kind: "no_pr",
  category: "timeout",
  phase: "execute",
  elapsedSeconds: 3500,
  message: "Claude timed out",
  workFingerprint: FP1,
};

/** A timeout whose work fingerprint is unchanged from the previous attempt. */
const unchangedTimeout = (): ReleaseAttempt => ({
  epoch: 0,
  host: "h",
  text: describeAttemptOutcome(TIMEOUT_OUTCOME),
});

const tallyBody = (attempts: ReleaseAttempt[]) =>
  `released\n${formatAttemptBlock({ total: attempts.length, attempts })}`;

Deno.test("a second host after a self-heal hand-off narrows instead of handing off again (Issue #5726)", async () => {
  const labels: string[] = ["work-on"];
  // The fleet's tally of two unchanged timeouts is already on the thread.
  const comments: string[] = [
    tallyBody([unchangedTimeout(), unchangedTimeout()]),
  ];
  const client = {
    getIssueComments: () => Promise.resolve(comments.map((body) => ({ body }))),
    addLabel: (_repo: string, _n: number, label: string) => {
      labels.push(label);
      return Promise.resolve();
    },
    postComment: (_repo: string, _n: number, body: string) => {
      comments.push(body);
      return Promise.resolve(undefined);
    },
    unassignIssue: () => Promise.resolve(),
  } as unknown as GitHubClient;

  const decision = decideSelfHealRecovery({
    attempts: [unchangedTimeout(), unchangedTimeout()],
    analysisOnly: false,
    longJobLabels: [],
    planningHandoffAvailable: true,
    oversizedByClarity: false,
    branchCriteria: null,
  });
  const reason = buildSelfHealPlanningReason(decision, "issue-7-x", 0);
  const handOff = () =>
    handOffOversizedIssueToPlanning({
      ghClient: client,
      repo: "org/repo",
      issueNumber: 7,
      githubUser: "bot",
      issueLabels: ["work-on"],
      reason,
      logger: createLogger({ host: "" }),
    });

  const first = await handOff();
  const second = await handOff();
  assertEquals(first.applied, true);
  assertEquals(second.applied, false);
  assertEquals(labels.filter((l) => l === "planning").length, 1);
  const handoffComments = comments.filter((c) =>
    c.includes(buildPlanningHandoffMarker())
  );
  assertEquals(handoffComments.length, 1);
  assertStringIncludes(handoffComments[0]!, "`issue-7-x`");

  // The thread as the next host reads it, with and without the hand-off.
  const thread = (withHandoff: boolean) =>
    comments
      .filter((body) =>
        withHandoff || !body.includes(buildPlanningHandoffMarker())
      )
      .map((body) => ({ body, author: { login: "bot" } }));
  const decide = (withHandoff: boolean) =>
    decideSelfHealFromThread({
      labels: ["work-on"],
      comments: thread(withHandoff),
      fleetAuthors: ["bot"],
      analysisOnly: false,
      issueTitle: "T",
      issueBody: "plain body",
      branchCriteria: null,
    }).action;

  assertEquals(decide(true), "narrow-scope");
  // Control: without the hand-off comment the same tally still decomposes.
  assertEquals(decide(false), "decompose");
});

Deno.test("a narrowed slice's merged PR leaves the parent open; the final PR closes it (Issue #5726)", () => {
  const slice: ClosedPR = {
    number: 901,
    title: "Add the parser (Issue #7)",
    closedAt: "2026-12-01T10:00:00Z",
    merged: true,
    partOfRefs: [7],
    missingCriteria: ["the CLI flag is documented"],
  };
  assertEquals(mergedPrNamesIssue(slice, 7), false);

  const final: ClosedPR = {
    number: 905,
    title: "Finish the CLI flag (Issue #7)",
    closedAt: "2026-12-03T10:00:00Z",
    merged: true,
    closingRefs: [7],
    missingCriteria: [],
  };
  assertEquals(mergedPrNamesIssue(final, 7), true);
});

Deno.test("final completion must assess every original criterion (Issue #5726)", () => {
  const issueBody = [
    "## Problem",
    "",
    "The parser drops trailing input.",
    "",
    "## Acceptance criteria",
    "",
    "- [ ] The parser keeps trailing input.",
    "- [ ] The CLI flag is documented.",
    "- [ ] The migration is reversible.",
  ].join("\n");
  const summary = (closure: string[]) =>
    [
      "## Summary",
      "",
      "Closes #7.",
      "",
      "## Acceptance Criteria",
      "",
      ...closure,
    ].join("\n");

  // The slice assessed only its own criterion: the rest are dropped.
  const sliceOnly = validateAcceptanceClosure({
    issueBody,
    prSummaryContent: summary([
      "- **met** — parser keeps trailing input — evidence: `worker/deno/tests/parser_test.ts`",
    ]),
  });
  assertEquals(sliceOnly.criteria.length, 3);
  assertEquals(sliceOnly.valid, false);
  assertStringIncludes(sliceOnly.problems.join("\n"), "only 1 of 3");

  // Every original criterion assessed: met, partial and missing all validate.
  const complete = validateAcceptanceClosure({
    issueBody,
    prSummaryContent: summary([
      "- **met** — parser keeps trailing input — evidence: `worker/deno/tests/parser_test.ts`",
      "- **partial** — CLI flag documented — evidence: `docs/CLI.md` — reason: the flag help text is still outstanding",
      "- **missing** — migration reversible — reason: deferred until the schema is agreed",
    ]),
  });
  assertEquals(complete.valid, true);
  assertEquals(complete.problems, []);
});
