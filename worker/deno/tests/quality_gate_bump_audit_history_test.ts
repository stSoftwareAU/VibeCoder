/**
 * The bump audit must never rewind published history (Issue #1714).
 *
 * `attemptBumpAudit` (Issue #1613) used to undo a `bump-deps.sh` bump with
 * `git reset --hard <beforeBumpSha>`, which also dropped every commit made
 * after the bump. Since the remediation loop commits and pushes its fix run
 * (Issue #1684) those later commits can already be on origin, so the reset
 * left the local branch BEHIND origin: `pushUnpushedCommits` then had
 * nothing to push and the PR was raised from a remote head that still
 * carried the bump the audit had just rejected.
 *
 * These tests replay that sequence against a real repository with a bare
 * origin, exactly as the worker's clone sees it: a bump commit, a pushed
 * remediation commit on top, a gate that still fails, and the audit. The
 * audit must undo the bump by moving history FORWARD (a revert), so the
 * pushed remediation commit stays an ancestor of HEAD and the branch is
 * ahead of origin — never behind it.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals } from "@std/assert";
import { workOnIssueQualityGate } from "../lib/phases/quality_gate_remediation_phase.ts";
import type { IssueContext, PhaseState } from "../lib/issue_worker_types.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { runGitCommand } from "../lib/git_timeout.ts";
import type { BumpInfo } from "../lib/bump_deps.ts";
import { DEPENDENCY_SELECTION_GATE_MARKER } from "../lib/failure_diagnosis.ts";
import {
  NO_HOST_GIT_CONFIG,
  NO_HOST_HOOKS_ARGS,
} from "./support/no_host_git_config.ts";

const BRANCH = "issue-1714-bump-audit";

const GIT_ENV = {
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const out = await new Deno.Command("git", {
    args: [...NO_HOST_HOOKS_ARGS, ...args],
    cwd,
    stdout: "piped",
    stderr: "piped",
    env: { ...GIT_ENV, ...NO_HOST_GIT_CONFIG },
  }).output();
  const stdout = new TextDecoder().decode(out.stdout);
  const stderr = new TextDecoder().decode(out.stderr);
  if (out.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${out.code}): ${stderr}`);
  }
  return stdout.trim();
}

/**
 * Give the repository its own committer identity.
 *
 * The test helper above passes `GIT_AUTHOR_*` / `GIT_COMMITTER_*` to the git
 * calls it makes itself, but the code under test runs `git revert` through
 * `runGitCommand` with no identity of its own. A CI runner has no global
 * `user.name` / `user.email`, so without a repo-local identity the revert
 * fails with "Please tell me who you are", the audit is skipped, and the
 * tests fail for a reason that has nothing to do with the audit.
 */
async function setLocalIdentity(cwd: string): Promise<void> {
  await git(cwd, "config", "user.name", "test");
  await git(cwd, "config", "user.email", "test@example.com");
}

async function commitFile(
  cwd: string,
  path: string,
  content: string,
  message: string,
): Promise<string> {
  await Deno.writeTextFile(`${cwd}/${path}`, content);
  await git(cwd, "add", "-A");
  await git(cwd, "commit", "-q", "-m", message);
  return await git(cwd, "rev-parse", "HEAD");
}

async function isAncestor(
  cwd: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  const out = await new Deno.Command("git", {
    args: [
      ...NO_HOST_HOOKS_ARGS,
      "merge-base",
      "--is-ancestor",
      ancestor,
      descendant,
    ],
    cwd,
    stdout: "null",
    stderr: "null",
    env: NO_HOST_GIT_CONFIG,
  }).output();
  return out.code === 0;
}

interface Scenario {
  root: string;
  clone: string;
  origin: string;
  /** HEAD before the bump commit — what `runBumpDeps` records. */
  beforeBumpSha: string;
  /** The bump commit itself. */
  bumpSha: string;
}

/**
 * Build the worker's view at the moment the audit runs, minus the
 * remediation commit (each test adds that itself so it can vary it):
 * origin with `main`, a clone on the issue branch with a substantive commit
 * followed by a `bump-deps.sh` bump commit, both pushed.
 */
