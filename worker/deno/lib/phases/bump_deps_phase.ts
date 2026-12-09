/**
 * Phase 3.5 — Dependency bump (Issue #1613).
 *
 * Slots between Phase 3 (Execute Claude) and Phase 4 (Quality Gate). If
 * the repository provides a `bump-deps.sh` at its root, run it once,
 * commit any modifications it produces, and stash the outcome on
 * `state.bumpInfo` so the quality-gate audit and the completion phase
 * can act on it.
 *
 * Backwards compatible: when no `bump-deps.sh` exists the phase is a
 * no-op and the worker behaves exactly as before. It is also a deliberate
 * no-op on a milestone child run (Issue #1775) — see `workOnIssueBumpDeps`.
 *
 * The script's environment carries:
 *   - `GH_TOKEN_HAS_WORKFLOW_SCOPE` — sourced from the same env var
 *     `run_core.sh` already exports (Issue #1612). Defaults to `false`.
 *   - `VIBE_BUMP_QUARANTINE_HOURS` — quarantine window for external
 *     publishes. Defaults to `24`.
 *
 * Australian English used throughout (behaviour, organisation, etc.).
 */

import type {
  IssueContext,
  PhaseResult,
  PhaseState,
} from "../issue_worker_types.ts";
import type { WorkerDeps } from "../issue_worker_wiring.ts";
import {
  BUMP_OUTPUT_TAIL_LINES,
  type BumpDepsDeps,
  type BumpInfo,
  bumpScriptPath,
  DEFAULT_BUMP_QUARANTINE_HOURS,
  DEFAULT_BUMP_SCRIPT_NAME,
  runBumpDeps,
} from "../bump_deps.ts";
import {
  bumpScriptStreakPath,
  clearBumpScriptStreak,
  recordBumpScriptRejection,
} from "../bump_script_failure_streak.ts";
import {
  addReplacedCrateVersions,
  auditBumpDiff,
  type BumpAgeDeps,
  defaultBumpAgeDeps,
  unreadableBumpAgeAudit,
} from "../bump_age_audit.ts";
import { readConfinedTextFile } from "../configured_dependency_age.ts";
import {
  readRepoConfiguredDependencyAge,
  readRepoTextFile,
} from "../configured_dependency_age.ts";
import {
  type BumpCargoSelectionDeps,
  defaultBumpCargoSelectionDeps,
  MAX_CARGO_FILE_BYTES,
  qualifyCargoRefresh,
} from "../bump_cargo_selection.ts";
import { assertNever } from "../assert_never.ts";
import type { Result } from "../../types.ts";
import {
  classifyStagedPath,
  gitignoreReallowed,
} from "../pre_commit_safety.ts";
import { detectTool } from "../quality_helpers.ts";
import { commandOutputWithTimeout } from "../subprocess_timeout.ts";
import { prependExecutableDir } from "../path_bootstrap.ts";
import { type EnvLookup, processEnvLookup } from "../env_lookup.ts";
import { buildUntrustedCommandEnv } from "../untrusted_command_env.ts";

/** A repository `bump-deps.sh` gets minutes. A hang is a failed bump, not a pass. */
const BUMP_SCRIPT_TIMEOUT_MS = 20 * 60 * 1000;

/**
 * Build the subprocess environment for `bump-deps.sh`, guaranteeing the
 * resolved `deno` binary's directory is on PATH (Issue #3532).
 *
 * On unattended launchd/cron hosts Deno is installed at `~/.deno/bin/deno`,
 * which the inherited PATH may not include. Per-repo bump scripts that
 * resolve `deno` from PATH (correctly, fail-loud per Issue #3234) would
 * then abort with "deno is required" and the bump would be silently
 * reverted. Prepending the directory of the same `deno` the worker uses
 * keeps those scripts working.
 *
 * Pure and exported so the wiring is covered by a regression test.
 *
 * @param baseEnv - The inherited parent environment (e.g. `Deno.env.toObject()`).
 * @param bumpEnv - Bump-specific variables to layer on top.
 * @param denoPath - Absolute path to the resolved `deno`, or `undefined`
 *   when it could not be located (PATH is then left as inherited).
 */
