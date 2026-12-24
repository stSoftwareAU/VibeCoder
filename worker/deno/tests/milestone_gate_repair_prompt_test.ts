/**
 * The repair rung's prompt and its budget (Issue #1965).
 *
 * A repair run answers a verification failure, not a conflicted tree, so its
 * prompt must say so: the gate's failing command and output, the merged-in
 * commits' subjects, and the never-side-pick contract unchanged — all of the
 * repository-produced text inside this run's untrusted fence. And it is a
 * run against the cycle's single grant, so it is refused by name when
 * that grant no longer covers one.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  type MergeConflictAgentRequest,
  runMergeConflictAgent,
} from "../lib/merge_conflict_agent.ts";
import { DELIVERED_FIX_GUARD_COMMAND } from "../lib/delivered_fix_guard.ts";
import { bindMilestoneConflictAgent } from "../lib/milestone_conflict_agent_binding.ts";
import {
  isGateRepairBudgetExhausted,
  MIN_GATE_REPAIR_SECONDS,
} from "../lib/milestone_gate_repair.ts";
import type { ClaudeRunResult } from "../lib/claude_runner.ts";
import type { Logger, Result, WorkerConfig } from "../types.ts";

const PROMPTS_DIR = new URL("../../../prompts", import.meta.url).pathname;

function silentLogger(): Logger {
  const noop = () => {};
  return {
    info: noop,
    warn: noop,
    error: noop,
    debug: noop,
    security: noop,
    skipReason: noop,
    timing: noop,
    scanSummary: noop,
    workerSummary: noop,
  };
}

type RunAgent = MergeConflictAgentRequest["runAgent"];
type RunAgentOptions = Parameters<RunAgent>[0];

interface Captured {
  prompts: string[];
  options: RunAgentOptions[];
}

function makeRunner(captured: Captured): RunAgent {
  return (options: RunAgentOptions): Promise<Result<ClaudeRunResult>> => {
    captured.prompts.push(options.prompt);
    captured.options.push(options);
    return Promise.resolve({
      ok: true,
      value: {
        output: "repaired",
        exitCode: 0,
        timedOut: false,
      } as ClaudeRunResult,
    });
  };
}

/** The gate failure the repair answers, in the shape the gate reports it. */
const REPAIR = {
  round: 1,
  maxRounds: 2,
  failingCommand: "deno task check in /work/repo failed (exit 1)",
  output: "error[E0046]: not all trait items implemented, missing: " +
    "`find_by_client_order_id`",
  mergedCommitSubjects: ["Issue #284: add find_by_client_order_id to Broker"],
} as const;

Deno.test("merge conflict prompt - a repair run carries the gate output, fenced, and reframes the merge as committed (Issue #1965)", async () => {
  const captured: Captured = { prompts: [], options: [] };
  const outcome = await runMergeConflictAgent({
    repo: "stSoftwareAU/GRQ-AutoTrader",
    target: { kind: "branch", intoBranch: "milestone/168-execution" },
    baseBranch: "Develop",
    conflictedFiles: ["docs/development.md"],
    workDir: "/tmp/nonexistent-gate-repair",
    promptsDir: PROMPTS_DIR,
    logger: silentLogger(),
    repair: {
      ...REPAIR,
      mergedCommitSubjects: [...REPAIR.mergedCommitSubjects],
    },
    runAgent: makeRunner(captured),
  });

  assertEquals(outcome.ok, true);
  const prompt = captured.prompts[0]!;
  assertStringIncludes(prompt, "Repair Mode");
  assertStringIncludes(prompt, "repair round 1 of 2");
  assertStringIncludes(prompt, "already resolved and committed");
  assertStringIncludes(prompt, "the verification the worker runs before it");
  assertStringIncludes(prompt, REPAIR.output);
  assertStringIncludes(prompt, REPAIR.failingCommand);
  assertStringIncludes(prompt, REPAIR.mergedCommitSubjects[0]);
  assertStringIncludes(
    prompt,
    "the failed verification output and merged commit subjects quoted below",
    "the boundary instruction covers the new fence",
  );
  assertStringIncludes(
    prompt,
    "both sides survive",
    "the never-side-pick contract is unchanged",
  );
  assertEquals(
    /\{\{[A-Z_]+\}\}/.test(prompt),
    false,
    "no placeholder is left unrendered",
  );

  // The gate output and the commit subjects are repository text: both belong
  // inside this run's fence, never spliced into the worker's own prose.
  const id = prompt.match(/BOUNDARY_([0-9a-f]{12})/)?.[1];
  assert(id, "the prompt carries a boundary id");
  const start = `---BEGIN UNTRUSTED USER CONTENT BOUNDARY_${id}---`;
  const end = `---END UNTRUSTED USER CONTENT BOUNDARY_${id}---`;
  const fenced: string[] = [];
  let cursor = 0;
  while (true) {
    const open = prompt.indexOf(start, cursor);
    if (open === -1) break;
    const close = prompt.indexOf(end, open);
    if (close === -1) break;
    fenced.push(prompt.slice(open + start.length, close));
    cursor = close + end.length;
  }
  assert(
    fenced.some((region) => region.includes(REPAIR.output)),
    "the compiler output is fenced",
  );
  assert(
    fenced.some((region) =>
      region.includes(REPAIR.mergedCommitSubjects[0] as string)
    ),
    "the merged commit subjects are fenced",
  );
});

