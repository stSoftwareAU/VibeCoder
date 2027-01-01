/**
 * The babysitter's finish files the agent's split-out requests, links them on
 * the PR and tells the review verifier (Issue #5896).
 */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  buildRepairPrompt,
  finishBabysitterRepair,
  type PendingPublication,
  type PendingPublicationStore,
} from "../commands/fleet_pr_babysitter.ts";
import { createExchangeDir } from "../lib/fleet_babysitter_exchange.ts";
import type { ReviewVerificationInput } from "../lib/babysitter_review_verifier.ts";
import type { FiledSplitOut } from "../lib/babysitter_split_out.ts";
import { buildBabysitterSplitOutCommentBody } from "../lib/babysitter_retry_state.ts";
import {
  APP_AUTHOR,
  issueComment,
  scanSplitOut,
} from "./support/split_out_scan.ts";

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
  /** Omit to run the production default, which files through `gh`. */
  fileSplitOuts?: () => Promise<FiledSplitOut[]>;
  /** Answers the `gh` calls the production filing makes. */
  filingGh?: (args: string[]) => Promise<string> | undefined;
  /** The pending record the finish writes. */
  publication?: PendingPublicationStore;
  /** The verifier could not judge. */
  outage?: boolean;
}) {
  const inputs: ReviewVerificationInput[] = [];
  const comments: string[][] = [];
  const exchange = await createExchangeDir("babysitter-split-out-5896-");
  // The production filer's label ensure reads and writes a label cache; the
  // tests pin it to a private directory, never the host's shared one.
  const labelCache = await Deno.makeTempDir({
    prefix: "babysitter-label-cache-5896-",
  });
  const errors: string[] = [];
  const originalError = console.warn;
  console.warn = (...args: unknown[]) => {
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
        splitOutCacheDir: labelCache,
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
          const filing = options.filingGh?.(args);
          if (filing !== undefined) return filing;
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
        ...(options.publication ? { publication: options.publication } : {}),
        ...(options.fileSplitOuts
          ? { fileSplitOuts: () => options.fileSplitOuts!() }
          : {}),
        verifyReviews: (input) => {
          inputs.push(input);
          return Promise.resolve(
            input.reviews.map((r) => ({
              id: r.id,
              verified: !options.outage,
              reason: options.outage ? "verifier unavailable" : "ok",
              ...(options.outage ? { unavailable: true } : {}),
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
    console.warn = originalError;
    await Deno.remove(exchange, { recursive: true });
    await Deno.remove(labelCache, { recursive: true });
  }
  return { inputs, comments, errors };
}

Deno.test("a review repair files split-outs, comments the links and tells the verifier (Issue #5896)", async () => {
  const r = await run({
    reviews: oneReview,
    fileSplitOuts: () => Promise.resolve([{ title: "T", issue: 4321 }]),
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
    buildBabysitterSplitOutCommentBody("Split out to #4321: T"),
  ]);
});

Deno.test("the split-out comment the babysitter posts is skipped by the worker's feedback scan (Issue #6517)", async () => {
  const r = await run({
    reviews: oneReview,
    fileSplitOuts: () => Promise.resolve([{ title: "T", issue: 4321 }]),
  });
  const posted = r.comments[0]?.[6];
  assert(posted !== undefined, "expected the split-out comment");
  // The visible links the reviewer and verifier read are unchanged.
  assertStringIncludes(posted, "Split out to #4321: T");
  // The marker goes only on the posted comment, not the verifier's reply.
  assert(
    !(r.inputs[0]?.agentReply ?? "").includes("vibe-babysitter-split-out"),
  );
  const fromApp = await scanSplitOut([issueComment(APP_AUTHOR, 1, posted)]);
  assertEquals(fromApp.value, null);
  const fromPerson = await scanSplitOut([issueComment("alice", 2, posted)]);
  assertEquals(fromPerson.value?.commentId, "2");
});

Deno.test("a verifier outage keeps the filed split-outs in the pending record (Issue #5903)", async () => {
  let saved: PendingPublication | undefined;
  await run({
    reviews: oneReview,
    outage: true,
    fileSplitOuts: () => Promise.resolve([{ title: "T", issue: 4321 }]),
    publication: {
      load: () => Promise.resolve(saved),
      save: (_head, pending) => {
        saved = pending;
        return Promise.resolve();
      },
      clear: () => {
        saved = undefined;
        return Promise.resolve();
      },
    },
  });
  assertEquals(saved?.filedSplitOuts, {
    issues: [4321],
    links: "Split out to #4321: T",
  });
});

/** A `gh` fake answering the production filing: no owned match, then a create. */
function filingFake() {
  const calls: string[][] = [];
  const filingGh = (args: string[]): Promise<string> | undefined => {
    if (args[0] === "issue" && args[1] === "list") {
      calls.push(args);
      return Promise.resolve("[]");
    }
    if (args[0] === "issue" && args[1] === "create") {
      calls.push(args);
      return Promise.resolve(`https://github.com/${REPO}/issues/4999\n`);
    }
    if (args[0] === "label" && args[1] === "list") {
      return Promise.reject(new Error("no label cache in tests"));
    }
    if (args[0] === "api" && args.includes("POST")) {
      calls.push(args);
      return Promise.resolve("");
    }
    return undefined;
  };
  return { calls, filingGh };
}

Deno.test("a review repair with no injected filer files through gh, comments and tells the verifier (Issue #5896)", async () => {
  const { calls, filingGh } = filingFake();
  const r = await run({ reviews: oneReview, filingGh });
  const created = calls.filter((c) => c[1] === "create");
  assertEquals(created.length, 1);
  assertEquals(created[0]?.[created[0].indexOf("--title") + 1], "T");
  const labels = created[0]!.flatMap((arg, i) =>
    arg === "--label" ? [created[0]![i + 1]] : []
  );
  assertEquals(labels, ["idle-task"]);
  assertEquals(r.comments.length, 1);
  assertEquals(
    r.comments[0]?.[6],
    buildBabysitterSplitOutCommentBody("Split out to #4999: T"),
  );
  assertEquals(r.inputs[0]?.splitOutIssues, [4999]);
});

Deno.test("a repair with no reviews never files split-outs or comments (Issue #5896)", async () => {
  const { calls, filingGh } = filingFake();
  const r = await run({ reviews: [], filingGh });
  assertEquals(calls, []);
  assertEquals(r.comments, []);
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