async function buildScenario(): Promise<Scenario> {
  const root = await Deno.makeTempDir({ prefix: "vibe_1714_" });
  const origin = `${root}/origin.git`;
  const clone = `${root}/clone`;
  await Deno.mkdir(origin);
  await git(origin, "init", "-q", "--bare", "--initial-branch=main");

  const seed = `${root}/seed`;
  await Deno.mkdir(seed);
  await git(seed, "init", "-q", "--initial-branch=main");
  await setLocalIdentity(seed);
  await commitFile(seed, "package.json", '{"dep":"1.0.0"}\n', "initial");
  await git(seed, "remote", "add", "origin", origin);
  await git(seed, "push", "-q", "origin", "main");

  await git(root, "clone", "-q", origin, clone);
  await setLocalIdentity(clone);
  await git(clone, "checkout", "-q", "-b", BRANCH);
  const beforeBumpSha = await commitFile(
    clone,
    "feature.txt",
    "the substantive change\n",
    "feat: substantive change for issue #1714",
  );
  const bumpSha = await commitFile(
    clone,
    "package.json",
    '{"dep":"2.0.0"}\n',
    "chore: bump dependencies (issue #1714)",
  );
  await git(clone, "push", "-q", "-u", "origin", BRANCH);

  return { root, clone, origin, beforeBumpSha, bumpSha };
}

function makeContext(): IssueContext {
  return {
    repo: "org/repo",
    issueNumber: 1714,
    issueTitle: "Bump audit rewinds published history",
    issueBody: "",
    issueLabels: ["bug"],
    issueComments: "",
    githubUser: "vibe-worker",
    config: buildDefaultWorkerConfig(),
  };
}

function makeState(
  repoPath: string,
  bumpInfo: BumpInfo,
): PhaseState {
  return {
    branchName: BRANCH,
    baseBranch: "main",
    defaultBranch: "main",
    repoPath,
    clarityStatus: "not_assessed",
    claudeOutput: "",
    executeStartTime: 0,
    baselineQualityPassed: true,
    baselineQualityOutput: "",
    bumpInfo,
  };
}

function appliedBump(s: Scenario, withSha = true): BumpInfo {
  return {
    status: "applied",
    files: ["package.json"],
    output: "bumped dep 1.0.0 -> 2.0.0",
    ...(withSha ? { sha: s.bumpSha } : {}),
    beforeBumpSha: s.beforeBumpSha,
  };
}

interface RunOptions {
  /** Gate verdicts in order; the last one is reused once exhausted. */
  verdicts: boolean[];
  /** What the fix run does to the clone (the #1684 commit-and-push). */
  fixRun: (clone: string) => Promise<void>;
  /** Wraps the real git runner, to make one command misbehave. */
  git?: typeof runGitCommand;
  /** Runs inside the gate, before its verdict (e.g. to dirty the tree). */
  onGate?: (gateRun: number) => Promise<void>;
}

interface RunOutcome {
  status: string;
  reason?: string;
  handleIssueFailureCalled: boolean;
  gateRuns: number;
  /** Times the paid repair agent ran. */
  agentRuns: number;
  category?: string;
  /** Warning messages, each with the stringified `error` it carried. */
  warnings: Array<{ message: string; error: string }>;
}

