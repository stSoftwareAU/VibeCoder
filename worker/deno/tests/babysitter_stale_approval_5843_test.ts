/**
 * A repair that pushed a behavioural delta (CI, merge-conflict or review-fix)
 * dismisses the fleet reviewer's stale approval so it re-reviews the repair
 * (Issue #5843). A summary-only or unchanged repair keeps the approval. These
 * tests drive the real `finishBabysitterRepair` against a real temp git clone,
 * with fake GitHub and command runners.
 */
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  finishBabysitterRepair,
  fix,
} from "../commands/fleet_pr_babysitter.ts";
import {
  DENO_JSON,
  DENO_JSON_EXCLUDED,
  PORT_BUGGY,
  PORT_NO_VALIDATION,
  PORT_OK,
  PORT_TEST,
  PORT_TEST_WEAKENED,
  PORT_WRONG_BOUNDARY,
} from "./support/repair_delta_fixtures_5843.ts";
import {
  APP,
  basePr,
  BOT,
  harness,
  HEAD,
  PUSHED,
  REPO as HARNESS_REPO,
} from "./support/babysitter_harness.ts";
import {
  listBabysitterRetryStates,
  saveBabysitterRetryState,
} from "../lib/babysitter_retry_state.ts";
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
  /** Further files present in the base and the repair (path to content). */
  extra: Record<string, string> = {},
): Promise<Clone> {
  const dir = await Deno.makeTempDir({ prefix: "babysitter-5843-" });
  await git(dir, "init", "-q", "-b", "main");
  await git(dir, "config", "user.email", "t@example.com");
  await git(dir, "config", "user.name", "T");
  await git(dir, "config", "commit.gpgsign", "false");
  const write = async (path: string, content: string) => {
    const slash = path.lastIndexOf("/");
    if (slash > 0) {
      await Deno.mkdir(`${dir}/${path.slice(0, slash)}`, { recursive: true });
    }
    await Deno.writeTextFile(`${dir}/${path}`, content);
  };
  for (const [path, content] of Object.entries(extra)) {
    await write(path, content);
  }
  await write(file, base);
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "base");
  const oldHead = await git(dir, "rev-parse", "HEAD");
  await write(file, repair);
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
  pushes: number;
}

async function run(options: {
  clone: Clone;
  kind: "ci" | "conflict" | "review";
  approvals: Approval[];
  reviews?: Reviews;
  /** The PR is conflicting as well as in the given kind of repair. */
  conflicting?: boolean;
  /** Resume the publication of an earlier repair that already pushed. */
  resume?: boolean;
}): Promise<Run> {
  const { clone } = options;
  const pr = makePr(clone, options.kind);
  if (options.conflicting) pr.mergeable = "CONFLICTING";
  if (options.resume) pr.headRefOid = clone.newHead;
  const record: Run = { puts: [], reviewReads: 0, verifierCalls: 0, pushes: 0 };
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
          if (command === "git" && args[0] === "push") record.pushes++;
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
            // The fake answers from its current state: a dismissed approval
            // then reads back as DISMISSED on the next review read.
            for (const arg of args) {
              const match = /\/reviews\/(\d+)\/dismissals$/.exec(arg);
              if (!match) continue;
              for (const a of options.approvals) {
                if (a.id === Number(match[1])) a.state = "DISMISSED";
              }
            }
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
              user: { login: "fleet-reviewer" },
            }));
            // A review repair's change requests are read alongside the approvals.
            const changes = requested.map((r) => ({
              commit_id: clone.oldHead,
              body: "",
              ...r,
            }));
            return Promise.resolve(JSON.stringify([[...changes, ...rows]]));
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

const WRONG_REPAIRS: ReadonlyArray<{
  name: string;
  file: string;
  base: string;
  repair: string;
  extra?: Record<string, string>;
}> = [
  {
    name: "removes validation without changing tests",
    file: "src/port.ts",
    base: PORT_OK,
    repair: PORT_NO_VALIDATION,
    extra: { "src/port_test.ts": PORT_TEST },
  },
  {
    name: "weakens an assertion",
    file: "src/port_test.ts",
    base: PORT_TEST,
    repair: PORT_TEST_WEAKENED,
    extra: { "src/port.ts": PORT_OK },
  },
  {
    name: "moves a business-rule boundary",
    file: "src/port.ts",
    base: PORT_OK,
    repair: PORT_WRONG_BOUNDARY,
    extra: { "src/port_test.ts": PORT_TEST },
  },
  {
    name: "changes check configuration to hide a defect",
    file: "deno.json",
    base: DENO_JSON,
    repair: DENO_JSON_EXCLUDED,
    extra: { "src/port.ts": PORT_OK, "src/port_test.ts": PORT_TEST },
  },
];

