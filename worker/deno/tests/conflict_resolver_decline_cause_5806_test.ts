/**
 * The conflict resolver names why it declined, and an incomplete agent run is
 * continued once before the rung gives up (Issue #5806).
 *
 * Real git throughout; only the agent is a stub.
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  NO_HOST_GIT_CONFIG,
  NO_HOST_HOOKS_ARGS,
} from "./support/no_host_git_config.ts";
import { syncMilestoneBranchWithDefault } from "../lib/git_pull.ts";
import {
  type ConflictDeclineCause,
  describeConflictDeclineCause,
  isConflictDeclineCause,
} from "../lib/conflict_decline_cause.ts";
import {
  AGENT_RUN_ENDED_BY_WORKER,
  climbConflictLadder,
  type MilestoneConflictAgentFn,
  type MilestoneConflictAgentRequest,
} from "../lib/milestone_conflict_ladder.ts";
import {
  type FileDecision,
  isConflictEscalation,
  MilestoneConflictEscalation,
} from "../lib/milestone_conflict_triage.ts";
import {
  judgeSyncFailure,
  resolverRungDue,
} from "../lib/milestone_branch_sync.ts";
import {
  mergeFallbackCause,
  type MergeFallbackFiling,
} from "../lib/merge_fallback_issue.ts";
import {
  ConflictAgentTimeoutError,
  type MergeConflictAgentOutcome,
} from "../lib/merge_conflict_agent.ts";
import { gateRepairBudgetExhausted } from "../lib/milestone_gate_repair.ts";
import type { MergeGateFn } from "../lib/milestone_merge_gate.ts";
import type { DeterministicConflictReport } from "../lib/dependency_conflict_apply.ts";
import type { Result } from "../types.ts";

const A = "lib/a.ts";
const B = "lib/b.ts";
const BRANCH = "milestone/5806";

/** Fixture git, shut off from the host's config and hooks (Issue #5309). */
async function git(args: string[], cwd: string): Promise<string> {
  const out = await new Deno.Command("git", {
    args: [...NO_HOST_HOOKS_ARGS, ...args],
    cwd,
    stdout: "piped",
    stderr: "piped",
    env: NO_HOST_GIT_CONFIG,
  }).output();
  if (out.code !== 0 && !args.includes("merge")) {
    throw new Error(
      `git ${args.join(" ")}: ${new TextDecoder().decode(out.stderr)}`,
    );
  }
  return new TextDecoder().decode(out.stdout);
}

/** Commit both rival files with the given value and push the branch. */
async function commitBoth(clone: string, value: string): Promise<void> {
  await Deno.mkdir(`${clone}/lib`, { recursive: true });
  for (const path of [A, B]) {
    await Deno.writeTextFile(`${clone}/${path}`, `const impl = '${value}';\n`);
  }
  await git(["add", "-A"], clone);
  await git(["commit", "-m", `${value} design`], clone);
  await git(["push", "-u", "origin", "HEAD"], clone);
}

/** A remote and clone whose milestone branch and `main` rival on two files. */
async function setup(): Promise<
  { clone: string; cleanup: () => Promise<void> }
> {
  const root = await Deno.makeTempDir({ prefix: "issue-5806-" });
  const remote = `${root}/remote.git`;
  const clone = `${root}/clone`;
  await git(["init", "--bare", "-b", "main", remote], root);
  await git(["clone", remote, clone], root);
  await git(["config", "user.email", "t@example.com"], clone);
  await git(["config", "user.name", "Test"], clone);
  await commitBoth(clone, "seed");
  await git(["checkout", "-b", BRANCH], clone);
  await commitBoth(clone, "branch");
  await git(["checkout", "main"], clone);
  await commitBoth(clone, "main");
  await git(["checkout", BRANCH], clone);
  return {
    clone,
    cleanup: () => Deno.remove(root, { recursive: true }).catch(() => {}),
  };
}

const passingGate: MergeGateFn = () =>
  Promise.resolve({ status: "passed" as const, detail: "ok", output: "" });