async function runAudit(
  s: Scenario,
  state: PhaseState,
  opts: RunOptions,
): Promise<RunOutcome> {
  let gateRuns = 0;
  let agentRuns = 0;
  let handleIssueFailureCalled = false;
  const warnings: Array<{ message: string; error: string }> = [];
  const deps = createMockDeps({
    quality: {
      runQualityGate: async () => {
        const verdict = opts.verdicts[gateRuns] ??
          opts.verdicts[opts.verdicts.length - 1] ?? false;
        await opts.onGate?.(gateRuns);
        gateRuns++;
        return await Promise.resolve({
          ok: true,
          value: {
            checks: [],
            summary: { text: verdict ? "passed" : "failed", passed: verdict },
            passed: verdict,
            output: verdict ? "all good" : "lint error",
          },
        });
      },
    },
    git: { runGitCommand: opts.git ?? runGitCommand },
    claude: {
      runClaudeWithRetry: (async () => {
        agentRuns++;
        // The repair commits and pushes DURING this run's agent call.
        await opts.fixRun(s.clone);
        return {
          ok: true,
          value: { exitCode: 0, output: "fixed", timedOut: false },
        };
      }) as never,
    },
    github: {
      handleIssueFailure: (() => {
        handleIssueFailureCalled = true;
        return Promise.resolve({
          ok: true,
          value: {
            markedAsFailed: false,
            markedAsFailedOnce: true,
            failureCategory: "unknown",
            isInfrastructure: false,
          },
        });
      }) as never,
    },
  });
  const baseWarn = deps.logger.warn.bind(deps.logger);
  deps.logger.warn = ((msg: string, ctx?: unknown) => {
    const error = ctx && typeof ctx === "object" && "error" in ctx
      ? String((ctx as { error: unknown }).error)
      : "";
    warnings.push({ message: msg, error });
    baseWarn(msg, ctx as never);
  }) as typeof deps.logger.warn;

  const result = await workOnIssueQualityGate(makeContext(), state, deps);
  return {
    status: result.status,
    reason: result.status === "failure" ? result.reason : undefined,
    handleIssueFailureCalled,
    gateRuns,
    agentRuns,
    category: result.status === "failure" ? result.category : undefined,
    warnings,
  };
}

/** The #1684 fix run: edit, commit and PUSH — the commit reaches origin. */
async function fixRunCommitsAndPushes(clone: string): Promise<string> {
  const sha = await commitFile(
    clone,
    "lint-fix.txt",
    "lint fixed\n",
    "fix: apply quality-gate fixes for issue #1714",
  );
  await git(clone, "push", "-q", "origin", BRANCH);
  return sha;
}

// =============================================================================
// The live scenario: bump, pushed remediation commit, gate still fails,
// audit exonerates the branch without the bump.
// =============================================================================

Deno.test(
  "bump audit - a pushed remediation commit survives the audit and the branch ends AHEAD of origin, not behind it (Issue #1714)",
  async () => {
    const s = await buildScenario();
    try {
      let fixSha = "";
      const state = makeState(s.clone, appliedBump(s));
      // Gate: fail (initial), fail (pre-repair fallback, no repair yet),
      // fail (after the pushed repair, with the bump), pass (post-repair
      // audit — the repair only passes without the bump).
      const outcome = await runAudit(s, state, {
        verdicts: [false, false, false, true],
        fixRun: async (clone) => {
          fixSha = await fixRunCommitsAndPushes(clone);
        },
      });

      assertEquals(outcome.status, "continue", outcome.reason);
      assertEquals(state.bumpInfo?.status, "rejected_by_audit");
      assert(
        state.bumpInfo?.rejectionReason,
        "audit must still record why the bump was dropped",
      );
      assertEquals(
        outcome.gateRuns,
        4,
        "initial, pre-repair fallback, repair and post-repair audit checks run",
      );
      // The bump is gone from the tree the PR will carry ...
      assertEquals(
        await Deno.readTextFile(`${s.clone}/package.json`),
        '{"dep":"1.0.0"}\n',
        "audit must undo the bump's changes",
      );
      // ... and the substantive change is still there.
      assertEquals(
        await Deno.readTextFile(`${s.clone}/feature.txt`),
        "the substantive change\n",
      );

      // No rewind: the pushed remediation commit is still an ancestor of
      // HEAD, and so is the bump commit (history only moved forward).
      const head = await git(s.clone, "rev-parse", "HEAD");
      assert(
        await isAncestor(s.clone, fixSha, head),
        "the pushed remediation commit must remain in the branch's history",
      );
      assert(
        await isAncestor(s.clone, s.bumpSha, head),
        "history must move forward — the bump is reverted, not erased",
      );

      // The remote head must be an ancestor of local HEAD, so the branch is
      // AHEAD of origin and pushUnpushedCommits has the revert to push. Being
      // behind is exactly the #1714 failure: nothing to push, and the PR is
      // raised from a remote head that still carries the bump.
      const remoteHead = await git(s.clone, "rev-parse", `origin/${BRANCH}`);
      assert(
        await isAncestor(s.clone, remoteHead, head),
        `local HEAD ${head} must descend from origin/${BRANCH} ${remoteHead}`,
      );
      const behind = await git(
        s.clone,
        "rev-list",
        "--count",
        `HEAD..origin/${BRANCH}`,
      );
      assertEquals(behind, "0", "the branch must not be behind origin");
      const ahead = await git(
        s.clone,
        "rev-list",
        "--count",
        `origin/${BRANCH}..HEAD`,
      );
      assertEquals(ahead, "1", "exactly the audit's revert is unpushed");

      // The working tree is clean — the revert is a commit, not a dirty tree
      // the completion phase's rebase would decline.
      assertEquals(await git(s.clone, "status", "--porcelain"), "");
    } finally {
      await Deno.remove(s.root, { recursive: true });
    }
  },
);