Deno.test("merge conflict prompt - an ordinary resolution renders no repair block (Issue #1965)", async () => {
  const captured: Captured = { prompts: [], options: [] };
  await runMergeConflictAgent({
    repo: "stSoftwareAU/GRQ-AutoTrader",
    target: { kind: "branch", intoBranch: "milestone/168-execution" },
    baseBranch: "Develop",
    conflictedFiles: ["docs/development.md"],
    workDir: "/tmp/nonexistent-gate-repair",
    promptsDir: PROMPTS_DIR,
    logger: silentLogger(),
    runAgent: makeRunner(captured),
  });

  const prompt = captured.prompts[0]!;
  assertEquals(prompt.includes("Repair Mode"), false);
  assertStringIncludes(prompt, "already in progress in your working tree");
  assertEquals(/\{\{[A-Z_]+\}\}/.test(prompt), false);
});

Deno.test("merge conflict prompt - a first repair with no textual conflicts names the verification failure", async () => {
  const workDir = await Deno.makeTempDir({ prefix: "clean-repair-prompt-" });
  try {
    const captured: Captured = { prompts: [], options: [] };
    let announcements = 0;
    const agent = bindMilestoneConflictAgent({
      repo: "stSoftwareAU/VibeCoder",
      grant: {
        agentAllowed: true,
        agentTimeoutSeconds: 900,
        onAgentRungEntered: async () => {
          announcements++;
        },
      },
      config: config(3600),
      logger: silentLogger(),
      promptsDir: PROMPTS_DIR,
      runAgent: makeRunner(captured),
      now: () => 0,
    });
    assert(agent);
    const result = await agent({
      conflictedFiles: [],
      milestoneBranch: "milestone/example",
      defaultBranch: "main",
      workDir,
      repair: {
        ...REPAIR,
        mergedCommitSubjects: [...REPAIR.mergedCommitSubjects],
      },
    });
    assert(result.ok);
    const prompt = captured.prompts[0]!;
    assertStringIncludes(
      prompt,
      "no textual conflicts — this run repairs the verification failure above",
    );
    assertStringIncludes(
      prompt,
      "The merge is **already resolved and committed**",
    );
    assertStringIncludes(prompt, REPAIR.failingCommand);
    assertStringIncludes(prompt, REPAIR.output);
    assertStringIncludes(prompt, "this run repairs its verification failure");
    assertEquals(prompt.includes("and the merge has conflicted"), false);
    assertEquals(
      prompt.includes("run `git status` and resolve what it lists"),
      false,
    );
    assertEquals(captured.options[0]?.timeoutSeconds, 900);
    assertEquals(announcements, 1);

    await runMergeConflictAgent({
      repo: "stSoftwareAU/VibeCoder",
      target: { kind: "branch", intoBranch: "milestone/example" },
      baseBranch: "main",
      conflictedFiles: [],
      workDir,
      promptsDir: PROMPTS_DIR,
      logger: silentLogger(),
      runAgent: makeRunner(captured),
    });
    assertStringIncludes(
      captured.prompts[1]!,
      "run `git status` and resolve what it lists",
    );
    assertStringIncludes(captured.prompts[1]!, "and the merge has conflicted");
    assertEquals(
      captured.prompts[1]!.includes(
        "this run repairs the verification failure above",
      ),
      false,
    );
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("merge conflict prompt - a repair whose merge is staged, not committed, says so (Issue #4616)", async () => {
  const captured: Captured = { prompts: [], options: [] };
  await runMergeConflictAgent({
    repo: "stSoftwareAU/VibeCoder",
    target: { kind: "pr", prNumber: 4321 },
    baseBranch: "main",
    conflictedFiles: ["worker/deno/lib/foo.ts"],
    workDir: "/tmp/nonexistent-gate-repair",
    promptsDir: PROMPTS_DIR,
    logger: silentLogger(),
    repair: {
      ...REPAIR,
      mergedCommitSubjects: [...REPAIR.mergedCommitSubjects],
      mergeStaged: true,
    },
    runAgent: makeRunner(captured),
  });

  const prompt = captured.prompts[0]!;
  assertStringIncludes(
    prompt,
    "already resolved and staged (not yet committed)",
  );
  assertEquals(
    prompt.includes("already resolved and committed"),
    false,
    "a staged merge is not described as committed",
  );
  // Steps 6 and 7 say what happens next for a staged merge: the worker
  // commits it, and a refused check ends the attempt with nothing pushed.
  assertStringIncludes(
    prompt,
    "leave the merge uncommitted — the worker commits it, so do **not** run `git commit`",
  );
  assertStringIncludes(
    prompt,
    "the attempt fails, nothing is pushed, and the branch stays as its author had it",
  );
  assertEquals(
    prompt.includes("the worker folds whichever it finds"),
    false,
    "a staged merge is not described as folded into an existing merge commit",
  );
  assertEquals(
    prompt.includes("the worker resets the branch to where it stood"),
    false,
    "a staged refusal is not described as a milestone reset",
  );
});

Deno.test("merge conflict prompt - a committed repair keeps the milestone step wording (Issue #4616)", async () => {
  const captured: Captured = { prompts: [], options: [] };
  await runMergeConflictAgent({
    repo: "stSoftwareAU/GRQ-AutoTrader",
    target: { kind: "branch", intoBranch: "milestone/168-execution" },
    baseBranch: "Develop",
    conflictedFiles: ["docs/development.md"],
    workDir: "/tmp/nonexistent-gate-repair",
    promptsDir: PROMPTS_DIR,
    logger: silentLogger(),
    repair: {
      ...REPAIR,
      mergedCommitSubjects: [...REPAIR.mergedCommitSubjects],
    },
    runAgent: makeRunner(captured),
  });

  const prompt = captured.prompts[0]!;
  assertStringIncludes(
    prompt,
    "the worker folds whichever it finds into the existing merge commit",
  );
  assertStringIncludes(
    prompt,
    "the worker resets the branch to where it stood, and the escalation carries both check outputs",
  );
  assertEquals(
    prompt.includes("the attempt fails, nothing is pushed"),
    false,
    "a committed milestone repair keeps its escalation wording",
  );
});

Deno.test("merge conflict prompt - a PR-target repair names the PR, not a milestone branch (Issue #4616)", async () => {
  const captured: Captured = { prompts: [], options: [] };
  await runMergeConflictAgent({
    repo: "stSoftwareAU/VibeCoder",
    target: { kind: "pr", prNumber: 4321 },
    baseBranch: "main",
    conflictedFiles: ["worker/deno/lib/foo.ts"],
    workDir: "/tmp/nonexistent-gate-repair",
    promptsDir: PROMPTS_DIR,
    logger: silentLogger(),
    repair: {
      ...REPAIR,
      mergedCommitSubjects: [...REPAIR.mergedCommitSubjects],
      mergeStaged: true,
    },
    runAgent: makeRunner(captured),
  });

  const prompt = captured.prompts[0]!;
  assertStringIncludes(
    prompt,
    "PR #4321 in repository stSoftwareAU/VibeCoder conflicted with its base branch",
  );
  assertStringIncludes(
    prompt,
    "resolved in your working tree, not yet pushed",
  );
  assertStringIncludes(
    prompt,
    "the fast local checks the worker runs before it pushes",
  );
  assertEquals(
    prompt.includes("A milestone branch in repository"),
    false,
    "a PR repair is not described as a milestone branch",
  );
});

/** A config carrying only what the binding reads. */
function config(claudeTimeout: number): WorkerConfig {
  return {
    claudeTimeout,
    claudeNoOutputTimeout: 300,
    maxRateLimitRetries: 3,
    repoConfig: {},
  } as unknown as WorkerConfig;
}

Deno.test("bindMilestoneConflictAgent - a repair gets what is left of the cycle's grant (Issue #1965)", async () => {
  const captured: Captured = { prompts: [], options: [] };
  let nowMs = 1_000_000;
  const agentFn = bindMilestoneConflictAgent({
    repo: "stSoftwareAU/GRQ-AutoTrader",
    grant: { agentAllowed: true, agentTimeoutSeconds: 900 },
    config: config(3600),
    logger: silentLogger(),
    promptsDir: PROMPTS_DIR,
    runAgent: makeRunner(captured),
    now: () => nowMs,
  });
  assert(agentFn, "an allowed grant binds the rung");

  const request = {
    conflictedFiles: ["docs/development.md"],
    milestoneBranch: "milestone/168-execution",
    defaultBranch: "Develop",
    workDir: "/tmp/nonexistent-gate-repair",
  };
  await agentFn(request);
  assertEquals(
    captured.options[0]!.timeoutSeconds,
    900,
    "the first run gets the whole grant, exactly as before",
  );

  // Ten minutes of agent run and verification later.
  nowMs += 600_000;
  await agentFn({
    ...request,
    repair: { ...REPAIR, mergedCommitSubjects: [] },
  });
  assertEquals(
    captured.options[1]!.timeoutSeconds,
    300,
    "the repair gets what the first run and the gate left, not a fresh grant",
  );
  assertStringIncludes(captured.prompts[1]!, "Repair Mode");
});

Deno.test("bindMilestoneConflictAgent - a repair the grant cannot cover is refused by name (Issue #1965)", async () => {
  const captured: Captured = { prompts: [], options: [] };
  let nowMs = 1_000_000;
  const agentFn = bindMilestoneConflictAgent({
    repo: "stSoftwareAU/GRQ-AutoTrader",
    grant: { agentAllowed: true, agentTimeoutSeconds: 600 },
    config: config(3600),
    logger: silentLogger(),
    promptsDir: PROMPTS_DIR,
    runAgent: makeRunner(captured),
    now: () => nowMs,
  })!;

  const request = {
    conflictedFiles: ["docs/development.md"],
    milestoneBranch: "milestone/168-execution",
    defaultBranch: "Develop",
    workDir: "/tmp/nonexistent-gate-repair",
  };
  await agentFn(request);
  nowMs += 590_000;
  const repair = await agentFn({
    ...request,
    repair: { ...REPAIR, mergedCommitSubjects: [] },
  });

  assertEquals(repair.ok, false);
  assert(
    !repair.ok && isGateRepairBudgetExhausted(repair.error),
    "the refusal is the budget one, so the sync reports a repair never run",
  );
  assert(
    !repair.ok && repair.error.message.includes(`${MIN_GATE_REPAIR_SECONDS}s`),
    `the refusal says what a repair needs: ${
      !repair.ok && repair.error.message
    }`,
  );
  assertEquals(captured.options.length, 1, "no agent run was started");
});

Deno.test("bindMilestoneConflictAgent - an unbounded pass keeps the configured timeout on both runs (Issue #1965)", async () => {
  const captured: Captured = { prompts: [], options: [] };
  const agentFn = bindMilestoneConflictAgent({
    repo: "stSoftwareAU/GRQ-AutoTrader",
    grant: { agentAllowed: true },
    config: config(1800),
    logger: silentLogger(),
    promptsDir: PROMPTS_DIR,
    runAgent: makeRunner(captured),
  })!;

  const request = {
    conflictedFiles: ["docs/development.md"],
    milestoneBranch: "milestone/168-execution",
    defaultBranch: "Develop",
    workDir: "/tmp/nonexistent-gate-repair",
  };
  await agentFn(request);
  const repair = await agentFn({
    ...request,
    repair: { ...REPAIR, mergedCommitSubjects: [] },
  });

  assertEquals(repair.ok, true, "a pass with no deadline refuses no repair");
  assertEquals(captured.options[0]!.timeoutSeconds, 1800);
  assertEquals(captured.options[1]!.timeoutSeconds, 1800);
});

Deno.test("bindMilestoneConflictAgent - entering the rung announces once, and a repair announces nothing (Issue #2309)", async () => {
  const captured: Captured = { prompts: [], options: [] };
  let entered = 0;
  const agentFn = bindMilestoneConflictAgent({
    repo: "stSoftwareAU/GRQ-AutoTrader",
    grant: {
      agentAllowed: true,
      onAgentRungEntered: () => {
        entered++;
        return Promise.resolve();
      },
    },
    config: config(1800),
    logger: silentLogger(),
    promptsDir: PROMPTS_DIR,
    runAgent: makeRunner(captured),
  })!;

  const request = {
    conflictedFiles: ["docs/development.md"],
    milestoneBranch: "milestone/168-execution",
    defaultBranch: "Develop",
    workDir: "/tmp/nonexistent-gate-repair",
  };
  await agentFn(request);
  assertEquals(entered, 1, "the rung announces when it is entered");

  // A gate repair is the same attempt continuing, not a second one.
  await agentFn({
    ...request,
    repair: { ...REPAIR, mergedCommitSubjects: [] },
  });
  assertEquals(entered, 1);
});

Deno.test("bindMilestoneConflictAgent - a refused grant binds no rung, so nothing is announced (Issue #2309)", () => {
  let entered = 0;
  const agentFn = bindMilestoneConflictAgent({
    repo: "stSoftwareAU/GRQ-AutoTrader",
    grant: {
      agentAllowed: false,
      onAgentRungEntered: () => {
        entered++;
      },
    },
    config: config(1800),
    logger: silentLogger(),
    promptsDir: PROMPTS_DIR,
  });

  assertEquals(agentFn, undefined);
  assertEquals(entered, 0);
});

Deno.test("merge conflict prompt - a delivered-fix guard repair makes the base's delivered behaviour the approved intent (Issue #5691)", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const captured: Captured = { prompts: [], options: [] };
    const outcome = await runMergeConflictAgent({
      repo: "stSoftwareAU/GRQ-AutoTrader",
      target: { kind: "branch", intoBranch: "milestone/5691" },
      baseBranch: "main",
      conflictedFiles: [],
      workDir: `${tmp}/nonexistent`,
      promptsDir: PROMPTS_DIR,
      logger: silentLogger(),
      repair: {
        round: 1,
        maxRounds: 2,
        failingCommand: DELIVERED_FIX_GUARD_COMMAND,
        output: "Delivered-fix guard (Issue #5691): 1 finding(s)",
        mergedCommitSubjects: ["Cap the safety limit (Issue #1)"],
      },
      runAgent: makeRunner(captured),
    });

    assertEquals(outcome.ok, true);
    const prompt = captured.prompts[0]!;
    assertStringIncludes(prompt, "Repair Mode");
    assertStringIncludes(prompt, DELIVERED_FIX_GUARD_COMMAND);
    assertStringIncludes(
      prompt,
      "the base branch's delivered behaviour is the current approved intent",
    );
    assertStringIncludes(
      prompt,
      "never restore the obsolete value or revert the delivered fix to make an old test pass",
    );
    assertStringIncludes(
      prompt,
      "a later change only supersedes a delivered fix once it is approved onto the base branch",
    );
    assertStringIncludes(
      prompt,
      "neither this branch's priority nor its commit dates authorise reverting it",
    );
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("bindMilestoneConflictAgent - a continuation shares the cycle's grant and is refused under the floor (Issue #5806)", async () => {
  const captured: Captured = { prompts: [], options: [] };
  let nowMs = 1_000_000;
  const agentFn = bindMilestoneConflictAgent({
    repo: "stSoftwareAU/GRQ-AutoTrader",
    grant: { agentAllowed: true, agentTimeoutSeconds: 900 },
    config: config(3600),
    logger: silentLogger(),
    promptsDir: PROMPTS_DIR,
    runAgent: makeRunner(captured),
    now: () => nowMs,
  })!;

  const request = {
    conflictedFiles: ["docs/development.md"],
    milestoneBranch: "milestone/168-execution",
    defaultBranch: "Develop",
    workDir: "/tmp/nonexistent-gate-repair",
  };
  await agentFn(request);
  nowMs += 600_000;
  await agentFn({ ...request, continuation: true });
  assertEquals(captured.options[1]!.timeoutSeconds, 300);

  nowMs += 290_000;
  const refused = await agentFn({ ...request, continuation: true });
  assert(!refused.ok && isGateRepairBudgetExhausted(refused.error));
  assertStringIncludes(
    refused.error.message,
    "a continuation run needs at least 120s",
  );
  assertEquals(captured.options.length, 2, "no agent run was started");

  // The takeover binds afresh per run, granting the time left to its deadline.
  const fresh = bindMilestoneConflictAgent({
    repo: "stSoftwareAU/GRQ-AutoTrader",
    grant: { agentAllowed: true, agentTimeoutSeconds: 60 },
    config: config(3600),
    logger: silentLogger(),
    promptsDir: PROMPTS_DIR,
    runAgent: makeRunner(captured),
    now: () => nowMs,
  })!;
  const freshRefused = await fresh({ ...request, continuation: true });
  assert(
    !freshRefused.ok && isGateRepairBudgetExhausted(freshRefused.error),
  );
  assertEquals(captured.options.length, 2, "no agent run was started");
});
