/**
 * Issue worker orchestrator — chains the per-phase modules under lib/phases/.
 *
 * The pipeline is: setup → clarity → baseline quality → execute Claude
 * → (handle no changes | quality gate → completion). Each phase lives
 * in its own module and is independently testable via dependency
 * injection through WorkerDeps. This file only stitches the phases
 * together and records per-phase timings.
 *
 * Shared types (`IssueContext`, `PhaseState`, `PhaseResult`,
 * `WorkOnIssueResult`) live in `issue_worker_types.ts` and are re-
 * exported from here for backwards compatibility with existing call
 * sites.
 *
 * Issue #965: Part of the Deno worker orchestration migration (#918).
 * Issue #1527: Split into per-phase modules so each file stays small.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  checkAlreadyLanded,
  formatStaleClaimReason,
} from "./claim_freshness.ts";
import { claimStaleOutcome } from "./run_outcome.ts";
import {
  lifecycleRecordingContext,
  withLifecycleRecording,
} from "./lifecycle_recording.ts";

import type { WorkerDeps } from "./issue_worker_wiring.ts";
import { stopHeartbeat } from "./heartbeat.ts";
import { detachLaneWorktreeHead } from "./lane_worktree.ts";
import { startPhaseProgress } from "./phase_progress.ts";
import { recordStepDuration } from "./cycle_timings.ts";
import {
  type AgentLaunch,
  callbackTelemetryAbsenceReason,
  servedRunProvider,
  summariseCallbackTelemetry,
  trackAgentLaunches,
} from "./run_callback_telemetry.ts";
import {
  deriveRunOutcome,
  expectedNoPrOutcome,
  type RunOutcome,
  withRunOutcomeNotes,
} from "./run_outcome.ts";
import { isGraftContextEnabled } from "./graft_context_config.ts";
import { deleteResumeState } from "./resume_state_store.ts";
import {
  adminRepairBlockerComment,
  adminRepairBlockerIsCurrent,
  isAdminOnlyRepoSettingsIssue,
  parseAdminRepairBlocker,
  type RecordedAdminRepairBlocker,
  RepoAdminBlockedError,
  RepoAdminRefusalError,
} from "./admin_only_finding.ts";
import { REPO_ADMIN_REFUSED } from "./run_outcome_classifier.ts";
import { closeReapprovalSuperseded } from "./reapproval_superseded_close.ts";
import {
  detectSuspiciousImageFlag,
  handOffSuspiciousImage,
} from "./suspicious_image_handoff.ts";
import {
  detectCrossRepoPrDeclaration,
  handOffCrossRepoPr,
} from "./cross_repo_pr_handoff.ts";
import {
  isLegacyInRepoConfigPresent,
  LEGACY_IN_REPO_CONFIG_WARNING,
} from "./legacy_in_repo_config_warning.ts";
import { saveSession } from "./session_manager.ts";
import {
  describeUnresolvedFollowUp,
  stripReservedLabelsFromModelFollowUp,
} from "./escape_hatch_label_strip.ts";
import { fleetReservedLabelApplierCheck } from "./reserved_label_strip.ts";
import {
  resetWriteRepoAllowlist,
  seedWriteRepoAllowlist,
} from "./write_repo_allowlist.ts";
import {
  resetClaimedIssueGuard,
  seedClaimedIssueGuard,
} from "./claimed_issue_guard.ts";
import { listTemplates } from "./idle_task_template.ts";
import { tokenEconomizerNotRun } from "./token_economizer_run_stats.ts";
// Importing the security-scan template ensures it is registered when
// the idle-task pre-flight check below consults the registry. Issue
// #2398 added the supply-chain-readiness side-effect import alongside
// it so listTemplates() sees the fifth template even when the claim
// handler has not been imported first. Issue #2930 added the four Boy
// Scout templates so the pre-flight check sees them too.
import "./idle_task_templates/security_scan_template.ts";
import "./idle_task_templates/supply_chain_readiness_template.ts";
import "./idle_task_templates/orphan_deps_template.ts";
import "./idle_task_templates/dead_code_template.ts";
import "./idle_task_templates/doc_coverage_template.ts";
import "./idle_task_templates/format_drift_template.ts";
import "./idle_task_templates/deprecated_api_template.ts";
import "./idle_task_templates/bash_script_refs_template.ts";

import type {
  IssueContext,
  PhaseResult,
  PhaseState,
  WorkOnIssueResult,
} from "./issue_worker_types.ts";

import { workOnIssueMergedPrPrecheck } from "./phases/merged_pr_precheck_phase.ts";
import { workOnIssueSetupBranch } from "./phases/setup_branch_phase.ts";
import { ownClaimCommentPresent, runSetupWithDeadline } from "./setup_steps.ts";
import { workOnIssueClarityPhase } from "./phases/clarity_assessment_phase.ts";
import { workOnIssueBaselineQuality } from "./phases/baseline_quality_phase.ts";
import { workOnIssueExecuteClaude } from "./phases/execute_phase.ts";
import { workOnIssueHandleNoChanges } from "./phases/handle_no_changes_phase.ts";
import { workOnIssueDeclaredHandoff } from "./phases/declared_handoff_phase.ts";
import { workOnIssueQualityGate } from "./phases/quality_gate_remediation_phase.ts";
import { workOnIssueBumpDeps } from "./phases/bump_deps_phase.ts";
import { workOnIssueCompletion } from "./phases/completion_phase.ts";

// Re-export shared types so existing call sites that import from
// issue_worker.ts keep working after the split (Issue #1527).
export type {
  IssueContext,
  PhaseResult,
  PhaseState,
  WorkOnIssueResult,
} from "./issue_worker_types.ts";

// Re-export phase functions so existing tests and commands that import
// from issue_worker.ts keep working after the split (Issue #1527).
export {
  workOnIssueBaselineQuality,
  workOnIssueBumpDeps,
  workOnIssueClarityPhase,
  workOnIssueCompletion,
  workOnIssueDeclaredHandoff,
  workOnIssueExecuteClaude,
  workOnIssueHandleNoChanges,
  workOnIssueMergedPrPrecheck,
  workOnIssueQualityGate,
  workOnIssueSetupBranch,
};

/**
 * Main orchestrator — chains all phases in sequence.
 *
 * Claims the issue, runs each phase, handles inter-phase errors,
 * and records timing for each phase.
 */