// =============================================================================
// The other direction: the audit does NOT exonerate the branch. The audit's
// own revert must be undone, the pushed remediation commit must still be
// HEAD, and the failure is reported as before.
// =============================================================================

Deno.test(
  "bump audit - when quality still fails without the bump, the revert is undone and the pushed head is restored (Issue #1714)",
  async () => {
    const s = await buildScenario();
    try {
      let fixSha = "";
      const state = makeState(s.clone, appliedBump(s));
      const outcome = await runAudit(s, state, {
        verdicts: [false],
        fixRun: async (clone) => {
          fixSha = await fixRunCommitsAndPushes(clone);
        },
      });

      assertEquals(outcome.status, "failure");
      assertEquals(state.bumpInfo?.status, "applied");
      assertEquals(outcome.handleIssueFailureCalled, true);
      assertEquals(
        outcome.gateRuns,
        4,
        "initial, pre-repair fallback, repair and post-repair audit checks run",
      );

      // HEAD is exactly the pushed remediation commit: the audit's revert is
      // gone, and nothing published was rewound.
      assertEquals(await git(s.clone, "rev-parse", "HEAD"), fixSha);
      assertEquals(
        await git(s.clone, "rev-parse", `origin/${BRANCH}`),
        fixSha,
      );
      // The bump is back in the tree, as the failure report expects.
      assertEquals(
        await Deno.readTextFile(`${s.clone}/package.json`),
        '{"dep":"2.0.0"}\n',
      );
      assertEquals(await git(s.clone, "status", "--porcelain"), "");
    } finally {
      await Deno.remove(s.root, { recursive: true });
    }
  },
);

// =============================================================================
// bumpInfo.sha missing: the bump commit is derived from beforeBumpSha.
// =============================================================================

Deno.test(
  "bump audit - without a recorded bump SHA the bump commit is derived from beforeBumpSha and still reverted forward (Issue #1714)",
  async () => {
    const s = await buildScenario();
    try {
      let fixSha = "";
      const state = makeState(s.clone, appliedBump(s, false));
      const outcome = await runAudit(s, state, {
        verdicts: [false, false, false, true],
        fixRun: async (clone) => {
          fixSha = await fixRunCommitsAndPushes(clone);
        },
      });

      assertEquals(outcome.status, "continue", outcome.reason);
      assertEquals(state.bumpInfo?.status, "rejected_by_audit");
      assertEquals(
        await Deno.readTextFile(`${s.clone}/package.json`),
        '{"dep":"1.0.0"}\n',
      );
      const head = await git(s.clone, "rev-parse", "HEAD");
      assert(await isAncestor(s.clone, fixSha, head));
      assertEquals(
        await git(s.clone, "rev-list", "--count", `HEAD..origin/${BRANCH}`),
        "0",
      );
    } finally {
      await Deno.remove(s.root, { recursive: true });
    }
  },
);

// =============================================================================
// The revert cannot apply cleanly (the fix run rewrote the bumped lines):
// the audit is skipped, the revert is aborted, and nothing is rewound.
// =============================================================================

