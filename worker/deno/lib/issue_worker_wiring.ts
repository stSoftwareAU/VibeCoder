import { resolveIssueAllocation } from "./subscription_allocation_runtime.ts";
/**
 * Dependency injection and module wiring for the issue worker.
 *
 * Provides a `WorkerDeps` interface that aggregates all dependencies the
 * issue worker needs, a `createDefaultDeps()` factory for production wiring,
 * and a `createMockDeps()` helper for test mocking.
 *
 * Issue #962: Part of the Deno worker orchestration migration (#918).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { recordPrFollowOnFromGithub } from "./lifecycle_follow_on.ts";
import { setupDeadlineMs } from "./setup_steps.ts";
import { type Clock, systemClock } from "./clock.ts";

import {
  createMissingScopeWarner,
  type MissingScopeWarner,
  warnMissingWorkflowScopeOnce,
  type WorkflowScopeState,
  workflowScopeState,
} from "./workflow_scope.ts";
import type { GitHubClient, Logger, Result, WorkerConfig } from "../types.ts";

// ---------------------------------------------------------------------------
// Imports — real implementations wired by createDefaultDeps()
// ---------------------------------------------------------------------------

// GitHub operations
import { createGitHubClient, runGhCommand } from "./github.ts";
import {
  isPrLiveStateRead,
  OPEN_CONFLICTING_PR_PAYLOAD,
} from "./pr_live_state.ts";
import { safeGhCommand } from "./gh_wrapper.ts";
import { ensureLabelExists } from "./label_operations.ts";
import { handleIssueFailure } from "./label_failure.ts";
import { checkGhAuth } from "./gh_auth.ts";
import {
  type RepairMilestoneResult,
  repairMilestoneRulesetCreateBlock,
} from "./milestone_ruleset_check.ts";
import { runGhOrThrow } from "./gh_spawn.ts";
import {
  type AdminRepairDeps,
  type RecordedAdminRepairBlocker,
  repairAdminOnlyFinding,
} from "./admin_only_finding.ts";
import { type GhCommandFn, hardenRepo } from "./repo_settings_harden.ts";

/**
 * The production seams for {@link repairAdminOnlyFinding} (Issue #5727):
 * `harden` is `hardenRepo` with `apply` passed through, so a read-only plan
 * sends no write; `readGitHub` is a read-only `gh api` GET of the endpoint the
 * repair builds itself.
 */
export function adminRepairDeps(
  ghCommandFn: GhCommandFn,
  knownBlockers: readonly RecordedAdminRepairBlocker[],
): AdminRepairDeps {
  return {
    harden: (target, kinds, apply) =>
      hardenRepo(target, { apply, ghCommandFn, onlyKinds: kinds }),
    readGitHub: async (endpoint) => {
      try {
        return {
          ok: true,
          value: JSON.parse(await ghCommandFn(["api", endpoint])),
        };
      } catch (e) {
        return {
          ok: false,
          error: e instanceof Error ? e : new Error(String(e)),
        };
      }
    },
    knownBlockers,
  };
}

// Git operations
import {
  createBranchName,
  createFeatureBranchFromBase,
  ensureMilestoneBranchExists,
  reconcileHeadToBranch,
  resumeFeatureBranchFromRemote,
} from "./git_branch.ts";
import {
  countCommitsAhead,
  listRemoteIssueBranches,
  orderBranchesByRecency,
} from "./git_issue_branches.ts";
import {
  commitAndPushPending,
  ensureDefaultBranchCurrent,
  gateUnpushedCommits,
  pushUnpushedCommits,
  recoverExistingPr,
} from "./git_push.ts";
import { recordCheckEvidence } from "./check_evidence.ts";
import {
  formatBranchChanges,
  type RepoFormatterDeps,
} from "./repo_formatters.ts";
import { resolveRebaseConflicts } from "./git_conflict_resolution.ts";
import { recoverGitState } from "./git_state_recovery.ts";
import {
  syncFeatureBranchWithDefault,
  syncMilestoneBranchWithDefault,
} from "./git_pull.ts";
import { recoverFromPushRejection } from "./git_push_recovery.ts";
import { validateRepoState } from "./git_repo_validation.ts";
import {
  type IssueAssignmentInput,
  type IssueAssignmentRecord,
  productionIssueAssignmentSeams,
  recordIssueAssignment,
} from "./issue_assignment.ts";
import { getRepoDefaultBranch } from "./shell_helpers.ts";
import { setupRepo as setupRepoCommand } from "../commands/git_operations.ts";
import { repairSharedObjectStore } from "./object_store_repair.ts";
import { sweepBrokenRefs } from "./broken_ref_repair.ts";
import { ensureRepoClone } from "./ensure_repo_clone.ts";
import { ensureLaneWorktree } from "./lane_worktree.ts";
import { runGitCommand } from "./git_timeout.ts";
import {
  type PrePrVerifierInput,
  type PrePrVerifierResult,
  runPrePrVerifier,
} from "./pre_pr_verifier.ts";
import { cleanWorkingTree } from "./ignored_path_clean.ts";
import { restoreSession } from "./session_manager.ts";
import { branchHeadChanged, captureBranchHead } from "./branch_head_tracker.ts";

// Issue operations
import {
  findIssuesByLabel,
  findOldestIssue,
  findPlanningIssuesWithFallback,
} from "./issue_finder.ts";
import { fetchIssueData } from "./issue_data.ts";
import { IssueCache } from "./issue_cache.ts";
import { checkClaimChurn, claimIssue } from "./claim_issue.ts";
import {
  type FilterableIssue,
  filterAndSort,
  filterByAllowedAuthors,
} from "./issue_filter.ts";
import { selectHighestPriority } from "./issue_priority.ts";
import { fetchAllIssues, getBlockingPRForIssue } from "./issue_query.ts";
import { checkParentBlocked } from "./issue_dependencies.ts";

// PR operations
import {
  AutoMergeResult,
  enableAutoMerge,
  finalisePr,
} from "./pr_auto_merge.ts";
import { handlePrCommentFailure, markCommentProcessed } from "./pr_comments.ts";
import { validatePrEvidence } from "./pr_evidence.ts";
import { retargetPrToMilestone } from "./pr_retarget.ts";
import { ensurePrReferencesIssue } from "./pr_body.ts";
import {
  closeDuplicatePrs,
  findExistingPrForBranch,
  findExistingPrForIssue,
  linkPrToIssue,
  updatePrLabels,
} from "./pr_issue_linking.ts";
import { checkCiStatus, directMergePr } from "./direct_merge.ts";

// Claude operations
import { runOrchestratedIssueRun } from "./orchestration/issue_run_gate.ts";
import { checkClaudeHealth, runClaudeWithRetry } from "./claude_runner.ts";
import { prepareCodegraphContext } from "./codegraph_context.ts";
import { prepareRtkRun, rtkProviderId } from "./rtk_output.ts";
import { primeStreamCompaction } from "./stream_compaction.ts";
import { buildClaudeModelArgs } from "./claude_executor.ts";
import { activeAgentProvider, agentProviderById } from "./agent_provider.ts";
import {
  isHealthCacheValid,
  recordHealthCheckSuccess,
} from "./health_check_cache.ts";

// Config operations
import { loadConfig, validateConfig } from "./config.ts";
import { isRepoAllowed, validateConfigFull } from "./config_validator.ts";
import { buildDefaultWorkerConfig } from "./config_defaults.ts";

// Security
import {
  detectBotAccounts,
  detectSuspiciousPatterns,
  isAuthorisedCommenter,
  validateIssueInput,
} from "./security.ts";

// Failure tracking
import {
  resetFailures,
  shouldExitOnFailures,
  trackFailure,
} from "./failure_tracker.ts";
import {
  isIssueInCooldown as cooldownIsIssueInCooldown,
  recordIssueCooldown,
} from "./cooldown_state.ts";
import { getSleepInterval, recordZeroProgress } from "./circuit_breaker.ts";
import {
  isRepoDeprioritised,
  recordRepoFailure,
} from "./repo_failure_tracker.ts";
import { detectFailureCategory } from "./failure_diagnosis.ts";

