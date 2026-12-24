/**
 * A completion-phase recovery turn refused by the host-disk floor parks the
 * run (Issue #6086).
 *
 * GRQ-23, 2026-12-22: the run for #6046 had finished, its pre-push gate blocked
 * the push, and the one recovery turn could not start because the host was
 * below its floor. The run ended `internal_error`, the host went red, and the
 * finished commits never left the clone. These tests drive the completion phase
 * over a real remote and clone, and judge the park by what the remote holds and
 * by the outcome the worker derives.
 *
 * Australian English throughout (behaviour, organisation).
 */

import {
  assert,
  assertEquals,
  assertNotEquals,
  assertStringIncludes,
} from "@std/assert";
import { workOnIssueCompletion } from "../lib/phases/completion_phase.ts";
import { recoverFromSecurityGateBlock } from "../lib/security_fix_gate_retry.ts";
import { createMockDeps, type WorkerDeps } from "../lib/issue_worker_wiring.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import type {
  IssueContext,
  PhaseResult,
  PhaseState,
  WorkOnIssueResult,
} from "../lib/issue_worker_types.ts";
import { HostDiskParkError } from "../lib/heavy_build_gate.ts";
import {
  commitAndPushPending,
  PrePushGateBlockedError,
} from "../lib/git_push.ts";
import { PrePushSecretFindingError } from "../lib/pre_push_gate.ts";
import { PRE_PUSH_GATE_MARKER } from "../lib/failure_diagnosis.ts";
import { outcomeForResult } from "../lib/issue_worker.ts";
import { describeRunOutcome } from "../lib/run_outcome.ts";
import { renderRunOutcomeClause } from "../lib/heartbeat_storage.ts";
import { getFailureDiagnosis } from "../lib/failure_diagnosis.ts";
import { planCodingFailure } from "../lib/coding_failure_ladder.ts";
import { callbackOutcomeFromRun } from "../lib/run_callback_context.ts";
import { isParkedRun } from "../lib/run_callbacks.ts";
import { handleIssueFailure } from "../lib/label_failure.ts";
import { buildHandoverNote } from "../lib/handover_note.ts";
import {
  buildPriorProgressNote,
  readHandoverNote,
} from "../lib/handover_prompt_note.ts";
import { handoverFilePath } from "../lib/preserved_wip_branch.ts";
import { writeExecutableScript } from "../lib/executable_script.ts";
import {
  commitFile,
  git,
  gitOk,
  type GitRepoFixture,
  setupGitRepoFixture,
} from "./support/git_repo_fixture.ts";
import {
  NO_HOST_GIT_CONFIG,
  runShieldedGit,
} from "./support/no_host_git_config.ts";

const ISSUE = 6086;
const REPO = "org/repo";
const BRANCH = "issue-6086-finished-work";
const REFUSAL =
  "host disk below its floor — host 29.3 GB free, floor 46.0 GB " +
  "(Issue #3178) Parked as infrastructure (Issue #4360).";

interface Harness {
  ctx: IssueContext;
  state: PhaseState;
  deps: WorkerDeps;
  fixture: GitRepoFixture;
  /** HEAD of the finished, unpushed work. */
  finishedSha: string;
  agentCalls: () => number;
  prCreates: () => number;
  errors: string[];
}

/** A clone whose finished commit is ahead of what the remote branch holds. */
async function harness(
  gateError: (clone: string) => PrePushGateBlockedError,
  agentError: Error,
): Promise<Harness> {
  const fixture = await setupGitRepoFixture("completion_park_6086_");
  const clone = fixture.clone;
  await gitOk(["checkout", "-b", BRANCH], clone);
  const startSha = (await gitOk(["rev-parse", "HEAD"], clone)).trim();
  await commitFile(clone, "part.ts", "export const part = 1;\n", "part");
  await gitOk(["push", "-u", "origin", BRANCH], clone);
  const finishedSha = await commitFile(
    clone,
    "finished.ts",
    "export const finished = true;\n",
    "finish the work",
  );
  let agentCalls = 0;
  let prCreates = 0;
  const errors: string[] = [];
  const config = buildDefaultWorkerConfig();
  config.infraRetryBackoffMs = 1;
  config.workDir = `${fixture.root}/work`;
  const deps = createMockDeps(
    {
      logger: { error: (message: string) => errors.push(message) },
      claude: {
        runClaudeWithRetry: () => {
          agentCalls++;
          return Promise.resolve({ ok: false as const, error: agentError });
        },
      },
      github: {
        runGhCommand: (args: string[]) => {
          if (args[0] === "pr" && args[1] === "create") prCreates++;
          return Promise.resolve(args[0] === "pr" ? "[]" : "{}");
        },
      },
      git: {
        runGitCommand: runShieldedGit,
        commitAndPushPending: (branch: string, message: string, options) =>
          commitAndPushPending(branch, message, {
            ...options,
            env: { ...options?.env, ...NO_HOST_GIT_CONFIG },
          }),
        formatBranchChanges: () =>
          Promise.resolve({ runs: [], failures: [], committed: false }),
        gateUnpushedCommits: () =>
          Promise.resolve({ ok: false as const, error: gateError(clone) }),
      },
      pr: {
        findExistingPrForIssue: () =>
          Promise.resolve({ ok: false, error: new Error("none") }),
        findExistingPrForBranch: () =>
          Promise.resolve({ ok: false, error: new Error("none") }),
      },
    } as Parameters<typeof createMockDeps>[0],
  );
  return {
    ctx: {
      repo: REPO,
      issueNumber: ISSUE,
      issueTitle: "Finished work",
      issueBody: "",
      issueLabels: [],
      issueComments: "",
      githubUser: "testbot",
      config,
    },
    state: {
      branchName: BRANCH,
      baseBranch: "main",
      defaultBranch: "main",
      repoPath: clone,
      clarityStatus: "assessed_clear",
      claudeOutput: "",
      executeStartTime: Date.now() - 600_000,
      executeStartHeadSha: startSha,
      baselineQualityPassed: true,
      baselineQualityOutput: "",
    },
    deps,
    fixture,
    finishedSha,
    agentCalls: () => agentCalls,
    prCreates: () => prCreates,
    errors,
  };
}