Deno.test(
  "bump audit - a conflicting revert is aborted, the audit is skipped and the pushed head is untouched (Issue #1714)",
  async () => {
    const s = await buildScenario();
    try {
      let fixSha = "";
      const state = makeState(s.clone, appliedBump(s));
      const outcome = await runAudit(s, state, {
        // Initial, pre-repair fallback and post-repair gate fail; the
        // post-repair audit's revert conflicts, so the passing fourth
        // verdict must never be reached.
        verdicts: [false, false, false, true],
        fixRun: async (clone) => {
          fixSha = await commitFile(
            clone,
            "package.json",
            '{"dep":"2.0.1"}\n',
            "fix: pin the bumped dependency differently",
          );
          await git(clone, "push", "-q", "origin", BRANCH);
        },
      });

      assertEquals(outcome.status, "failure");
      assertEquals(
        outcome.gateRuns,
        3,
        "post-repair audit rerun must be skipped",
      );
      assertEquals(state.bumpInfo?.status, "applied");
      assertEquals(outcome.handleIssueFailureCalled, true);
      // The audit must have been skipped because the revert CONFLICTED —
      // not because git could not commit at all (a missing identity also
      // skips the audit and would make this test pass for the wrong reason).
      const skipped = outcome.warnings.find((w) =>
        w.message.includes("did not apply cleanly")
      );
      assert(skipped, "the skipped audit must be logged");
      assert(
        /conflict/i.test(skipped.error),
        `the revert must have failed on a conflict, got: ${skipped.error}`,
      );

      assertEquals(await git(s.clone, "rev-parse", "HEAD"), fixSha);
      assertEquals(
        await git(s.clone, "status", "--porcelain"),
        "",
        "the aborted revert must leave a clean tree",
      );
      assertEquals(
        await Deno.readTextFile(`${s.clone}/package.json`),
        '{"dep":"2.0.1"}\n',
      );
    } finally {
      await Deno.remove(s.root, { recursive: true });
    }
  },
);

Deno.test("bump audit - restore optional graph before paid repair and keep unrelated failures blocking", async () => {
  for (const unrelated of [false, true]) {
    const s = await buildScenario();
    try {
      const state = makeState(s.clone, appliedBump(s));
      let agents = 0;
      let gates = 0;
      const deps = createMockDeps({
        git: { runGitCommand },
        quality: {
          runQualityGate: async () => {
            gates++;
            const graph = await Deno.readTextFile(`${s.clone}/package.json`);
            const passed = !unrelated && graph === '{"dep":"1.0.0"}\n';
            return {
              ok: true,
              value: {
                checks: [],
                summary: { text: passed ? "passed" : "failed", passed },
                passed,
                output: passed
                  ? "passed"
                  : "assertion failed in supported behaviour",
              },
            };
          },
        },
        claude: {
          runClaudeWithRetry: (() => {
            agents++;
            return Promise.resolve({
              ok: false,
              error: new Error("repair did not fix the unrelated failure"),
            });
          }) as never,
        },
      });
      const result = await workOnIssueQualityGate(makeContext(), state, deps);
      assertEquals(result.status, unrelated ? "failure" : "continue");
      assertEquals(agents, unrelated ? 1 : 0);
      // Unrelated failure: initial, pre-repair fallback, repair and the
      // post-repair audit all run; the bump stays because none passes.
      assertEquals(gates, unrelated ? 4 : 2);
      assertEquals(
        await Deno.readTextFile(`${s.clone}/package.json`),
        unrelated ? '{"dep":"2.0.0"}\n' : '{"dep":"1.0.0"}\n',
      );
      assertEquals(
        await Deno.readTextFile(`${s.clone}/feature.txt`),
        "the substantive change\n",
      );
    } finally {
      await Deno.remove(s.root, { recursive: true });
    }
  }
});

// =============================================================================
// Refusals of `attemptBumpAudit` (PR #5858 review): each runs the real
// `workOnIssueQualityGate` against a real repository.
// =============================================================================

