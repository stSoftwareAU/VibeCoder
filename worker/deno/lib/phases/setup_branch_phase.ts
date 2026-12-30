/**
 * Phase 1 — Setup Branch.
 *
 * Claims the issue, clones/updates the repo, resolves the default
 * branch, applies milestone routing, initialises/restores the session,
 * creates the feature branch, and runs any repo-specific pre-setup
 * command. Single responsibility: get the working tree into the
 * correct state for Claude to execute.
 *
 * Extracted from worker/deno/lib/issue_worker.ts (Issue #1527).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type {
  IssueContext,
  PhaseResult,
  PhaseState,
} from "../issue_worker_types.ts";
import type { WorkerDeps } from "../issue_worker_wiring.ts";
import { startHeartbeat, stopHeartbeat } from "../heartbeat.ts";
import { createMilestoneBranchName } from "../git_branch.ts";
import {
  resolveFleetAuthors,
  resolveFleetMaintenanceAuthorSet,
} from "../fleet_authors.ts";
import { getMachineId } from "../machine_id.ts";
import { resolveFleetPrSlots } from "../issue_query.ts";
import {
  initialiseMilestoneSession,
  restoreSession,
} from "../session_manager.ts";
import { runPreSetupCommand } from "../repo_config.ts";
import {
  MILESTONE_BEHIND_DEFER_REASON,
  presyncMilestoneOnceForArming,
} from "../milestone_presync.ts";
import { expectedNoPrOutcome } from "../run_outcome.ts";
import { repoDirName } from "../work_volume_tiers.ts";
import { loadResumeState } from "../resume_state_store.ts";
import { readHandoverNote } from "../handover_prompt_note.ts";
import { handoverFilePath } from "../preserved_wip_branch.ts";
import {
  describeResumeOutcome,
  resumeIssueBranch,
} from "../issue_branch_resume.ts";
import {
  freshRedoBranchName,
  loadAbandonedBranches,
} from "../conflict_redo_branch.ts";
import {
  anticipatedProviderId,
  preferredStreamProviderId,
  primeStreamSession,
  resolveStreamRunKind,
} from "../stream_session.ts";
import { createSessionResumeState } from "../session_resume.ts";
import { isStreamSharingTier } from "../issue_filter.ts";
import { isRepoLevelBranchRejection } from "../milestone_branch_rejection.ts";
import {
  claimObjectStoreRepair,
  isObjectStoreCorruption,
} from "../object_store_repair.ts";
import { repairMilestoneCreateBlockAndRetry } from "../milestone_create_block_repair.ts";
import { releaseMilestoneBranchRefusalLabels } from "../milestone_branch_refusal_release.ts";
import { isBrokenRefFailure } from "../broken_ref_repair.ts";
import { CLONE_CORRUPT_MARKER } from "../failure_diagnosis.ts";
import { releaseHostFaultFailureLabels } from "../host_fault_release.ts";
import {
  SETUP_ABANDONED_LOG_LINE,
  setupStepStartLine,
} from "../setup_steps.ts";

/** The repair detail an abandoned setup records instead of running a repair. */
const ABANDONED_REPAIR_DETAIL =
  "setup was abandoned after its deadline, so the repair was not run";

/**
 * What an abandoned setup returns (Issue #5128). Nothing reads the result: the
 * run ended on the setup deadline and moved on, so this only stops the phase.
 * It logs one fixed line, so the stop is observable.
 */
function abandonedSetup(logger: WorkerDeps["logger"]): PhaseResult {
  logger.info(SETUP_ABANDONED_LOG_LINE);
  return {
    category: "timeout",
    status: "failure",
    reason: "Setup was abandoned after its deadline (Issue #5128).",
  };
}

/**
 * Claim each bundled companion for this run (Issue #6281).
 *
 * Every companion goes through the same `claimIssue` the lead did (assign,
 * claim comment, live open-PR re-check), then gets its own heartbeat, so the
 * assigned-without-heartbeat recovery (Issue #632) treats it like any claimed
 * issue. A lost or refused claim drops the companion. A claim in the churn
 * cool-down (Issue #861), or whose heartbeat cannot start, is released and
 * dropped. The claims that stand are recorded on
 * `state.companionClaims` as they are won, so the run's cleanup releases each.
 * A companion is never part of a milestone stream, so no stream lock is taken.
 */
