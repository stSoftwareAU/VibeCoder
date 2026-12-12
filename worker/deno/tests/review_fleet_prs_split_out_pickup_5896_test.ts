/**
 * End-to-end pickup of a reviewer-filed split-out issue (Issue #5896): the
 * issue `fileUnrelatedIssues` files is claimed by `collectIdleTaskCandidates`
 * at the idle-task tier without a human adding a label, because the reviewer
 * App is a trusted `idle-task` adder via `authorisedCommenters`.
 */
import { assertEquals } from "@std/assert";
import type {
  FableReview,
  UnrelatedIssue,
} from "../../../.claude/skills/review-fleet-prs/scripts/review_log.ts";
import { fileUnrelatedIssues } from "../../../.claude/skills/review-fleet-prs/scripts/post.ts";
import {
  collectFiled,
  filingGh,
  recordedReply,
  REVIEWER,
} from "./support/split_out_pickup.ts";

const PR = {
  repo: "owner/repo",
  number: 7,
  url: "https://github.com/owner/repo/pull/7",
};

const unrelated: UnrelatedIssue = {
  title: "Split-out finding in the guard",
  file: "lib/guard.ts",
  line: 12,
  body: "The guard drops an error.",
};

const review: FableReview = {
  summary: "ok",
  findings: [],
  testChanges: "none",
  testChangeNotes: [],
  unrelatedIssues: [unrelated],
  checklist: [],
};

async function fileReview(
  gh: (args: string[]) => Promise<string>,
  filedReview: FableReview = review,
) {
  const cacheDir = await Deno.makeTempDir();
  const original = console.error;
  console.error = () => {};
  try {
    return await fileUnrelatedIssues(PR, filedReview, gh, cacheDir);
  } finally {
    console.error = original;
    await Deno.remove(cacheDir, { recursive: true });
  }
}

Deno.test("a reviewer-filed split-out issue is claimed at the idle-task tier", async () => {
  const { gh, filed } = filingGh();
  const result = await fileReview(gh);
  assertEquals(filed.length, 1);
  assertEquals(result[0]!.number, filed[0]!.number);

  const candidates = await collectFiled(filed[0]!, REVIEWER);
  assertEquals(candidates.length, 1);
  const c = candidates[0]!;
  assertEquals(c.number, filed[0]!.number);
  assertEquals(c.source, "idle-task");
  assertEquals(c.labelIndex, 299);
});

Deno.test("the same filed issue labelled by an untrusted actor is not claimed", async () => {
  const { gh, filed } = filingGh();
  await fileReview(gh);
  assertEquals(filed[0]!.labels.includes("idle-task"), true);
  assertEquals(await collectFiled(filed[0]!, "stranger"), []);
});

Deno.test("when the label ensure fails the issue is filed unlabelled and not claimed", async () => {
  const { gh, filed } = filingGh({
    labelError: "gh label create: HTTP 403: Resource not accessible",
  });
  await fileReview(gh);
  assertEquals(filed.length, 1);
  assertEquals(filed[0]!.labels, []);
  assertEquals(await collectFiled(filed[0]!, REVIEWER), []);
});

Deno.test("the log4j eval case (K3) is approved, filed with idle-task and claimed", async () => {
  const k3 = await recordedReply("K3", "candidate");
  assertEquals(k3.decision, "approve");
  assertEquals(k3.findings, []);
  assertEquals(k3.unrelatedIssues!.length, 1);
  // The recorded reply is condensed: the title stands in for the body.
  const log4j = k3.unrelatedIssues![0]!;
  const { gh, filed } = filingGh();
  await fileReview(gh, {
    ...review,
    unrelatedIssues: [{ ...log4j, body: log4j.title }],
  });
  assertEquals(filed.length, 1);
  assertEquals(filed[0]!.title.includes("log4j-core 2.14.1"), true);
  assertEquals(filed[0]!.labels.includes("idle-task"), true);
  assertEquals(filed[0]!.labels.includes("work-on"), false);

  const candidates = await collectFiled(filed[0]!, REVIEWER);
  assertEquals(candidates.length, 1);
  assertEquals(candidates[0]!.number, filed[0]!.number);
  assertEquals(candidates[0]!.source, "idle-task");
});