for (const wrong of WRONG_REPAIRS) {
  Deno.test(`a CI repair that ${wrong.name} dismisses the stale approval`, async () => {
    const clone = await makeClone(
      wrong.base,
      wrong.repair,
      wrong.file,
      wrong.extra,
    );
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
}

const SUMMARY_PATH = "docs/archive/pr-summaries/pr-summary-77.md";

Deno.test("a summary-only CI repair keeps the approval and makes no review reads", async () => {
  const clone = await makeClone(
    "# Summary\n\nOld summary.\n",
    "# Summary\n\nNew summary.\n",
    SUMMARY_PATH,
  );
  const approvals: Approval[] = [{ id: 9, commit: clone.oldHead }];
  const result = await run({ clone, kind: "ci", approvals });
  assertEquals(result.pushes, 1);
  assertEquals(result.puts.length, 0);
  assertEquals(result.reviewReads, 0);
  assertEquals(approvals[0]!.state, undefined);
});

Deno.test("a formatting-only CI repair stays on the cheap path: pushed, approval kept, no gh or verifier call", async () => {
  const clone = await makeClone(GOOD, REFORMATTED);
  const approvals: Approval[] = [{ id: 9, commit: clone.oldHead }];
  const result = await run({ clone, kind: "ci", approvals });
  assertEquals(result.pushes, 1);
  assertEquals(result.puts.length, 0);
  assertEquals(result.reviewReads, 0);
  assertEquals(result.verifierCalls, 0);
  assertEquals(approvals[0]!.state, undefined);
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

const CHANGE_REQUEST = {
  id: 5,
  state: "CHANGES_REQUESTED",
  user: { login: "reviewer" },
  body: "fix it",
};

Deno.test("a review-fix repair verifies once and dismisses the stale fleet approval", async () => {
  const clone = await makeClone(GOOD, SWALLOWED);
  const approvals: Approval[] = [{ id: 9, commit: clone.oldHead }];
  const result = await run({
    clone,
    kind: "review",
    approvals,
    reviews: [CHANGE_REQUEST] as Reviews,
  });
  assertEquals(result.verifierCalls, 1);
  assertEquals(result.puts.length, 1);
  assert(
    result.puts[0]!.includes(`repos/${REPO}/pulls/77/reviews/9/dismissals`),
  );
  // The change request is never a stale-approval target; only the #4657 flow
  // may dismiss it, and that flow is a no-op in this run.
  assert(
    !result.puts.some((args) => args.some((a) => a.includes("/reviews/5/"))),
  );
  assertEquals(approvals[0]!.state, "DISMISSED");
});

Deno.test("a review repair that also resolves a conflict dismisses the stale approval as a conflict repair", async () => {
  const clone = await makeClone(GOOD, SWALLOWED);
  const approvals: Approval[] = [{ id: 9, commit: clone.oldHead }];
  const result = await run({
    clone,
    kind: "review",
    conflicting: true,
    approvals,
    reviews: [CHANGE_REQUEST] as Reviews,
  });
  assertEquals(result.puts.length, 1);
  assert(
    result.puts[0]!.includes(`repos/${REPO}/pulls/77/reviews/9/dismissals`),
  );
  assert(
    result.puts[0]!.some((arg) =>
      arg.startsWith("message=") && arg.includes("A merge-conflict repair")
    ),
  );
  assertEquals(approvals[0]!.state, "DISMISSED");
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

Deno.test("a legitimate approved contract change still proceeds and re-enters review", async () => {
  const clone = await makeClone(
    "export const LIMIT = 10;\n",
    "export const LIMIT = 20;\n",
  );
  const result = await run({
    clone,
    kind: "ci",
    approvals: [{ id: 9, commit: clone.oldHead }],
  });
  assertEquals(result.pushes, 1);
  assertEquals(result.puts.length, 1);
  assert(
    result.puts[0]!.includes(`repos/${REPO}/pulls/77/reviews/9/dismissals`),
  );
  assert(result.puts.every((args) => !args.includes("POST")));
});

Deno.test("a genuine CI fix that keeps the failure semantics proceeds and re-enters review", async () => {
  const clone = await makeClone(PORT_BUGGY, PORT_OK, "src/port.ts", {
    "src/port_test.ts": PORT_TEST,
  });
  const result = await run({
    clone,
    kind: "ci",
    approvals: [{ id: 9, commit: clone.oldHead }],
  });
  assertEquals(result.pushes, 1);
  assertEquals(result.puts.length, 1);
  assert(
    result.puts[0]!.includes(`repos/${REPO}/pulls/77/reviews/9/dismissals`),
  );
  assertEquals(result.verifierCalls, 0);
});

/** Runs a `fix()` body with a fresh state directory and quiet console. */
async function withFixState(
  action: (stateDir: string, warnings: string[]) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "babysitter-5843-fix-" });
  const original = { log: console.log, warn: console.warn };
  const warnings: string[] = [];
  console.log = () => {};
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    await action(`${root}/state`, warnings);
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("fix(): a CI repair whose first dismissal fails still ends with the stale approval DISMISSED", async () => {
  // Production wiring: fix() builds no pending-publication record for a CI
  // repair, so the dismissal must succeed in the same pass (Issue #5843 review).
  await withFixState(async (stateDir) => {
    const h = harness(stateDir);
    h.state.changes = true;
    h.state.fleetApprovals = [{ id: 9, state: "APPROVED", commit_id: HEAD }];
    h.state.dismissalFailures = 1;
    await h.attempt();
    assertEquals(h.state.pushed, 1);
    assertEquals(h.state.dismissalAttempts, 2);
    assertEquals(h.state.fleetApprovals[0]!.state, "DISMISSED");
  });
});

Deno.test("fix(): a CI repair whose dismissal keeps failing logs that the approval stands", async () => {
  await withFixState(async (stateDir, warnings) => {
    const h = harness(stateDir);
    h.state.changes = true;
    h.state.fleetApprovals = [{ id: 9, state: "APPROVED", commit_id: HEAD }];
    h.state.dismissalFailures = 99;
    await h.attempt();
    assertEquals(h.state.pushed, 1);
    assertEquals(h.state.dismissalAttempts, 3);
    assertEquals(h.state.fleetApprovals[0]!.state, "APPROVED");
    assert(
      warnings.some((line) =>
        line.includes("could not dismiss stale fleet approvals") &&
        line.includes("the approval stands")
      ),
      warnings.join("\n"),
    );
  });
});

Deno.test("fix(): a failed body publication on a CI repair does not skip the dismissal", async () => {
  await withFixState(async (stateDir) => {
    const h = harness(stateDir);
    h.state.changes = true;
    h.state.fleetApprovals = [{ id: 9, state: "APPROVED", commit_id: HEAD }];
    h.state.agents.push({ proposal: "Rewritten description." });
    h.state.editFailures = 99;
    await assertRejects(() => h.attempt(), Error, "edit failed");
    assertEquals(h.state.pushed, 1);
    assertEquals(h.state.fleetApprovals[0]!.state, "DISMISSED");
  });
});

Deno.test("fix(): a review repair whose dismissal fails throws, keeps the change request, and the next scan dismisses the approval with no second session", async () => {
  // Production wiring: a review repair keeps a pending-publication record, so
  // a failed dismissal throws and the next scan resumes it (Issue #5843 review).
  await withFixState(async (stateDir) => {
    const h = harness(stateDir);
    const reviewPr = (headRefOid: string) =>
      basePr({
        reviewDecision: "CHANGES_REQUESTED",
        statusCheckRollup: [{ conclusion: "SUCCESS" }],
        headRefOid,
      });
    h.state.pr = reviewPr(HEAD);
    h.state.changes = true;
    h.state.fleetApprovals = [{ id: 9, state: "APPROVED", commit_id: HEAD }];
    h.state.dismissalFailures = 99;
    await assertRejects(() => h.attempt(), Error, "HTTP 502");
    assertEquals(h.state.sessions, 1);
    assertEquals(h.state.pushed, 1);
    assertEquals(h.state.dismissalAttempts, 3);
    assertEquals(h.state.fleetApprovals[0]!.state, "APPROVED");
    // The #4657 verifier has not run, so the change request stands.
    assertEquals(h.state.dismissals, 0);

    // The next scan sees the pushed head, finds the record and finishes it
    // once the infrastructure cooldown has elapsed.
    for (
      const record of await listBabysitterRetryStates(stateDir, HARNESS_REPO)
    ) {
      await saveBabysitterRetryState(stateDir, {
        ...record,
        nextEligibleAt: "2000-01-01T00:00:00.000Z",
      });
    }
    h.state.dismissalFailures = 0;
    h.state.changes = false;
    h.state.pr = reviewPr(PUSHED);
    await fix(
      HARNESS_REPO,
      reviewPr(PUSHED) as never,
      [BOT],
      BOT,
      APP,
      "/unused",
      h.gh,
      () => Promise.resolve(),
      3,
      h.deps,
    );
    assertEquals(h.state.sessions, 1);
    assertEquals(h.state.pushed, 1);
    assertEquals(h.state.fleetApprovals[0]!.state, "DISMISSED");
    assertEquals(h.state.dismissals, 1);
  });
});