export async function workOnIssue(
  ctx: IssueContext,
  deps: WorkerDeps,
): Promise<WorkOnIssueResult> {
  return await withLifecycleRecording(
    lifecycleRecordingContext(ctx.config.workDir, ctx.repo, ctx.issueNumber),
    () => workOnIssueRecorded(ctx, deps),
  );
}

/** Re-read completion evidence immediately before a failure can consume an attempt. */
export async function reconcileAlreadyLandedFailure(
  result: WorkOnIssueResult,
  ctx: Pick<IssueContext, "repo" | "issueNumber" | "issueBody">,
  deps: Pick<WorkerDeps, "git" | "github" | "logger">,
): Promise<WorkOnIssueResult> {
  const branch = result.branchContext;
  if (
    result.success || result.expectedSkip || result.ladderApplied || !branch
  ) return result;
  const landed = await checkAlreadyLanded({
    repo: ctx.repo,
    issueNumber: ctx.issueNumber,
    issueBody: ctx.issueBody,
    runBranch: branch.branchName,
    baseBranch: branch.milestoneBranch ?? branch.defaultBranch,
    defaultBranch: branch.defaultBranch,
    cwd: branch.repoPath,
    reapproved: branch.reapproved,
    runGit: deps.git.runGitCommand,
    runGh: deps.github.runGhCommand,
    warn: (message) => deps.logger.warn(message),
  });
  if (landed.kind !== "stale") return result;
  deps.logger.info("Run work already landed; no failure attempt recorded", {
    repo: ctx.repo,
    issueNumber: ctx.issueNumber,
    prNumber: landed.prNumber,
    baseBranch: landed.baseBranch,
  });
  return {
    ...result,
    success: false,
    expectedSkip: true,
    reason: formatStaleClaimReason(landed),
    outcome: claimStaleOutcome({
      phase: result.phase,
      stale: landed,
      branch: branch.branchName,
    }),
  };
}

/**
 * The run outcome for a finished run: the one a phase already stated, else the
 * one derived from the result and the run state. It is the single place the
 * state's `workFingerprint` (Issue #5726) reaches the release outcome.
 */
export function outcomeForResult(
  result: WorkOnIssueResult,
  state: PhaseState,
  startedAtMs: number,
): RunOutcome {
  return result.outcome ?? deriveRunOutcome({
    category: result.category,
    ...(result.categories ? { categories: result.categories } : {}),
    ...(result.termination ? { termination: result.termination } : {}),
    ...(result.classification ? { classification: result.classification } : {}),
    success: result.success,
    phase: result.phase,
    reason: result.reason,
    timings: result.timings,
    prUrl: state.prUrl,
    prNumber: state.prNumber,
    elapsedSeconds: (Date.now() - startedAtMs) / 1000,
    // A timeout kill states its extension history on the release comment
    // (Issue #768) rather than needing a dig through the runner.
    ...(state.extensionTelemetry
      ? { extensions: state.extensionTelemetry }
      : {}),
    // Where the work in progress ended up (Issue #770), when a stopped
    // run preserved it on a pushed branch.
    ...(state.preservedWip ? { preservedWip: state.preservedWip } : {}),
    // A resumed run that changed nothing (Issue #5726).
    ...(state.workFingerprint
      ? { workFingerprint: state.workFingerprint }
      : {}),
  });
}