Deno.test(
  "bump audit - an unclean working tree refuses the rollback: bump, HEAD and the file stay, and the agent repair still runs",
  async () => {
    for (
      const dirty of [
        { name: "untracked", path: "scratch.txt", content: "mine\n" },
        { name: "modified", path: "feature.txt", content: "edited by hand\n" },
      ]
    ) {
      const s = await buildScenario();
      try {
        await Deno.writeTextFile(`${s.clone}/${dirty.path}`, dirty.content);
        const headBefore = await git(s.clone, "rev-parse", "HEAD");
        const state = makeState(s.clone, appliedBump(s));
        const outcome = await runAudit(s, state, {
          verdicts: [false],
          fixRun: () => Promise.resolve(),
        });

        // Refused at the pre-repair fallback and again after the repair, so
        // the gate runs only for the initial check and the repaired check.
        assertEquals(outcome.status, "failure", dirty.name);
        assertEquals(outcome.gateRuns, 2, dirty.name);
        assertEquals(outcome.agentRuns, 1, `${dirty.name}: repair still runs`);
        assertEquals(outcome.handleIssueFailureCalled, true, dirty.name);
        assertEquals(state.bumpInfo?.status, "applied", dirty.name);
        assertEquals(await git(s.clone, "rev-parse", "HEAD"), headBefore);
        assertEquals(
          await Deno.readTextFile(`${s.clone}/${dirty.path}`),
          dirty.content,
          `${dirty.name}: uncommitted work must survive`,
        );
        assert(
          outcome.warnings.some((w) =>
            w.message.includes("working tree is not verified clean")
          ),
          `${dirty.name}: the refusal is logged`,
        );
      } finally {
        await Deno.remove(s.root, { recursive: true });
      }
    }
  },
);

Deno.test(
  "bump audit - a recheck that dirties the tree fails the run as dependency_selection before any paid repair",
  async () => {
    const s = await buildScenario();
    try {
      const state = makeState(s.clone, appliedBump(s));
      const outcome = await runAudit(s, state, {
        verdicts: [false, true],
        fixRun: () => Promise.resolve(),
        // Gate run 1 is the pre-repair fallback recheck.
        onGate: async (n) => {
          if (n === 1) {
            await Deno.writeTextFile(`${s.clone}/gate-output.tmp`, "x\n");
          }
        },
      });

      assertEquals(outcome.status, "failure");
      assertEquals(outcome.category, "dependency_selection");
      assert(
        outcome.reason?.startsWith(DEPENDENCY_SELECTION_GATE_MARKER) &&
          outcome.reason.includes("unverified or dirty working tree"),
        outcome.reason,
      );
      assertEquals(outcome.agentRuns, 0, "no paid repair on a dirty tree");
      // The quality-failure report is skipped, and the bump is not recorded
      // as rejected: the run stops with the audit's revert commit local on HEAD.
      assertEquals(outcome.handleIssueFailureCalled, false);
      assertEquals(state.bumpInfo?.status, "applied");
      assertEquals(
        (await git(s.clone, "log", "-1", "--format=%s")).startsWith("Revert"),
        true,
      );
      assertEquals(
        await git(s.clone, "rev-parse", `origin/${BRANCH}`),
        s.bumpSha,
        "nothing was pushed",
      );
    } finally {
      await Deno.remove(s.root, { recursive: true });
    }
  },
);

Deno.test(
  "bump audit - a failed restore of the pre-audit HEAD fails the run as dependency_selection and skips the quality-failure report",
  async () => {
    const s = await buildScenario();
    try {
      const state = makeState(s.clone, appliedBump(s));
      const outcome = await runAudit(s, state, {
        verdicts: [false],
        fixRun: () => Promise.resolve(),
        git: ((args: string[], options?: never) =>
          args[0] === "reset"
            ? Promise.resolve({
              ok: true,
              value: { code: 1, stdout: "", stderr: "fatal: reset refused" },
            })
            : runGitCommand(args, options)) as typeof runGitCommand,
      });

      assertEquals(outcome.status, "failure");
      assertEquals(outcome.category, "dependency_selection");
      assert(
        outcome.reason?.startsWith(DEPENDENCY_SELECTION_GATE_MARKER) &&
          outcome.reason.includes("could not restore the pre-audit HEAD"),
        outcome.reason,
      );
      assertEquals(outcome.agentRuns, 0, "automatic repair stopped");
      assertEquals(outcome.handleIssueFailureCalled, false);
      assertEquals(state.bumpInfo?.status, "applied");
      assertEquals(
        (await git(s.clone, "log", "-1", "--format=%s")).startsWith("Revert"),
        true,
        "the failed reset leaves the audit's revert on HEAD",
      );
    } finally {
      await Deno.remove(s.root, { recursive: true });
    }
  },
);