// Crash handling
import { cleanupInProgressIssue } from "./crash_cleanup.ts";
import { sendCrashNotification } from "./crash_notification.ts";
import {
  clearHeartbeat,
  detectAndRecoverStuckIssues,
  recordHeartbeat,
  recordMilestone,
} from "./stuck_issue_detector.ts";

// Infrastructure
import { createLogger } from "./logger.ts";
import { atomicWrite, safeReadFile } from "./file_utils.ts";
import { safeMktemp } from "./temp_utils.ts";
import { checkAndCleanupDiskSpace } from "./disk_space.ts";
import { checkAndRotateLog } from "./log_rotation.ts";
import { buildIssuePrompt } from "./prompt_builder.ts";
import {
  collectGraftContext,
  type GraftContextCollector,
} from "./graft_context.ts";
import { getOrGenerateCodebaseMap } from "./codebase_map_cache.ts";
import { loadPrompt } from "./prompt_manager.ts";
import { shuffleArray } from "./array_utils.ts";
import { evaluateRunGuard } from "./run_entrypoint.ts";

// Quality
import { runQualityGate } from "./quality_gate.ts";
import { formatSummary } from "./quality_helpers.ts";
import { collectDiffableGateFindings } from "./baseline_gate.ts";
import { defaultMutationRunnerSeams } from "./mutation_runner.ts";
import {
  type DiscriminationRunInput,
  runSecurityFixDiscrimination,
  type SecurityFixDiscrimination,
} from "./security_fix_discrimination.ts";
import {
  fileBaselineCarryoverTracker,
  fileRedCheckTracker,
} from "./baseline_carryover_tracker.ts";
import {
  readBaselineQualityCache,
  writeBaselineQualityCache,
} from "./baseline_quality_cache.ts";

// ---------------------------------------------------------------------------
// Sub-interface definitions
// ---------------------------------------------------------------------------

/** GitHub operations — gh CLI, API client, labels, auth. */
export interface GitHubDeps {
  createClient: (logger: Logger) => GitHubClient;
  safeGhCommand: typeof safeGhCommand;
  runGhCommand: (args: string[]) => Promise<string>;
  ensureLabelExists: typeof ensureLabelExists;
  handleIssueFailure: typeof handleIssueFailure;
  checkGhAuth: typeof checkGhAuth;
  /**
   * Exempt a create-blocking `milestone/**` ruleset from branch creation
   * (Issue #2079).
   *
   * A seam rather than a direct call: the setup phase reaches it only after
   * a push the repository refused, and a test driving that path must not
   * spawn `gh` at github.com.
   */
  repairMilestoneCreateBlock: (repo: string) => Promise<RepairMilestoneResult>;
  /**
   * Apply the setting a repository-admin finding asks for (Issue #4298),
   * returning the applied steps or the refusal. A seam for the same reason as
   * the ruleset repair above: a test must not write settings on github.com.
   */
  repairRepoSettingsFinding: (
    repo: string,
    issueBody: string,
    knownBlockers: readonly RecordedAdminRepairBlocker[],
  ) => Promise<Result<string>>;
}

/** Git operations — branching, push, conflict resolution, state recovery. */
export interface GitDeps {
  /**
   * Provide the working tree for a run.
   *
   * With `laneId` (Issue #923) the lane gets its own git worktree off the
   * shared clone, so two slots working the same repository never share
   * `HEAD`, the index or the checkout. Without it, the shared clone —
   * unchanged, and still what the CLI single-issue path uses.
   */
  setupRepo: (
    repo: string,
    workDir: string,
    laneId?: string,
  ) => Promise<Result<string>>;
  /**
   * Re-clone a repository whose shared object store is corrupt (Issue
   * #1093). The lane worktrees share one object store, so a damaged object
   * is a repository-wide fault the worker repairs rather than fails on.
   */
  repairObjectStore: typeof repairSharedObjectStore;
  /**
   * Sweep broken refs out of the shared clone and re-fetch from origin
   * (Issue #2884). Cheaper than a full re-clone and run before it, since a
   * stray broken loose ref is the common case.
   */
  sweepBrokenRefs: typeof sweepBrokenRefs;
  createBranchName: typeof createBranchName;
  createFeatureBranchFromBase: typeof createFeatureBranchFromBase;
  resumeFeatureBranchFromRemote: typeof resumeFeatureBranchFromRemote;
  /** Find an issue's pushed branches by number rather than title (#220). */
  listRemoteIssueBranches: typeof listRemoteIssueBranches;
  orderBranchesByRecency: typeof orderBranchesByRecency;
  countCommitsAhead: typeof countCommitsAhead;
  reconcileHeadToBranch: typeof reconcileHeadToBranch;
  pushUnpushedCommits: typeof pushUnpushedCommits;
  /** Pre-push changed-file gate over unpushed commits (Issue #3689). */
  gateUnpushedCommits: typeof gateUnpushedCommits;
  /** Keep what a passed gate ran, for the pre-PR verifier (Issue #6049). */
  recordCheckEvidence: typeof recordCheckEvidence;
  /**
   * Run the repo's formatters over the branch's changed files and commit the
   * result, before the quality and pre-push gates (part of #2932).
   */
  formatBranchChanges: typeof formatBranchChanges;
  /** Runner for the archive commit; tests shield its git (Issue #5371). */
  formatterDeps?: RepoFormatterDeps;
  commitAndPushPending: typeof commitAndPushPending;
  ensureDefaultBranchCurrent: typeof ensureDefaultBranchCurrent;
  getRepoDefaultBranch: typeof getRepoDefaultBranch;
  resolveRebaseConflicts: typeof resolveRebaseConflicts;
  recoverGitState: typeof recoverGitState;
  runGitCommand: typeof runGitCommand;
  syncFeatureBranchWithDefault: typeof syncFeatureBranchWithDefault;
  /**
   * Merge the default branch down into a milestone branch (Issue #1780).
   * The setup phase runs it before it cuts a child branch, so no child is
   * based on a milestone branch that is behind the default branch.
   */
  syncMilestoneBranchWithDefault: typeof syncMilestoneBranchWithDefault;
  recoverFromPushRejection: typeof recoverFromPushRejection;
  validateRepoState: typeof validateRepoState;
  ensureMilestoneBranchExists: typeof ensureMilestoneBranchExists;
  captureBranchHead: typeof captureBranchHead;
  branchHeadChanged: typeof branchHeadChanged;
}

/** Issue operations — finder, data, cache, claim, filter, priority. */
export interface IssueDeps {
  findOldestIssue: typeof findOldestIssue;
  findIssuesByLabel: typeof findIssuesByLabel;
  findPlanningIssuesWithFallback: typeof findPlanningIssuesWithFallback;
  fetchIssueData: typeof fetchIssueData;
  createIssueCache: (cacheDir?: string, ttlSeconds?: number) => IssueCache;
  claimIssue: typeof claimIssue;
  checkClaimChurn: typeof checkClaimChurn;
  filterAndSort: typeof filterAndSort;
  filterByAllowedAuthors: typeof filterByAllowedAuthors;
  selectHighestPriority: typeof selectHighestPriority;
  fetchAllIssues: typeof fetchAllIssues;
  getBlockingPRForIssue: typeof getBlockingPRForIssue;
  checkParentBlocked: typeof checkParentBlocked;
  isIssueInCooldown: typeof cooldownIsIssueInCooldown;
}

/** PR operations — creation, auto-merge, comments, CI, retarget. */
export interface PrDeps {
  enableAutoMerge: typeof enableAutoMerge;
  finalisePr: typeof finalisePr;
  markCommentProcessed: typeof markCommentProcessed;
  handlePrCommentFailure: typeof handlePrCommentFailure;
  validatePrEvidence: typeof validatePrEvidence;
  retargetPrToMilestone: typeof retargetPrToMilestone;
  ensurePrReferencesIssue: typeof ensurePrReferencesIssue;
  linkPrToIssue: typeof linkPrToIssue;
  findExistingPrForIssue: typeof findExistingPrForIssue;
  findExistingPrForBranch: typeof findExistingPrForBranch;
  closeDuplicatePrs: typeof closeDuplicatePrs;
  recoverExistingPr: typeof recoverExistingPr;
  updatePrLabels: typeof updatePrLabels;
  checkCiStatus: typeof checkCiStatus;
  directMergePr: typeof directMergePr;
}