async function workOnIssueRecorded(
  ctx: IssueContext,
  deps: WorkerDeps,
): Promise<WorkOnIssueResult> {
  // Agent launches the run made, for the served provider (Issue #5163).
  const launches: AgentLaunch[] = [];
  const trackedDeps = trackAgentLaunches(deps, launches);
  const startedAtMs = Date.now();
  const state: PhaseState = {
    branchName: "",
    baseBranch: "",
    defaultBranch: "",
    repoPath: "",
    clarityStatus: "not_assessed",
    claudeOutput: "",
    runStartTime: startedAtMs,
    executeStartTime: 0,
    baselineQualityPassed: true,
    baselineQualityOutput: "",
  };
  let outcome: RunOutcome | undefined;
  let deferTerminalRelease = false;
  try {
    let result = await workOnIssueCore(ctx, trackedDeps, state);
    if (state.repoPath) {
      result = {
        ...result,
        branchContext: {
          branchName: state.branchName,
          repoPath: state.repoPath,
          defaultBranch: state.defaultBranch,
          milestoneBranch: state.milestoneBranch,
          reapproved: state.postMergeReapproval !== undefined,
        },
      };
    }
    // Preserve a failure already booked by a phase; a later merge must not
    // relabel that recorded decision as an uncharged skip.
    if (state.failureLadderApplied) result = { ...result, ladderApplied: true };
    result = await reconcileAlreadyLandedFailure(result, ctx, trackedDeps);
    deferTerminalRelease = ctx.deferTerminalRelease === true &&
      ((!result.success && !result.expectedSkip) ||
        (result.outcome?.kind === "claim_stale" &&
          result.outcome.reason === "work_already_merged"));
    // Issue #1862: the one point that sees both halves of the loop — a
    // post-merge re-approval the pre-check honoured, and a run that then
    // ended superseded because the merged PR already satisfies the original
    // description. Close it as completed by that PR (Issue #4298) instead of
    // letting the next cycle claim it again. Runs before the outcome is
    // derived so the note lands on the claim-release comment.
    const closeNote = await closeReapprovalSuperseded({
      repo: ctx.repo,
      issueNumber: ctx.issueNumber,
      reapproval: state.postMergeReapproval,
      outcome: result.outcome,
      ghFn: trackedDeps.github.runGhCommand,
      logger: trackedDeps.logger,
    });
    if (closeNote) {
      state.releaseNotes = [...(state.releaseNotes ?? []), closeNote];
    }
    // The run outcome travels to the claim-release comment (Issue #4325):
    // the PR the completion phase raised or recovered, or the diagnosed
    // failure, or a deliberate no-PR. Derived once, here, from the result
    // every terminal return produced — no per-return plumbing to forget.
    outcome = withRunOutcomeNotes(
      outcomeForResult(result, state, startedAtMs),
      // Facts the run wants stated whatever it achieved (Issue #210).
      state.releaseNotes ?? [],
    );
    // Token and cost telemetry for the post-run callbacks (Issue #806).
    // Summed from the same per-invocation stats the run-stats comment
    // renders, and omitted when no invocation reported parseable usage.
    const telemetry = summariseCallbackTelemetry(state.claudeRunStats ?? []);
    // Issue #5295: the invocations' own providers decide the reason; the
    // configured provider is only the fallback when none named one.
    const telemetryAbsentReason = callbackTelemetryAbsenceReason(
      state.claudeRunStats ?? [],
      ctx.config.agentProvider,
    );
    const provider = servedRunProvider(launches, ctx.config.agentProvider);
    return {
      ...result,
      outcome,
      // Issue #5163: the provider that served the run, not the host's default.
      ...(provider ? { provider } : {}),
      ...(telemetry ? { telemetry } : {}),
      ...(telemetryAbsentReason ? { telemetryAbsentReason } : {}),
      // What this run's Graft collection did (Issue #2104). Derived here for
      // the same reason the outcome is: every terminal return leaves it on
      // the state, so the callback context needs no per-return plumbing.
      //
      // A run that ended before the collection still states the switch
      // truthfully rather than defaulting to `enabled: false`: on a host with
      // Graft on, `{ enabled: true, status: "off" }` says the switch was on
      // and this run ended first, which a fabricated `false` would have
      // archived as a switched-off host and poisoned the comparison the block
      // exists for.
      graftContext: state.graftContext ??
        { status: "off", enabled: isGraftContextEnabled(ctx.config) },
      // Issue #1949: a phase that already stepped the failure ladder says so,
      // so the main loop does not step it a second time in the same run.
      ...(state.failureLadderApplied ? { ladderApplied: true } : {}),
      // Issue #2162: the CodeGraph figures, read here rather than in the
      // execute phase so the `codegraph_explore` tally the invocation folded
      // in afterwards is the one the callbacks report.
      ...(state.codegraphContext ? { codegraph: state.codegraphContext } : {}),
      // Issue #2386: the RTK outcome, for the same callbacks. Like the Graft
      // block above, a run that ended before RTK was prepared states the
      // host's real switch: the trial separates enabled runs from control
      // runs by this block alone, so a fabricated `enabled: false` would
      // archive a switched-on host's early exit as a control run.
      rtk: state.rtkOutput ??
        { status: "off", enabled: ctx.config.rtkOutput.enabled },
      // Issue #4958: what TokenEconomizer did and cost; a run that ended before
      // the agent spawned states the host's real switch, as RTK does above.
      tokenEconomizer: state.tokenEconomizerRun ??
        tokenEconomizerNotRun(ctx.config.tokenEconomizer.enabled),
    };
  } catch (err) {
    outcome = withRunOutcomeNotes(
      deriveRunOutcome({
        category: "internal_error",
        success: false,
        phase: "unknown",
        reason: err instanceof Error ? err.message : String(err),
        elapsedSeconds: (Date.now() - startedAtMs) / 1000,
      }),
      state.releaseNotes ?? [],
    );
    throw err;
  } finally {
    // Immediate cleanup publishes the outcome here. Deferred production
    // cleanup leaves terminal publication to the final claim-release owner.
    if (state.heartbeatHandle) {
      await stopHeartbeat(state.heartbeatHandle, outcome, {
        deferClear: deferTerminalRelease,
      });
    }
    // Issue #6281: each bundled companion's heartbeat stops and its claim is
    // released whatever the outcome. The run's outcome is the lead's, so it is
    // not booked on a companion. An open bundled PR holds the companions it
    // names through its bundle marker; with no PR they are free to claim again.
    await releaseCompanionClaims(state, trackedDeps, ctx);
    // Issue #1677: release the lane worktree's hold on the feature branch.
    // Branches are shared between the worktrees of one clone, and a lane
    // that stays parked on the branch it just pushed blocks every pass that
    // wants that branch in the shared clone — the CI-fix pass for the very
    // PR this run raised was refused on every cycle for four hours on
    // NEAT-AI-Ockham#184, because the host was under the disk floor and the
    // lane was never reused. The local ref and any checkpointed work stay;
    // only `HEAD` moves. Best-effort, same as the PR-branch-update lane's
    // detach (Issue #394); the shared clone (no lane id) is left as it is.
    if (ctx.laneId !== undefined && state.repoPath !== "") {
      await detachLaneWorktreeHead(
        state.repoPath,
        trackedDeps.git.runGitCommand,
      );
    }
  }
}

/**
 * Stop each bundled companion's heartbeat and release its claim (Issue #6281).
 * Best-effort, like every claim release (Issue #1830): a failed unassign is
 * logged, and the assigned-without-heartbeat recovery catches it.
 */
