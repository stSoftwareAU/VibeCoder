/**
 * The babysitter's finish files the agent's split-out requests, links them on
 * the PR and tells the review verifier (Issue #5896).
 */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  buildRepairPrompt,
  finishBabysitterRepair,
} from "../commands/fleet_pr_babysitter.ts";
import { createExchangeDir } from "../lib/fleet_babysitter_exchange.ts";
import type { ReviewVerificationInput } from "../lib/babysitter_review_verifier.ts";
import type { FiledSplitOut } from "../lib/babysitter_split_out.ts";

type Reviews = Parameters<typeof finishBabysitterRepair>[4];

const REPO = "stSoftwareAU/NEAT-AI-Discovery";
const OLD_HEAD = "1".repeat(40);
const PUSHED_HEAD = "2".repeat(40);
const BODY = "## Summary\n\nCloses stSoftwareAU/NEAT-AI-Discovery#2422.\n";

const pr = {
  state: "OPEN",
  number: 4611,
  title: "Write the PR summary",
  author: { login: "fleet" },
  headRefName: "review-fix-branch",
  headRefOid: OLD_HEAD,
  baseRefName: "main",
  isCrossRepository: false,
  isDraft: false,
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  reviewDecision: "CHANGES_REQUESTED",
  statusCheckRollup: [{ conclusion: "SUCCESS" }],
};

const oneReview: Reviews = [{
  id: 1,
  state: "CHANGES_REQUESTED",
  user: { login: "reviewer1" },
  body: "finding 1",
}];

async function run(options: {
  reviews: Reviews;
  fileSplitOuts: () => Promise<FiledSplitOut[]>;
}) {
  const inputs: ReviewVerificationInput[] = [];
  const comments: string[][] = [];
  let fileCalls = 0;
  const exchange = await createExchangeDir("babysitter-split-out-5896-");
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    await finishBabysitterRepair(
      REPO,
      pr,
      "/unused-repo",
      "babysitter[bot]",
      options.reviews,
      {
        renewalFailed: () => false,
        runCommand: (command: string, args: string[]) => {
          if (command === "git" && args[0] === "status") {
            return Promise.resolve(" M file");
          }
          if (command === "git" && args[0] === "diff") {
            return Promise.resolve("");
          }
          if (command === "gh" && args[0] === "api") {
            return Promise.resolve("12345");
          }
          if (command === "git" && args[0] === "push") {
            return Promise.resolve("");
          }
          if (command === "git" && args[0] === "rev-parse") {
            return Promise.resolve(PUSHED_HEAD);
          }
          return Promise.reject(new Error(`unexpected: ${command} ${args}`));
        },
        readPr: () => Promise.resolve({ ...pr }),
        validateAndCommit: () => Promise.resolve(),
        gh: (args: string[]) => {
          if (args.some((arg) => arg.endsWith("/reviews"))) {
            return Promise.resolve(JSON.stringify([
              options.reviews.map((r) => ({
                commit_id: OLD_HEAD,
                body: "",
                ...r,
              })),
            ]));
          }
          if (args[0] === "pr" && args[1] === "view") {
            return Promise.resolve(JSON.stringify({
              headRefOid: PUSHED_HEAD,
              body: BODY,
              closingIssuesReferences: [],
            }));
          }
          if (args[0] === "api") return Promise.resolve(`${PUSHED_HEAD}\n`);
          if (args[0] === "pr" && args[1] === "comment") {
            comments.push(args);
            return Promise.resolve("");
          }
          return Promise.reject(new Error(`unexpected gh: ${args.join(" ")}`));
        },
        syncBodyFn: () =>
          Promise.resolve({
            ok: true as const,
            value: {
              status: "skipped" as const,
              reason: "body already current",
            },
          }),
        headWaitDelayMs: 0,
        dismiss: () => Promise.resolve(),
        fileSplitOuts: () => {
          fileCalls++;
          return options.fileSplitOuts();
        },
        verifyReviews: (input) => {
          inputs.push(input);
          return Promise.resolve(
            input.reviews.map((r) => ({
              id: r.id,
              verified: true,
              reason: "ok",
            })),
          );
        },
      },
      {
        exchange,
        agentReply: "Done.",
        splitOuts: [{ title: "T", body: "B" }],
      },
    );
  } finally {
    console.error = originalError;
    await Deno.remove(exchange, { recursive: true });
  }
  return { inputs, comments, errors, fileCalls: () => fileCalls };
}

Deno.test("a review repair files split-outs, comments the links and tells the verifier (Issue #5896)", async () => {
  const r = await run({
    reviews: oneReview,
    fileSplitOuts: () =>
      Promise.resolve([{ title: "T", issue: 4321, reused: false }]),
  });
  assertEquals(r.inputs.length, 1);
  assertEquals(r.inputs[0]?.splitOutIssues, [4321]);
  assertStringIncludes(r.inputs[0]?.agentReply ?? "", "Split out to #4321: T");
  assertEquals(r.comments.length, 1);
  assertEquals(r.comments[0], [
    "pr",
    "comment",
    "4611",
    "--repo",
    REPO,
    "--body",
    "Split out to #4321: T",
  ]);
});

Deno.test("a repair with no reviews never files split-outs (Issue #5896)", async () => {
  const r = await run({
    reviews: [],
    fileSplitOuts: () => Promise.resolve([]),
  });
  assertEquals(r.fileCalls(), 0);
  assertEquals(r.inputs.length, 0);
});

Deno.test("a filing failure leaves findings open without failing the finish (Issue #5896)", async () => {
  const r = await run({
    reviews: oneReview,
    fileSplitOuts: () => Promise.reject(new Error("gh is down")),
  });
  assertEquals(r.inputs.length, 1);
  assertEquals(r.inputs[0]?.splitOutIssues ?? [], []);
  assertEquals(r.comments.length, 0);
  assert(r.errors.some((line) => line.includes("gh is down")));
});

Deno.test("only the review repair prompt offers the split-out file (Issue #5896)", () => {
  assertStringIncludes(
    buildRepairPrompt("requested review changes", 1, "o/r", null, ""),
    ".babysitter-split-out.json",
  );
  assert(
    !buildRepairPrompt("failed CI", 1, "o/r", null, "").includes(
      ".babysitter-split-out.json",
    ),
  );
});