export async function claimBundleCompanions(
  ctx: IssueContext,
  state: PhaseState,
  deps: WorkerDeps,
  claim: {
    workerId: string;
    machineId: string;
    fleetAuthors: string[];
    pushCapableAuthors: string[];
  },
): Promise<void> {
  const { repo, githubUser, config } = ctx;
  const logger = deps.logger;
  state.companionClaims = [];
  const release = async (number: number) => {
    try {
      await deps.github.createClient(logger).unassignIssue(repo, number, [
        githubUser,
      ]);
    } catch (err) {
      logger.warn("Failed to release a bundled companion's claim", {
        repo,
        issueNumber: number,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
  for (const companion of ctx.bundleCompanions ?? []) {
    let claimed = false;
    let reason = "";
    try {
      const result = await deps.issues.claimIssue({
        repo,
        issueNumber: companion.number,
        githubUser,
        workerId: claim.workerId,
        fleetAuthors: claim.fleetAuthors,
        pushCapableAuthors: claim.pushCapableAuthors,
        milestoneTitle: "",
        fleetPrSlots: resolveFleetPrSlots(config, repo),
        completionAdmission: config.repoConfig?.[repo]?.completionAdmission,
        streamLockEnabled: false,
        streamShareable: false,
        markerOptions: { machineId: claim.machineId, workDir: config.workDir },
      });
      if (result.ok) {
        claimed = result.value.claimed;
        reason = result.value.reason ?? "";
      } else {
        reason = result.error.message;
      }
    } catch (err) {
      reason = err instanceof Error ? err.message : String(err);
    }
    if (!claimed) {
      // Issue #1193: a refused claim holds nothing, so nothing is released.
      logger.info(
        `[issue-bundle] companion #${companion.number} dropped (claim not won${
          reason ? `: ${reason}` : ""
        })`,
        { repo, issueNumber: ctx.issueNumber },
      );
      continue;
    }
    // Issue #5128: a claim won after the run gave up on setup has no run to
    // release it, so it is released here.
    if (state.setupAbandoned) {
      await release(companion.number);
      return;
    }
    // Issue #861: the same churn cool-down the lead's claim passed. A
    // companion that keeps being claimed and released rides with no bundle.
    const churn = await deps.issues.checkClaimChurn({
      repo,
      issueNumber: companion.number,
      githubUser,
    });
    if (churn.ok && churn.value.escalated) {
      await release(companion.number);
      logger.info(
        `[issue-bundle] companion #${companion.number} dropped (claim churn cool-down)`,
        { repo, issueNumber: ctx.issueNumber },
      );
      continue;
    }
    const heartbeat = await startHeartbeat({
      repo,
      issueNumber: companion.number,
      workDir: config.workDir,
      recordFn: deps.crashHandling.recordHeartbeat,
      clearFn: deps.crashHandling.clearHeartbeat,
    });
    if (!heartbeat.ok || state.setupAbandoned) {
      if (heartbeat.ok) await stopHeartbeat(heartbeat.value);
      await release(companion.number);
      logger.info(
        `[issue-bundle] companion #${companion.number} dropped (heartbeat did not start)`,
        { repo, issueNumber: ctx.issueNumber },
      );
      if (state.setupAbandoned) return;
      continue;
    }
    state.companionClaims.push({ ...companion, heartbeat: heartbeat.value });
  }
  logger.info(
    `[issue-bundle] claimed companions: ${
      state.companionClaims.map((c) => `#${c.number}`).join(", ") || "none"
    }`,
    { repo, issueNumber: ctx.issueNumber },
  );
}

/**
 * Set up the repository and create/checkout the feature branch.
 *
 * Handles cloning, claiming the issue, creating the branch name,
 * milestone routing, and branch synchronisation.
 */
export async function workOnIssueSetupBranch(
  ctx: IssueContext,
  state: PhaseState,
  deps: WorkerDeps,
): Promise<PhaseResult> {
  const { repo, issueNumber, issueTitle, githubUser, milestoneTitle, config } =
    ctx;
  const logger = deps.logger;

  // Claim the issue to prevent race conditions (Issue #433).
  // Pass markerOptions so the claim comment co-publishes the initial
  // heartbeat marker — avoiding the historic "two comments per claim"
  // pattern where claim and heartbeat appeared as separate comments
  // (Issue #1628).
  const workerId = `${githubUser}-${Date.now()}`;
  const machineId = await getMachineId(config.workDir);
  // Issue #3150: after winning the comment race and before any token work,
  // claimIssue re-checks every fleet account's open PRs live (cache
  // bypassed) so a sibling PR opened in the discovery→claim window aborts
  // this claim rather than spending tokens on a duplicate. Pass the same
  // fleet-author union the discovery-time guard uses and the milestone
  // title so the re-check matches blocking PRs milestone-aware.
  const fleetAuthors = resolveFleetAuthors(
    githubUser,
    config.allowedAuthors,
    config.fleetPrAuthors ?? [],
  );
  // Issue #4133: only the fleet's own open PRs abort a claim — a human's
  // open PR is theirs to manage and never blocks issue pickup.
  const pushCapableAuthors = resolveFleetMaintenanceAuthorSet({
    githubUser,
    fleetPrAuthors: config.fleetPrAuthors ?? [],
  });
  // Issue #5128: each step logs as it starts so a hard-kill report names the
  // step a wedge is in or after.
  if (state.setupAbandoned) return abandonedSetup(logger);
  state.setupClaim = { workerId, won: false };
  logger.info(setupStepStartLine("issue claim"), { repo, issueNumber });
  const claimResult = await deps.issues.claimIssue({
    repo,
    issueNumber,
    githubUser,
    workerId,
    fleetAuthors,
    pushCapableAuthors,
    milestoneTitle,
    // Issue #2663: the default-branch slot cap the discovery scan applied.
    fleetPrSlots: resolveFleetPrSlots(config, repo),
    completionAdmission: config.repoConfig?.[repo]?.completionAdmission,
    // Issue #2334: one run per milestone stream at a time, fleet-wide. This
    // phase is the standard pipeline's claim — the run that joins the
    // stream's conversation — so the lock applies here and nowhere else; the
    // pre-pipeline routes (idle-task, add-repo, seed-idle-tasks) never join a
    // stream and never set it. With `enable_session_resume` off there is no
    // shared conversation, so there is no lock and no extra API call.
    streamLockEnabled: config.enableSessionResume,
    // Issue #2530: a `top-priority` or `work-on` issue is wanted now, so a
    // busy stream is shared rather than waited for — the claim proceeds and
    // this run keeps a per-issue conversation (see the stream priming below).
    streamShareable: isStreamSharingTier(ctx.issueLabels, {
      issueLabels: config.issueLabels,
      workOnLabel: config.workOnLabel,
    }),
    markerOptions: {
      machineId,
      workDir: config.workDir,
    },
  });
  // Issue #5128: a claim won after the run gave up on setup has no run to
  // work or release it. Release it here, unless the run already did. While
  // the run is still deciding (`setupClaimReleasedByRun` unset), record the
  // win instead: the run reads it once its comment check returns and
  // releases the claim itself, so it is released exactly once.
  if (state.setupAbandoned) {
    const wonLate = claimResult.ok && claimResult.value.claimed;
    if (wonLate && state.setupClaimReleasedByRun === undefined) {
      if (state.setupClaim) state.setupClaim.won = true;
    } else if (wonLate && !state.setupClaimReleasedByRun) {
      try {
        await deps.github.createClient(logger).unassignIssue(
          repo,
          issueNumber,
          [githubUser],
        );
      } catch (err) {
        logger.warn("Failed to release a claim won after the setup deadline", {
          repo,
          issueNumber,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return abandonedSetup(logger);
  }
  if (state.setupClaim && claimResult.ok && claimResult.value.claimed) {
    state.setupClaim.won = true;
  }
  if (!claimResult.ok) {
    return {
      category: "internal_error",
      status: "failure",
      reason: `Failed to claim issue: ${claimResult.error.message}`,
    };
  }
  if (!claimResult.value.claimed) {
    // Issue #2325: surface the actual reason for the failed claim instead
    // of the misleading "already assigned or closed" catch-all. The
    // reason code is set by claimIssue for every non-success path
    // (race_lost, not_assignable, forbidden, etc.); fall back to the
    // legacy message only if no reason is provided.
    const { reason, winnerId, reasonDetail } = claimResult.value;
    let detail: string;
    if (reason === "race_lost" && winnerId) {
      detail = `race_lost: winner=${winnerId}`;
    } else if (reason === "not_assignable") {
      detail =
        `not_assignable: ${githubUser} is not a collaborator on ${repo}` +
        (reasonDetail ? ` (${reasonDetail})` : "");
    } else if (reason) {
      detail = reasonDetail ? `${reason}: ${reasonDetail}` : reason;
    } else {
      detail = winnerId ?? "already assigned or closed";
    }
    // Issue #1193: the claim was refused, so this run holds nothing to
    // release. Every fleet host runs under one login, so an unassign from
    // here removes the *winner's* assignment and clears its live heartbeat
    // marker — the state Issue #214 describes, reached by a stand-down.
    return {
      category: "unknown",
      status: "early_exit",
      reason: `Issue not available: ${detail}`,
      claimNotHeld: true,
    };
  }

  // Check for claim churn (Issue #861, #999)
  if (state.setupAbandoned) return abandonedSetup(logger);
  logger.info(setupStepStartLine("claim churn check"), { repo, issueNumber });
  const churnResult = await deps.issues.checkClaimChurn({
    repo,
    issueNumber,
    githubUser,
  });
  if (churnResult.ok && churnResult.value.escalated) {
    logger.warn("Claim churn detected, cooling down", {
      repo,
      issueNumber,
    });
    return {
      category: "unknown",
      status: "early_exit",
      reason: "claim_churn_escalation",
    };
  }

  // Clone or update the repo into the work directory. With a lane id
  // (Issue #923) this is the lane's own worktree off that clone, so a
  // sibling slot working the same repository cannot move HEAD underneath
  // this run.
  if (state.setupAbandoned) return abandonedSetup(logger);
  logger.info(setupStepStartLine("repository setup"), { repo, issueNumber });
  const setupResult = await deps.git.setupRepo(
    repo,
    config.workDir,
    ctx.laneId,
  );
  if (!setupResult.ok) {
    return {
      category: "push_failure",
      status: "failure",
      reason: `Failed to set up repo ${repo}: ${setupResult.error.message}`,
    };
  }
  let repoPath = setupResult.value;

  // Record initial heartbeat (Issue #631). The initial record is awaited
  // (Issue #1888); on failure release the claim and surface the failure
  // so the worker doesn't proceed without a live heartbeat marker.
  if (state.setupAbandoned) return abandonedSetup(logger);
  logger.info(setupStepStartLine("heartbeat start"), { repo, issueNumber });
  const heartbeatStart = await startHeartbeat({
    repo,
    issueNumber,
    workDir: config.workDir,
    recordFn: deps.crashHandling.recordHeartbeat,
    clearFn: deps.crashHandling.clearHeartbeat,
  });
  // Issue #5128: a heartbeat that starts after the run ended has nothing to
  // stop it, because the run's own cleanup has already passed. A failed start
  // must not release the claim either: the run did that when it ended.
  if (state.setupAbandoned) {
    if (heartbeatStart.ok) await stopHeartbeat(heartbeatStart.value);
    return abandonedSetup(logger);
  }
  if (!heartbeatStart.ok) {
    try {
      const ghClient = deps.github.createClient(logger);
      await ghClient.unassignIssue(repo, issueNumber, [githubUser]);
    } catch (err) {
      logger.warn(
        "Failed to release claim after heartbeat start failure (non-fatal)",
        {
          repo,
          issueNumber,
          error: err instanceof Error ? err.message : String(err),
        },
      );
    }
    return {
      category: "internal_error",
      status: "failure",
      reason: `Failed to start heartbeat: ${heartbeatStart.error.message}`,
    };
  }
  state.heartbeatHandle = heartbeatStart.value;

  // Issue #6281: claim the bundled companions the run was offered, each with
  // its own claim comment and heartbeat. A companion this run cannot claim is
  // dropped, and the lead's run goes on without it.
  if ((ctx.bundleCompanions ?? []).length > 0) {
    if (state.setupAbandoned) return abandonedSetup(logger);
    logger.info(setupStepStartLine("bundle companion claims"), {
      repo,
      issueNumber,
    });
    await claimBundleCompanions(ctx, state, deps, {
      workerId,
      machineId,
      fleetAuthors,
      pushCapableAuthors,
    });
  }

  // Create branch name
  state.branchName = deps.git.createBranchName(issueNumber, issueTitle);

  // Determine default branch from GitHub API, then sync it locally
  if (state.setupAbandoned) return abandonedSetup(logger);
  logger.info(setupStepStartLine("default branch sync"), { repo, issueNumber });
  const detectedBranch = await deps.git.getRepoDefaultBranch(repo);
  if (state.setupAbandoned) return abandonedSetup(logger);
  if (!detectedBranch.ok) {
    return {
      category: "internal_error",
      status: "failure",
      reason:
        `Could not determine default branch for ${repo}: ${detectedBranch.error.message}`,
    };
  }
  const defaultBranch = detectedBranch.value;
  const defaultBranchResult = await deps.git.ensureDefaultBranchCurrent(
    defaultBranch,
    {
      cwd: repoPath,
    },
  );
  if (!defaultBranchResult.ok) {
    logger.warn(`Could not ensure default branch '${defaultBranch}' current`);
  }
  if (state.setupAbandoned) return abandonedSetup(logger);
  state.defaultBranch = defaultBranch;

  // Milestone routing (Issue #423)
  state.baseBranch = state.defaultBranch;
  if (milestoneTitle) {
    state.milestoneBranch = createMilestoneBranchName(milestoneTitle);
    state.baseBranch = state.milestoneBranch;
    logger.info("Milestone routing active", {
      milestone: milestoneTitle,
      milestoneBranch: state.milestoneBranch,
    });

    // Ensure the milestone branch exists on remote, creating from default if needed (Issue #1241)
    const milestoneBranch = state.milestoneBranch;
    const ensureMilestoneBranch = () =>
      deps.git.ensureMilestoneBranchExists(
        milestoneBranch,
        defaultBranch,
        { cwd: repoPath },
      );
    logger.info(setupStepStartLine("milestone branch"), { repo, issueNumber });
    let ensureResult = await ensureMilestoneBranch();
    if (state.setupAbandoned) return abandonedSetup(logger);

    // Issue #2079: a `milestone/**` ruleset enforcing its required checks on
    // branch CREATION refuses the very push that opens the branch, so every
    // claim on that repository died in `setup` inside a minute until the
    // repository was backed off. Issue #2067 put the remedy in the
    // operator-run `setup` command; nothing re-ran it, so the worker clears
    // the block in the run that meets it and retries once.
    let repairNote: string | null = null;
    if (!ensureResult.ok) {
      const recovery = await repairMilestoneCreateBlockAndRetry({
        repo,
        milestoneBranch,
        detail: ensureResult.error.message,
        repair: (target) => deps.github.repairMilestoneCreateBlock(target),
        // The retry pushes the milestone branch, so an abandoned setup
        // declines it (Issue #5128).
        retry: () =>
          state.setupAbandoned
            ? Promise.resolve({
              ok: false,
              error: new Error(ABANDONED_REPAIR_DETAIL),
            })
            : ensureMilestoneBranch(),
      });
      if (recovery.kind === "recovered") {
        logger.info(
          "Milestone ruleset no longer blocks branch creation — branch opened after an in-run repair (Issue #2079)",
          {
            repo,
            issueNumber,
            milestoneBranch: state.milestoneBranch,
            ruleset: recovery.ruleset,
          },
        );
        ensureResult = { ok: true, value: recovery.value };
      } else if (recovery.kind === "failed") {
        // Never swallowed: the failure reason below carries what was tried.
        repairNote = recovery.note;
        logger.warn(
          "In-run milestone ruleset repair did not clear the refusal",
          {
            repo,
            issueNumber,
            milestoneBranch: state.milestoneBranch,
            note: recovery.note,
          },
        );
      }
    }

    if (state.setupAbandoned) return abandonedSetup(logger);
    if (!ensureResult.ok) {
      // Issue #3910: never retarget a milestone-assigned issue at the
      // default branch. The milestone branch exists so a milestone lands
      // behind ONE human-reviewed merge; basing the PR on the default
      // branch does not degrade that gate, it removes it. Fail loud with the
      // underlying git error instead.
      const detail = ensureResult.error.message;
      logger.error(
        "Failed to ensure milestone branch — failing the run (no default-branch fallback)",
        {
          repo,
          issueNumber,
          milestone: milestoneTitle,
          milestoneBranch: state.milestoneBranch,
          error: detail,
        },
      );
      // Issue #4298: never handed to a human. The create-from-default and
      // the in-run ruleset repair above are the remedy, and the normal retry
      // repeats them next run. A repository-level refusal is `repo_config`,
      // which records without charging the ladder (Issue #2220), so the
      // milestone's other issues resume on their own once it clears.
      const repoLevel = isRepoLevelBranchRejection(detail);
      return {
        category: repoLevel ? "repo_config" : "internal_error",
        status: "failure",
        reason:
          `Failed to ensure milestone branch '${state.milestoneBranch}' for milestone ` +
          `'${milestoneTitle}': ${detail}` +
          (repairNote === null ? "" : `\n\n${repairNote}`),
      };
    }

    // The branch exists, so the refusal that once blocked it is gone
    // (Issue #2220). Nothing else ever released the issues that refusal had
    // already labelled: GRQ-FX-validation's ruleset was repaired with
    // sixteen sub-issues still carrying `failed-once`/`failed` for a fault
    // that no longer existed, and a human stripped every one by hand. The
    // first run through here is the first witness that the repository is
    // fixed, so it clears the record. Best-effort — the branch is usable
    // whatever the sweep finds — but never silent.
    const release = await releaseMilestoneBranchRefusalLabels({
      repo,
      milestoneTitle,
      milestoneBranch: state.milestoneBranch,
      labels: {
        failedLabel: config.failedLabel,
        failedOnceLabel: config.failedOnceLabel,
      },
      ghCommandFn: deps.github.runGhCommand,
      // The fleet identity is resolved from the config this phase already
      // holds rather than re-read from disk, as `label_clarification.ts`
      // does — one notion of "the fleet", no second config read.
      authorOptions: {
        fleetAuthors: resolveFleetMaintenanceAuthorSet({
          githubUser,
          fleetPrAuthors: config.fleetPrAuthors,
          serviceAccounts: config.serviceAccounts,
        }),
      },
      log: (message) => logger.warn(message, { repo }),
    });
    if (release.released.length > 0) {
      logger.info(
        "Released failure labels left by a repo-level milestone-branch refusal (Issue #2220)",
        {
          repo,
          milestoneBranch: state.milestoneBranch,
          released: release.released,
        },
      );
    }
    for (const error of release.errors) {
      logger.warn(
        `Milestone-branch refusal label sweep: ${error} (Issue #2220)`,
        { repo, milestoneBranch: state.milestoneBranch },
      );
    }

    // Sync before new work (Issue #1780): no child branch is cut while the
    // milestone branch is behind the default branch. One ladder attempt,
    // charged to the branch's own conflict ledger, in the shared clone the
    // periodic sweep uses — never in this lane's worktree, whose checkout of
    // the milestone branch would then be refused to every other lane.
    //
    // Through the per-cycle memo (Issue #2388): a milestone gets ONE sync
    // attempt per run, not one per issue, so every issue of a branch this
    // cycle cannot bring level is answered from that single attempt.
    if (state.setupAbandoned) return abandonedSetup(logger);
    logger.info(setupStepStartLine("milestone pre-sync"), {
      repo,
      issueNumber,
    });
    const presync = await presyncMilestoneOnceForArming({
      repo,
      milestoneTitle,
      milestoneBranch: state.milestoneBranch,
      defaultBranch: state.defaultBranch,
      cwd: `${config.workDir}/${repoDirName(repo)}`,
      workDir: config.workDir,
      config,
      logger,
      ...(ctx.cycleDeadlineEpochMs !== undefined
        ? { cycleDeadlineEpochMs: ctx.cycleDeadlineEpochMs }
        : {}),
      syncMilestoneBranchFn: deps.git.syncMilestoneBranchWithDefault,
      countCommitsAheadFn: deps.git.countCommitsAhead,
      runGitCommandFn: deps.git.runGitCommand,
      runAgentFn: deps.claude.runClaudeWithRetry,
      // Issue #1558: a merge that landed on a resolution nobody chose is
      // reported once, through the sweep's own escalation.
      ghCommandFn: deps.github.runGhCommand,
    });
    if (state.setupAbandoned) return abandonedSetup(logger);
    if (presync.status === "deferred") {
      // No agent is spent, the issue keeps its pickup label and no human is
      // asked about it: the ledger's deferral paces the branch, the selector
      // skips the milestone's issues while it does, and the release comment
      // states the reason.
      logger.warn(presync.detail, {
        repo,
        issueNumber,
        milestoneBranch: state.milestoneBranch,
        defaultBranch: state.defaultBranch,
      });
      return {
        category: "unknown",
        status: "early_exit",
        reason: MILESTONE_BEHIND_DEFER_REASON,
        expectedSkip: true,
        outcome: expectedNoPrOutcome("setup", presync.detail),
      };
    }
    logger.info(presync.detail, {
      repo,
      issueNumber,
      milestoneBranch: state.milestoneBranch,
      ...(presync.baseSha ? { baseSha: presync.baseSha } : {}),
    });
  }

  // Milestone-aware session branching (Issue #1322):
  // After milestone routing, initialise the milestone session from default
  // if this is the first invocation on this milestone, then restore the
  // appropriate work stream session into .claude/.
  if (ctx.milestoneNumber !== undefined && state.milestoneBranch) {
    const initResult = await initialiseMilestoneSession(
      config.workDir,
      repo,
      ctx.milestoneNumber,
    );
    if (!initResult.ok) {
      logger.warn("Failed to initialise milestone session (non-fatal)", {
        milestoneNumber: ctx.milestoneNumber,
        error: initResult.ok === false ? initResult.error.message : "unknown",
      });
    }
    // Restore the milestone-specific session into .claude/
    if (state.setupAbandoned) return abandonedSetup(logger);
    const sessionResult = await restoreSession(
      repoPath,
      config.workDir,
      repo,
      ctx.milestoneNumber,
    );
    if (!sessionResult.ok) {
      logger.warn("Failed to restore milestone session (non-fatal)", {
        milestoneNumber: ctx.milestoneNumber,
      });
    }
  }

  // Resume-on-reclaim (Issue #4170, #220): a prior attempt that died mid-work
  // left its WIP checkpoints on a pushed `issue-<N>-…` branch. Find that work
  // by ISSUE NUMBER rather than by the current title slug — retitling #211
  // between two claims orphaned a 20-file WIP commit because the second claim
  // derived a different branch name and never looked at the pushed one.
  //
  // The lookup is deliberately NOT gated on `enable_session_resume`: that flag
  // gates the CLI `--resume` conversation replay below, never whether pushed
  // work is used. Discarding a pushed commit is data loss, not an opt-in.
  state.resumedFromCheckpoint = false;
  state.handoverNote = undefined;
  logger.info(setupStepStartLine("session resume"), { repo, issueNumber });
  const persisted = await loadResumeState(config.workDir, repo, issueNumber);
  if (state.setupAbandoned) return abandonedSetup(logger);
  const resumeOutcome = await resumeIssueBranch(
    {
      issueNumber,
      baseBranch: state.baseBranch,
      ...(persisted ? { persistedBranch: persisted.branch } : {}),
      gitOptions: { cwd: repoPath },
      // Issue #3033: a redo must never resume the branch the merge-conflict
      // ladder abandoned. `pushCapableAuthors` is the same fleet-maintenance
      // set the abandon rung itself trusts restart markers from.
      loadAbandonedBranches: () =>
        loadAbandonedBranches(
          repo,
          issueNumber,
          deps.github.runGhCommand,
          pushCapableAuthors,
          (message) => logger.info(message, { repo, issueNumber }),
        ),
    },
    {
      listRemoteIssueBranches: deps.git.listRemoteIssueBranches,
      // The ordering fetches each candidate into the lane worktree, which
      // writes its `FETCH_HEAD` and objects to the shared store (Issue
      // #5128): an abandoned setup keeps the listed order and fetches nothing.
      orderBranchesByRecency: (branches, gitOptions) =>
        state.setupAbandoned
          ? Promise.resolve([...branches])
          : deps.git.orderBranchesByRecency(branches, gitOptions),
      countCommitsAhead: deps.git.countCommitsAhead,
      // The one call that moves HEAD in the lane worktree (Issue #5128): an
      // abandoned setup declines the checkout rather than start it, because
      // the slot's next run on this repository may share that worktree.
      resumeFeatureBranchFromRemote: (branch, gitOptions) =>
        state.setupAbandoned
          ? Promise.resolve({ ok: true, value: false })
          : deps.git.resumeFeatureBranchFromRemote(branch, gitOptions),
    },
  );
  if (state.setupAbandoned) return abandonedSetup(logger);
  // One line on every claim naming the branch resumed, or saying none existed.
  const resumeMessage = describeResumeOutcome(resumeOutcome, issueNumber);
  if (resumeOutcome.reason === "lookup-failed") {
    logger.warn(resumeMessage, { repo, issueNumber });
  } else {
    logger.info(resumeMessage, {
      repo,
      issueNumber,
      candidates: resumeOutcome.candidates,
      ...(resumeOutcome.skipped.length > 0
        ? { skipped: resumeOutcome.skipped }
        : {}),
    });
  }
  if (resumeOutcome.branch) {
    // The resumed branch — not the title-derived name — is the branch this run
    // commits, pushes and opens its PR from.
    state.branchName = resumeOutcome.branch;
    state.resumedFromCheckpoint = true;
    // The portable half of the briefing (Issue #771): the interrupted run's
    // handover file is committed on this branch, so it is readable from the
    // tree just checked out — on any host, under any provider, and without a
    // session id. Read here; the execute phase splices it into the prompt.
    // Absent on every branch preserved before #769, which resumes on the
    // generic note instead.
    const handover = await readHandoverNote(repoPath, issueNumber);
    const handoverLog = {
      repo,
      issueNumber,
      path: handoverFilePath(issueNumber),
    };
    if (handover.status === "found") {
      state.handoverNote = handover.content;
      logger.info("Handover file read from the resumed branch (Issue #771)", {
        ...handoverLog,
        chars: handover.content.length,
      });
    } else if (handover.status === "unreadable") {
      // A present-but-unreadable file is a fault, not an absence: say so
      // rather than reporting "no handover" and resuming on the generic note
      // as though the branch had never carried one.
      logger.warn(
        "Handover file on the resumed branch could not be read — resuming " +
          "with the generic prior-progress note (Issue #771)",
        { ...handoverLog, error: handover.error.message },
      );
    } else {
      logger.info(
        "No handover file on the resumed branch — resuming with the " +
          "generic prior-progress note (Issue #771)",
        handoverLog,
      );
    }
    // Where the resumed branch started is recorded by the execute phase as
    // `executeStartHeadSha` (Issue #148) — the completion phase reads that to
    // tell "this run advanced the checkpoint" from "this run added nothing to
    // it", so setup does not capture its own copy.
    if (
      config.enableSessionResume && persisted?.sessionId &&
      persisted.branch === resumeOutcome.branch
    ) {
      // Prime CLI session continuity (Issue #1324) from the persisted state.
      // phaseCount is forced to at least 1 so the execute phase passes
      // `--resume` and replays the prior conversation from the durable
      // transcript.
      state.sessionResumeState = {
        sessionId: persisted.sessionId,
        phaseCount: Math.max(1, persisted.phaseCount),
        ...(persisted.providerId ? { providerId: persisted.providerId } : {}),
        ...(persisted.credentialScope
          ? { credentialScope: persisted.credentialScope }
          : {}),
      };
      logger.info("Priming CLI session resume from persisted state", {
        branch: state.branchName,
      });
    }
  } else if (resumeOutcome.abandoned.length > 0) {
    // Issue #3033: every candidate was a branch the merge-conflict ladder
    // abandoned — resuming none of them is correct, but the fresh branch this
    // run cuts below must not collide with one, or the push races the
    // abandoned PR's own (closed, undeleted) head.
    const freshBranch = freshRedoBranchName(
      state.branchName,
      resumeOutcome.abandoned,
    );
    logger.info(
      "Starting this redo on a fresh branch — its title-derived name was " +
        "abandoned by an earlier merge-conflict restart (Issue #3033)",
      {
        repo,
        issueNumber,
        abandoned: resumeOutcome.abandoned,
        branchName: freshBranch,
      },
    );
    state.branchName = freshBranch;
  }

  // Join the issue's stream conversation (Issue #2333). The per-issue
  // checkpoint above wins where it primed a session: it names the very
  // conversation this branch's interrupted run was having, which is closer to
  // the work than the stream's. Otherwise an implementation run continues the
  // conversation its stream — this repository's milestone, or its blank stream
  // — has been having, instead of starting empty.
  //
  // An idle-task sweep keeps its per-issue session and reads no stream record;
  // `primeStreamSession` returns undefined for it, and for any fault.
  //
  // Issue #2530: so does a run that shared a busy stream. Another host is
  // inside that conversation right now, so this run starts its own — no stream
  // session, no compaction of someone else's transcript, and (because
  // `state.streamSession` stays unset) no stream record or `vibe-stream-holder`
  // marker written when it finishes.
  const sharedStream = claimResult.value.streamShared;
  if (sharedStream) {
    logger.info(
      "Stream shared — keeping a per-issue session (Issue #2530)",
      {
        repo,
        issueNumber,
        stream: sharedStream.streamLabel,
        holderIssue: sharedStream.holderIssue,
        holderHost: sharedStream.holderHost,
      },
    );
  }
  if (
    config.enableSessionResume && !state.sessionResumeState && !sharedStream
  ) {
    const providerId = anticipatedProviderId({
      ...(config.repoConfig?.[repo]
        ? { repoConfig: config.repoConfig[repo] }
        : {}),
      logger,
    });
    // Stored sessions with no recorded creator are presumed the preferred
    // provider's (Issue #2638), so one filed under the fallback is skipped.
    const preferredProviderId = preferredStreamProviderId({
      ...(config.repoConfig?.[repo]
        ? { repoConfig: config.repoConfig[repo] }
        : {}),
      logger,
    });
    // `primeStreamSession` can delete a stored stream session, which the
    // slot's next run may already have adopted (Issue #5128).
    if (state.setupAbandoned) return abandonedSetup(logger);
    const adoption = await primeStreamSession({
      workDir: config.workDir,
      repo,
      preferredProviderId,
      ...(ctx.milestoneTitle !== undefined
        ? { milestoneTitle: ctx.milestoneTitle }
        : {}),
      providerId,
      runKind: resolveStreamRunKind(ctx.issueLabels),
      logger,
    });
    if (state.setupAbandoned) return abandonedSetup(logger);
    if (adoption) {
      state.sessionResumeState = adoption.state;
      // `holderHost` is what the run records on the milestone's tracking issue
      // when it finishes (Issue #2336): the conversation ends up on this
      // machine's disk, so this machine gets the stream's next issue first.
      state.streamSession = {
        stream: adoption.stream,
        providerId,
        holderHost: machineId,
      };
      // Compact that conversation before the issue's first phase runs
      // (Issue #2337). It has carried every issue of this stream so far, so
      // left alone it is the next issue that dies of a full context window.
      // Not proved compacted, the issue opens a new conversation, which the
      // stream then carries on from (Issue #4116).
      const freshSession = await deps.claude.primeStreamCompaction({
        outcome: adoption.outcome,
        providerId,
        ...(adoption.state.providerId !== undefined
          ? { sessionProviderId: adoption.state.providerId }
          : {}),
        sessionId: adoption.state.sessionId,
        cwd: repoPath,
        workDir: config.workDir,
        logger,
        logFields: { repo, issueNumber },
      });
      if (freshSession) state.sessionResumeState = createSessionResumeState();
    }
  }

  // Create feature branch from base (skipped when a checkpoint was resumed).
  // The abandon check sits outside that condition: a resumed setup runs on to
  // the host-fault label sweep and the pre-setup command as well.
  if (state.setupAbandoned) return abandonedSetup(logger);
  if (!state.resumedFromCheckpoint) {
    logger.info(setupStepStartLine("feature branch"), { repo, issueNumber });
    let branchResult = await deps.git.createFeatureBranchFromBase(
      state.branchName,
      state.baseBranch,
      { cwd: repoPath },
    );
    // No repair ladder for an abandoned setup: it would re-clone the store
    // every lane of this repository shares (Issue #5128).
    if (state.setupAbandoned) return abandonedSetup(logger);
    // Whether the failure (if any) belongs to the shared-clone repair ladder
    // below, rather than being an ordinary branch failure — decides whether
    // CLONE_CORRUPT_MARKER goes into the final reason (Issue #2884).
    let isCloneCorruptFailure = false;

    // Re-clone the repository off its remote and retry branch creation once
    // (Issue #1093), shared by the object-store rung below and the Issue
    // #2884 broken-ref rung as their common last resort.
    const reCloneAndRetry = async (): Promise<string> => {
      if (state.setupAbandoned) return ABANDONED_REPAIR_DETAIL;
      const repair = await deps.git.repairObjectStore({
        repo,
        workDir: config.workDir,
      });
      if (!repair.ok) {
        logger.error("Object-store repair failed (Issue #1093)", {
          repo,
          issueNumber,
          error: repair.error.message,
        });
        return repair.error.message;
      }
      logger.info(
        "Repository re-cloned — retrying the feature branch (Issue #1093)",
        {
          repo,
          issueNumber,
          removed: repair.value.removed,
          fsck: repair.value.fsck,
        },
      );
      // The lane's worktree went with the clone, so take a fresh one off
      // the new store before retrying.
      if (state.setupAbandoned) return ABANDONED_REPAIR_DETAIL;
      const reSetup = await deps.git.setupRepo(
        repo,
        config.workDir,
        ctx.laneId,
      );
      if (!reSetup.ok) {
        logger.error(
          "Could not take a working tree off the repaired clone (Issue #1093)",
          { repo, issueNumber, error: reSetup.error.message },
        );
        return `the repaired clone could not be re-opened: ${reSetup.error.message}`;
      }
      repoPath = reSetup.value;
      if (state.setupAbandoned) return ABANDONED_REPAIR_DETAIL;
      branchResult = await deps.git.createFeatureBranchFromBase(
        state.branchName,
        state.baseBranch,
        { cwd: repoPath },
      );
      if (!branchResult.ok) {
        return `the branch still could not be created after the re-clone: ${branchResult.error.message}`;
      }
      return "";
    };

    // Issue #1093: `inflate: data stream error` is not a bad ref, it is a
    // damaged object in the store every lane worktree of this repository
    // shares — so failing the issue here fails the next issue, and the one
    // after that, identically. Every object is recoverable from the remote,
    // so repair and retry rather than hand a human a fault the worker can
    // fix itself.
    if (
      !branchResult.ok && isObjectStoreCorruption(branchResult.error.message)
    ) {
      isCloneCorruptFailure = true;
      const corruption = branchResult.error.message;
      let repairDetail = "";
      if (!claimObjectStoreRepair(repo)) {
        // Already re-cloned this run and the corruption came back: the work
        // volume is the fault, not the objects. Do not spend another clone.
        repairDetail =
          "the object store was already re-cloned this run and the " +
          "corruption recurred";
        logger.error(
          "Object-store corruption recurred after this run's re-clone — not re-cloning again (Issue #1093)",
          { repo, issueNumber, error: corruption },
        );
      } else {
        logger.error(
          "Shared object store is corrupt — re-cloning the repository before failing the issue (Issue #1093)",
          { repo, issueNumber, error: corruption },
        );
        repairDetail = await reCloneAndRetry();
      }

      // Issue #4298: a repair that did not hold is not handed to a human.
      // The run fails `clone_corrupt` naming the repository, and the next
      // run takes the once-per-run claim afresh and re-clones again.
      if (!branchResult.ok) {
        logger.error("Object-store repair did not hold (Issue #4298)", {
          repo,
          issueNumber,
          detail: repairDetail,
        });
      }
    } else if (
      !branchResult.ok && isBrokenRefFailure(branchResult.error.message)
    ) {
      // Issue #2884: a broken ref in the shared clone — `bad object
      // refs/heads/…`, `ignoring broken ref refs/remotes/origin/…` — fails
      // branch creation for every issue in the repository identically, just
      // like the object-store corruption above. Repair cheapest first: drop
      // the broken local refs and prune-fetch from origin, which is far
      // cheaper than a re-clone and clears the common case outright; only
      // fall back to the #1093 re-clone when the sweep does not hold.
      isCloneCorruptFailure = true;
      const brokenRefOutput = branchResult.error.message;
      let repairDetail = "";
      if (!claimObjectStoreRepair(repo)) {
        // Shares the #1093 once-per-repo claim: sweep-then-reclone is one
        // ladder, taken at most once per repository per run.
        repairDetail =
          "the clone was already repaired this run and the broken refs " +
          "recurred";
        logger.error(
          "Broken refs recurred after this run's repair — not repairing again (Issue #2884)",
          { repo, issueNumber, error: brokenRefOutput },
        );
      } else {
        logger.error(
          "Shared clone has broken refs — sweeping them before failing the issue (Issue #2884)",
          { repo, issueNumber, error: brokenRefOutput },
        );
        const sweep = await deps.git.sweepBrokenRefs({ cwd: repoPath });
        if (state.setupAbandoned) return abandonedSetup(logger);
        if (!sweep.ok) {
          repairDetail = sweep.error.message;
          logger.error("Broken-ref sweep failed (Issue #2884)", {
            repo,
            issueNumber,
            error: repairDetail,
          });
        } else {
          logger.info(
            "Broken refs swept — retrying the feature branch (Issue #2884)",
            { repo, issueNumber, removed: sweep.value.removed },
          );
          branchResult = await deps.git.createFeatureBranchFromBase(
            state.branchName,
            state.baseBranch,
            { cwd: repoPath },
          );
          if (!branchResult.ok) {
            repairDetail =
              `the branch still could not be created after sweeping broken refs: ${branchResult.error.message}`;
          }
        }

        if (!branchResult.ok) {
          logger.error(
            "Broken-ref sweep did not clear the failure — falling back to a re-clone (Issue #2884)",
            { repo, issueNumber },
          );
          repairDetail = await reCloneAndRetry();
        }
      }

      // Issue #4298: as with object-store corruption, never handed to a
      // human — the next run sweeps and re-clones again.
      if (!branchResult.ok) {
        logger.error("Broken-ref repair did not hold (Issue #4298)", {
          repo,
          issueNumber,
          detail: repairDetail,
        });
      }
    }

    if (state.setupAbandoned) return abandonedSetup(logger);
    if (!branchResult.ok) {
      const msg = branchResult.error.message;
      return {
        category: isCloneCorruptFailure ? "clone_corrupt" : "internal_error",
        status: "failure",
        reason: isCloneCorruptFailure
          ? `Failed to create feature branch: ${CLONE_CORRUPT_MARKER} (${repo}): ${msg}`
          : `Failed to create feature branch: ${msg}`,
      };
    }
  }

  if (state.setupAbandoned) return abandonedSetup(logger);
  state.repoPath = repoPath;

  // A feature branch just got created off a fresh clone on this host — the
  // first witness that the host is healthy again. Any issue still carrying
  // `failed-once`/`failed` purely because a host fault (corrupt clone, full
  // disk, failed container build) was blamed on it can be released now
  // (Issue #2890). Best-effort — the branch is usable whatever the sweep
  // finds — but never silent.
  const hostFaultRelease = await releaseHostFaultFailureLabels({
    repo,
    labels: {
      failedLabel: config.failedLabel,
      failedOnceLabel: config.failedOnceLabel,
    },
    ghCommandFn: deps.github.runGhCommand,
    authorOptions: {
      fleetAuthors: resolveFleetMaintenanceAuthorSet({
        githubUser,
        fleetPrAuthors: config.fleetPrAuthors,
        serviceAccounts: config.serviceAccounts,
      }),
    },
    log: (message) => logger.warn(message, { repo }),
  });
  if (hostFaultRelease.released.length > 0) {
    logger.info(
      "Released failure labels left by a worker-host fault (Issue #2890)",
      { repo, released: hostFaultRelease.released },
    );
  }
  for (const error of hostFaultRelease.errors) {
    logger.warn(
      `Host-fault label sweep: ${error} (Issue #2890)`,
      { repo },
    );
  }

  // Run repository-specific pre-setup command if configured (Issue #85, #1184)
  if (state.setupAbandoned) return abandonedSetup(logger);
  logger.info(setupStepStartLine("pre-setup command"), { repo, issueNumber });
  const preSetupResult = await runPreSetupCommand(
    repo,
    repoPath,
    config.repoConfig,
  );
  if (!preSetupResult.ok) {
    logger.warn("Pre-setup command failed (non-fatal)", {
      repo,
      error: preSetupResult.error.message,
    });
  } else if (preSetupResult.value === "completed") {
    logger.info("Pre-setup command completed successfully", { repo });
  }

  logger.info("Branch setup complete", {
    branch: state.branchName,
    base: state.baseBranch,
  });

  return { status: "continue" };
}