/** Resolve one conflicted path and mark it resolved. */
async function resolve(dir: string, path: string): Promise<void> {
  await Deno.writeTextFile(`${dir}/${path}`, "const impl = 'both';\n");
  await git(["add", path], dir);
}

function done(
  value: Partial<MergeConflictAgentOutcome> = {},
): Result<MergeConflictAgentOutcome> {
  return { ok: true, value: { terminated: false, ...value } };
}

/** An agent playing one scripted step per run, recording each request. */
function scripted(
  calls: MilestoneConflictAgentRequest[],
  ...steps: ((dir: string) => Promise<Result<MergeConflictAgentOutcome>>)[]
): MilestoneConflictAgentFn {
  return (request) => {
    calls.push({
      ...request,
      conflictedFiles: [...request.conflictedFiles],
    });
    const step = steps[calls.length - 1];
    return step ? step(request.workDir) : Promise.resolve(done());
  };
}

const sync = (clone: string, agentFn: MilestoneConflictAgentFn) =>
  syncMilestoneBranchWithDefault(
    BRANCH,
    "main",
    { cwd: clone, env: NO_HOST_GIT_CONFIG },
    undefined,
    passingGate,
    passingGate,
    agentFn,
  );

const decisions = (paths: string[]): FileDecision[] =>
  paths.map((path) => ({
    path,
    case: "rival-designs",
    action: "escalate",
    reason: "neither side contains the other",
  }));

const rulesDeferEverything = (
  options: { conflictedFiles: readonly string[] },
): Promise<DeterministicConflictReport> =>
  Promise.resolve({
    resolved: [],
    deferred: options.conflictedFiles.map((path) => ({
      path,
      reason: "no deterministic rule handles this file",
    })),
  });

/** Climb the ladder over a real two-file conflict. */
async function climb(agentFn?: MilestoneConflictAgentFn) {
  const fx = await setup();
  try {
    await git(["merge", "main", "--no-edit"], fx.clone);
    return await climbConflictLadder({
      escalations: decisions([A, B]),
      options: { cwd: fx.clone, env: NO_HOST_GIT_CONFIG },
      milestoneBranch: BRANCH,
      defaultBranch: "main",
      applyRulesFn: rulesDeferEverything,
      ...(agentFn ? { agentFn } : {}),
    });
  } finally {
    await fx.cleanup();
  }
}

Deno.test("syncMilestoneBranchWithDefault - a continuation run finishes what the first left, and both resolutions land (Issue #5806)", async () => {
  const fx = await setup();
  const calls: MilestoneConflictAgentRequest[] = [];
  try {
    const result = await sync(
      fx.clone,
      scripted(calls, async (dir) => {
        await resolve(dir, A);
        return done();
      }, async (dir) => {
        await resolve(dir, B);
        return done();
      }),
    );
    assert(result.ok, result.ok ? "" : result.error.message);
    assertEquals(calls.length, 2);
    assertEquals(calls[0]!.continuation, undefined);
    assertEquals(calls[1]!.continuation, true);
    assertEquals(calls[1]!.conflictedFiles, [B]);
    for (const path of [A, B]) {
      assertEquals(
        await git(["show", `origin/${BRANCH}:${path}`], fx.clone),
        "const impl = 'both';\n",
      );
    }
  } finally {
    await fx.cleanup();
  }
});

