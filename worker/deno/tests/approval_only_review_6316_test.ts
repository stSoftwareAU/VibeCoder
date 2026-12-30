/**
 * Issue #6316: a fleet change request whose every finding waits only on a
 * trusted person's approval of the linked issue is not repair work. The
 * reviewer marks it, neither repair lane starts a session on it, and the gate
 * reviews the same head again once the issue is approved.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  awaitingApprovalFromBody,
  awaitingApprovalMarker,
  REVIEW_MARKER,
} from "../lib/fleet_review_hold.ts";
import {
  changeRequestSkipReason,
  findPrCommentsToFix,
} from "../lib/pr_maintenance.ts";
import { basePr, harness } from "./support/babysitter_harness.ts";
import type { PrReview } from "../lib/pr_feedback_supersede.ts";
import {
  approvalOnlyIssues,
  chooseRepair,
  type Review,
} from "../commands/fleet_pr_babysitter.ts";
import {
  awaitingApprovalAtHead,
  type Review as GateReview,
  type SearchPr,
  skipReason,
} from "../../../.claude/skills/review-fleet-prs/scripts/gate.ts";
import { onlyAwaitingApproval } from "../../../.claude/skills/review-fleet-prs/scripts/post.ts";
import {
  type FableReview,
  reviewBody,
} from "../../../.claude/skills/review-fleet-prs/scripts/review_log.ts";

const ISSUE = { repo: "acme/app", number: 6281 };
const MARKER_LINE = `_${REVIEW_MARKER}._`;
/** The body the reviewer posts for an approval-only change request. */
const WAITING_BODY = [
  "**`tests/a_test.ts:3`**: the linked issue #6281 was filed by an account that is not a trusted author, and no trusted person has approved it",
  "",
  "Sent back.",
  "",
  awaitingApprovalMarker([ISSUE]),
  "",
  MARKER_LINE,
].join("\n");
const ORDINARY_BODY = [
  "**`lib/a.ts:9`**: the guard is inverted",
  "",
  MARKER_LINE,
].join("\n");

Deno.test("approval-only marker - round-trips, and needs the reviewer's own marker line", () => {
  assertEquals(awaitingApprovalFromBody(WAITING_BODY), [ISSUE]);
  assertEquals(
    awaitingApprovalFromBody(WAITING_BODY.replace(MARKER_LINE, "")),
    null,
  );
  assertEquals(awaitingApprovalFromBody(ORDINARY_BODY), null);
  // A marker that is not a whole line, or names no readable issue, is ignored.
  assertEquals(
    awaitingApprovalFromBody(
      `see ${awaitingApprovalMarker([ISSUE])}\n${MARKER_LINE}`,
    ),
    null,
  );
  assertEquals(
    awaitingApprovalFromBody(
      `<!-- vibe-awaiting-approval issues=acme/app#0 -->\n${MARKER_LINE}`,
    ),
    null,
  );
});

const AWAITING_FINDING = {
  file: "tests/a_test.ts",
  line: 3,
  problem:
    "the linked issue #6281 was filed by an account that is not a trusted author, and no trusted person has approved it",
  fix:
    "A trusted person must add work-on or top-priority to #6281. The link is correct: do not relink it or file another issue, and no push clears this",
};

Deno.test("reviewer - a change request with only approval findings carries the marker; a mixed one does not", () => {
  assertEquals(
    onlyAwaitingApproval([AWAITING_FINDING], [AWAITING_FINDING]),
    true,
  );
  const other = { file: "lib/a.ts", line: 9, problem: "inverted", fix: "fix" };
  assertEquals(
    onlyAwaitingApproval([AWAITING_FINDING, other], [AWAITING_FINDING]),
    false,
  );
  assertEquals(onlyAwaitingApproval([], [AWAITING_FINDING]), false);

  const review = {
    summary: "Sent back.",
    findings: [AWAITING_FINDING],
    testChanges: "meaningful",
    testChangeNotes: [],
    unrelatedIssues: [],
    checklist: [],
  } as unknown as FableReview;
  const body = reviewBody("changes_requested", review, [], [], {
    awaitingApproval: [ISSUE],
  });
  assertStringIncludes(body, awaitingApprovalMarker([ISSUE]));
  assertEquals(awaitingApprovalFromBody(body), [ISSUE]);
  assertEquals(
    reviewBody("changes_requested", review, []).includes(
      "vibe-awaiting-approval",
    ),
    false,
  );
});

function prReview(login: string, body: string): PrReview {
  return { login, id: 1, body, state: "CHANGES_REQUESTED" };
}

