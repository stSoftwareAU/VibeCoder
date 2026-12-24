/**
 * The claim gate, `diagnose-repo` and the idle-detect audit give one answer
 * about an issue's own fleet PR (Issue #6014).
 *
 * The PR rows come from the same listing fetch the callers use, so a row that
 * lost its draft flag or head branch would fail here too.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assertEquals } from "@std/assert";
import { diagnoseRepoIssue } from "../lib/diagnose_repo.ts";
import { classifyIssues } from "../lib/idle_detect_diagnostics.ts";
import {
  fetchAllOpenPRs,
  getBlockingPRForIssue,
  type OpenPR,
} from "../lib/issue_query.ts";

const FLEET = ["fleet-bot"];
const CAP = 2;
const ISSUE = 20;

/** A default-branch fleet PR for `issue`, as `gh pr list` prints it. */
function pr(issue: number, isDraft: boolean) {
  return {
    number: 100 + issue,
    title: `Fix the thing (#${issue})`,
    baseRefName: "main",
    headRefName: `issue-${issue}`,
    author: { login: "fleet-bot" },
    isDraft,
  };
}

const CASES = [
  {
    name: "an own draft below the cap",
    prs: [pr(ISSUE, true), pr(31, false)],
    held: false,
  },
  {
    name: "an own draft at a full cap",
    prs: [pr(ISSUE, true), pr(31, false), pr(32, false)],
    held: false,
  },
  { name: "an own ready PR", prs: [pr(ISSUE, false)], held: true },
  {
    name: "a full cap and no own PR",
    prs: [pr(31, false), pr(32, false)],
    held: true,
  },
];

for (const { name, prs, held } of CASES) {
  Deno.test(`own-PR gate parity - ${name} (Issue #6014)`, async () => {
    const rows: OpenPR[] = await fetchAllOpenPRs(
      "org/repo",
      undefined,
      50,
      () => Promise.resolve(JSON.stringify(prs)),
    );

    assertEquals(
      getBlockingPRForIssue(rows, "", FLEET, CAP, ISSUE) !== null,
      held,
      "claim gate",
    );
    const diagnosed = diagnoseRepoIssue({
      issue: {
        number: ISSUE,
        title: "Fix the thing",
        labels: ["work-on"],
        assignees: [],
        milestone: "",
        createdAt: "2026-01-01T00:00:00Z",
        url: "https://github.com/org/repo/issues/20",
        author: "someone",
      },
      prs: rows,
      allIssues: [],
      labelConfig: {
        failedLabel: "failed",
        failedOnceLabel: "failed-once",
        needsHumanLabel: "needs-human",
        refineIssueLabel: "refine-issue",
        planningLabel: "planning",
        questionLabel: "question",
      },
      workerUser: "fleet-bot",
      pushCapableAuthors: FLEET,
      fleetPrSlots: CAP,
    });
    assertEquals(diagnosed.isBlocked, held, diagnosed.reasons.join("; "));
    const [verdict] = classifyIssues(
      [{ number: ISSUE, labels: ["work-on"], assignees: [], milestone: "" }],
      {
        workerUser: "fleet-bot",
        pushCapableAuthors: FLEET,
        openPRs: rows,
        fleetPrSlots: CAP,
      },
    );
    assertEquals(verdict?.claimable, !held, "idle-detect audit");
  });
}