Deno.test("syncMilestoneBranchWithDefault - an unfinished conflict names its cause after one continuation (Issue #5806)", async () => {
  const fx = await setup();
  const calls: MilestoneConflictAgentRequest[] = [];
  try {
    const before = await git(["rev-parse", BRANCH], fx.clone);
    const result = await sync(
      fx.clone,
      scripted(calls, async (dir) => {
        await resolve(dir, A);
        return done();
      }),
    );
    assert(!result.ok);
    assertEquals(calls.length, 2);
    assert(isConflictEscalation(result.error));
    const verdict = judgeSyncFailure(result.error, true);
    assertEquals(verdict.outcome, "failed");
    assertEquals(
      verdict.reason,
      "the conflict resolver declined (the agent left files unresolved)",
    );
    const event: MergeFallbackFiling = {
      target: {
        kind: "milestone",
        repo: "acme/secret-trading",
        milestoneBranch: BRANCH,
        defaultBranch: "main",
      },
      conflictedFiles: [],
      runs: [{
        run: 1,
        host: "vibe-coder-6674",
        timings: [{ stage: "merge", seconds: 0 }],
        analysis:
          `Concluded \`failed\` at 2026-11-15T13:54:33.721Z: ${verdict.reason}`,
      }],
      behindBy: 0,
      fallbackAction: "Nothing was reverted.",
    };
    assertEquals(
      mergeFallbackCause(event),
      "the conflict resolver declined (the agent left files unresolved)",
    );
    assertEquals(await git(["rev-parse", BRANCH], fx.clone), before);
  } finally {
    await fx.cleanup();
  }
});

Deno.test("climbConflictLadder - a run that settles nothing and was not cut short is not repeated (Issue #5806)", async () => {
  const calls: MilestoneConflictAgentRequest[] = [];
  const outcome = await climb(scripted(calls));
  assertEquals(calls.length, 1);
  assertEquals(outcome.declineCause, "files-unresolved");
});

Deno.test("climbConflictLadder - a turn-limit run is continued once, then names the limit (Issue #5806)", async () => {
  const calls: MilestoneConflictAgentRequest[] = [];
  const stopped = () => Promise.resolve(done({ cutShort: "turn-limit" }));
  const outcome = await climb(scripted(calls, stopped, stopped, stopped));
  assertEquals(calls.length, 2);
  assertEquals(calls[1]!.conflictedFiles, [A, B]);
  assertEquals(outcome.declineCause, "agent-turn-limit");
  assertStringIncludes(
    outcome.escalations[0]!.reason,
    "it left 2 path(s) unmerged: lib/a.ts, lib/b.ts (the run hit its turn limit)",
  );
});

const failing = (error: Error) => () =>
  Promise.resolve({ ok: false as const, error });

const causes: [
  string,
  (dir: string) => Promise<Result<MergeConflictAgentOutcome>>,
  ConflictDeclineCause,
][] = [
  [
    "a hard timeout",
    failing(new ConflictAgentTimeoutError("slow", "hard-timeout")),
    "agent-timed-out",
  ],
  [
    "silence",
    failing(new ConflictAgentTimeoutError("quiet", "no-output")),
    "agent-silent",
  ],
  [
    "a call storm",
    failing(new ConflictAgentTimeoutError("polling", "call-storm")),
    "agent-polling",
  ],
  ["a plain error", failing(new Error("boom")), "agent-run-failed"],
  [
    "a failed CLI",
    () => Promise.resolve(done({ cutShort: "failed" })),
    "agent-run-failed",
  ],
  ["markers left in staged files", async (dir) => {
    await git(["add", A, B], dir);
    return done();
  }, "markers-left"],
  ["a refused staging", async (dir) => {
    await resolve(dir, A);
    await resolve(dir, B);
    await Deno.writeTextFile(`${dir}/.env`, "X=1\n");
    return done();
  }, "resolution-not-staged"],
  ["a tree that cannot be checked", async (dir) => {
    await Deno.rename(`${dir}/.git`, `${dir}/git-gone`);
    return done();
  }, "resolution-not-checked"],
];

for (const [name, step, cause] of causes) {
  Deno.test(`climbConflictLadder - ${name} gives ${cause} (Issue #5806)`, async () => {
    const outcome = await climb(scripted([], step, step));
    assertEquals(outcome.escalations.length, 2);
    assertEquals(outcome.declineCause, cause);
  });
}

Deno.test("climbConflictLadder - no verdict, no cause (Issue #5806)", async () => {
  assertEquals((await climb()).declineCause, undefined);
  for (
    const value of [
      { terminated: true },
      { finishDeadline: true },
      { providerUnavailable: "402" },
    ]
  ) {
    const outcome = await climb(
      scripted([], () => Promise.resolve(done(value))),
    );
    assertEquals(outcome.escalations.length, 2);
    assertEquals(outcome.declineCause, undefined);
  }
});