const formatBlock = (clone: string) =>
  new PrePushGateBlockedError(
    "[PRE_PUSH_BLOCKED] cspell\n" +
      `${clone}/finished.ts:1:14 - Unknown word (finnished) {{ x }}\n` +
      "```\nend of output",
  );

/** Drive a phase result to the outcome, plan and callback it causes. */
function terminal(h: Harness, result: PhaseResult) {
  assert(result.status === "failure", `expected a release: ${result.status}`);
  const run: WorkOnIssueResult & { success: false; expectedSkip: boolean } = {
    category: result.category,
    ...(result.classification ? { classification: result.classification } : {}),
    success: false,
    expectedSkip: false,
    phase: "completion",
    reason: result.reason,
    timings: {},
  };
  const outcome = outcomeForResult(run, h.state, Date.now());
  return {
    outcome,
    applyLadder: planCodingFailure(run).applyLadder,
    parked: isParkedRun({
      result: "failure",
      outcome: callbackOutcomeFromRun({
        repo: REPO,
        issueNumber: ISSUE,
        result: "failure",
        startedAtEpochMs: 0,
        finishedAtEpochMs: 1,
        phase: "completion",
        outcome,
      }),
    }),
  };
}

/** A release comment for work that never reached the issue branch. */
function assertSaysLocalOnly(h: Harness, result: PhaseResult): void {
  const comment = renderRunOutcomeClause(terminal(h, result).outcome);
  assertStringIncludes(comment, "only in the local clone");
  for (const text of [comment, getFailureDiagnosis("host_disk")]) {
    assert(!/preserved on|holds the work in progress/.test(text), text);
  }
}

const remoteHas = async (h: Harness, sha: string): Promise<boolean> =>
  (await git(["merge-base", "--is-ancestor", sha, BRANCH], h.fixture.remote))
    .code === 0;

Deno.test("completion #6086 - a pre-push recovery turn refused at the disk floor parks the run with its commits and the gate's output on the branch", async () => {
  const h = await harness(formatBlock, new HostDiskParkError(REFUSAL, false));
  try {
    assertEquals(await remoteHas(h, h.finishedSha), false, "starts unpushed");
    const result = await workOnIssueCompletion(h.ctx, h.state, h.deps);
    assertEquals(h.agentCalls(), 1);

    const end = terminal(h, result);
    assertEquals(
      describeRunOutcome(end.outcome),
      "no_pr:host_disk:completion",
    );
    assertEquals(end.applyLadder, false, "the attempt is not charged");
    assertEquals(end.parked, true, "the failure callback stays quiet");
    assert(result.status === "failure");
    let ghCalls = 0;
    const labels = await handleIssueFailure({
      repo: REPO,
      issueNumber: ISSUE,
      githubUser: "testbot",
      failureMessage: result.reason,
      category: result.category,
    }, {
      ghCommandFn: () => {
        ghCalls++;
        return Promise.resolve("");
      },
    });
    assert(labels.ok && !labels.value.markedAsFailedOnce);
    assertEquals(ghCalls, 0, "no label or comment is written for a park");
    assertEquals(h.errors, [], "a protective park logs no ERROR line");

    assertEquals(await remoteHas(h, h.finishedSha), true, "work is preserved");
    assertEquals(h.state.preservedWip?.branch, BRANCH);
    assertStringIncludes(
      renderRunOutcomeClause(end.outcome),
      `branch \`${BRANCH}\` holds the work in progress`,
    );
    const note = await gitOk(
      ["show", `${BRANCH}:${handoverFilePath(ISSUE)}`],
      h.fixture.remote,
    );
    assertStringIncludes(note, "pre-push gate did not pass");
    assertStringIncludes(note, "\nfinished.ts:1:14 - Unknown word");
    assert(!note.includes(h.fixture.clone), "no host path in the note");
    assert(!note.includes("{{"), "Liquid is defused");
    assertStringIncludes(
      note,
      "\n````text\n",
      "the output cannot end its fence",
    );

    // What the next claim's agent is given.
    const read = await readHandoverNote(h.fixture.clone, ISSUE);
    assert(read.status === "found");
    assertStringIncludes(
      buildPriorProgressNote(ISSUE, read.content),
      "Unknown word (finnished)",
    );

    // Nothing says the gate passed, and no pull request was raised.
    assertStringIncludes(result.reason, "pre-push gate did not pass");
    assert(!result.reason.startsWith(PRE_PUSH_GATE_MARKER));
    assertEquals(h.prCreates(), 0);
  } finally {
    await h.fixture.cleanup();
  }
});

