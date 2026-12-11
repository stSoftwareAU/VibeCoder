/**
 * Replays eval case K2 (evals/review_scope_5896) through the real babysitter
 * runner code: `fileSplitOutIssues` and `splitOutLinkLines` from
 * `../lib/babysitter_split_out.ts`, and `verifyBabysitterReviews` from
 * `../lib/babysitter_review_verifier.ts`, then the worker's
 * `collectIdleTaskCandidates` (via `collectFiled`). Only the model's replies
 * are recorded; everything the runner does with them is real (Issue #5896).
 */
import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  fileSplitOutIssues,
  splitOutLinkLines,
  type SplitOutRequest,
} from "../lib/babysitter_split_out.ts";
import {
  type ReviewVerificationInput,
  verifyBabysitterReviews,
} from "../lib/babysitter_review_verifier.ts";
import type { EarlierVerdict } from "../lib/earlier_findings.ts";
import type { PrePrVerifierResult } from "../lib/pre_pr_verifier.ts";
import { makeRecordingLogger } from "./support/fake_claim_hub.ts";
import {
  collectFiled,
  filingGh,
  FLEET_USER,
  recordedReply,
} from "./support/split_out_pickup.ts";

const REPO = "owner/repo";
const PR_NUMBER = 5888;
const K2_FINDING =
  "**`workflow_definitions.ts:1240`**: the comparison keys on the set of ancestors, not edges, so if root gains a direct edge to minimist while the ancestor set is unchanged, the new path passes.\n\n**Fix:** compare edge/path identity.";
const REQUEST: SplitOutRequest = {
  title:
    "Compare dependency exposure by edge/path identity, not the ancestor set",
  body:
    "The exposure comparison keys on the set of ancestors, so a new direct edge to an already-reachable package passes unnoticed.",
};

function checked(earlierFindings: EarlierVerdict[]): PrePrVerifierResult {
  return {
    status: "checked",
    review: {
      summary: "checked",
      findings: [],
      testChanges: "none",
      testChangeNotes: [],
      unrelatedIssues: [],
      checklist: [],
      closure: [],
      earlierFindings,
    },
  };
}

function baseInput(): ReviewVerificationInput {
  return {
    repo: REPO,
    prNumber: PR_NUMBER,
    // The verifier is faked, so no checkout is read.
    repoPath: "unused-checkout",
    title: "Fix the summary",
    body: "PR body as published",
    baseRef: "origin/main",
    reviews: [{ id: 1, body: K2_FINDING }],
    timeoutSeconds: 60,
    logger: makeRecordingLogger().logger,
  };
}

async function fileSplitOuts(
  requests: SplitOutRequest[],
  options: { firstNumber?: number } = {},
) {
  const { gh, filed } = filingGh(options);
  const cacheDir = await Deno.makeTempDir();
  try {
    const result = await fileSplitOutIssues(REPO, PR_NUMBER, requests, {
      gh,
      cacheDir,
    });
    return { result, filed };
  } finally {
    await Deno.remove(cacheDir, { recursive: true });
  }
}

async function verifyWith(
  reply: { earlierFindings?: EarlierVerdict[] },
  splitOutIssues: number[],
) {
  const outcomes = await verifyBabysitterReviews(
    { ...baseInput(), splitOutIssues },
    { verify: () => Promise.resolve(checked(reply.earlierFindings ?? [])) },
  );
  return outcomes[0]!;
}

Deno.test("the K2 round: a babysitter split-out is filed with idle-task, linked, and the next review does not raise it again (Issue #5896)", async () => {
  const { result, filed } = await fileSplitOuts([REQUEST], {
    firstNumber: 9001,
  });
  assertEquals(filed.length, 1);
  assertEquals(filed[0]!.number, 9001);
  assertEquals(filed[0]!.labels, ["idle-task"]);
  assertEquals(
    splitOutLinkLines(result),
    `Split out to #9001: ${REQUEST.title}`,
  );

  const k2 = await recordedReply("K2", "candidate");
  assertEquals(k2.decision, "approve");
  assertEquals(k2.findings, []);
  const outcome = await verifyWith(k2, result.map((f) => f.issue));
  assertEquals(outcome.verified, true);
  assertEquals(outcome.reason, "split out: split out to #9001");
});

Deno.test("the K2 round stays open when nothing was filed", async () => {
  const k2 = await recordedReply("K2", "candidate");
  const outcome = await verifyWith(k2, []);
  assertEquals(outcome.verified, false);
  assertStringIncludes(outcome.reason, 'verdict "blocked"');
});

Deno.test("the K2 round: the baseline brief's K2 reply keeps the finding open", async () => {
  const k2 = await recordedReply("K2", "baseline");
  assertEquals(k2.decision, "request changes");
  assertEquals(k2.findings.length, 1);
  const outcome = await verifyWith(k2, [9001]);
  assertEquals(outcome.verified, false);
  assertStringIncludes(outcome.reason, 'verdict "not fixed"');
});

Deno.test("a babysitter-filed split-out issue is claimed at the idle-task tier when the fleet login filed it", async () => {
  const { filed } = await fileSplitOuts([REQUEST]);
  const candidates = await collectFiled(filed[0]!, FLEET_USER);
  assertEquals(candidates.length, 1);
  const c = candidates[0]!;
  assertEquals(c.number, filed[0]!.number);
  assertEquals(c.source, "idle-task");
  assertEquals(c.labelIndex, 299);
});

Deno.test("a split-out filed by a sibling fleet login is claimed only when it is a fleet PR author", async () => {
  const { filed } = await fileSplitOuts([REQUEST]);
  const claimed = await collectFiled(filed[0]!, "sibling-worker", {
    fleetPrAuthors: ["sibling-worker"],
  });
  assertEquals(claimed.length, 1);
  assertEquals(claimed[0]!.source, "idle-task");
  assertEquals(await collectFiled(filed[0]!, "sibling-worker"), []);
});

Deno.test("three babysitter split-outs in one repository are all labelled idle-task", async () => {
  const requests = [1, 2, 3].map((n) => ({
    title: `Split-out ${n}`,
    body: `Body ${n}`,
  }));
  const { result, filed } = await fileSplitOuts(requests);
  assertEquals(filed.length, 3);
  for (const f of filed) assertEquals(f.labels, ["idle-task"]);
  assertEquals(new Set(result.map((f) => f.issue)).size, 3);
});