export async function releaseCompanionClaims(
  state: PhaseState,
  deps: WorkerDeps,
  ctx: IssueContext,
): Promise<void> {
  const claims = state.companionClaims ?? [];
  state.companionClaims = [];
  for (const claim of claims) {
    await stopHeartbeat(claim.heartbeat);
    try {
      await deps.github.createClient(deps.logger).unassignIssue(
        ctx.repo,
        claim.number,
        [ctx.githubUser],
      );
    } catch (err) {
      deps.logger.warn("Failed to release a bundled companion's claim", {
        repo: ctx.repo,
        issueNumber: claim.number,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

async function workOnIssueCore(
  ctx: IssueContext,
  deps: WorkerDeps,
  state: PhaseState,
): Promise<WorkOnIssueResult> {
  const timings: Record<string, number> = {};

  const logger = deps.logger;

  // Issue #3311 — egress containment. Seed the per-run write-repo allowlist
  // with this issue's own target repo before any GitHub write. Every
  // subsequent worker `gh` write is validated against this allowlist at the
  // shared chokepoint (runGhCommandRaw); an off-allowlist write is refused.
  seedWriteRepoAllowlist(ctx.repo);

  // Issue #222 — issue-lifecycle containment. The agent this run spawns may
  // comment on and label the claimed issue, but closing/reopening/locking it
  // is the worker's or a human's call. Seeding here bakes the refusal into the
  // agent's `gh` guard shim for the whole run.
  seedClaimedIssueGuard(ctx.repo, ctx.issueNumber);

  /** Run a single phase with timing. */
  async function runPhase(
    name: string,
    fn: () => Promise<PhaseResult>,
  ): Promise<PhaseResult> {
    const start = Date.now();
    // Phase heartbeat (Issue #4305): a long clone, baseline gate, or
    // quality run used to be a silent stretch in the worker log —
    // observed live as 43+ minutes with no line after `Processing
    // issue …`. Every phase now logs start/heartbeat/completion, so a
    // wedged phase shows as a stopped heartbeat, not a silent log.
    const progress = startPhaseProgress({
      label: `${name} (${ctx.repo}#${ctx.issueNumber})`,
      log: (message) => logger.info(message),
    });
    try {
      const result = await fn();
      timings[name] = (Date.now() - start) / 1000;
      // Issue #4299: per-issue phase wall time feeds the cycle table.
      recordStepDuration(`phase-${name}`, Date.now() - start);
      progress.done(result.status);
      return result;
    } catch (err) {
      timings[name] = (Date.now() - start) / 1000;
      recordStepDuration(`phase-${name}`, Date.now() - start);
      progress.done("threw");
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`Phase ${name} threw an unexpected error`, {
        error: message,
      });
      return {
        category: "internal_error",
        status: "failure",
        reason: `Unexpected error in ${name}: ${message}`,
      };
    }
  }

  // Issue #2083 defence-in-depth, extended by #2087: refuse to enter
  // the standard issue-worker pipeline for any issue that is a genuine
  // idle-task scan *wrapper*. A wrapper is identified by two signals:
  // a title match against a registered template, or a body fingerprint
  // via `matchesIdleTaskBody`. The claim handler should have routed
  // these to the template runner already — if execution reaches this
  // orchestrator, the routing missed and continuing would let the
  // standard flow raise a PR (or post a Partial Answer, as seen in
  // Issue #2087 against VibeCoder#2086) from a "Must not modify the
  // codebase" prompt. Fail loud instead.
  //
  // The bare `idle-task` LABEL is deliberately NOT a guard signal:
  // `idle-task` is just the lowest work-trigger priority, so a plain
  // `idle-task` finding or work item is meant to run through this
  // standard pipeline. All ten scan templates implement
  // `matchesIdleTaskBody`, so a real wrapper is still caught here by
  // its body even if its title was mangled.
  const wantedTitle = ctx.issueTitle.trim();
  const registeredTemplates = listTemplates();
  const matchesIdleTaskTitle = registeredTemplates.some(
    (t) => t.buildIssueTitle(ctx.repo).trim() === wantedTitle,
  );
  const matchesIdleTaskBody = registeredTemplates.some(
    (t) => t.matchesIdleTaskBody?.(ctx.issueBody) === true,
  );
  if (matchesIdleTaskTitle || matchesIdleTaskBody) {
    logger.warn(
      "Refusing to run standard issue pipeline on an idle-task wrapper",
      {
        repo: ctx.repo,
        issueNumber: ctx.issueNumber,
        issueTitle: ctx.issueTitle,
        matchesIdleTaskTitle,
        matchesIdleTaskBody,
      },
    );
    // Deactivate the allowlist seeded above before the early return so it
    // does not leak into the main loop (Issue #3311).
    resetWriteRepoAllowlist();
    resetClaimedIssueGuard();
    return {
      category: "unknown",
      success: false,
      phase: "idle_task_guard",
      reason: "Issue is an idle-task scan wrapper (title or body match) — " +
        "refused to run the standard pipeline. The claim handler should " +
        "have routed this to the template runner.",
      timings,
    };
  }

  try {
    // Phase 0 — Merged PR pre-flight check (Issue #1560)
    // Skips all downstream work when a merged PR already resolves the issue.
    const precheckResult = await runPhase(
      "merged_pr_precheck",
      () => workOnIssueMergedPrPrecheck(ctx, state, deps),
    );
    if (precheckResult.status === "failure") {
      return {
        category: precheckResult.category,
        success: false,
        phase: "merged_pr_precheck",
        reason: precheckResult.reason,
        timings,
      };
    }
    if (precheckResult.status === "early_exit") {
      // Issue #175: a pre-check that could not resolve the issue (the PR
      // merged but the change never landed) is a bounce, not a success. It
      // is reported as an expected skip so the main loop records the retry
      // cooldown and leaves it out of the processed-issue count, instead of
      // freeing the slot for the very same issue on the next scan.
      const expectedSkip = precheckResult.expectedSkip === true;
      const terminalResult = {
        category: precheckResult.category,
        ...(expectedSkip ? { expectedSkip: true } : {}),
        phase: "merged_pr_precheck",
        reason: precheckResult.reason,
        timings,
        ...(expectedSkip
          ? {
            outcome: expectedNoPrOutcome(
              "merged_pr_precheck",
              precheckResult.reason,
            ),
          }
          : {}),
      };
      return expectedSkip
        ? { ...terminalResult, success: false }
        : { ...terminalResult, success: true };
    }

    // Issue #53 — a repository-admin finding is a settings change, not code.
    // `repo_settings_scanner.ts` files `BP-REPO-*` findings; running the agent
    // on one changes nothing and completion fails "no commits ahead". So the
    // worker applies the setting itself through `repo_settings_harden.ts`
    // before cloning the repo or running Claude, and closes the finding
    // (Issue #4298). The repair is read-first (Issue #5727): it plans read-only,
    // checks the token's role, and only then writes. A blocker it diagnoses is
    // recorded once as a marker comment on the finding; on later claims the
    // worker reads its own recorded blockers back and, while nothing has
    // changed (planned writes, diagnosed reads or the token's role) and the record is under
    // seven days old, sends no write and exits as an expected skip. A setting the
    // repository or its token refused is category `unknown` with class
    // `repo-config` (Issue #4461): it steps the failed-once ladder and its
    // escalating cooldown, and the run-failure filer suppresses it as repo-config.
    // Any other failure stays `internal_error`, a worker-crash that is transient
    // (Issue #4442).
    if (isAdminOnlyRepoSettingsIssue(ctx.issueBody)) {
      logger.info(
        "Repository-admin finding — applying the setting before running Claude (Issue #4298)",
        { repo: ctx.repo, issueNumber: ctx.issueNumber },
      );
      let refusedByRepo = false;
      let unchangedKind: string | null = null;
      const repair = await runPhase(
        "admin_only_repair",
        async () => {
          const ghClient = deps.github.createClient(logger);
          const knownBlockers: RecordedAdminRepairBlocker[] = [];
          try {
            const comments = await ghClient.getIssueComments(
              ctx.repo,
              ctx.issueNumber,
            );
            for (const comment of comments) {
              if (
                comment.author.toLowerCase() !== ctx.githubUser.toLowerCase()
              ) {
                continue;
              }
              // The fingerprint covers the finding, token role, planned writes
              // or diagnosed reads. A change the plan cannot see (rulesets
              // becoming available on the plan, an org ruleset removed) is
              // rechecked with one write at most weekly: an old or undated
              // record is not passed.
              if (!adminRepairBlockerIsCurrent(comment.createdAt, Date.now())) {
                continue;
              }
              const recorded = parseAdminRepairBlocker(comment.body);
              if (recorded) knownBlockers.push(recorded);
            }
          } catch (err) {
            // Worst case is one repeated write, never a silent success.
            logger.warn("Failed to read recorded repository-admin blockers", {
              repo: ctx.repo,
              issueNumber: ctx.issueNumber,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          const applied = await deps.github.repairRepoSettingsFinding(
            ctx.repo,
            ctx.issueBody,
            knownBlockers,
          );
          if (!applied.ok) {
            if (applied.error instanceof RepoAdminBlockedError) {
              if (applied.error.unchanged) {
                unchangedKind = applied.error.blocker.kind;
                return {
                  category: "unknown",
                  status: "early_exit",
                  reason: "admin_only_blocker_unchanged",
                };
              }
              try {
                await ghClient.postComment(
                  ctx.repo,
                  ctx.issueNumber,
                  adminRepairBlockerComment(applied.error.blocker),
                );
              } catch (err) {
                logger.warn("Failed to record the repository-admin blocker", {
                  repo: ctx.repo,
                  issueNumber: ctx.issueNumber,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            }
            // Only a declared repository or token refusal is `repo-config`;
            // an unmapped finding, a hardener fault or a 422/5xx write stays
            // a worker-crash (Issue #4442).
            refusedByRepo = applied.error instanceof RepoAdminRefusalError;
            return {
              category: refusedByRepo ? "unknown" : "internal_error",
              status: "failure",
              reason:
                `Repository-admin finding not applied: ${applied.error.message}`,
            };
          }
          try {
            await ghClient.closeIssue(
              ctx.repo,
              ctx.issueNumber,
              `## Setting applied\n\nThe worker applied this finding's repository setting itself, so the finding is closed (Issue #4298).\n\n${applied.value}`,
            );
            await ghClient.unassignIssue(ctx.repo, ctx.issueNumber, [
              ctx.githubUser,
            ]);
          } catch (err) {
            logger.warn(
              "Failed to close the applied repository-admin finding",
              {
                repo: ctx.repo,
                issueNumber: ctx.issueNumber,
                error: err instanceof Error ? err.message : String(err),
              },
            );
          }
          return {
            category: "unknown",
            status: "early_exit",
            reason: "admin_only_finding_applied",
          };
        },
      );
      if (unchangedKind !== null) {
        const reason =
          `Repository-admin finding still blocked (${unchangedKind}), unchanged since recorded — no write sent`;
        return {
          success: false,
          expectedSkip: true,
          // Issue #5989: nothing the fleet does can clear this, so it is
          // re-planned about daily, not claimed again every ten minutes.
          skipCooldownKind: "non_transient",
          category: "unknown",
          phase: "admin_only_repair",
          reason,
          timings,
          outcome: expectedNoPrOutcome("admin_only_repair", reason),
        };
      }
      if (repair.status === "failure") {
        return {
          category: repair.category,
          success: false,
          phase: "admin_only_repair",
          reason: repair.reason,
          ...(refusedByRepo ? { classification: REPO_ADMIN_REFUSED } : {}),
          timings,
        };
      }
      return {
        success: true,
        phase: "admin_only_repair",
        reason: "admin_only_finding_applied",
        timings,
      };
    }

    // Phase 1 — Setup Branch
    // Issue #5128: a wedged setup step used to hold the claim until the
    // launcher's watchdog reaped the container. The deadline ends the run with
    // a `timeout` failure instead, so the failure path releases the claim.
    const setupResult = await runPhase(
      "setup",
      () =>
        runSetupWithDeadline(
          () => workOnIssueSetupBranch(ctx, state, deps),
          {
            deadlineMs: deps.infrastructure.setupDeadlineMs(ctx.config, {
              milestone: Boolean(ctx.milestoneTitle),
            }),
            clock: deps.infrastructure.setupClock,
            onAbandon: () => {
              state.setupAbandoned = true;
            },
          },
        ),
    );
    if (setupResult.status === "failure") {
      // The run releases the claim on a failure, and every fleet host shares
      // one login, so after a setup deadline it may do so only for a claim it
      // still holds: its own comment must be on the issue. A claim that was
      // won earlier is no exception: a host that re-claims after the fleet's
      // recovery freed the issue deletes this run's claim comment, so a
      // missing comment means the assignment is now another host's.
      let claimNotHeld = false;
      if (state.setupAbandoned) {
        const claim = state.setupClaim;
        const wonBeforeRead = claim?.won === true;
        const commentPresent = claim !== undefined &&
          await ownClaimCommentPresent(
            deps.github.runGhCommand,
            ctx.repo,
            ctx.issueNumber,
            claim.workerId,
            ctx.githubUser,
          );
        // A claim that was still pending and came back during the read was
        // taken just now, so this run holds it whether or not the read saw
        // its comment; it is released once, by the run.
        const heldNow = claim !== undefined && !wonBeforeRead && claim.won;
        const held = claim !== undefined && (commentPresent || heldNow);
        state.setupClaimReleasedByRun = held;
        claimNotHeld = !held;
      }
      return {
        category: setupResult.category,
        success: false,
        phase: "setup",
        reason: setupResult.reason,
        timings,
        ...(claimNotHeld ? { claimNotHeld: true } : {}),
      };
    }
    if (setupResult.status === "early_exit") {
      return {
        category: setupResult.category,
        success: false,
        phase: "setup",
        reason: setupResult.reason,
        timings,
        // Issue #1780: a bounce the phase declared for itself — the milestone
        // base is behind and could not be brought level — is a skip, not a
        // failure, so the issue keeps its pickup label and nothing is tracked
        // against it.
        ...(setupResult.expectedSkip ? { expectedSkip: true } : {}),
        // A phase that decided its own outcome keeps it (Issue #218), so the
        // release comment states the deferral rather than a derived failure.
        ...(setupResult.outcome ? { outcome: setupResult.outcome } : {}),
        // Issue #1193: a refused claim is carried to the main loop so the
        // release path leaves the holder's assignee and heartbeat alone.
        ...(setupResult.claimNotHeld ? { claimNotHeld: true } : {}),
      };
    }

    // In-repo `.vibecoder.json` configuration was removed (Issue #2626) — a
    // config channel from repo content into worker behaviour is a steering
    // surface. Per-repo configuration is operator-side only, in `.config.json`
    // `repo_config`. A leftover file is ignored with one informative warning.
    if (state.repoPath && await isLegacyInRepoConfigPresent(state.repoPath)) {
      logger.warn(LEGACY_IN_REPO_CONFIG_WARNING, { repo: ctx.repo });
    }

    // Phase 2 — Clarity Assessment
    const clarityResult = await runPhase(
      "clarity",
      () => workOnIssueClarityPhase(ctx, state, deps),
    );
    if (clarityResult.status === "failure") {
      return {
        category: clarityResult.category,
        success: false,
        phase: "clarity",
        reason: clarityResult.reason,
        timings,
      };
    }
    if (clarityResult.status === "early_exit") {
      return {
        category: clarityResult.category,
        success: true,
        phase: "clarity",
        reason: clarityResult.reason,
        timings,
      };
    }

    // Phase 2b — Baseline Quality Check (Issue #1183)
    const baselineResult = await runPhase(
      "baseline_quality",
      () => workOnIssueBaselineQuality(ctx, state, deps),
    );
    if (baselineResult.status === "failure") {
      return {
        category: baselineResult.category,
        success: false,
        phase: "baseline_quality",
        reason: baselineResult.reason,
        timings,
      };
    }

    // Phase 3 — Execute Claude
    const executeResult = await runPhase(
      "execute",
      () => workOnIssueExecuteClaude(ctx, state, deps),
    );

    // Save session to the correct work stream after Claude execution (Issue #1322)
    await saveSession(
      state.repoPath,
      ctx.config.workDir,
      ctx.repo,
      undefined,
      ctx.milestoneNumber,
    );

    // Issue #3389 — GhostCommit detect-and-flag. Before acting on anything
    // Claude produced, check whether the agent flagged a suspicious untrusted
    // image during its turn (the standing #3388 rule tells it to emit the
    // documented marker and stop rather than obey the image). On a positive
    // detection the worker must NOT act on the image's content and must NOT
    // raise a PR: hand the issue off to `needs-human` via the guarded
    // `escalateToHuman` chokepoint (Issue #1471) and stop. Checked before the
    // execute-status branches so a flag always wins, even if Claude also made
    // partial changes. Trusted worker-authored evidence screenshots are never
    // flagged (provenance is enforced in the prompt), so this never fires for
    // them.
    const suspiciousImage = detectSuspiciousImageFlag(state.claudeOutput);
    if (suspiciousImage.flagged) {
      logger.warn(
        "Suspicious untrusted image flagged by the agent — handing off to needs-human, not acting on the image",
        {
          repo: ctx.repo,
          issueNumber: ctx.issueNumber,
          source: suspiciousImage.source,
        },
      );
      await runPhase("suspicious_image_handoff", async () => {
        const ghClient = deps.github.createClient(logger);
        await handOffSuspiciousImage({
          ghClient,
          repo: ctx.repo,
          issueNumber: ctx.issueNumber,
          needsHumanLabel: ctx.config.needsHumanLabel,
          githubUser: ctx.githubUser,
          detection: suspiciousImage,
          logger,
          deps: { ensureLabelExists: deps.github.ensureLabelExists },
        });
        return {
          category: "unknown",
          status: "early_exit",
          reason: "suspicious_image_flagged",
        };
      });
      return {
        success: true,
        phase: "suspicious_image_handoff",
        reason: "suspicious_image_flagged",
        timings,
      };
    }

    // Issue #182 — cross-repo dependency-PR bridge. The guidelines require a
    // root cause in an internal `stSoftwareAU/*` dependency to be fixed there
    // with a PR in that repo, but the agent's `gh` guard only allows writes to
    // the claim repo, so `gh pr create --repo stSoftwareAU/<dep>` is refused
    // and the fix strands on an unreferenced branch (GRQ#4206 burned two runs
    // on it). The agent instead pushes the branch and declares the PR; the
    // worker validates the target and opens it here, behind a grant scoped to
    // that single write. Runs whatever the execute status: the dependency PR
    // can be the entire deliverable, with no change in the consuming repo. It
    // never terminates the run — the consuming repo's own PR still follows.
    const crossRepoPr = detectCrossRepoPrDeclaration(state.claudeOutput);
    if (crossRepoPr.status !== "none") {
      await runPhase("cross_repo_pr_handoff", async () => {
        await handOffCrossRepoPr({
          ghClient: deps.github.createClient(logger),
          repo: ctx.repo,
          issueNumber: ctx.issueNumber,
          needsHumanLabel: ctx.config.needsHumanLabel,
          githubUser: ctx.githubUser,
          detection: crossRepoPr,
          logger,
          deps: { ensureLabelExists: deps.github.ensureLabelExists },
        });
        return { status: "continue" };
      });
    }

    // Issue #3708 (SEC-6403af1e8b72) — the issue-work escape hatch also lets
    // Claude file (and label) its own follow-up issue, and this path had no
    // post-hoc strip at all. Run it on Claude's own output, whatever the
    // execute status: a hand-off can accompany changes as easily as none.
    // A reference to *this* issue is a self-reference, not a follow-up, so it
    // is excluded — the run must never strip a human-applied `work-on` from
    // the issue it is working on. The cross-repo target stays the current-repo
    // secure default, matching the write-repo allowlist seeded for this run
    // (Issue #3311). Non-fatal; a failed strip is logged loudly.
    await runPhase("follow_up_label_strip", async () => {
      const stripResult = await stripReservedLabelsFromModelFollowUp({
        message: state.claudeOutput,
        currentRepo: ctx.repo,
        excludeIssueNumber: ctx.issueNumber,
        ghClient: deps.github.createClient(logger),
        logger,
        // Issue #1791: a label a human applied to the follow-up is kept.
        applier: fleetReservedLabelApplierCheck({
          githubUser: ctx.githubUser,
          fleetPrAuthors: ctx.config.fleetPrAuthors,
          serviceAccounts: ctx.config.serviceAccounts,
          ghFn: deps.github.runGhCommand,
        }),
      });
      if (!stripResult.ok) {
        logger.error(
          "Reserved-label strip did not apply to the issue-work follow-up — " +
            "it may still carry a reserved label (Issue #3708)",
          {
            repo: ctx.repo,
            issueNumber: ctx.issueNumber,
            error: stripResult.error.message,
          },
        );
      } else {
        // Issue #210: the agent named a follow-up that does not exist, so no
        // follow-up was filed. The strip already logged one WARNING; state it
        // on the claim-release comment too, or the agent's mistake is visible
        // only in this host's log.
        for (const ref of stripResult.value.unresolved) {
          state.releaseNotes = [
            ...(state.releaseNotes ?? []),
            describeUnresolvedFollowUp(ref, ctx.repo),
          ];
        }
      }
      return { status: "continue" };
    });

    if (executeResult.status === "failure") {
      return {
        category: executeResult.category,
        ...(executeResult.classification
          ? { classification: executeResult.classification }
          : {}),
        ...(executeResult.termination
          ? { termination: executeResult.termination }
          : {}),
        success: false,
        phase: "execute",
        reason: executeResult.reason,
        timings,
      };
    }
    if (executeResult.status === "early_exit") {
      // No changes — delegate to handle-no-changes phase
      if (executeResult.reason === "no_changes") {
        const noChangesResult = await runPhase(
          "handle_no_changes",
          () => workOnIssueHandleNoChanges(ctx, state, deps),
        );
        if (noChangesResult.status === "failure") {
          return {
            category: noChangesResult.category,
            success: false,
            phase: "handle_no_changes",
            reason: noChangesResult.reason,
            timings,
          };
        }
        const noChangesReason = noChangesResult.status === "early_exit"
          ? noChangesResult.reason
          : "no_changes_handled";
        return {
          success: true,
          phase: "handle_no_changes",
          reason: noChangesReason,
          timings,
        };
      }
      return {
        category: executeResult.category,
        success: true,
        phase: "execute",
        reason: executeResult.reason,
        timings,
        // A phase that decided its own outcome keeps it (Issue #218): the
        // superseded-by-a-merged-PR stop names the PR that resolved the
        // issue, which cannot be derived from success/reason alone.
        ...(executeResult.outcome ? { outcome: executeResult.outcome } : {}),
      };
    }

    // Phase 3.4 — Declared hand-off (Issue #3088)
    // The no-changes phase above only runs when execute made no commits at
    // all. A run that DID commit code can still declare a `## Blocked:`
    // dependency, a `vibe-defer-until` time deferral or a planning request
    // in its final message — left unchecked, that run would carry straight
    // through to completion and raise a `Closes #N` PR that closes the very
    // issue the agent asked to defer or hand off. Catch the same signals
    // here, after a commit-producing execute, before bump_deps/quality_gate/
    // completion get a chance to raise that PR.
    const declaredHandoffResult = await runPhase(
      "declared_handoff",
      () => workOnIssueDeclaredHandoff(ctx, state, deps),
    );
    if (declaredHandoffResult.status === "failure") {
      return {
        category: declaredHandoffResult.category,
        success: false,
        phase: "declared_handoff",
        reason: declaredHandoffResult.reason,
        timings,
      };
    }
    if (declaredHandoffResult.status === "early_exit") {
      const expectedSkip = declaredHandoffResult.expectedSkip === true;
      return {
        category: declaredHandoffResult.category,
        success: true,
        ...(expectedSkip ? { expectedSkip: true } : {}),
        phase: "declared_handoff",
        reason: declaredHandoffResult.reason,
        timings,
        ...(declaredHandoffResult.outcome
          ? { outcome: declaredHandoffResult.outcome }
          : {}),
      };
    }

    // Phase 3.5 — Dependency bump (Issue #1613)
    // Runs the per-repo `bump-deps.sh` (when present) before the
    // quality gate. No-op when the script is absent, preserving
    // backwards-compatible behaviour for repos that haven't opted in.
    const bumpResult = await runPhase(
      "bump_deps",
      () => workOnIssueBumpDeps(ctx, state, deps),
    );
    // A refresh that cannot be rolled back leaves a tree nothing audited:
    // stop before the quality gate and completion carry it into a PR. Other
    // phase failures keep the old behaviour of continuing.
    if (
      bumpResult.status === "failure" &&
      bumpResult.category === "dependency_selection"
    ) {
      return {
        category: bumpResult.category,
        success: false,
        phase: "bump_deps",
        reason: bumpResult.reason,
        timings,
      };
    }

    // Phase 4 — Quality Gate
    const qualityResult = await runPhase(
      "quality_gate",
      () => workOnIssueQualityGate(ctx, state, deps),
    );
    if (qualityResult.status === "failure") {
      return {
        category: qualityResult.category,
        success: false,
        phase: "quality_gate",
        reason: qualityResult.reason,
        timings,
      };
    }
    // The gate stopped without raising a PR and without failing (Issue
    // #1852): the repository's own gate is red on the untouched tree, so no
    // change of this run's could clear it. Reported as an expected skip —
    // the issue keeps its labels and is left for the ordinary retry
    // cooldown, and the run is not counted as a worker failure.
    //
    // `success` is never true here: the only producer declares itself an
    // expected skip, and an early exit that does not would otherwise be
    // reported as a successful run that quietly skipped the completion
    // phase and raised no PR.
    if (qualityResult.status === "early_exit") {
      const expectedSkip = qualityResult.expectedSkip === true;
      return {
        category: qualityResult.category,
        success: false,
        ...(expectedSkip ? { expectedSkip: true } : {}),
        phase: "quality_gate",
        reason: qualityResult.reason,
        timings,
        ...(qualityResult.outcome ? { outcome: qualityResult.outcome } : {}),
      };
    }

    // Phase 5 — Completion
    const completionResult = await runPhase(
      "completion",
      () => workOnIssueCompletion(ctx, state, deps),
    );
    if (completionResult.status === "failure") {
      return {
        category: completionResult.category,
        ...(completionResult.categories
          ? { categories: completionResult.categories }
          : {}),
        success: false,
        phase: "completion",
        reason: completionResult.reason,
        timings,
      };
    }
    // The completion phase stopped without raising a PR and without failing
    // (Issue #218) — a merged/closed PR already resolved the issue, so the
    // branch was level with its base. Report the phase's own outcome; the
    // durable resume state is deleted below only on the PR path.
    if (completionResult.status === "early_exit") {
      // The security-fix retry re-runs the quality gate through the
      // completion path, so a pre-existing gate failure (Issue #1852) can
      // surface here too. It declares itself an expected skip; the existing
      // completion bounces do not, and behave exactly as before.
      const expectedSkip = completionResult.expectedSkip === true;
      const terminalResult = {
        category: completionResult.category,
        ...(expectedSkip ? { expectedSkip: true } : {}),
        phase: "completion",
        reason: completionResult.reason,
        timings,
        ...(completionResult.outcome
          ? { outcome: completionResult.outcome }
          : {}),
      };
      return expectedSkip
        ? { ...terminalResult, success: false }
        : { ...terminalResult, success: true };
    }

    // The PR exists — the checkpointed work reached its destination, so
    // the durable resume state is finished with (Issue #4170).
    await deleteResumeState(ctx.config.workDir, ctx.repo, ctx.issueNumber);

    return {
      success: true,
      phase: "completion",
      reason: "Issue processed successfully",
      timings,
    };
  } finally {
    // The heartbeat is stopped by the workOnIssue wrapper, with the run
    // outcome (Issue #4330).
    // Issue #3311 — deactivate the write-repo allowlist so enforcement does
    // not leak into the main loop's legitimate cross-repo maintenance
    // (which is re-seeded per run when the next issue is claimed).
    resetWriteRepoAllowlist();
    // Issue #222 — same for the claimed-issue lifecycle guard.
    resetClaimedIssueGuard();
  }
}
