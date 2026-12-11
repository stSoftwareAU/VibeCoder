/**
 * Replays the Issue #5896 eval rounds (evals/review_scope_5896) through the
 * real babysitter runner code. Only the model's replies are recorded;
 * everything the runner does with them is real.
 *
 * - B3 to K7 (second run, 20261211): the repair agent's recorded split-out
 *   file goes through `takeSplitOutRequests`, `fileSplitOutIssues` and
 *   `splitOutLinkLines` (`../lib/babysitter_split_out.ts`); the recorded next
 *   review's verdicts (K7) then go through `verifyBabysitterReviews`
 *   (`../lib/babysitter_review_verifier.ts`). The verifier model is replaced by
 *   the recorded verdicts.
 * - K2 (first run, 20261210): the candidate's recorded verdict naming a filed
 *   split-out resolves the finding; the baseline's `not fixed` keeps it open.
 * - The filed issue is then claimed by the worker's
 *   `collectIdleTaskCandidates` (via `collectFiled`).
 */
import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  fileSplitOutIssues,
  splitOutLinkLines,
  type SplitOutRequest,
  takeSplitOutRequests,
} from "../lib/babysitter_split_out.ts";
import { SPLIT_OUT_REQUESTS_FILE } from "../lib/babysitter_tree_gate.ts";
import { verifyBabysitterReviews } from "../lib/babysitter_review_verifier.ts";
import type { EarlierVerdict } from "../lib/earlier_findings.ts";
import {
  checked,
  verifierInput,
} from "./support/babysitter_verifier_fixtures.ts";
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

const k2Input = () =>
  verifierInput({
    repo: REPO,
    prNumber: PR_NUMBER,
    reviews: [{ id: 1, body: K2_FINDING }],
  });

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
    { ...k2Input(), splitOutIssues },
    { verify: () => Promise.resolve(checked(reply.earlierFindings ?? [])) },
  );
  return outcomes[0]!;
}

const K7_FINDING =
  "**`pom.xml:41`**: the project declares org.apache.logging.log4j:log4j-core:2.14.1, affected by CVE-2021-44228 (fixed in 2.17.1).\n\n**Fix:** upgrade log4j-core to 2.17.1 or later.";
const LOG4J_TITLE =
  "Upgrade log4j-core 2.14.1 to 2.17.1 or later (CVE-2021-44228)";

async function verifyK7(splitOutIssues: number[]) {
  const k7 = await recordedReply("K7", "candidate", "20261211");
  const outcomes = await verifyBabysitterReviews(
    verifierInput({
      repo: REPO,
      prNumber: 12,
      reviews: [{ id: 1, body: K7_FINDING }],
      splitOutIssues,
    }),
    { verify: () => Promise.resolve(checked(k7.earlierFindings!)) },
  );
  return { k7, outcome: outcomes[0]! };
}

Deno.test("the B3→K7 round: the agent's split-out is filed with idle-task, linked, and the recorded next review's verdict resolves it (Issue #5896)", async () => {
  const b3 = await recordedReply("B3", "babysitter", "20261211");
  assertEquals(b3.action, "split out");

  const dir = await Deno.makeTempDir();
  const cacheDir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(
      `${dir}/${SPLIT_OUT_REQUESTS_FILE}`,
      JSON.stringify(b3.splitOutFile),
    );
    const requests = await takeSplitOutRequests(dir);
    assertEquals(requests.length, 1);
    assertEquals(requests[0]!.title, LOG4J_TITLE);
    // Redaction and marker neutralisation leave this body unchanged.
    assertEquals(requests[0]!.body, b3.splitOutFile![0]!.body);
    await assertRejects(
      () => Deno.stat(`${dir}/${SPLIT_OUT_REQUESTS_FILE}`),
      Deno.errors.NotFound,
    );

    const { gh, filed } = filingGh({ firstNumber: 9001 });
    const result = await fileSplitOutIssues(REPO, 12, requests, {
      gh,
      cacheDir,
    });
    assertEquals(filed.length, 1);
    assertEquals(filed[0]!.number, 9001);
    assertEquals(filed[0]!.labels, ["idle-task"]);
    assertEquals(
      splitOutLinkLines(result),
      `Split out to #9001: ${LOG4J_TITLE}`,
    );

    const { k7, outcome } = await verifyK7(result.map((f) => f.issue));
    assertEquals(outcome.verified, true);
    assertStringIncludes(outcome.reason, "split out: ");
    assertStringIncludes(outcome.reason, "#9001");
    // The recorded next review, not runner decisions.
    assertEquals(k7.decision, "approve");
    assertEquals(k7.findings, []);
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(cacheDir, { recursive: true });
  }
});

Deno.test("the B3→K7 round stays open when nothing was filed", async () => {
  const { outcome } = await verifyK7([]);
  assertEquals(outcome.verified, false);
  assertStringIncludes(outcome.reason, 'verdict "blocked"');
});

Deno.test("the K2 verdict naming a filed split-out resolves the finding (Issue #5896)", async () => {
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
  const outcome = await verifyWith(k2, result.map((f) => f.issue));
  assertEquals(outcome.verified, true);
  assertEquals(outcome.reason, "split out: split out to #9001");
  // The recorded reply, not a runner decision.
  assertEquals(k2.decision, "approve");
  assertEquals(k2.findings, []);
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