export function buildBumpScriptEnv(
  baseEnv: Record<string, string>,
  bumpEnv: Record<string, string>,
  denoPath: string | undefined,
): Record<string, string> {
  const merged = { ...baseEnv, ...bumpEnv };
  if (denoPath) {
    merged.PATH = prependExecutableDir(merged.PATH ?? "", denoPath);
  }
  return merged;
}

/**
 * Build the production `BumpDepsDeps` from the worker `deps` aggregate.
 * Exposed as a separate function so phase tests can inject a stub.
 *
 * `ageDeps` resolves dependency publish times for the quarantine
 * verification (Issue #3659); tests inject a fake so the wiring is
 * covered with no network access.
 */
export function createBumpDepsRuntimeDeps(
  deps: WorkerDeps,
  ageDeps: BumpAgeDeps = defaultBumpAgeDeps(),
  scriptTimeoutMs: number = BUMP_SCRIPT_TIMEOUT_MS,
  cargoDeps?: BumpCargoSelectionDeps,
): BumpDepsDeps {
  const runtime: BumpDepsDeps = {
    fileExists: async (path: string): Promise<boolean> => {
      try {
        const stat = await Deno.stat(path);
        return stat.isFile;
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) return false;
        throw error;
      }
    },

    runScript: async (cwd, scriptPath, env) => {
      try {
        // Resolve the same `deno` the worker uses and ensure its directory
        // is on PATH so per-repo bump scripts resolving `deno` from PATH
        // find it on unattended hosts (Issue #3532).
        const denoResult = await detectTool("deno");
        const denoPath = denoResult.ok ? denoResult.value : undefined;
        const result = await commandOutputWithTimeout("bash", {
          args: [scriptPath],
          cwd,
          stdout: "piped",
          stderr: "piped",
          stdin: "null",
          // `bump-deps.sh` is supplied by the target repository, so it is
          // code the worker did not write. Its environment is BUILT from the
          // allowlist rather than inherited (Issues #572, #1214) — the
          // bump-specific values and the resolved deno's directory are then
          // layered on, so the script still has PATH/HOME/DENO_DIR but no
          // credential is in scope for it to echo.
          env: buildBumpScriptEnv(buildUntrustedCommandEnv(), env, denoPath),
          clearEnv: true,
          timeoutMs: scriptTimeoutMs,
        });
        const stdout = new TextDecoder().decode(result.stdout);
        const stderr = new TextDecoder().decode(result.stderr);
        return { exitCode: result.code, output: stdout + stderr };
      } catch (err) {
        return {
          exitCode: 1,
          output: `Failed to spawn bump-deps.sh: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    },

    checkpointWorkingTree: async (cwd, issueNumber) => {
      const files = await runtime.getModifiedFiles(cwd);
      if (files.length === 0) return { ok: true, value: undefined };
      const saved = await runtime.commitFiles(
        cwd,
        files,
        `chore: checkpoint deliberate changes before optional dependency refresh${
          issueNumber ? ` (Issue #${issueNumber})` : ""
        }`,
      );
      return saved.ok ? { ok: true, value: undefined } : saved;
    },

    getModifiedFiles: async (cwd: string): Promise<string[]> => {
      const files = new Set<string>();
      for (
        const args of [
          ["diff", "--no-renames", "--name-only", "-z", "HEAD", "--"],
          ["ls-files", "--others", "--exclude-standard", "-z"],
        ]
      ) {
        const result = await deps.git.runGitCommand(args, { cwd });
        if (!result.ok || result.value.code !== 0) {
          throw new Error(
            `Cannot inventory dependency refresh files: ${
              result.ok ? result.value.stderr : result.error.message
            }`,
          );
        }
        for (const file of result.value.stdout.split("\0")) {
          if (file.length > 0) files.add(file);
        }
      }
      return [...files];
    },

    revertWorkingTree: async (cwd: string, files: string[]): Promise<void> => {
      if (files.length === 0) return;
      // All deliberate edits were committed before refresh. Restore only
      // tracked bump paths; clean only new paths the bump itself created.
      const listed = await deps.git.runGitCommand(["ls-files", "-z"], { cwd });
      if (!listed.ok || listed.value.code !== 0) {
        throw new Error(
          "Cannot inventory tracked files for dependency rollback",
        );
      }
      const base = await deps.git.runGitCommand([
        "ls-tree",
        "-r",
        "--name-only",
        "-z",
        "HEAD",
      ], { cwd });
      if (!base.ok || base.value.code !== 0) {
        throw new Error(
          "Cannot inventory the saved dependency graph for rollback",
        );
      }
      const tracked = new Set([
        ...listed.value.stdout.split("\0"),
        ...base.value.stdout.split("\0"),
      ]);
      const groups = [
        [
          "restore",
          "--source=HEAD",
          "--staged",
          "--worktree",
          "--",
          ...files.filter((f) => tracked.has(f)),
        ],
        ["clean", "-f", "--", ...files.filter((f) => !tracked.has(f))],
      ];
      for (const args of groups) {
        if (args.length === (args[0] === "restore" ? 5 : 3)) continue;
        const result = await deps.git.runGitCommand([
          "--literal-pathspecs",
          ...args,
        ], { cwd });
        if (!result.ok || result.value.code !== 0) {
          throw new Error(
            `Dependency rollback failed: ${
              result.ok ? result.value.stderr : result.error.message
            }`,
          );
        }
      }
      if ((await runtime.getModifiedFiles(cwd)).length > 0) {
        throw new Error(
          "Dependency rollback did not restore the saved working graph",
        );
      }
    },

    getHeadSha: async (cwd: string): Promise<Result<string>> => {
      const result = await deps.git.runGitCommand(
        ["rev-parse", "HEAD"],
        { cwd },
      );
      if (!result.ok || result.value.code !== 0) {
        return {
          ok: false,
          error: result.ok ? new Error(result.value.stderr) : result.error,
        };
      }
      const sha = result.value.stdout.trim();
      if (sha.length === 0) {
        return {
          ok: false,
          error: new Error("git rev-parse HEAD returned empty"),
        };
      }
      return { ok: true, value: sha };
    },

    commitFiles: async (
      cwd: string,
      files: string[],
      message: string,
    ): Promise<Result<string>> => {
      // Check before staging, including the repo's existing hidden-path exceptions.
      const violations = files.filter((f) =>
        classifyStagedPath(f) === "violation"
      );
      const exempt = await gitignoreReallowed({
        violations,
        options: { cwd },
        run: deps.git.runGitCommand,
      });
      if (violations.some((f) => !exempt.has(f))) {
        return {
          ok: false,
          error: new Error(
            "Dependency refresh refused to commit unsafe paths",
          ),
        };
      }
      // Stage only the files the caller names (the bump's own files, or the
      // deliberate working-tree changes being checkpointed). Avoid `git add -A`
      // so we never sweep in anything else.
      const add = await deps.git.runGitCommand(
        ["--literal-pathspecs", "add", "--", ...files],
        { cwd },
      );
      if (!add.ok || add.value.code !== 0) {
        return {
          ok: false,
          error: add.ok ? new Error(add.value.stderr) : add.error,
        };
      }
      const commit = await deps.git.runGitCommand(
        ["commit", "-m", message],
        { cwd },
      );
      if (!commit.ok || commit.value.code !== 0) {
        return {
          ok: false,
          error: commit.ok ? new Error(commit.value.stderr) : commit.error,
        };
      }
      const head = await deps.git.runGitCommand(
        ["rev-parse", "HEAD"],
        { cwd },
      );
      if (!head.ok) {
        return { ok: false, error: head.error };
      }
      return { ok: true, value: head.value.stdout.trim() };
    },

    readConfiguredAge: (repoPath) =>
      readRepoConfiguredDependencyAge(
        readRepoTextFile(repoPath),
        new Date(),
      ),

    qualifyGraph: (cwd, files, hours, cutoffMs) =>
      qualifyCargoRefresh(
        cwd,
        files,
        hours,
        cutoffMs,
        cargoDeps ?? defaultBumpCargoSelectionDeps(deps.git.runGitCommand),
      ),

    auditBumpedVersions: async (cwd, files, quarantineHours, cutoffMs) => {
      // Diff the bump's own files against HEAD so only the versions this
      // bump introduced are checked (Issue #3659).
      const diff = await deps.git.runGitCommand(
        ["diff", "HEAD", "--", ...files],
        { cwd },
      );
      if (!diff.ok) {
        // Fail loud, fail closed (Issue #3951): a bump we cannot inspect
        // is refused, not reported as compliant.
        deps.logger.warn(
          "bump-deps: could not read the bump diff — bump refused",
          { error: diff.error.message },
        );
        return unreadableBumpAgeAudit(diff.error.message);
      }
      // The crates a bump dropped decide whether a new version replaces a
      // yanked release. Unreadable lockfiles only forgo that exemption.
      const replaced = new Map<string, string[]>();
      for (
        const file of files.filter((f) =>
          f === "Cargo.lock" || f.endsWith("/Cargo.lock")
        )
      ) {
        try {
          const base = await deps.git.runGitCommand(
            ["show", `HEAD:${file}`],
            { cwd },
          );
          if (!base.ok || base.value.code !== 0) continue;
          addReplacedCrateVersions(
            base.value.stdout,
            await readConfinedTextFile(cwd, file, MAX_CARGO_FILE_BYTES),
            replaced,
          );
        } catch (error) {
          deps.logger.warn(
            "bump-deps: replaced crates unknown; no yanked-release exemption",
            {
              file,
              error: error instanceof Error ? error.message : String(error),
            },
          );
        }
      }
      const result = await auditBumpDiff(
        diff.value.stdout,
        quarantineHours,
        ageDeps,
        cutoffMs,
        replaced,
      );
      for (const verdict of result.verdicts) {
        if (verdict.exemption) {
          deps.logger.info("bump-deps: security fix skips the quarantine", {
            reason: verdict.reason,
          });
        }
      }
      for (const verdict of result.indeterminate) {
        deps.logger.warn("bump-deps: release age unverified", {
          reason: verdict.reason,
        });
      }
      for (const line of result.unverifiable) {
        deps.logger.warn("bump-deps: dependency change refused", {
          file: line.file,
          reason: line.reason,
        });
      }
      return result;
    },
  };
  return runtime;
}

/**
 * Resolve `GH_TOKEN_HAS_WORKFLOW_SCOPE` from the environment exported by
 * `run_core.sh`. Treats anything other than `"true"` (case-insensitive)
 * as `false` — including the unset case — so a missing scope never
 * accidentally lets a script attempt workflow edits.
 *
 * @param env - Environment lookup (Issue #964); defaults to the process
 *   environment. Exported so the "anything but `true`" rule can be asserted
 *   directly against an injected map.
 */
export function readWorkflowScopeFromEnv(
  env: EnvLookup = processEnvLookup,
): boolean {
  const raw = env("GH_TOKEN_HAS_WORKFLOW_SCOPE");
  return typeof raw === "string" && raw.toLowerCase() === "true";
}

/**
 * Resolve the quarantine window (hours) from the environment. Falls
 * back to the documented default when the env var is unset, empty, or
 * not a positive integer.
 *
 * Issue #3649 / #3659 (SEC-a6cf30184e72): the guard rejected only
 * `parsed < 0`, so `VIBE_BUMP_QUARANTINE_HOURS=0` silently switched the
 * external supply-chain embargo off and propagated that to `bump-deps.sh`.
 * `parseInt` also swallowed trailing garbage, so `"0.5"` and `"0abc"` were
 * two more routes to the same zero. Only a bare positive integer is now
 * accepted; everything else is rejected loudly.
 *
 * @param env - Environment lookup (Issue #964); defaults to the process
 *   environment. Exported so the rejection rule can be asserted directly
 *   against an injected map.
 */
export function readQuarantineHoursFromEnv(
  env: EnvLookup = processEnvLookup,
): number {
  const raw = env("VIBE_BUMP_QUARANTINE_HOURS");
  if (typeof raw !== "string" || raw.length === 0) {
    return DEFAULT_BUMP_QUARANTINE_HOURS;
  }
  const parsed = /^\d+$/.test(raw.trim()) ? parseInt(raw, 10) : Number.NaN;
  if (!Number.isFinite(parsed) || parsed < 1) {
    console.error(
      `[bump-deps] Ignoring VIBE_BUMP_QUARANTINE_HOURS="${raw}" — the ` +
        `window must be a positive whole number of hours. Falling back to ` +
        `${DEFAULT_BUMP_QUARANTINE_HOURS}h so the external dependency ` +
        `embargo is not silently disabled.`,
    );
    return DEFAULT_BUMP_QUARANTINE_HOURS;
  }
  return parsed;
}

/**
 * Log a script rejection with the evidence an operator needs (Issue #207).
 *
 * Two lines: the one-line summary with its structured fields, then the
 * secret-redacted output tail as its own block. Before this, only the exit
 * status was logged, so a transient registry error and a script broken on
 * every run looked identical.
 */
function logScriptRejection(deps: WorkerDeps, info: BumpInfo): void {
  const [summary] = (info.rejectionReason ?? "").split("\n");
  deps.logger.warn("bump-deps: script rejected the bump", {
    reason: summary ?? "",
    files: info.files.length,
  });
  if (info.outputTail && info.outputTail.length > 0) {
    deps.logger.warn(
      `bump-deps: \`${DEFAULT_BUMP_SCRIPT_NAME}\` output tail ` +
        `(last ${BUMP_OUTPUT_TAIL_LINES} lines):\n${info.outputTail}`,
    );
  } else {
    deps.logger.warn(
      `bump-deps: \`${DEFAULT_BUMP_SCRIPT_NAME}\` produced no output — ` +
        `nothing to report beyond the exit status`,
    );
  }
}

/**
 * Count the rejection against the repo's streak and, at the threshold, file
 * one tracking issue against that repo (Issue #207). Best-effort: the
 * decision is logged, never thrown.
 */
async function trackScriptRejection(
  ctx: IssueContext,
  deps: WorkerDeps,
  statePath: string,
  info: BumpInfo,
): Promise<void> {
  const [summary] = (info.rejectionReason ?? "").split("\n");
  const decision = await recordBumpScriptRejection({
    statePath,
    report: {
      repo: ctx.repo,
      scriptName: DEFAULT_BUMP_SCRIPT_NAME,
      rejectionReason: summary ?? "",
      outputTail: info.outputTail ?? "",
      sourceIssueNumber: ctx.issueNumber,
    },
    ghFn: (args: string[]) => deps.github.runGhCommand(args),
    log: (message: string) => deps.logger.warn(message),
  });

  switch (decision.action) {
    case "filed":
      deps.logger.warn(
        "bump-deps: filed a tracking issue for a repeatedly failing bump " +
          "script",
        {
          repo: ctx.repo,
          issue: decision.issueNumber,
          consecutive: decision.count,
        },
      );
      break;
    case "already_open":
    case "already_filed":
      deps.logger.warn(
        "bump-deps: bump script still failing — tracking issue already open",
        {
          repo: ctx.repo,
          issue: decision.issueNumber ?? "unknown",
          consecutive: decision.count,
        },
      );
      break;
    case "gh_failed":
      deps.logger.warn(
        "bump-deps: could not surface the repeatedly failing bump script",
        { repo: ctx.repo, reason: decision.reason },
      );
      break;
    case "counted":
      deps.logger.warn("bump-deps: consecutive bump-script rejections", {
        repo: ctx.repo,
        consecutive: decision.count,
      });
      break;
    default:
      assertNever(decision);
  }
}

/**
 * Run the per-repo bump-deps script (if present) and record the outcome
 * on `state.bumpInfo` for downstream phases. Returns
 * `{ status: "continue" }` for every recorded outcome — rejections are
 * surfaced via PR comment by the completion phase rather than aborting the
 * worker run. The one exception is a refresh that cannot be rolled back (the
 * script committed its own changes, or `git restore`/`git clean` failed): that
 * returns a `dependency_selection` failure and the orchestrator stops the run.
 *
 * `streakStatePath` overrides where the per-repo rejection streak
 * (Issue #207) is persisted; it defaults to the worker's work directory and
 * an empty value disables streak tracking entirely (tests, CLI runs with no
 * work directory configured).
 *
 * `env` is the lookup for the two variables `run_core.sh` exports for this
 * phase (Issue #964). It defaults to the process environment, so production
 * wiring passes nothing; a test hands in a fixed map rather than mutating
 * the environment every parallel worker shares.
 */
export async function workOnIssueBumpDeps(
  ctx: IssueContext,
  state: PhaseState,
  deps: WorkerDeps,
  bumpDeps: BumpDepsDeps = createBumpDepsRuntimeDeps(deps),
  streakStatePath: string = ctx.config.workDir
    ? bumpScriptStreakPath(ctx.config.workDir)
    : "",
  env: EnvLookup = processEnvLookup,
): Promise<PhaseResult> {
  // Issue #1775: a milestone child PR targets `milestone/**`, and the default
  // branch's own PRs already bump the same lockfile lines — the every-cycle
  // sync carries those bumps down into the milestone branch. Bumping here as
  // well only rewrites those lines a second time, handing every child PR a
  // conflict against the sync for no new dependency versions. Skip the script
  // entirely and record why, so the PR says it was deliberate.
  //
  // Only when the repo actually has a script: a repo without one has no bump
  // to suppress, and a PR body claiming a skip there would assert something
  // that never happened. That case falls through to the `absent` path below.
  if (
    state.milestoneBranch &&
    await bumpDeps.fileExists(bumpScriptPath(state.repoPath))
  ) {
    deps.logger.info(
      "bump-deps: skipped — this run's PR targets a milestone branch",
      { milestoneBranch: state.milestoneBranch },
    );
    state.bumpInfo = {
      status: "skipped_milestone_child",
      files: [],
      output: "",
    };
    return { status: "continue" };
  }

  let info: BumpInfo;
  try {
    info = await runBumpDeps(
      {
        repoPath: state.repoPath,
        hasWorkflowScope: readWorkflowScopeFromEnv(env),
        quarantineHours: readQuarantineHoursFromEnv(env),
        issueNumber: ctx.issueNumber,
      },
      bumpDeps,
    );
  } catch (error) {
    // Fail closed: a script-authored commit or a failed rollback leaves a tree
    // the run cannot vouch for, so the orchestrator stops before the quality
    // gate. The message already opens with the dependency-selection marker.
    const reason = error instanceof Error ? error.message : String(error);
    deps.logger.error("bump-deps: refresh could not be rolled back; stopping", {
      reason,
    });
    return { status: "failure", category: "dependency_selection", reason };
  }

  state.bumpInfo = info;

  switch (info.status) {
    case "absent":
      // Backwards compatible — no script means no-op.
      if (streakStatePath) {
        await clearBumpScriptStreak(streakStatePath, ctx.repo);
      }
      break;
    case "noop":
      deps.logger.info("bump-deps: script ran with no changes");
      if (streakStatePath) {
        await clearBumpScriptStreak(streakStatePath, ctx.repo);
      }
      break;
    case "applied":
      deps.logger.info("bump-deps: bump committed", {
        files: info.files.length,
        sha: info.sha,
      });
      if (streakStatePath) {
        await clearBumpScriptStreak(streakStatePath, ctx.repo);
      }
      break;
    case "rejected_by_script":
      logScriptRejection(deps, info);
      // A refused checkpoint or failed HEAD capture never ran the script, so
      // it is not evidence of a bump-script fault.
      if (streakStatePath && info.scriptRan !== false) {
        await trackScriptRejection(ctx, deps, streakStatePath, info);
      }
      break;
    case "rejected_by_quarantine":
      // Changed files prove the script succeeded. An unreadable policy stops
      // it before execution, so that case cannot clear a prior script fault.
      if (streakStatePath && info.files.length > 0) {
        await clearBumpScriptStreak(streakStatePath, ctx.repo);
      }
      deps.logger.warn(
        "bump-deps: optional refresh refused by release-age or graph qualification",
        { reason: info.rejectionReason, files: info.files.length },
      );
      break;
    case "rejected_by_audit":
      // Set later by the quality-gate audit, never by this phase.
      break;
    case "skipped_milestone_child":
      // Set by the milestone-child early return above, which never reaches
      // `runBumpDeps` — unreachable here, listed to keep the switch total.
      break;
    default:
      assertNever(info.status);
  }

  return { status: "continue" };
}