Deno.test("completion #6086 - finished commits are pushed even when the handover note cannot be written", async () => {
  const h = await harness(formatBlock, new HostDiskParkError(REFUSAL, false));
  try {
    // A file where the note's directory belongs makes the write fail.
    h.finishedSha = await commitFile(h.fixture.clone, "docs", "x\n", "docs");
    const result = await workOnIssueCompletion(h.ctx, h.state, h.deps);
    assert(result.status === "failure");
    assertEquals(result.category, "host_disk");
    assertEquals(await remoteHas(h, h.finishedSha), true);
  } finally {
    await h.fixture.cleanup();
  }
});

Deno.test("completion #6086 - commits the secret scan blocked are parked without being pushed", async () => {
  const h = await harness(
    () =>
      new PrePushGateBlockedError("[PRE_PUSH_BLOCKED] gitleaks: 1 finding", {
        cause: new PrePushSecretFindingError("gitleaks: 1 finding"),
      }),
    new HostDiskParkError(REFUSAL, false),
  );
  try {
    const result = await workOnIssueCompletion(h.ctx, h.state, h.deps);
    assert(result.status === "failure");
    assertEquals(result.category, "host_disk");
    assertEquals(await remoteHas(h, h.finishedSha), false);
    assertEquals(h.state.preservedWip, undefined);
    assertSaysLocalOnly(h, result);
  } finally {
    await h.fixture.cleanup();
  }
});

Deno.test("completion #6086 - a park whose preserving push is refused does not say the work is on the branch", async () => {
  const h = await harness(formatBlock, new HostDiskParkError(REFUSAL, false));
  try {
    await writeExecutableScript(
      `${h.fixture.remote}/hooks/pre-receive`,
      "#!/bin/sh\nexit 1\n",
    );
    const result = await workOnIssueCompletion(h.ctx, h.state, h.deps);
    assert(result.status === "failure");
    assertEquals(result.category, "host_disk");
    assertEquals(await remoteHas(h, h.finishedSha), false);
    assertSaysLocalOnly(h, result);
  } finally {
    await h.fixture.cleanup();
  }
});

Deno.test("completion #6086 - a gate block whose turn fails with enough disk is still a gate failure", async () => {
  const h = await harness(formatBlock, new Error("agent invocation failed"));
  try {
    const result = await workOnIssueCompletion(h.ctx, h.state, h.deps);
    const end = terminal(h, result);
    assertEquals(
      describeRunOutcome(end.outcome),
      "no_pr:pre_push_gate:completion",
    );
    assertEquals(end.applyLadder, true);
    assertEquals(end.parked, false);
    assertEquals(await remoteHas(h, h.finishedSha), false, "blocked");
    assertNotEquals(h.errors.length, 0);
  } finally {
    await h.fixture.cleanup();
  }
});

Deno.test("completion #6086 - a security-fix recovery turn refused at the disk floor parks the run and hands over the verdict", async () => {
  const h = await harness(formatBlock, new HostDiskParkError(REFUSAL, false));
  try {
    h.state.securityGateBlocks = [{
      missing: ["test-file-changed"],
      declarations: [],
      discrimination: null,
    }];
    const result = await recoverFromSecurityGateBlock(
      h.ctx,
      h.state,
      h.deps,
      () => Promise.reject(new Error("completion must not re-run")),
    );
    const end = terminal(h, result);
    assertEquals(
      describeRunOutcome(end.outcome),
      "no_pr:host_disk:completion",
    );
    assertEquals(await remoteHas(h, h.finishedSha), true);
    const read = await readHandoverNote(h.fixture.clone, ISSUE);
    assert(read.status === "found");
    assertStringIncludes(read.content, "security-fix gate did not pass");
  } finally {
    await h.fixture.cleanup();
  }
});

Deno.test("buildHandoverNote #6086 - a blocked gate's report survives the prompt's cut of a long note", () => {
  const note = buildHandoverNote({
    issueNumber: ISSUE,
    branch: BRANCH,
    cause: "host-disk-park",
    elapsedSeconds: 60,
    interruptedAtIso: "2026-12-22T07:00:00Z",
    dirtyFiles: [],
    wipCommitSubjects: Array.from({ length: 200 }, (_, i) => `commit ${i} did`),
    windDownNoticeDelivered: false,
    blockedGate: {
      name: "pre-push gate",
      output: "x".repeat(3_980) + " last-gate-line",
    },
  });
  assertStringIncludes(buildPriorProgressNote(ISSUE, note), "last-gate-line");
});
