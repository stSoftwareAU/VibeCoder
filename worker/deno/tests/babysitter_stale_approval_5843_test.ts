/**
 * A behaviour-bearing CI or conflict repair dismisses the fleet reviewer's
 * stale approval so it re-reviews the repair (Issue #5843). These tests drive
 * the real `finishBabysitterRepair` against a real temp git clone, with fake
 * GitHub and command runners.
 */
import { assert, assertEquals } from "@std/assert";
import { finishBabysitterRepair } from "../commands/fleet_pr_babysitter.ts";
import { createExchangeDir } from "../lib/fleet_babysitter_exchange.ts";
import { REVIEW_MARKER } from "../lib/fleet_review_hold.ts";
import { runGitCommand } from "../lib/git_timeout.ts";

type Pr = Parameters<typeof finishBabysitterRepair>[1];
type Reviews = Parameters<typeof finishBabysitterRepair>[4];

const REPO = "stSoftwareAU/Example";
const BODY = "## Summary\n\nNo governing issue.\n";
const MARKER_BODY = `Looks good.\n\n_${REVIEW_MARKER}._`;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await runGitCommand(args, { cwd });
  if (!r.ok || r.value.code !== 0) throw new Error(`git ${args.join(" ")}`);
  return r.value.stdout.trim();
}

interface Clone {
  dir: string;
  oldHead: string;
  newHead: string;
}

/** A clone whose head commit is the repair; `repair` edits the working tree. */
async function makeClone(
  base: string,
  repair: string,
  file = "src/port.ts",
): Promise<Clone> {
  const dir = await Deno.makeTempDir({ prefix: "babysitter-5843-" });
  await git(dir, "init", "-q", "-b", "main");
  await git(dir, "config", "user.email", "t@example.com");
  await git(dir, "config", "user.name", "T");
  await git(dir, "config", "commit.gpgsign", "false");
  await Deno.mkdir(`${dir}/src`, { recursive: true });
  await Deno.writeTextFile(`${dir}/${file}`, base);
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "base");
  const oldHead = await git(dir, "rev-parse", "HEAD");
  await Deno.writeTextFile(`${dir}/${file}`, repair);
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "repair");
  const newHead = await git(dir, "rev-parse", "HEAD");
  return { dir, oldHead, newHead };
}

function makePr(
  clone: Clone,
  kind: "ci" | "conflict" | "review",
): Pr {
  return {
    state: "OPEN",
    number: 77,
    title: "A change",
    author: { login: "fleet" },
    headRefName: "feature-branch",
    headRefOid: clone.oldHead,
    baseRefName: "main",
    isCrossRepository: false,
    isDraft: false,
    mergeable: kind === "conflict" ? "CONFLICTING" : "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: kind === "review" ? "CHANGES_REQUESTED" : "APPROVED",
    statusCheckRollup: [{ conclusion: kind === "ci" ? "FAILURE" : "SUCCESS" }],
  } as Pr;
}

interface Approval {
  id: number;
  commit: string;
  body?: string;
  state?: string;
}

interface Run {
  puts: string[][];
  reviewReads: number;
  verifierCalls: number;
}