/** Claude operations — runner, executor, auth, health. */
export interface ClaudeDeps {
  /**
   * Environment lookup the pre-spawn provider planner reads (Issue #4109):
   * the image stamp and provider settings. Optional so existing doubles need
   * no change; absent, the process environment is read.
   */
  env?: (name: string) => string | undefined;
  /** TokenEconomizer plugin directory (Issue #4956). Absent uses the installed plugin; tests point it at a fixture. */
  tokenEconomizerPluginDir?: string;
  runOrchestratedIssueRun: typeof runOrchestratedIssueRun;
  runClaudeWithRetry: typeof runClaudeWithRetry;
  /**
   * Kept so a test can script a model reply without it counting as an agent
   * turn. The completion phase does not ask this question: the summary claim
   * check was removed (Issue #4234).
   */
  runSummaryClaimQuestion: typeof runClaudeWithRetry;
  /**
   * The execution-capable pre-PR verifier the completion phase runs after the
   * summary is written (Issue #3395) — a seam separate from
   * `runClaudeWithRetry` so a test can script its verdict without real git or
   * a model, and so tests counting agent turns are unaffected.
   */
  runPrePrVerifier: (input: PrePrVerifierInput) => Promise<PrePrVerifierResult>;
  /**
   * Build or refresh the run's CodeGraph index (Issue #2159, part of #2145).
   *
   * Sits beside the agent invocation because that is what it serves: the
   * index is prepared, the `codegraph` MCP entry and the one prompt line are
   * handed over together, and the run's `codegraph_explore` tally is read
   * back. A test injects a fake preparer so no suite spawns `codegraph`.
   */
  prepareCodegraphContext: typeof prepareCodegraphContext;
  /**
   * Prepare this run's RTK shell-output filter (Issue #2383, part of #2328).
   *
   * Sits beside the agent invocation for the same reason as CodeGraph above:
   * it hands the spawn its `PreToolUse` hook and the one prompt line that
   * goes with it, and reads the saved-token figure back. A test injects a
   * scripted preparer so no suite spawns `rtk`.
   */
  prepareRtkRun: typeof prepareRtkRun;
  /**
   * Name the provider an invocation will run under, for RTK (Issue #2383).
   *
   * A seam rather than a direct call because the run's *active* provider is
   * read from the process environment (`VIBE_AGENT_PROVIDER`). A test that had
   * to set that variable to reach the `unsupported` branch mutates state every
   * parallel test worker shares — the race Issue #880 caps — so a test injects
   * the id instead.
   */
  rtkProviderId: typeof rtkProviderId;
  /**
   * Compact a resumed stream's conversation before the run (Issue #2337);
   * `true` means the run must start a new session instead (Issue #4116).
   *
   * A seam (Issue #2642) because the production path spawns the real agent
   * CLI for a `/compact` turn and walks its transcript tree. A mocked test
   * that resumed a stream — any round after the first on a shared `workDir` —
   * spawned `claude` for real and paid a second or more per round for it.
   */
  primeStreamCompaction: typeof primeStreamCompaction;
  runHealthCheck: typeof checkClaudeHealth;
  /**
   * Classify a failure as the provider's auth error. `providerId` names the
   * provider the run actually spawned when the pre-spawn planner rerouted it
   * (Issue #4109); absent, the active provider classifies, as before.
   */
  isClaudeAuthError: (output: string, providerId?: string) => boolean;
  buildClaudeModelArgs: typeof buildClaudeModelArgs;
  isHealthCacheValid: typeof isHealthCacheValid;
  recordHealthCheckSuccess: typeof recordHealthCheckSuccess;
}

/** Config operations — loading, validation, defaults. */
export interface ConfigDeps {
  loadConfig: typeof loadConfig;
  validateConfig: typeof validateConfig;
  validateConfigFull: typeof validateConfigFull;
  buildDefaultWorkerConfig: (
    overrides?: Record<string, unknown>,
  ) => WorkerConfig;
  isRepoAllowed: (repos: string[], repo: string) => boolean;
}

/** Security — authorisation checks, pattern detection. */
export interface SecurityDeps {
  validateIssueInput: typeof validateIssueInput;
  detectSuspiciousPatterns: typeof detectSuspiciousPatterns;
  isAuthorisedCommenter: typeof isAuthorisedCommenter;
  detectBotAccounts: typeof detectBotAccounts;
}

/** Failure tracking — failures, cooldowns, circuit breaker, repo failures. */
export interface FailureTrackingDeps {
  trackFailure: typeof trackFailure;
  shouldExitOnFailures: typeof shouldExitOnFailures;
  resetFailures: typeof resetFailures;
  recordIssueCooldown: typeof recordIssueCooldown;
  isIssueInCooldown: typeof cooldownIsIssueInCooldown;
  recordZeroProgress: typeof recordZeroProgress;
  getSleepInterval: typeof getSleepInterval;
  recordRepoFailure: typeof recordRepoFailure;
  isRepoDeprioritised: typeof isRepoDeprioritised;
  detectFailureCategory: typeof detectFailureCategory;
}

/** Crash handling — cleanup, notifications, stuck issue detection. */
export interface CrashHandlingDeps {
  cleanupInProgressIssue: typeof cleanupInProgressIssue;
  sendCrashNotification: typeof sendCrashNotification;
  detectAndRecoverStuckIssues: typeof detectAndRecoverStuckIssues;
  recordHeartbeat: typeof recordHeartbeat;
  clearHeartbeat: typeof clearHeartbeat;
  /**
   * Append a milestone to the heartbeat progress log (Issue #3753).
   *
   * Processors call this to make what they are doing visible inside the
   * single heartbeat comment; it never posts a new comment and never fails
   * the work it describes.
   */
  recordMilestone: typeof recordMilestone;
}

/** Infrastructure — file I/O, temp files, disk, logs, prompts, misc. */
export interface InfrastructureDeps {
  resolveIssueAllocation: typeof resolveIssueAllocation;
  /** Record a PR follow-on cycle without changing the existing tier counters (Issue #3720). */
  recordPrFollowOn: (
    input: Parameters<typeof recordPrFollowOnFromGithub>[0],
  ) => Promise<void>;
  atomicWrite: typeof atomicWrite;
  safeReadFile: typeof safeReadFile;
  safeMktemp: typeof safeMktemp;
  checkAndCleanupDiskSpace: typeof checkAndCleanupDiskSpace;
  checkAndRotateLog: typeof checkAndRotateLog;
  buildPrompt: typeof buildIssuePrompt;
  /**
   * Collect the Graft repo-context bundle for the run (Issue #2102, part of
   * #2060). Spawns nothing while the host switch is off.
   */
  collectGraftContext: GraftContextCollector;
  /** Generate (or reuse) the per-repo codebase map (Issue #4281). */
  getCodebaseMap: typeof getOrGenerateCodebaseMap;
  /**
   * Read or mint the issue's stable lifecycle assignment and append its
   * assignment event to this host's ledger (Issue #3718), before the agent runs.
   */
  recordIssueAssignment: (
    request: IssueAssignmentInput & { workDir: string },
  ) => Promise<IssueAssignmentRecord>;
  /** How long the setup phase may run before the run abandons it (Issue #5128). */
  setupDeadlineMs: (
    config: WorkerConfig,
    input: { milestone: boolean },
  ) => number;
  /** Arms the setup deadline (Issue #5128); a test drives its own clock. */
  setupClock: Clock;
  loadPrompt: typeof loadPrompt;
  shuffleArray: typeof shuffleArray;
  evaluateRunGuard: typeof evaluateRunGuard;
  /**
   * What the launcher's preflight recorded about the `workflow` OAuth scope
   * (Issue #1475), as three states (Issue #1952): a token that has the scope
   * is not the same thing as a launcher that never looked, and only the
   * three-state reading lets the completion phase say which it is.
   *
   * Production reads the launcher's verdict; tests inject it, so no test has
   * to mutate the process environment.
   */
  workflowScopeState: () => WorkflowScopeState;
  /**
   * Logs, once per process, that the token lacks the `workflow` scope
   * (Issue #2689). Injected so each test owns its latch.
   */
  warnMissingWorkflowScope: MissingScopeWarner;
}