const SKIP_CTX = {
  githubUser: "fleet-host",
  isAuthorisedCommenter: (login: string) => login === "stsoftware-pr-reviewer",
  trustedReviewBots: [] as string[],
};

Deno.test("PR-feedback lane - an approval-only review starts no run; a mixed one and an unaccepted login are unchanged", () => {
  assertEquals(
    changeRequestSkipReason(
      prReview("stsoftware-pr-reviewer", WAITING_BODY),
      SKIP_CTX,
    ),
    "awaiting-approval",
  );
  assertEquals(
    changeRequestSkipReason(
      prReview("stsoftware-pr-reviewer", ORDINARY_BODY),
      SKIP_CTX,
    ),
    null,
  );
  // The marker changes nothing on a review from a login the worker does not
  // accept change requests from: it is still refused as unauthorised.
  assertEquals(
    changeRequestSkipReason(prReview("stranger", WAITING_BODY), SKIP_CTX),
    "unauthorised",
  );
});

function babysitterReview(id: number, body: string): Review {
  return {
    id,
    state: "CHANGES_REQUESTED",
    user: { login: "stsoftware-pr-reviewer[bot]" },
    body,
    commit_id: "head-1",
  };
}

Deno.test("babysitter - an approval-only review starts no session; a conflict still gets its repair; a mixed review is repaired", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "babysitter_6316_" });
  try {
    const pr = (mergeable: string) =>
      ({
        number: 7,
        headRefOid: "head-1",
        mergeable,
      }) as unknown as Parameters<typeof chooseRepair>[2];
    const why = "requested review changes";

    const waiting = await chooseRepair(
      stateDir,
      "acme/app",
      pr("MERGEABLE"),
      why,
      () => Promise.resolve([babysitterReview(1, WAITING_BODY)]),
    );
    assertEquals(waiting.awaitingApproval, ["acme/app#6281"]);

    const conflicting = await chooseRepair(
      stateDir,
      "acme/app",
      pr("CONFLICTING"),
      why,
      () => Promise.resolve([babysitterReview(1, WAITING_BODY)]),
    );
    assertEquals(conflicting.why, "merge conflict");
    assertEquals(conflicting.awaitingApproval, undefined);

    const mixed = await chooseRepair(
      stateDir,
      "acme/app",
      pr("MERGEABLE"),
      why,
      () =>
        Promise.resolve([
          babysitterReview(1, WAITING_BODY),
          babysitterReview(2, ORDINARY_BODY),
        ]),
    );
    assertEquals(mixed.why, why);
    assertEquals(mixed.awaitingApproval, undefined);
    assertEquals(approvalOnlyIssues([]), null);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

const REVIEWER = "nleck";
const APP = "stsoftware-pr-reviewer";

function gatePr(reviews: GateReview[]): SearchPr {
  return {
    number: 7,
    title: "PR 7",
    url: "https://github.com/acme/app/pull/7",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    autoMergeRequest: { enabledAt: "2026-12-28T00:00:00Z" },
    headRefOid: "head-7",
    baseRefName: "main",
    repository: {
      nameWithOwner: "acme/app",
      defaultBranchRef: { name: "main" },
      autoMergeAllowed: true,
      squashMergeAllowed: true,
      mergeCommitAllowed: true,
    },
    author: { login: "VibeCoderST" },
    commits: {
      nodes: [{
        commit: {
          statusCheckRollup: { state: "SUCCESS" },
          checkSuites: { nodes: [] },
        },
      }],
    },
    reviews: { nodes: reviews },
  } as unknown as SearchPr;
}

const gateReview = (body: string): GateReview => ({
  author: { login: APP },
  state: "CHANGES_REQUESTED",
  body,
  commit: { oid: "head-7" },
});

Deno.test("gate - an approval-only review is reviewed again at the same head once the issue is approved", async () => {
  const pr = gatePr([gateReview(WAITING_BODY)]);
  assertEquals(awaitingApprovalAtHead(pr.reviews.nodes, REVIEWER, "head-7"), [
    ISSUE,
  ]);
  const asked: unknown[] = [];
  const granted = (answer: boolean) => (issues: unknown) => {
    asked.push(issues);
    return Promise.resolve(answer);
  };
  // Still unapproved (or the approval came from an account that does not
  // count, which the approval check answers false for): the review stands.
  assertEquals(
    await skipReason(pr, REVIEWER, undefined, undefined, undefined, {
      approvalGranted: granted(false),
    }),
    "already-reviewed",
  );
  assertEquals(asked, [[ISSUE]]);
  // A trusted person approved it: reviewed again, with no new commit.
  assertEquals(
    await skipReason(pr, REVIEWER, undefined, undefined, undefined, {
      approvalGranted: granted(true),
    }),
    null,
  );
  // No approval check wired: unchanged.
  assertEquals(await skipReason(pr, REVIEWER), "already-reviewed");
  // An ordinary change request at the head is never re-asked.
  asked.length = 0;
  assertEquals(
    await skipReason(
      gatePr([gateReview(ORDINARY_BODY)]),
      REVIEWER,
      undefined,
      undefined,
      undefined,
      { approvalGranted: granted(true) },
    ),
    "already-reviewed",
  );
  assert(asked.length === 0);
});

// ----- through the repair lanes' real entry points --------------------------

/** One open PR whose only review is `reviews`, as the review scan reads it. */
function scanGh(reviews: unknown[]): (args: string[]) => Promise<string> {
  return (args: string[]): Promise<string> => {
    const key = args.join(" ");
    if (key.includes("pr list")) {
      return Promise.resolve(JSON.stringify([
        { number: 42, headRefName: "issue-42-fix", headRefOid: "shaB" },
      ]));
    }
    if (key.includes("pulls/42/reviews")) {
      return Promise.resolve(`${JSON.stringify(reviews)}\n`);
    }
    return Promise.resolve("[]");
  };
}

const SCAN_REVIEW = {
  login: "stsoftware-pr-reviewer[bot]",
  id: 700,
  state: "CHANGES_REQUESTED",
  submitted_at: "2026-09-01T00:00:00Z",
  commit_id: "shaB",
};

async function scan(body: string) {
  const infos: string[] = [];
  const noop = () => {};
  const result = await findPrCommentsToFix({
    githubUser: "testbot",
    repos: ["org/repo"],
    logger: {
      info: (msg: string) => infos.push(msg),
      warn: noop,
      error: noop,
      debug: noop,
      security: noop,
      skipReason: noop,
      timing: noop,
      scanSummary: noop,
      workerSummary: noop,
    },
    isRepoAllowed: () => true,
    isAuthorisedCommenter: () => false,
    trustedReviewBots: ["stsoftware-pr-reviewer[bot]"],
    ghCommandFn: scanGh([{ ...SCAN_REVIEW, body }]),
  });
  if (!result.ok) throw new Error("scan failed");
  return { value: result.value, infos };
}

Deno.test("review scan - an approval-only change request starts no run; a mixed one is returned (Issue #6316)", async () => {
  const waiting = await scan(WAITING_BODY);
  assertEquals(waiting.value, null);
  assert(
    waiting.infos.some((m) => m.includes("700") && m.includes("acme/app#6281")),
    waiting.infos.join(" | "),
  );
  // The same approval finding beside an ordinary one is still repair work.
  const mixed = await scan(
    [
      "**`lib/a.ts:9`**: the guard is inverted",
      "",
      "**`tests/a_test.ts:3`**: the linked issue #6281 was filed by an account that is not a trusted author, and no trusted person has approved it",
      "",
      MARKER_LINE,
    ].join("\n"),
  );
  assertEquals(mixed.value?.commentId, "700");
  assertEquals(mixed.value?.commentType, "pr_review");
});

async function withBabysitterState(
  action: (stateDir: string) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir();
  const { log, warn, error } = console;
  console.log = console.warn = console.error = () => {};
  try {
    await action(`${root}/state`);
  } finally {
    Object.assign(console, { log, warn, error });
    await Deno.remove(root, { recursive: true });
  }
}

const reviewedPr = () =>
  basePr({
    reviewDecision: "CHANGES_REQUESTED",
    statusCheckRollup: [{ conclusion: "SUCCESS", status: "COMPLETED" }],
  });

Deno.test("babysitter fix - an approval-only change request starts no session and writes no attempt (Issue #6316)", async () => {
  await withBabysitterState(async (stateDir) => {
    const h = harness(stateDir);
    h.state.pr = reviewedPr();
    h.state.reviewBody = WAITING_BODY;
    h.state.changes = true;
    h.state.agents.push({});
    await h.attempt();
    assertEquals(h.state.sessions, 0);
    assertEquals(h.state.pushed, 0);
    assertEquals(h.state.markers.length, 0);
    assertEquals(h.state.locks.length, 0);
    assertEquals(h.state.escalations, 0);
  });
  // The control: an ordinary change request on the same PR is repaired.
  await withBabysitterState(async (stateDir) => {
    const h = harness(stateDir);
    h.state.pr = reviewedPr();
    h.state.reviewBody = ORDINARY_BODY;
    h.state.changes = true;
    h.state.agents.push({});
    await h.attempt();
    assertEquals(h.state.sessions, 1);
  });
});