const settleA = async (dir: string) => {
  await resolve(dir, A);
  return done();
};

Deno.test("climbConflictLadder - a continuation refused for budget keeps the first cause and names the refusal (Issue #5806)", async () => {
  const outcome = await climb(
    scripted(
      [],
      settleA,
      failing(gateRepairBudgetExhausted("no grant left")),
    ),
  );
  assertEquals(outcome.declineCause, "files-unresolved");
  assertEquals(
    outcome.escalations[0]!.reason,
    "agent: it left 1 path(s) unmerged: lib/b.ts — and the continuation run " +
      "could not finish them: no grant left",
  );
});

Deno.test("syncMilestoneBranchWithDefault - a continuation the worker ended is not charged (Issue #5806)", async () => {
  const fx = await setup();
  try {
    const result = await sync(
      fx.clone,
      scripted(
        [],
        settleA,
        () => Promise.resolve(done({ terminated: true })),
      ),
    );
    assert(!result.ok);
    assert(isConflictEscalation(result.error));
    assertEquals(result.error.declineCause, undefined);
    assertStringIncludes(result.error.message, AGENT_RUN_ENDED_BY_WORKER);
    assertEquals(judgeSyncFailure(result.error, true).outcome, "disrupted");
  } finally {
    await fx.cleanup();
  }
});

Deno.test("climbConflictLadder - both runs' replies are carried (Issue #5806)", async () => {
  const reply = (path: string, text: string) => async (dir: string) => {
    await resolve(dir, path);
    await Deno.writeTextFile(`${dir}/.pr_response_message`, text);
    return done();
  };
  const outcome = await climb(
    scripted([], reply(A, "Merged a."), reply(B, "Merged b.")),
  );
  assertEquals(outcome.escalations, []);
  assertEquals(outcome.agentReply, "Merged a.\n\nMerged b.");
});

Deno.test("describeConflictDeclineCause - each cause has a fixed phrase naming nothing (Issue #5806)", () => {
  const phrases: [ConflictDeclineCause, string][] = [
    ["agent-timed-out", "the agent timed out"],
    ["agent-silent", "the agent went silent"],
    ["agent-polling", "the agent was stopped for polling"],
    ["agent-turn-limit", "the agent hit its turn limit"],
    ["agent-run-failed", "the agent run failed"],
    ["files-unresolved", "the agent left files unresolved"],
    ["markers-left", "the agent left conflict markers"],
    ["resolution-not-staged", "the resolution could not be staged"],
    ["resolution-not-checked", "the resolution could not be checked"],
  ];
  for (const [cause, phrase] of phrases) {
    assert(isConflictDeclineCause(cause));
    assertEquals(describeConflictDeclineCause(cause), phrase);
    assert(!phrase.includes(":") && !phrase.includes("/"), phrase);
  }
  assert(!isConflictDeclineCause("toString"));
});

Deno.test("judgeSyncFailure - a forged cause gives the bare resolver reason (Issue #5806)", () => {
  const error = new MilestoneConflictEscalation(
    "every rung of the ladder left them undecided",
    [],
    [],
    "sha",
    undefined,
    "msha",
    undefined,
    undefined,
    "rm -rf" as unknown as ConflictDeclineCause,
  );
  assertEquals(
    judgeSyncFailure(error, true).reason,
    "the conflict resolver declined",
  );
});

Deno.test("resolverRungDue - the bare and the cause-carrying decline both climb (Issue #5806)", () => {
  const due = (reason: string) =>
    resolverRungDue({
      count: 3,
      escalated: false,
      resolverDeclines: 3,
      lastAttempt: {
        at: "2026-11-15T13:54:33.721Z",
        outcome: "failed",
        reason,
      },
    });
  assertEquals(due("the conflict resolver declined"), "rollback");
  assertEquals(
    due("the conflict resolver declined (the agent timed out)"),
    "rollback",
  );
  assertEquals(due("x the conflict resolver declined (y)"), null);
});