/** Quality — quality gate, helpers. */
export interface QualityDeps {
  runQualityGate: typeof runQualityGate;
  /**
   * Why a new build step must not start in the checkout (Issue #4360).
   * Production leaves it unset and gets `parkInFlightBuild`; a test passes
   * one over a fake ephemeral root (Issue #5739).
   */
  parkBuild?: (checkoutPath: string) => Promise<string | null>;
  formatSummary: typeof formatSummary;
  /** Collect check-agnostic diffable findings for the baseline-aware gate (Issue #2604). */
  collectDiffableGateFindings: typeof collectDiffableGateFindings;
  /**
   * File a deduplicated `needs-human` tracker for pre-existing carryover
   * findings on a bypassed PR (Issue #2605).
   */
  fileBaselineCarryoverTracker: typeof fileBaselineCarryoverTracker;
  /**
   * File the same deduplicated tracker for the checks that are red on the
   * repository's own default branch (Issue #1852).
   */
  fileRedCheckTracker: typeof fileRedCheckTracker;
  /**
   * Reuse a baseline gate outcome recorded for a byte-identical checkout
   * (Issue #4283) instead of re-running the whole suite.
   */
  readBaselineQualityCache: typeof readBaselineQualityCache;
  /** Record a baseline gate outcome for reuse (Issue #4283). */
  writeBaselineQualityCache: typeof writeBaselineQualityCache;
  /**
   * Run the cited security test red→green: against the base production files,
   * then against the fix (Issue #3659). Optional: when absent, a security-fix
   * PR whose discrimination check is due blocks as `discrimination-not-checked`
   * — it never passes unchecked.
   */
  runSecurityFixDiscrimination?: (
    input: DiscriminationRunInput,
  ) => Promise<SecurityFixDiscrimination>;
}

// ---------------------------------------------------------------------------
// WorkerDeps — top-level aggregation
// ---------------------------------------------------------------------------

/** Aggregated dependencies for the issue worker. */
export interface WorkerDeps {
  logger: Logger;
  config: ConfigDeps;
  github: GitHubDeps;
  git: GitDeps;
  issues: IssueDeps;
  pr: PrDeps;
  claude: ClaudeDeps;
  security: SecurityDeps;
  failureTracking: FailureTrackingDeps;
  crashHandling: CrashHandlingDeps;
  infrastructure: InfrastructureDeps;
  quality: QualityDeps;
}

async function setupRepoFn(
  repo: string,
  workDir: string,
  laneId?: string,
): Promise<Result<string>> {
  // Issue #923: a lane works in its own worktree, never in the shared
  // `${WORK_DIR}/<repo>` clone. `setupRepo` opens with `reset --hard` +
  // `clean -fd`, so two slots pointed at one clone would each throw away
  // the other's work; that is why slots were excluded from a repository a
  // sibling held, and why only one slot could ever serve a backlog
  // concentrated in one repository. `ensureRepoClone` clones only when the
  // clone is missing or broken (no repository, or corrupt — Issue #3708), and
  // the worktree gives the lane its own
  // HEAD, index and checkout off the same object store — no second copy of
  // history, which matters because the work volume only ever grows.
  if (laneId !== undefined) {
    const clone = await ensureRepoClone(repo, workDir);
    if (!clone.ok) {
      return {
        ok: false,
        error: new Error(
          clone.message ?? `Could not clone ${repo} into ${workDir}`,
        ),
      };
    }
    const worktree = await ensureLaneWorktree({
      workDir,
      repo,
      laneId,
      repoPath: clone.repoPath,
    });
    if (!worktree.ok) return worktree;

    // Parity with `setupRepo`, which every run relied on to start clean.
    // A lane's worktree is created once and reused across cycles, so
    // without this a run inherits whatever the previous one left behind.
    // `checkout <default>` is deliberately NOT part of that parity: the
    // shared clone has the default branch checked out, git refuses to
    // check the same branch out twice, and the feature branch is created
    // from `origin/<base>` regardless.
    await runGitCommand(["reset", "--hard", "HEAD"], { cwd: worktree.value });
    // Including the ignored executable paths (Issue #1443): a lane's worktree
    // is the longest-lived reused tree there is, so it is exactly where a
    // previous run's content would wait for the next one. As in `setupRepo`,
    // a clean that could not do that refuses the worktree.
    const cleaned = await cleanWorkingTree({ cwd: worktree.value });
    if (!cleaned.ok) return { ok: false, error: cleaned.error };
    await restoreSession(worktree.value, workDir, repo);
    return worktree;
  }
  const result = await setupRepoCommand(repo, workDir);
  if (!result.success) {
    return { ok: false, error: new Error(result.message) };
  }
  return { ok: true, value: result.message };
}

// ---------------------------------------------------------------------------
// createDefaultDeps — production wiring
// ---------------------------------------------------------------------------

/**
 * Create a WorkerDeps wired with all real implementations.
 *
 * Replaces the implicit wiring that currently happens via shell `source`
 * statements and `deno_run_command` calls.
 */