async function run(options: {
  clone: Clone;
  kind: "ci" | "conflict" | "review";
  approvals: Approval[];
  reviews?: Reviews;
  /** Resume the publication of an earlier repair that already pushed. */
  resume?: boolean;
}): Promise<Run> {
  const { clone } = options;
  const pr = makePr(clone, options.kind);
  if (options.resume) pr.headRefOid = clone.newHead;
  const record: Run = { puts: [], reviewReads: 0, verifierCalls: 0 };
  const requested = options.reviews ?? [];
  const exchange = await createExchangeDir("babysitter-5843-");
  try {
    await finishBabysitterRepair(
      REPO,
      pr,
      clone.dir,
      "babysitter[bot]",
      requested,
      {
        renewalFailed: () => false,
        runCommand: (command, args) => {
          if (command === "git" && args[0] === "status") {
            return Promise.resolve(options.resume ? "" : " M x");
          }
          if (command === "git" && args[0] === "rev-parse") {
            return Promise.resolve(clone.newHead);
          }
          if (command === "gh" && args[0] === "api") {
            return Promise.resolve("12345");
          }
          if (command === "git" && (args[0] === "diff" || args[0] === "push")) {
            return Promise.resolve("");
          }
          return Promise.reject(new Error(`unexpected: ${command} ${args}`));
        },
        readPr: () => Promise.resolve({ ...pr }),
        validateAndCommit: () => Promise.resolve(),
        gh: (args) => {
          if (args[0] === "pr" && args[1] === "view") {
            return Promise.resolve(JSON.stringify({
              headRefOid: clone.newHead,
              body: BODY,
              closingIssuesReferences: [],
            }));
          }
          if (args.includes("-X")) {
            record.puts.push(args);
            return Promise.resolve("{}");
          }
          if (args[1] === `repos/${REPO}/pulls/77`) {
            return Promise.resolve(`${clone.newHead}\n`);
          }
          if (args[1] === `repos/${REPO}/pulls/77/reviews`) {
            record.reviewReads++;
            const rows = options.approvals.map((a) => ({
              id: a.id,
              state: a.state ?? "APPROVED",
              commit_id: a.commit,
              body: a.body ?? MARKER_BODY,
            }));
            return Promise.resolve(
              JSON.stringify([requested.length > 0 ? requested : rows]),
            );
          }
          return Promise.reject(new Error(`unexpected gh ${args.join(" ")}`));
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
        verifyReviews: (input) => {
          record.verifierCalls++;
          return Promise.resolve(
            input.reviews.map((r) => ({
              id: r.id,
              verified: true,
              reason: "fixed",
            })),
          );
        },
      },
      {
        exchange,
        ...(options.resume ? { pushedByEarlierRepair: true } : {}),
      },
    );
  } finally {
    await Deno.remove(exchange, { recursive: true });
    await Deno.remove(clone.dir, { recursive: true });
  }
  return record;
}

const GOOD = "export function f() {\n  return check();\n}\n";
const SWALLOWED =
  "export function f() {\n  try {\n    return check();\n  } catch {\n    return 0;\n  }\n}\n";
const REFORMATTED = "export function f() {\n    return check();\n}\n\n";

Deno.test("a CI repair that swallows an exception dismisses the stale approval", async () => {
  const clone = await makeClone(GOOD, SWALLOWED);
  const result = await run({
    clone,
    kind: "ci",
    approvals: [{ id: 9, commit: clone.oldHead }],
  });
  assertEquals(result.puts.length, 1);
  assert(
    result.puts[0]!.includes(`repos/${REPO}/pulls/77/reviews/9/dismissals`),
  );
  assertEquals(result.verifierCalls, 0);
});

Deno.test("a whitespace-only CI repair keeps the approval and reads no reviews", async () => {
  const clone = await makeClone(GOOD, REFORMATTED);
  const result = await run({
    clone,
    kind: "ci",
    approvals: [{ id: 9, commit: clone.oldHead }],
  });
  assertEquals(result.puts.length, 0);
  assertEquals(result.reviewReads, 0);
});

Deno.test("a merge-conflict repair dismisses the stale approval", async () => {
  const clone = await makeClone(GOOD, REFORMATTED);
  const result = await run({
    clone,
    kind: "conflict",
    approvals: [{ id: 4, commit: clone.oldHead }],
  });
  assertEquals(result.puts.length, 1);
  assert(
    result.puts[0]!.includes(`repos/${REPO}/pulls/77/reviews/4/dismissals`),
  );
});

Deno.test("a CI repair keeps an approval already at the pushed head", async () => {
  const clone = await makeClone(GOOD, SWALLOWED);
  const result = await run({
    clone,
    kind: "ci",
    approvals: [{ id: 9, commit: clone.newHead }],
  });
  assertEquals(result.puts.length, 0);
});

Deno.test("a CI repair never touches a human approval", async () => {
  const clone = await makeClone(GOOD, SWALLOWED);
  const result = await run({
    clone,
    kind: "ci",
    approvals: [{ id: 9, commit: clone.oldHead, body: "ship it" }],
  });
  assertEquals(result.puts.length, 0);
});

Deno.test("a review-fix repair verifies once and dismisses no stale approval", async () => {
  const clone = await makeClone(GOOD, SWALLOWED);
  const result = await run({
    clone,
    kind: "review",
    approvals: [],
    reviews: [{
      id: 5,
      state: "CHANGES_REQUESTED",
      user: { login: "reviewer" },
      body: "fix it",
    }] as Reviews,
  });
  assertEquals(result.puts.length, 0);
  assertEquals(result.verifierCalls, 1);
});

Deno.test("a resumed publication fails closed and dismisses the stale approval", async () => {
  const clone = await makeClone(GOOD, REFORMATTED);
  const result = await run({
    clone,
    kind: "ci",
    resume: true,
    approvals: [{ id: 9, commit: clone.oldHead }],
  });
  assertEquals(result.puts.length, 1);
  assert(
    result.puts[0]!.includes(`repos/${REPO}/pulls/77/reviews/9/dismissals`),
  );
});