export function createDefaultDeps(
  options: { logger?: Logger } = {},
): WorkerDeps {
  // The caller's logger when given (Issue #4320): run_core builds a
  // file-backed logger for worker.log, and every phase of workOnIssue —
  // baseline, context budget, the agent-progress lines, phase heartbeats,
  // WIP checkpoints — must reach that same file. The stderr-only default
  // is for callers with no file sink (CLI commands, tests).
  const logger = options.logger ?? createLogger({
    debug: Deno.env.get("DEBUG") === "true",
  });

  return {
    logger,

    config: {
      loadConfig,
      validateConfig,
      validateConfigFull,
      buildDefaultWorkerConfig: buildDefaultWorkerConfig as (
        overrides?: Record<string, unknown>,
      ) => WorkerConfig,
      isRepoAllowed,
    },

    github: {
      createClient: createGitHubClient,
      safeGhCommand,
      runGhCommand,
      ensureLabelExists,
      handleIssueFailure,
      checkGhAuth,
      // Issue #2079: the worker's own identity writes the ruleset. GitHub
      // answers a write from a non-admin with 404, which
      // `repairMilestoneRulesetCreateBlock` explains rather than swallows,
      // so a repository the fleet cannot repair still reaches a human.
      repairMilestoneCreateBlock: (repo: string) =>
        repairMilestoneRulesetCreateBlock(
          repo,
          (args, stdin) =>
            runGhOrThrow(args, stdin === undefined ? {} : { stdin }),
        ),
      // Issue #4298: the worker applies a repository-admin finding's setting
      // with its own token, and only that finding's steps.
      // Issue #5727: read-only checks come first; `readGitHub` only ever
      // receives the `repos/...` endpoint the repair builds itself.
      repairRepoSettingsFinding: (
        repo: string,
        issueBody: string,
        knownBlockers: readonly RecordedAdminRepairBlocker[],
      ) =>
        repairAdminOnlyFinding(
          repo,
          issueBody,
          adminRepairDeps(runGhCommand, knownBlockers),
        ),
    },

    git: {
      setupRepo: setupRepoFn,
      repairObjectStore: repairSharedObjectStore,
      sweepBrokenRefs,
      createBranchName,
      createFeatureBranchFromBase,
      resumeFeatureBranchFromRemote,
      listRemoteIssueBranches,
      orderBranchesByRecency,
      countCommitsAhead,
      reconcileHeadToBranch,
      pushUnpushedCommits,
      gateUnpushedCommits,
      recordCheckEvidence,
      formatBranchChanges,
      commitAndPushPending,
      ensureDefaultBranchCurrent,
      getRepoDefaultBranch,
      resolveRebaseConflicts,
      recoverGitState,
      runGitCommand,
      syncFeatureBranchWithDefault,
      syncMilestoneBranchWithDefault,
      recoverFromPushRejection,
      validateRepoState,
      ensureMilestoneBranchExists,
      captureBranchHead,
      branchHeadChanged,
    },

    issues: {
      findOldestIssue,
      findIssuesByLabel,
      findPlanningIssuesWithFallback,
      fetchIssueData,
      createIssueCache: (cacheDir?: string, ttlSeconds?: number) =>
        new IssueCache(cacheDir, ttlSeconds),
      claimIssue,
      checkClaimChurn,
      filterAndSort,
      filterByAllowedAuthors,
      selectHighestPriority,
      fetchAllIssues,
      getBlockingPRForIssue,
      checkParentBlocked,
      isIssueInCooldown: cooldownIsIssueInCooldown,
    },

    pr: {
      enableAutoMerge,
      finalisePr,
      markCommentProcessed,
      handlePrCommentFailure,
      validatePrEvidence,
      retargetPrToMilestone,
      ensurePrReferencesIssue,
      linkPrToIssue,
      findExistingPrForIssue,
      findExistingPrForBranch,
      closeDuplicatePrs,
      recoverExistingPr,
      updatePrLabels,
      checkCiStatus,
      directMergePr,
    },

    claude: {
      env: (name) => Deno.env.get(name),
      runOrchestratedIssueRun,
      runClaudeWithRetry,
      runSummaryClaimQuestion: runClaudeWithRetry,
      runPrePrVerifier: (input) => runPrePrVerifier(input),
      prepareCodegraphContext,
      prepareRtkRun,
      rtkProviderId,
      primeStreamCompaction,
      runHealthCheck: checkClaudeHealth,
      // Provider-auth classification goes through the seam (Issue #4067),
      // so a different provider classifies its own auth failures.
      isClaudeAuthError: (output: string, providerId?: string) =>
        (providerId ? agentProviderById(providerId) : undefined)
          ?.isAuthError(output) ?? activeAgentProvider().isAuthError(output),
      buildClaudeModelArgs,
      isHealthCacheValid,
      recordHealthCheckSuccess,
    },

    security: {
      validateIssueInput,
      detectSuspiciousPatterns,
      isAuthorisedCommenter,
      detectBotAccounts,
    },

    failureTracking: {
      trackFailure,
      shouldExitOnFailures,
      resetFailures,
      recordIssueCooldown,
      isIssueInCooldown: cooldownIsIssueInCooldown,
      recordZeroProgress,
      getSleepInterval,
      recordRepoFailure,
      isRepoDeprioritised,
      detectFailureCategory,
    },

    crashHandling: {
      cleanupInProgressIssue,
      sendCrashNotification,
      detectAndRecoverStuckIssues,
      recordHeartbeat,
      clearHeartbeat,
      recordMilestone,
    },

    infrastructure: {
      atomicWrite,
      safeReadFile,
      safeMktemp,
      checkAndCleanupDiskSpace,
      checkAndRotateLog,
      buildPrompt: buildIssuePrompt,
      collectGraftContext,
      getCodebaseMap: getOrGenerateCodebaseMap,
      resolveIssueAllocation,
      recordPrFollowOn: (input) =>
        recordPrFollowOnFromGithub(input, runGhCommand),
      recordIssueAssignment: ({ workDir, ...input }) =>
        recordIssueAssignment(
          input,
          productionIssueAssignmentSeams(workDir, runGhCommand),
        ),
      setupDeadlineMs,
      setupClock: systemClock,
      loadPrompt,
      shuffleArray,
      evaluateRunGuard,
      workflowScopeState: () => workflowScopeState(),
      warnMissingWorkflowScope: warnMissingWorkflowScopeOnce,
    },

    quality: {
      runQualityGate,
      formatSummary,
      collectDiffableGateFindings,
      fileBaselineCarryoverTracker,
      fileRedCheckTracker,
      readBaselineQualityCache,
      writeBaselineQualityCache,
      runSecurityFixDiscrimination: (input) =>
        runSecurityFixDiscrimination(input, defaultMutationRunnerSeams()),
    },
  };
}

// ---------------------------------------------------------------------------
// createMockDeps — test-friendly stubs
// ---------------------------------------------------------------------------

/** Options for partially overriding mock dependencies. */
export interface MockDepsOverrides {
  logger?: Partial<Logger>;
  config?: Partial<ConfigDeps>;
  github?: Partial<GitHubDeps>;
  git?: Partial<GitDeps>;
  issues?: Partial<IssueDeps>;
  pr?: Partial<PrDeps>;
  claude?: Partial<ClaudeDeps>;
  security?: Partial<SecurityDeps>;
  failureTracking?: Partial<FailureTrackingDeps>;
  crashHandling?: Partial<CrashHandlingDeps>;
  infrastructure?: Partial<InfrastructureDeps>;
  quality?: Partial<QualityDeps>;
}

/** No-op function for mock stubs. */
const noop = () => {};

/**
 * Constrain a mock implementation to the real dependency signature (Issue
 * #2167).
 *
 * Replaces the previous `as unknown as T` double-cast pattern. The generic
 * parameter is the target dep slot (e.g. `ConfigDeps["loadConfig"]`); the
 * passed `impl` must be assignable to that type, so any drift between the
 * production signature (carried in via `typeof`) and the mock body shows up
 * as a compile error here — restoring the type signal the deps interface
 * was designed to provide.
 *
 * The `(...args: never[]) => unknown` bound is the function-bottom type:
 * every function type extends it, so the helper accepts any dep slot
 * without erasing structure on the way through.
 */
function mockFn<T extends (...args: never[]) => unknown>(impl: T): T {
  return impl;
}

/** Create a silent no-op logger for testing. */
function createMockLogger(overrides?: Partial<Logger>): Logger {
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
    ...overrides,
  };
}

/**
 * Create a WorkerDeps with all dependencies stubbed for testing.
 *
 * Mock functions return safe defaults (empty results, no-ops, etc.).
 * Pass `overrides` to replace specific dependencies while keeping the
 * rest as stubs.
 */
/**
 * A GitHubClient that performs no network I/O (Issue #4347): reads answer
 * empty, writes succeed silently. `getIssue` rejects, because a test that
 * needs issue data must say what it is.
 */
export function mockGitHubClient(): GitHubClient {
  return {
    getIssue: () =>
      Promise.reject(
        new Error(
          "createMockDeps: getIssue is not stubbed — override github.createClient",
        ),
      ),
    getIssueComments: () => Promise.resolve([]),
    addLabel: () => Promise.resolve(),
    removeLabel: () => Promise.resolve(),
    postComment: () => Promise.resolve(undefined),
    updateComment: () => Promise.resolve(),
    editIssue: () => Promise.resolve(),
    assignIssue: () => Promise.resolve(),
    unassignIssue: () => Promise.resolve(),
    closeIssue: () => Promise.resolve(),
  };
}

export function createMockDeps(overrides?: MockDepsOverrides): WorkerDeps {
  const defaultConfig = buildDefaultWorkerConfig();

  const mockLogger = createMockLogger(overrides?.logger);

  const mockConfig: ConfigDeps = {
    loadConfig: mockFn<ConfigDeps["loadConfig"]>(() =>
      Promise.resolve(defaultConfig)
    ),
    validateConfig: mockFn<ConfigDeps["validateConfig"]>(noop),
    validateConfigFull: mockFn<ConfigDeps["validateConfigFull"]>(() => ({
      valid: true,
      errors: [],
      warnings: [],
    })),
    buildDefaultWorkerConfig: () => defaultConfig,
    isRepoAllowed: () => true,
    ...overrides?.config,
  };

  const mockGithub: GitHubDeps = {
    // A no-op recording client, NOT the production one (Issue #4347). The
    // mock used to hand back createGitHubClient(): 65 test files use
    // createMockDeps and 52 never override createClient, so any path that
    // touched it spawned a real `gh` against github.com, 404'd, and was
    // retried with 2 s + 4 s + 8 s back-off — ~50 % of the whole quality
    // gate on an authenticated worker VM (issue_worker_test 44 s → 0.2 s
    // with gh denied, identical pass counts). A test that wants the real
    // client opts in through overrides.github.createClient.
    createClient: mockFn<GitHubDeps["createClient"]>(() => mockGitHubClient()),
    safeGhCommand: mockFn<GitHubDeps["safeGhCommand"]>(() =>
      Promise.resolve({
        ok: true,
        value: {
          stdout: "",
          stderr: "",
          exitCode: 0,
          timedOut: false,
          rateLimited: false,
          circuitBroken: false,
        },
      })
    ),
    // Issue #1774: every PR pass re-reads live PR state before its first
    // write. A mock fleet's PRs are open, so the default answers that one
    // read; a test that wants a closed PR overrides `runGhCommand` itself.
    // Issue #2307: the read carries `mergeable` too, and a mock PR the
    // merge-conflict pass reached is one the queue says conflicts.
    runGhCommand: (args: string[]) =>
      isPrLiveStateRead(args)
        ? Promise.resolve(OPEN_CONFLICTING_PR_PAYLOAD)
        : Promise.resolve(""),
    ensureLabelExists: mockFn<GitHubDeps["ensureLabelExists"]>(() =>
      Promise.resolve({ ok: true, value: undefined })
    ),
    handleIssueFailure: mockFn<GitHubDeps["handleIssueFailure"]>(() =>
      Promise.resolve({
        ok: true,
        value: {
          markedAsFailedOnce: true,
          failureCategory: "unknown",
          isInfrastructure: false,
        },
      })
    ),
    checkGhAuth: mockFn<GitHubDeps["checkGhAuth"]>(() =>
      Promise.resolve({
        ok: true,
        value: { valid: true, message: "Mock auth OK" },
      })
    ),
    // Issue #2079: a mocked repository carries no create-blocking ruleset, so
    // the default writes nothing. A test that wants the repair overrides it.
    repairMilestoneCreateBlock: mockFn<
      GitHubDeps["repairMilestoneCreateBlock"]
    >(() =>
      Promise.resolve({
        ok: true,
        repaired: false,
        reason: "mock: no ruleset read",
      })
    ),
    // Issue #4298: a mocked repository's setting already holds. A test that
    // wants a refusal overrides it.
    repairRepoSettingsFinding: mockFn<
      GitHubDeps["repairRepoSettingsFinding"]
    >(() => Promise.resolve({ ok: true, value: "mock: already holds" })),
    ...overrides?.github,
  };

  const mockGit: GitDeps = {
    setupRepo: mockFn<GitDeps["setupRepo"]>(() =>
      Promise.resolve({ ok: true, value: "/tmp/test-repo" })
    ),
    // Default: no test's clone is corrupt, so the repair is never reached
    // unless a test makes `createFeatureBranchFromBase` say otherwise.
    repairObjectStore: mockFn<GitDeps["repairObjectStore"]>(() =>
      Promise.resolve({
        ok: true,
        value: { fsck: "", removed: [], repoPath: "/tmp/test-repo" },
      })
    ),
    // Default: no test's clone has broken refs, so the sweep is never
    // reached unless a test makes `createFeatureBranchFromBase` say
    // otherwise (Issue #2884).
    sweepBrokenRefs: mockFn<GitDeps["sweepBrokenRefs"]>(() =>
      Promise.resolve({ ok: true, value: { removed: [] } })
    ),
    createBranchName: mockFn<GitDeps["createBranchName"]>((
      issueNumber: number,
      title: string,
    ) =>
      `issue-${issueNumber}-${
        title.slice(0, 20).toLowerCase().replace(/\s+/g, "-")
      }`
    ),
    createFeatureBranchFromBase: mockFn<GitDeps["createFeatureBranchFromBase"]>(
      () => Promise.resolve({ ok: true, value: "mock-branch" }),
    ),
    resumeFeatureBranchFromRemote: mockFn<
      GitDeps["resumeFeatureBranchFromRemote"]
    >(() => Promise.resolve({ ok: true, value: false })),
    // Default: the remote carries no branch for the issue, so a mocked run
    // starts clean unless the test says otherwise (#220).
    listRemoteIssueBranches: mockFn<GitDeps["listRemoteIssueBranches"]>(() =>
      Promise.resolve({ ok: true, value: [] })
    ),
    orderBranchesByRecency: mockFn<GitDeps["orderBranchesByRecency"]>((
      branches: readonly string[],
    ) => Promise.resolve([...branches])),
    countCommitsAhead: mockFn<GitDeps["countCommitsAhead"]>(() =>
      Promise.resolve({ ok: true, value: 1 })
    ),
    reconcileHeadToBranch: mockFn<GitDeps["reconcileHeadToBranch"]>(() =>
      Promise.resolve({
        ok: true,
        value: { action: "already-on-branch", fromRef: "mock-branch" },
      })
    ),
    pushUnpushedCommits: mockFn<GitDeps["pushUnpushedCommits"]>(() =>
      Promise.resolve({ ok: true, value: 0 })
    ),
    gateUnpushedCommits: mockFn<GitDeps["gateUnpushedCommits"]>(() =>
      Promise.resolve({ ok: true, value: { kind: "passed", checksRun: [] } })
    ),
    recordCheckEvidence: mockFn<GitDeps["recordCheckEvidence"]>(() =>
      Promise.resolve({ ok: true, value: { path: "", sha256: "", runId: "" } })
    ),
    formatBranchChanges: mockFn<GitDeps["formatBranchChanges"]>(() =>
      Promise.resolve({ runs: [], failures: [], committed: false })
    ),
    commitAndPushPending: mockFn<GitDeps["commitAndPushPending"]>(() =>
      Promise.resolve({
        ok: true,
        value: {
          committedNewChanges: false,
          commitsPushed: 0,
          finalUnpushedCount: 0,
          finalUnpushedSource: "remote-head" as const,
        },
      })
    ),
    ensureDefaultBranchCurrent: mockFn<GitDeps["ensureDefaultBranchCurrent"]>(
      () => Promise.resolve({ ok: true, value: "main" }),
    ),
    getRepoDefaultBranch: mockFn<GitDeps["getRepoDefaultBranch"]>(() =>
      Promise.resolve({ ok: true, value: "main" })
    ),
    resolveRebaseConflicts: mockFn<GitDeps["resolveRebaseConflicts"]>(() =>
      Promise.resolve({ ok: true, value: { filesResolved: 0, rounds: 0 } })
    ),
    recoverGitState: mockFn<GitDeps["recoverGitState"]>(() =>
      Promise.resolve({ ok: true, value: { actions: [], recovered: true } })
    ),
    runGitCommand: mockFn<GitDeps["runGitCommand"]>(() =>
      Promise.resolve({ ok: true, value: { code: 0, stdout: "", stderr: "" } })
    ),
    syncFeatureBranchWithDefault: mockFn<
      GitDeps["syncFeatureBranchWithDefault"]
    >(() => Promise.resolve({ ok: true, value: "synced" })),
    // Issue #1780: a mocked run's milestone branch merges cleanly, so the
    // pre-cut sync is a no-op unless the test says otherwise.
    syncMilestoneBranchWithDefault: mockFn<
      GitDeps["syncMilestoneBranchWithDefault"]
    >(() => Promise.resolve({ ok: true, value: { message: "synced" } })),
    recoverFromPushRejection: mockFn<GitDeps["recoverFromPushRejection"]>(() =>
      Promise.resolve({ ok: true, value: "recovered" })
    ),
    validateRepoState: mockFn<GitDeps["validateRepoState"]>(() =>
      Promise.resolve({
        ok: true,
        value: { valid: true, actions: [], warnings: [] },
      })
    ),
    ensureMilestoneBranchExists: mockFn<GitDeps["ensureMilestoneBranchExists"]>(
      () =>
        Promise.resolve({ ok: true, value: "mock milestone branch ensured" }),
    ),
    captureBranchHead: mockFn<GitDeps["captureBranchHead"]>(() =>
      Promise.resolve({
        ok: true,
        value: "0000000000000000000000000000000000000000",
      })
    ),
    branchHeadChanged: mockFn<GitDeps["branchHeadChanged"]>(() =>
      Promise.resolve({ ok: true, value: false })
    ),
    ...overrides?.git,
  };

  const mockIssues: IssueDeps = {
    findOldestIssue: mockFn<IssueDeps["findOldestIssue"]>(() =>
      Promise.resolve({ found: false, output: "", summary: "mock" })
    ),
    findIssuesByLabel: mockFn<IssueDeps["findIssuesByLabel"]>(() =>
      Promise.resolve({ found: false, output: "", summary: "mock" })
    ),
    findPlanningIssuesWithFallback: mockFn<
      IssueDeps["findPlanningIssuesWithFallback"]
    >(() => Promise.resolve({ found: false, output: "", summary: "mock" })),
    fetchIssueData: mockFn<IssueDeps["fetchIssueData"]>(() =>
      Promise.resolve({
        title: "",
        body: "",
        labels: [],
        comments: [],
        state: "OPEN",
        milestoneTitle: "",
      })
    ),
    createIssueCache: () => new IssueCache(),
    claimIssue: mockFn<IssueDeps["claimIssue"]>(() =>
      Promise.resolve({ ok: true, value: { claimed: true, workerId: "mock" } })
    ),
    checkClaimChurn: mockFn<IssueDeps["checkClaimChurn"]>(() =>
      Promise.resolve({ ok: true, value: { churnCount: 0, escalated: false } })
    ),
    filterAndSort: mockFn<IssueDeps["filterAndSort"]>((
      issues: FilterableIssue[],
    ) => issues),
    filterByAllowedAuthors: mockFn<IssueDeps["filterByAllowedAuthors"]>((
      issues: FilterableIssue[],
    ) => issues),
    selectHighestPriority: mockFn<IssueDeps["selectHighestPriority"]>(() =>
      null
    ),
    fetchAllIssues: mockFn<IssueDeps["fetchAllIssues"]>(() =>
      Promise.resolve([])
    ),
    getBlockingPRForIssue: mockFn<IssueDeps["getBlockingPRForIssue"]>(() =>
      null
    ),
    checkParentBlocked: mockFn<IssueDeps["checkParentBlocked"]>(() =>
      Promise.resolve({
        ok: true,
        value: {
          isBlocked: false,
          openChildren: [],
          closedChildren: [],
          totalChildren: 0,
        },
      })
    ),
    isIssueInCooldown: mockFn<IssueDeps["isIssueInCooldown"]>(() =>
      Promise.resolve(false)
    ),
    ...overrides?.issues,
  };

  const mockPr: PrDeps = {
    enableAutoMerge: mockFn<PrDeps["enableAutoMerge"]>(() =>
      Promise.resolve({
        result: AutoMergeResult.Enabled,
        message: "Mock auto-merge enabled",
      })
    ),
    finalisePr: mockFn<PrDeps["finalisePr"]>(() =>
      Promise.resolve({
        ok: true,
        value: { result: AutoMergeResult.Enabled, message: "finalised" },
      })
    ),
    markCommentProcessed: mockFn<PrDeps["markCommentProcessed"]>(() =>
      Promise.resolve({ ok: true, value: undefined })
    ),
    handlePrCommentFailure: mockFn<PrDeps["handlePrCommentFailure"]>(() =>
      Promise.resolve()
    ),
    validatePrEvidence: mockFn<PrDeps["validatePrEvidence"]>(() => ({
      ok: true,
      value: "mock pr summary",
    })),
    retargetPrToMilestone: mockFn<PrDeps["retargetPrToMilestone"]>(() =>
      Promise.resolve({ ok: true, value: "retargeted" })
    ),
    ensurePrReferencesIssue: mockFn<PrDeps["ensurePrReferencesIssue"]>((
      body: string,
    ) => body),
    linkPrToIssue: mockFn<PrDeps["linkPrToIssue"]>(() =>
      Promise.resolve({ ok: true, value: undefined })
    ),
    findExistingPrForIssue: mockFn<PrDeps["findExistingPrForIssue"]>(() =>
      Promise.resolve({ ok: false, error: new Error("No PR found") })
    ),
    findExistingPrForBranch: mockFn<PrDeps["findExistingPrForBranch"]>(() =>
      Promise.resolve({ ok: false, error: new Error("No PR found") })
    ),
    closeDuplicatePrs: mockFn<PrDeps["closeDuplicatePrs"]>(() =>
      Promise.resolve(0)
    ),
    recoverExistingPr: mockFn<PrDeps["recoverExistingPr"]>(() =>
      Promise.resolve({ ok: true, value: "recovered" })
    ),
    updatePrLabels: mockFn<PrDeps["updatePrLabels"]>(() =>
      Promise.resolve({ ok: true, value: undefined })
    ),
    checkCiStatus: mockFn<PrDeps["checkCiStatus"]>(() =>
      Promise.resolve({ ok: true, value: { status: "passed" } })
    ),
    directMergePr: mockFn<PrDeps["directMergePr"]>(() =>
      Promise.resolve({ ok: true, value: { merged: true } })
    ),
    ...overrides?.pr,
  };

  const mockClaude: ClaudeDeps = {
    runOrchestratedIssueRun: async () => ({
      ok: true,
      value: { output: "mock orchestrated", exitCode: 0, timedOut: false },
    }),
    runClaudeWithRetry: mockFn<ClaudeDeps["runClaudeWithRetry"]>(() =>
      Promise.resolve({
        ok: true,
        value: { exitCode: 0, output: "mock", timedOut: false },
      })
    ),
    // The summary claim check that called this seam was removed (Issue
    // #4234). The mock stays so a test can still script the function;
    // completion does not call it.
    runSummaryClaimQuestion: mockFn<ClaudeDeps["runSummaryClaimQuestion"]>(
      () =>
        Promise.resolve({
          ok: false,
          error: new Error(
            "summary claim question not scripted in this mock (Issue #3257)",
          ),
        }),
    ),
    // Not scripted by default (Issue #3395): a test that says nothing about
    // the verifier gets a clean, non-blocking verdict and no warning (a
    // "not checked" result is logged at warn). A test that exercises the
    // verifier scripts this seam.
    runPrePrVerifier: mockFn<ClaudeDeps["runPrePrVerifier"]>(() =>
      Promise.resolve({
        status: "checked",
        review: {
          summary: "pre-PR verifier not scripted in this mock (Issue #3395)",
          findings: [],
          testChanges: "none",
          testChangeNotes: [],
          unrelatedIssues: [],
          checklist: [],
          closure: [],
        },
      })
    ),
    // Off by default (Issue #2159): a test that says nothing about CodeGraph
    // gets the switched-off behaviour and spawns nothing.
    prepareCodegraphContext: mockFn<ClaudeDeps["prepareCodegraphContext"]>(() =>
      Promise.resolve({ status: "off", enabled: false })
    ),
    // Off by default (Issue #2383): the real preparer, forced switched-off, so
    // a test that says nothing about RTK gets a genuine `off` run — the same
    // prompt and argv it always had — and spawns nothing.
    prepareRtkRun: mockFn<ClaudeDeps["prepareRtkRun"]>((options) =>
      prepareRtkRun({ ...options, enabled: false })
    ),
    // The real resolver: it only *reads* the environment, and the preparer
    // above is forced off, so the id it names decides nothing in a test that
    // says nothing about RTK.
    rtkProviderId: mockFn<ClaudeDeps["rtkProviderId"]>(rtkProviderId),
    // Nothing to compact by default (Issue #2642): the real one spawns the
    // agent CLI, so a mocked test that resumed a stream ran `claude` for real.
    // `false` keeps the resumed session (Issue #4116).
    primeStreamCompaction: mockFn<ClaudeDeps["primeStreamCompaction"]>(() =>
      Promise.resolve(false)
    ),
    runHealthCheck: mockFn<ClaudeDeps["runHealthCheck"]>(() =>
      Promise.resolve({ healthy: true, exitCode: 0, message: "OK" })
    ),
    isClaudeAuthError: () => false,
    buildClaudeModelArgs: () => [],
    isHealthCacheValid: mockFn<ClaudeDeps["isHealthCacheValid"]>(() => ({
      ok: true,
      value: true,
    })),
    recordHealthCheckSuccess: mockFn<ClaudeDeps["recordHealthCheckSuccess"]>(
      () => ({ ok: true, value: undefined }),
    ),
    ...overrides?.claude,
  };

  const mockSecurity: SecurityDeps = {
    validateIssueInput: mockFn<SecurityDeps["validateIssueInput"]>(() => ({
      titleLength: 10,
      bodyLength: 100,
      titleSuspicious: false,
      bodySuspicious: false,
    })),
    detectSuspiciousPatterns: mockFn<SecurityDeps["detectSuspiciousPatterns"]>(
      () => ({
        detected: false,
        context: "mock",
      }),
    ),
    isAuthorisedCommenter: () => true,
    detectBotAccounts: mockFn<SecurityDeps["detectBotAccounts"]>(() => ({
      botCount: 0,
      botNames: [],
    })),
    ...overrides?.security,
  };

  const emptyFailureState = {
    consecutiveFailures: 0,
    lastFailureKey: "",
    lastFailureTimestamp: 0,
  };
  const emptyCircuitState = {
    zeroCycles: 0,
    lastUpdated: 0,
    operationFailures: {},
  };
  const mockFailureTracking: FailureTrackingDeps = {
    trackFailure: mockFn<FailureTrackingDeps["trackFailure"]>(() =>
      Promise.resolve({ ok: true, value: emptyFailureState })
    ),
    shouldExitOnFailures: mockFn<FailureTrackingDeps["shouldExitOnFailures"]>(
      () => Promise.resolve(false),
    ),
    resetFailures: mockFn<FailureTrackingDeps["resetFailures"]>(() =>
      Promise.resolve({ ok: true, value: emptyFailureState })
    ),
    recordIssueCooldown: mockFn<FailureTrackingDeps["recordIssueCooldown"]>(
      () =>
        Promise.resolve({
          ok: true,
          value: { state: { entries: [] }, consecutiveFailures: 0 },
        }),
    ),
    isIssueInCooldown: mockFn<FailureTrackingDeps["isIssueInCooldown"]>(() =>
      Promise.resolve(false)
    ),
    recordZeroProgress: mockFn<FailureTrackingDeps["recordZeroProgress"]>(() =>
      Promise.resolve({ ok: true, value: emptyCircuitState })
    ),
    getSleepInterval: mockFn<FailureTrackingDeps["getSleepInterval"]>(() =>
      Promise.resolve(30)
    ),
    recordRepoFailure: mockFn<FailureTrackingDeps["recordRepoFailure"]>(() =>
      Promise.resolve({ ok: true, value: 0 })
    ),
    isRepoDeprioritised: mockFn<FailureTrackingDeps["isRepoDeprioritised"]>(
      () => Promise.resolve(false),
    ),
    detectFailureCategory: mockFn<FailureTrackingDeps["detectFailureCategory"]>(
      () => "unknown",
    ),
    ...overrides?.failureTracking,
  };

  const mockCrashHandling: CrashHandlingDeps = {
    cleanupInProgressIssue: mockFn<CrashHandlingDeps["cleanupInProgressIssue"]>(
      () =>
        Promise.resolve({
          ok: true,
          value: { heartbeatCleared: false, unassigned: false },
        }),
    ),
    sendCrashNotification: mockFn<CrashHandlingDeps["sendCrashNotification"]>(
      () => Promise.resolve({ ok: true, value: { notified: false } }),
    ),
    detectAndRecoverStuckIssues: mockFn<
      CrashHandlingDeps["detectAndRecoverStuckIssues"]
    >(() =>
      Promise.resolve({
        ok: true,
        value: {
          stuckRecovered: 0,
          noHeartbeatRecovered: 0,
          staleRecovered: 0,
        },
      })
    ),
    // Issue #1888 — startHeartbeat awaits the initial recordHeartbeat result
    // and checks `.ok`, so the mock must return a Result rather than `undefined`.
    recordHeartbeat: mockFn<CrashHandlingDeps["recordHeartbeat"]>(() =>
      Promise.resolve({ ok: true, value: undefined })
    ),
    clearHeartbeat: mockFn<CrashHandlingDeps["clearHeartbeat"]>(() =>
      Promise.resolve({ ok: true, value: undefined })
    ),
    recordMilestone: mockFn<CrashHandlingDeps["recordMilestone"]>(() =>
      Promise.resolve({ ok: true, value: undefined })
    ),
    ...overrides?.crashHandling,
  };

  const mockInfrastructure: InfrastructureDeps = {
    atomicWrite: mockFn<InfrastructureDeps["atomicWrite"]>(() =>
      Promise.resolve({ ok: true, value: undefined })
    ),
    safeReadFile: mockFn<InfrastructureDeps["safeReadFile"]>(() =>
      Promise.resolve({ ok: true, value: "" })
    ),
    safeMktemp: mockFn<InfrastructureDeps["safeMktemp"]>(() =>
      Promise.resolve({ ok: true, value: "/tmp/mock-temp" })
    ),
    checkAndCleanupDiskSpace: mockFn<
      InfrastructureDeps["checkAndCleanupDiskSpace"]
    >(() =>
      Promise.resolve({
        usagePercent: 50,
        threshold: 90,
        gentleThreshold: 80,
        tier: "none",
        cleanedUp: false,
        denoCacheCleaned: false,
        message: "mock disk OK",
      })
    ),
    checkAndRotateLog: mockFn<InfrastructureDeps["checkAndRotateLog"]>(() =>
      Promise.resolve(false)
    ),
    buildPrompt: mockFn<InfrastructureDeps["buildPrompt"]>(() =>
      Promise.resolve({
        ok: true,
        value: { systemPrompt: "mock system", prompt: "mock prompt" },
      })
    ),
    loadPrompt: mockFn<InfrastructureDeps["loadPrompt"]>(() =>
      Promise.resolve({ ok: true, value: "mock template" })
    ),
    // Issue #2102: the switch is off by default, so a mocked run spawns no
    // `graft` and injects no bundle unless a test says otherwise.
    collectGraftContext: mockFn<InfrastructureDeps["collectGraftContext"]>(() =>
      Promise.resolve({ status: "off", enabled: false })
    ),
    // Issue #2621: a mocked run gets an empty map and never spawns git.
    getCodebaseMap: mockFn<InfrastructureDeps["getCodebaseMap"]>(() =>
      Promise.resolve({
        ok: true,
        value: {
          content: "",
          treeHash: "mock",
          cacheHit: true,
        },
      })
    ),
    recordPrFollowOn: mockFn<InfrastructureDeps["recordPrFollowOn"]>(() =>
      Promise.resolve()
    ),
    resolveIssueAllocation: async () => undefined,
    setupDeadlineMs,
    setupClock: systemClock,
    // Issue #3718: a mocked run posts no assignment marker and writes no ledger.
    recordIssueAssignment: mockFn<InfrastructureDeps["recordIssueAssignment"]>(
      () =>
        Promise.resolve({
          assignmentId: "00000000-0000-4000-8000-000000000000",
          cohort: "unassigned",
          reused: false,
        }),
    ),
    shuffleArray: mockFn<InfrastructureDeps["shuffleArray"]>(<T>(
      items: readonly T[],
    ) => [...items]),
    // Issue #1475: a mocked host can push workflows unless a test says otherwise.
    workflowScopeState: () => "granted",
    warnMissingWorkflowScope: createMissingScopeWarner(),
    evaluateRunGuard: mockFn<InfrastructureDeps["evaluateRunGuard"]>(() =>
      Promise.resolve({ action: "proceed", reason: "mock proceed" })
    ),
    ...overrides?.infrastructure,
  };

  const mockQuality: QualityDeps = {
    runQualityGate: mockFn<QualityDeps["runQualityGate"]>(() =>
      Promise.resolve({
        ok: true,
        value: {
          checks: [],
          summary: { text: "All checks passed", passed: true },
          passed: true,
          output: "",
        },
      })
    ),
    formatSummary: mockFn<QualityDeps["formatSummary"]>(() => ({
      text: "All checks passed",
      passed: true,
    })),
    collectDiffableGateFindings: mockFn<
      QualityDeps["collectDiffableGateFindings"]
    >(() => Promise.resolve([])),
    fileBaselineCarryoverTracker: mockFn<
      QualityDeps["fileBaselineCarryoverTracker"]
    >(() => Promise.resolve()),
    fileRedCheckTracker: mockFn<QualityDeps["fileRedCheckTracker"]>(() =>
      Promise.resolve()
    ),
    readBaselineQualityCache: mockFn<QualityDeps["readBaselineQualityCache"]>(
      () => Promise.resolve(null),
    ),
    writeBaselineQualityCache: mockFn<QualityDeps["writeBaselineQualityCache"]>(
      () => Promise.resolve(),
    ),
    ...overrides?.quality,
  };

  return {
    logger: mockLogger,
    config: mockConfig,
    github: mockGithub,
    git: mockGit,
    issues: mockIssues,
    pr: mockPr,
    claude: mockClaude,
    security: mockSecurity,
    failureTracking: mockFailureTracking,
    crashHandling: mockCrashHandling,
    infrastructure: mockInfrastructure,
    quality: mockQuality,
  };
}
