import { prBaseCompareRef } from "./git_push.ts";
import { refusedLabelNames } from "./issue_filter.ts";
import { agentTranscriptDir, agentTranscriptPath } from "./agent_transcript.ts";
import { createScheduledTranscriptScan } from "./agent_transcript_scan.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { createCompletionScheduler } from "./completion_scheduler.ts";
import { makeGitHubCompletionStore } from "./completion_admission_github.ts";
/**
 * Production dependency wiring for the run-core main event loop.
 *
 * Connects the RunCoreDeps interface to real Deno library implementations,
 * replacing the shell priority dispatch that was previously in run_core.sh
 * (lines 576–1086).
 *
 * Issue #1124: Wire Deno run_core.ts as primary executor.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type {
  GitHubClient,
  Logger,
  RepoConfig,
  WorkerConfig,
} from "../types.ts";
import { systemClock } from "./clock.ts";
import { withPhaseProgress } from "./phase_progress.ts";
import {
  isExpectedSkipResult,
  type IssueContext,
} from "./issue_worker_types.ts";
import type {
  DiscoveredIssue,
  EnsureAutoMergeOptions,
  HandlerExecuteOptions,
  PriorityHandlerResult,
  RunCoreConfig,
  RunCoreDeps,
} from "./run_core.ts";
import { createDefaultRunCoreConfig, refreshesRepoLive } from "./run_core.ts";
import { acquireMaintenanceRepoLease } from "./maintenance_lane.ts";
import {
  claimMilestoneSync,
  releaseMilestoneSyncClaim,
} from "./milestone_sync_claim.ts";
import { drainConflictingPrs } from "./merge_conflict_drain.ts";
import {
  type ConflictReviewHoldDeps,
  readConflictReviewHold,
} from "./merge_conflict_review_hold.ts";
import {
  announceDeferralStreak,
  readConflictDeferrals,
  writeConflictDeferrals,
} from "./merge_conflict_deferrals.ts";
import { reactivePhaseTimeout } from "./reactive_phase_timeout.ts";

// Config & logging
import { loadConfig } from "./config.ts";
import { createLogger } from "./logger.ts";
import { bindLogger } from "./log_sink.ts";
import { LOG_FILE_PREFIX, LOG_FILE_SUFFIX } from "./credit_tracker.ts";
import {
  buildDefaultWorkerConfig,
  LABEL_DEFAULTS,
  OPERATIONAL_DEFAULTS,
} from "./config_defaults.ts";
import {
  setSuppressionAuthorAllowlist,
  setSuppressionFleetLogins,
} from "./suppression_comments.ts";
import {
  setPhaseEffortConfigOverrides,
  setPhaseModelConfigOverrides,
} from "./claude_executor.ts";
import {
  clearRefusedCodexModels,
  setCodexPhaseEffortConfigOverrides,
  setCodexPhaseModelConfigOverrides,
} from "./codex_executor.ts";
import { setGeminiPhaseModelConfigOverrides } from "./gemini_executor.ts";
import { setDeepSeekPhaseModelConfigOverrides } from "./deepseek_executor.ts";

// Health checks
import {
  checkClaudeHealth as claudeHealthCheck,
  checkFableAvailability as probeFableAvailability,
} from "./claude_runner.ts";
import {
  activeAgentProvider,
  type AgentProviderSelector,
  CLAUDE_PROVIDER_ID,
  resolveAgentProvider,
} from "./agent_provider.ts";
import {
  type ClaudeCredentialPool,
  createClaudeCredentialPool,
  primeClaudePoolFromUsageSignal,
} from "./claude_credential_pool.ts";
import { checkGhAuth as ghAuthCheck } from "./gh_auth.ts";
import {
  createSpendCeilingCheck,
  CREDIT_LOG_DIR_ENV,
  resolveCreditLogDir,
  resolveSpendCeilingUsd,
  SPEND_CEILING_ENV,
} from "./spend_ceiling.ts";
import { type EnvLookup, processEnvLookup } from "./env_lookup.ts";
import {
  invalidateHealthCache,
  isHealthCacheValid,
  recordHealthCheckSuccess,
} from "./health_check_cache.ts";

// Issue finding
import {
  type ClaudeWeekPaceGate,
  createClaudeWeekPaceGate,
} from "./claude_week_pace.ts";
import { findIssuesByLabel, findOldestIssue } from "./issue_finder.ts";
import { IssueCache } from "./issue_cache.ts";
import { ensureStateDir, sharedTmpStateDir } from "./private_cache_dir.ts";
import type {
  BlockedCandidateInfo,
  DiagnosticSummary,
} from "./issue_finder_logger.ts";
import { claimRefusalReason } from "./issue_finder_logger.ts";
import { logIssueRunFailure } from "./issue_run_failure_log.ts";
import {
  fetchAllOpenPRs,
  fetchOpenMilestoneClosedCounts,
  fetchOpenPRsForFleet,
  fetchRecentlyClosedPRsForFleet,
  resolveFleetPrSlots,
} from "./issue_query.ts";
import { sweepAutoMerge } from "./auto_merge_sweep.ts";
import { isMilestoneSyncBranch } from "./milestone_sync_branch.ts";
import { readyOrphanedDraftPr } from "./draft_pr_self_heal.ts";
import {
  notifyBranchRefreshRefusal,
  updateBranchRefreshRefusals,
} from "./branch_refresh_refusal_streak.ts";
import { checkPrBaseIntegrity } from "./pr_base_integrity.ts";
import { requestDeliveredFixCheckedRefresh } from "./delivered_fix_refresh.ts";
import { requestReadyBranchUpdate } from "./required_branch_checks_4613.ts";
import { fetchDeliveredFixOverlap } from "./delivered_fix_overlap.ts";
import { readPrLiveState } from "./pr_live_state.ts";
import { TimelineCache } from "./timeline_cache.ts";
import { TimelineBatchRegistry } from "./timeline_batch_registry.ts";
import { clearCommentCache } from "./comment_cache.ts";
import { resetRepoAccessLogState } from "./monitored_repo_access.ts";

// Issue processing
import { stopAllHeartbeats, stopHeartbeatsExcept } from "./heartbeat.ts";
import { reconcileAlreadyLandedFailure, workOnIssue } from "./issue_worker.ts";
import { createDefaultDeps, type WorkerDeps } from "./issue_worker_wiring.ts";
import { fetchIssueData, type IssueData } from "./issue_data.ts";
import { buildImplementationCommentContext } from "./implementation_comments.ts";
import {
  collectIntentRevalidation,
  fetchIntentRevalidation,
  intentRevalidationRecordLine,
  trustedOwnerCommentBodies,
} from "./intent_revalidation.ts";
import { fetchMilestoneParentDirection } from "./owner_direction.ts";
import { observeUntrustedIssueImages } from "./issue_content_trust_filter.ts";
import { stripDiscoveryLabelsOnEscalation } from "./escalation_cleanup.ts";
import { routeIdleTaskInProcessIssue } from "./idle_task_process_issue_route.ts";
import { findIdleTaskTemplate } from "./idle_task_claim_handler.ts";
import { isAddRepoTitle } from "./add_repo_process_issue_route.ts";
import { isSeedIdleTasksTitle } from "./seed_idle_tasks_request.ts";
import {
  type BundleCompanion,
  companionReadFromIssue,
  resolveBundleMaxSize,
  vetBundleCompanions,
} from "./issue_bundling.ts";
import {
  idleRouteOptInInput,
  OPT_IN_IDLE_TASK_TEMPLATES,
  verifyOwnerRequestedIdleTask,
} from "./idle_task_opt_in.ts";
import { routeRunResult } from "./route_claim.ts";
import { verifyPickupContentIntegrity } from "./pickup_content_integrity.ts";
import { routeAddRepoInProcessIssue } from "./add_repo_process_issue_route.ts";
import { routeSeedIdleTasksInProcessIssue } from "./seed_idle_tasks_process_issue_route.ts";

// PR maintenance
import {
  findFailedCiChecks,
  findFailedPrChecks,
  findPrCommentsToFix,
  readJobNeedsFromClone,
} from "./pr_maintenance.ts";
import { processPrFeedback } from "./pr_feedback_processor.ts";
import { isGraftContextEnabled } from "./graft_context_config.ts";
import { maybeFileIdleTaskCommand } from "../commands/maybe_file_idle_task.ts";
import { runIdleTaskFilerCycle } from "./idle_task_filer_run.ts";
import {
  readScanCursor,
  resetScanCursor,
  scanCursorPath,
  writeScanCursor,
} from "./scan_cursor.ts";
import { processSpellingFailure } from "./pr_spelling_processor.ts";
import { processCiFailure } from "./pr_ci_processor.ts";
import { resolveMaxAutoFixAttempts } from "./auto_fix_attempt_tracker.ts";
import {
  findPrsNeedingCiNudge,
  processCiNudgeCandidate,
} from "./pr_ci_nudge_scan.ts";
import { runStallRepairPass, type StallLane } from "./stall_repair.ts";
import { directMergePr } from "./direct_merge.ts";
import { makeIsMergeQueueBase } from "./merge_queue_runtime.ts";
import {
  type ConflictPrDecision,
  findConflictingPr,
} from "./pr_merge_conflict_scan.ts";
import {
  listedOpenPrs,
  scanConflictQueueStalls,
} from "./merge_conflict_stall_watchdog.ts";
import { takeoverAgentTimeoutSeconds } from "./conflict_takeover.ts";
import {
  acquireBranchUpdateLock,
  prUpdateLockIsHeld,
  releaseBranchUpdateLock,
  startBranchUpdateLockRenewal,
} from "./pr_branch_lock.ts";
import { bindConflictTakeoverResolvers } from "./conflict_takeover_resolvers.ts";
import { bindMilestoneConflictAgent } from "./milestone_conflict_agent_binding.ts";
import { processMergeConflict } from "./pr_merge_conflict_processor.ts";
import { recordClosedLifecyclePrs } from "./lifecycle_pr_observation.ts";
import {
  refreshSubscriptionAllocation,
  startSubscriptionAllocationRefresh,
} from "./subscription_allocation_runtime.ts";
import { reconcilePrBodyDigests as runPrBodyDigestReconcile } from "./pr_body_reconcile.ts";
import { cleanupMergedPrBranches } from "./branch_cleanup.ts";
import {
  mergedReconcileWatermarkPath,
  mergedSweepWatermarkPath,
} from "./merged_sweep_watermark.ts";
import { emitSelfHealEventAuto } from "./self_heal_events.ts";
import {
  executePrBranchUpdates,
  fetchPrCommitAuthorLogins,
  makeGhPrStateFetcher,
  type PrBranchEntry,
  type PrBranchStateEntry,
  scanPrBranchUpdates,
  selectBranchUpdatePrs,
} from "./pr_branch_update.ts";
import { fetchPRBranchStateBatch } from "./pr_branch_state.ts";
import { prBranchFailureStatePath } from "./pr_branch_update_failure_streak.ts";
import { getRepoDefaultBranch } from "./shell_helpers.ts";
import { setupRepo } from "../commands/git_operations.ts";
import { ensureRepoClone } from "./ensure_repo_clone.ts";
import {
  detachLaneWorktreeHead,
  ensureLaneWorktree,
  PR_BRANCH_UPDATE_LANE_ID,
} from "./lane_worktree.ts";
import { trialMergeDeliveredFixCheck, updatePrBranch } from "./git_pull.ts";
import { runGitCommand } from "./git_timeout.ts";
import {
  assertSafeGitRef,
  buildCheckoutArgs,
  buildFetchArgs,
  buildPullArgs,
} from "./git_ref_args.ts";
import { getWorkerUniqueId } from "./worker_identity.ts";
import {
  buildQualityInstructions,
  getCustomInstructions,
  getRepoConfig,
  getRepoNice,
} from "./repo_config.ts";
import { fetchAllIssues } from "./issue_query.ts";
import { collectDeployedPrerequisites } from "./dependency_landed.ts";
import { collectMilestoneReleasedIssues } from "./milestone_released_issues.ts";
import {
  createRepoPollCadence,
  formatRepoPollCadenceLine,
  type RepoPollSelection,
} from "./repo_poll_cadence.ts";
import { secondaryLatchCount } from "./primary_quota_latch.ts";
import {
  buildIdleDecisionCensus,
  formatIdleDecisionCensus,
  isUnblockedFor,
  type RepoCensusSkipReason,
  resolveRepoScanState,
} from "./idle_decision_census.ts";

// Label-based processors
import { processIssueRefinement } from "./refinement_processor.ts";
import { processIssueQuestion } from "./question_processor.ts";
import { processIssuePlanning } from "./planning_processor.ts";
import { processGrillMe } from "./grill_me_processor.ts";
import { processQuorum } from "./quorum_processor.ts";
import { dispatchCustomLabelPrompts } from "./custom_label_dispatch.ts";
import { customDispatchMappings } from "./custom_label_prompts_config.ts";
import { resolveCallbackRunMode } from "./callback_run_mode.ts";
import { findCustomLabelPrCandidates } from "./custom_label_pr_finder.ts";
import { dispatchCustomLabelPrPrompts } from "./custom_label_pr_dispatch.ts";
import { buildCustomPrPrompt, type PromptParts } from "./prompt_builder.ts";
import { preparePrBranch } from "./pr_branch_preparation.ts";
import { verifyPushLanded } from "./push_claim_verification.ts";

// Failure & circuit breaker
import {
  type FailureTrackerConfig,
  resetFailures as failureTrackerReset,
  shouldExitOnFailures as failureTrackerShouldExit,
  trackFailure as failureTrackerTrack,
} from "./failure_tracker.ts";
import {
  type CooldownConfig,
  type CooldownFailureKind,
  isHeldByAnyCooldown,
  isWorkflowScopeRefused,
  loadState as loadCooldownState,
  recordIssueCooldown as cooldownRecordFn,
  recordWorkflowScopeRefusal,
} from "./cooldown_state.ts";
import { prepareLabelRouteFailureCooldown } from "./label_route_failure_cooldown.ts";
import {
  enforceTokenScopeFleetBound,
  isParkedForMissingWorkflowScope,
} from "./token_scope_fleet_bound.ts";
import { workflowScopeState } from "./workflow_scope.ts";
// Issue #1949: every non-transient terminal coding failure enters the same
// `failed-once` -> `failed` ladder the planning and question routes use.
import {
  applyCodingFailureLadder,
  isSetupFault,
  planCodingFailure,
} from "./coding_failure_ladder.ts";
// Adaptive claim floor (Issue #245): the evidence lookup and the key the
// per-cycle deferral set is written with.
import { fetchIssueClaimEvidence } from "./claim_evidence_lookup.ts";
import {
  adaptiveFloorStatePath,
  clearAdaptiveFloorDeferral,
  recordAdaptiveFloorDeferral,
} from "./adaptive_floor_starvation.ts";
import { issueClaimKey } from "./claim_runway_evidence.ts";
import { anchorClaimCapToFinish, type ClaimHardCap } from "./claim_runway.ts";
import { resolveRunHardCap } from "./run_hard_cap.ts";
import {
  type CircuitBreakerConfig,
  getSleepInterval as circuitBreakerGetSleep,
  recordZeroProgress,
  reset as circuitBreakerResetFn,
} from "./circuit_breaker.ts";
import {
  recordRepoFailure as repoTrackerRecordFailure,
  recordRepoSuccess as repoTrackerRecordSuccess,
  type RepoFailureTrackerConfig,
  resetRepoFailures as repoTrackerReset,
} from "./repo_failure_tracker.ts";
import {
  backedOffRepos,
  clearRepoFastFailures,
  createFleetDiagnosticCache,
  describeRepoFastFailureBackOffs,
  isFastFailure,
  ownersOfRepos,
  recordRepoFastFailure,
  recordRepoFastFailureDiagnostic,
  refreshRepoFastFailureBackOffs,
  type RepoFastFailureOptions,
  resolveRepoFastFailurePolicy,
} from "./repo_fast_failure_tracker.ts";
import {
  escalateRepeatCloneCorruption,
  recordRepoFastFailureTally,
} from "./repo_fast_failure_issue.ts";
import { cloneCorruptRepeatFromOutcome } from "./corrupt_clone_recovery.ts";
import {
  isRateLimitActive as rateLimitSignalIsActive,
  readRateLimitBlockKind,
  writeRateLimitSignal,
} from "./rate_limit_signal.ts";
import { isHostRateLimitPauseActive } from "./provider_quota_scope.ts";
import { latestAutomaticProviderAvailability } from "./provider_auto_state.ts";
import { fallbackPolicyFromWorkerConfig } from "./provider_fallback_policy.ts";
import {
  deriveIdleReason,
  recordHookFailure,
  recordOutcome,
} from "./fleet_telemetry.ts";
import { writeFleetTelemetryFile } from "./fleet_telemetry_sidecar.ts";
import { preflightGitHubRateLimit } from "./github_rate_limit_preflight.ts";
import { heldProviderCredentialLabel } from "./credential_preflight.ts";
import { runGhCommandRaw } from "./github.ts";
import {
  formatGraphqlQuotaLine,
  type GraphqlQuotaReading,
  graphqlSpendBetween,
  probeGraphqlQuota,
  toRateLimitDocument,
} from "./graphql_quota_probe.ts";
import {
  formatPollingGateIdleLine,
  formatPollingGateParkLine,
  pollingGateVerdict,
} from "./polling_quota_gate.ts";

/**
 * The previous cycle's GraphQL quota reading, so the next `graphql-quota:`
 * line can say how many points the account spent in between (Issue #1456).
 */
let lastGraphqlQuotaReading: GraphqlQuotaReading | null = null;

// Liveness guard (Issue #2479)
import {
  checkLivenessWindow,
  formatLivenessPressureFields,
  LIVENESS_TICK_MARKER,
  readLivenessTickPressure,
  withRunPressureTicks,
} from "./liveness_guard.ts";

// Crash handling
import { cleanupInProgressIssue as crashCleanupFn } from "./crash_cleanup.ts";
import {
  type CrashNotificationConfig,
  resolveCrashStateDir,
  sendCrashNotification as crashNotifyFn,
} from "./crash_notification.ts";
import { resolveCiCheckStateDir } from "./ci_check_state_dir.ts";
import {
  clearHeartbeat as libClearHeartbeat,
  detectAndRecoverStuckIssues as recoverStuckFn,
  detectAssignedWithClosedPr as recoverClosedPrFn,
  detectAssignedWithoutHeartbeat as recoverNoHeartbeatFn,
  type HeartbeatMarkerOptions,
  recordHeartbeat as libRecordHeartbeat,
  recordMilestone as libRecordMilestone,
  recoverStaleGithubAssignments as recoverStaleAssignmentsFn,
  releaseClaim as libReleaseClaim,
  type StuckIssueConfig,
} from "./stuck_issue_detector.ts";
import {
  deleteResumeState,
  loadResumeState,
  resumeStateSurvivesRelease,
} from "./resume_state_store.ts";
import {
  codegraphNotRun,
  invokeCycleCallback,
  invokeRunCallbacks,
  rtkNotRun,
} from "./run_callbacks.ts";
import { tokenEconomizerNotRun } from "./token_economizer_run_stats.ts";
import { recordCallbackOutcomes } from "./callback_failure_streak.ts";
import {
  callbackFailureStreakCounts,
  formatHookFailureFields,
  hostLogDirectory,
  readCallbackFailureSnapshot,
} from "./callback_failure_publication.ts";
import { hasAnyRunCallback, hasCycleCallback } from "./run_callbacks_config.ts";
import {
  hostParkDiskFacts,
  hostParkForCycle,
  recordHostParkOutcome,
} from "./host_park_record.ts";
import {
  createBreakdownProbes,
  HostDiskBreakdown,
} from "./host_disk_breakdown.ts";
import {
  buildCycleCallbackContext,
  buildIssueRunCallbackContext,
} from "./run_callback_context.ts";
import { getRunId } from "./run_id.ts";
import { parseCodexTranscript } from "./run_outcome_classifier.ts";
import {
  type FleetAuthorSetInput,
  isFleetAuthor,
  resolveEffectiveFleetPrAuthors,
  resolveFleetAuthors,
  resolveFleetMaintenanceAuthorSet,
  resolveFleetPrAuthorSet,
  resolveSuppressionExcludedLogins,
} from "./fleet_authors.ts";
import { prefetchFleetOpenPrs } from "./fleet_pr_prefetch.ts";
import {
  clearIdleInversion,
  idleInversionStatePath,
  recordIdleInversion,
  withClaimRefusals,
} from "./idle_inversion_streak.ts";
import {
  describeIdleHooksRefusal,
  idleStarvationStatePath,
  recordIdleStarvationObservation,
} from "./idle_starvation_escalation.ts";
import {
  formatSlotUtilisationSummary,
  getIdleSlotCapacity,
  getSlotUtilisation,
} from "./slot_idle_accounting.ts";
import { IDLE_TASK_LABEL } from "./idle_task_issue.ts";
import { resolveRunId } from "./audit_journal.ts";
import {
  allowedAuthorsByRepoFrom,
  createTrustSnapshotHolder,
  setLiveTrustedAuthors,
  trustedAuthorsFor,
} from "./trust_snapshot.ts";
import { resolveRepoCredentials } from "./repo_credentials.ts";
import { setGateCredentialSource } from "./untrusted_gate_spawn.ts";
import { censusUntrustedLabelIssues } from "./census_untrusted_label_issues.ts";
import {
  formatDerivedAuthorsFoldSummary,
  formatDisjointTrustWarning,
  intersectDerivedAuthors,
  resolveDerivedAuthors,
  type TrustedAuthors,
} from "./derived_authors.ts";
import { getMachineId, getOrCreateMachineUuid } from "./machine_id.ts";

// Fault tolerance observability (Issue #1173)
import { writeSummary as writeFtSummary } from "./fault_tolerance_counters.ts";

// Infrastructure
import {
  checkAndCleanupDiskSpace,
  DEFAULT_DISK_CLEANUP_GENTLE_THRESHOLD,
  DEFAULT_DISK_CLEANUP_THRESHOLD,
  type DiskCheckOptions,
  type DiskCheckResult,
} from "./disk_space.ts";
import { checkAndRotateLog } from "./log_rotation.ts";
import { shuffleArray } from "./array_utils.ts";
import { isRepoAllowed } from "./config_validator.ts";
import { isAuthorisedCommenter } from "./security.ts";
import { createGitHubClient, runGhCommand } from "./github.ts";
import { drainDeferredPrs as libDrainDeferredPrs } from "./deferred_pr_drain.ts";
import { sweepClosedMilestones as libSweepClosedMilestones } from "./milestone_close_housekeeping.ts";
import { InFlightRepoRegistry } from "./in_flight_repos.ts";
import type { InFlightClaim } from "./work_stream.ts";
import { setLiveSlotHolds } from "./live_slot_holds.ts";
import { setScanCacheForCloseInvalidation } from "./issue_close_notifier.ts";
import {
  isClaimDeferral,
  sharedProcessedIssues,
  withholdsFromIdleDetection,
} from "./processed_issue_registry.ts";
import { SlotGovernor } from "./slot_governor.ts";
import type { RunOutcome } from "./run_outcome.ts";
import { noteAgentRunWorkItem } from "./handler_watchdog.ts";
import {
  agentRunActivity,
  readAgentProcessTable,
  resetAgentRunsTerminating,
  terminateActiveAgentRuns,
} from "./claude_runner.ts";
import { fileRunFailureIssue } from "./run_failure_issue.ts";
import {
  HARD_KILL_FAILURE_CLASS,
  reportPendingHardKills,
} from "./hard_kill_report.ts";
import type { SelfDiagnosticFiling } from "./self_diagnostic_attestation.ts";
import { setMarkerReleaseHook } from "./claim_release.ts";
import { readMarkerState } from "./heartbeat_storage.ts";
import {
  type MemoryPressureReading,
  probeHostMemoryPressure,
} from "./memory_pressure.ts";
import {
  describeLargestProcesses,
  readGuestMemoryClaimStatus,
} from "./guest_memory_claim_gate.ts";
import { runFailureDetectionResumePass } from "./failure_detection_resume.ts";
import type { RepairClaudeRunner } from "./failure_detection_repair.ts";
import {
  createFeatureRegistry,
  registerBuiltinFeatures,
} from "./feature_availability.ts";
import {
  checkSoftwareUpdates,
  softwareUpdateOptionsFromEnv,
} from "./software_updates.ts";
import {
  disarmStaleArming,
  enableAutoMerge,
  logAutoMergeOutcome,
  resetBehindSyncComments,
} from "./pr_auto_merge.ts";
import {
  presyncMilestoneOnceForArming,
  resetMilestoneArmSyncMemo,
} from "./milestone_presync.ts";
import { closeIssuesForMergedPrs as prIssueCloseForMerged } from "./pr_issue_linking.ts";
import {
  formatGb,
  HOST_DISK_REFRESH_FILE,
  HostDiskMonitor,
} from "./host_disk.ts";
import { assessDiskTelemetry } from "./disk_telemetry.ts";
import {
  HOST_DISK_RESERVATIONS_DIR,
  ReservationSightings,
} from "./host_disk_reservations.ts";
import {
  type CargoBuildHold,
  cargoClaimDeferredRepos,
  finishCargoBuildHold,
  heavyBuildAdmission,
  hostDiskLaunchStopReason,
  newCargoBuildHold,
  readHostDiskReservationsForProbe,
  registerHeavyBuildDiskProbe,
  releaseCheckoutTargetDirs,
} from "./heavy_build_gate.ts";
import { syncWithMergeOnlyBindings } from "./milestone_merge_only.ts";
import { workVolumeTrimRefusedForLaunch } from "./ephemeral_build_cache.ts";
import {
  measureEphemeralCargoRoot,
  measureEphemeralCargoRootBytesIfTrimRefused,
  reportWorkVolumeWithEphemeralRoot,
} from "./ephemeral_root_telemetry.ts";
import {
  reclaimWorkVolumeTiers,
  repoDirName,
  summariseWorkVolumeTiers,
} from "./work_volume_tiers.ts";
import {
  pruneWorkVolume,
  summariseWorkVolumePrune,
} from "./work_volume_prune.ts";
import { workVolumeFault } from "./work_volume_fault.ts";
import { createRootFilesystemCheck } from "./root_filesystem_fault.ts";
import { WorkVolumeMonitor } from "./work_volume_monitor.ts";
import {
  describeGuestReclaimToHost,
  judgeGuestReclaim,
} from "./work_volume_ratchet.ts";

/**
 * Open issues listed per repository for the Failure-Detection resume finder
 * (Issue #2409). The same figure `find_oldest_issue.ts` lists with, so the
 * finder is served from the scan's cache entry rather than widening it.
 */
const RESUME_LISTING_LIMIT = 200;

/**
 * Open PRs listed per repository for the merge-conflict stall watchdog's gate
 * (Issue #2409) — `fetchAllOpenPRs`'s own default, so the watchdog reads the
 * cache entry the other passes already filled rather than widening it.
 */
const STALL_OPEN_PR_LIMIT = 50;

/**
 * Appended to a maintenance pass's lease-deferral warning (Issue #2789). The
 * refused lease reserved the repository, so the operator can see the PR is
 * queued behind the current issue run rather than silently starved.
 */
const RESERVED_SUFFIX =
  " — repository reserved for the maintenance lane; no new issue slot " +
  "takes it until this PR is serviced (Issue #2789)";

/**
 * Home directory, in the order `agent_transcript.ts` resolves it.
 *
 * @param env - Reads `HOME` then `USERPROFILE` (Issue #967).
 */
function homeDirectory(env: EnvLookup): string | undefined {
  return env("HOME") ?? env("USERPROFILE");
}

/**
 * Codex session items for this run, when the transcript tee wrote one
 * (Issue #4324).
 *
 * A missing file is the tee being off, not a fault. Any other read failure
 * is logged and treated as no transcript, so claim release still finishes.
 */
async function readCodexTranscriptItems(
  issueNumber: number,
  env: EnvLookup,
  log: (message: string) => void,
): Promise<readonly unknown[] | undefined> {
  const home = homeDirectory(env);
  if (!home) return undefined;
  const path = agentTranscriptPath(
    agentTranscriptDir(home),
    getRunId(),
    issueNumber,
  );
  try {
    const text = await Deno.readTextFile(path);
    const items = parseCodexTranscript(text);
    return items.length > 0 ? items : undefined;
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return undefined;
    log(
      `Codex transcript for #${issueNumber} could not be read: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return undefined;
  }
}

/**
 * The Claude runner of the Failure-Detection repair resume (Issue #60). The
 * offenders' repository is the run's credential target (Issue #6566).
 */
export function buildRepairResumeRunClaude(
  claude: Pick<WorkerDeps["claude"], "runClaudeWithRetry">,
  config: Pick<
    WorkerConfig,
    | "planningTimeout"
    | "planningKillAfter"
    | "workDir"
    | "maxRateLimitRetries"
  >,
  logger: Logger,
): RepairClaudeRunner {
  return (repairPrompt, repo) =>
    claude.runClaudeWithRetry(
      {
        prompt: repairPrompt,
        repo,
        timeoutSeconds: config.planningTimeout,
        killAfterSeconds: config.planningKillAfter,
        phase: "planning",
        cwd: config.workDir,
        logger,
      },
      { maxRetries: config.maxRateLimitRetries },
    );
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Options for creating production RunCoreDeps. */
export interface ProductionDepsOptions {
  /** Repository root directory. */
  repoDir: string;
  /** Worker work directory. */
  workDir: string;
  /** GitHub username. */
  githubUser: string;
  /** Optional logger override. */
  logger?: Logger;
  /** Optional config override. */
  config?: WorkerConfig;
  /** Injectable monitor for exercising the registered heavy-build probe. */
  hostDisk?: HostDiskMonitor;
  /** Test seam: the memory probe behind the slot ceiling and claim check. */
  probeHostMemory?: () => Promise<MemoryPressureReading>;
  /** Test seam: the launcher's trim verdict; defaults to the launch file's. */
  trimRefused?: () => boolean;
  /** Test seams for the PR-feedback production callback. */
  setupRepoFn?: typeof setupRepo;
  runGitCommandFn?: typeof runGitCommand;
  processPrFeedbackFn?: typeof processPrFeedback;
  /** Test seams for the custom PR-prompt production callback. */
  dispatchCustomLabelPrPromptsFn?: typeof dispatchCustomLabelPrPrompts;
  buildCustomPrPromptFn?: typeof buildCustomPrPrompt;
  /** Coding-run seams: real phases remain injectable without live GitHub writes (#3977). */
  workerDeps?: WorkerDeps;
  workOnIssue?: typeof workOnIssue;
  /** Test seam for pinning provider propagation through the add-repo route. */
  routeAddRepoInProcessIssueFn?: typeof routeAddRepoInProcessIssue;
  /**
   * Override the derived-author resolver (Issue #256). Production leaves
   * this unset and gets {@link resolveDerivedAuthors}, which shells out to
   * `gh`. Tests inject a stub: the no-fallback rule is the security
   * guarantee of this sub-issue, and a test that proved it by letting a
   * real `gh` call fail would prove nothing on a host where `gh` works.
   */
  resolveTrustedAuthors?: typeof resolveDerivedAuthors;
  /**
   * Test seam: the PR-feedback scan, so a test can see which review and
   * comment authors the production wiring hands it as authorised.
   */
  findPrCommentsToFix?: typeof findPrCommentsToFix;
  /** Test seams for the spelling-fix and CI-fix production callbacks. */
  findFailedPrChecks?: typeof findFailedPrChecks;
  findFailedCiChecks?: typeof findFailedCiChecks;
  processSpellingFailure?: typeof processSpellingFailure;
  processCiFailure?: typeof processCiFailure;
  /**
   * Environment lookup for this factory's own reads (Issue #964) —
   * `CONFIG_PATH`, `HOME`, `DEBUG`, `TMPDIR` and the spend-ceiling pair.
   * Defaults to the process environment, so production wiring passes
   * nothing and behaves exactly as it did when the factory read
   * `Deno.env.get` itself. A test hands in a fixed map rather than mutating
   * the environment every parallel worker shares.
   */
  env?: EnvLookup;
  /**
   * Override the `gh` runner the **idle-detect audit** uses — its issue
   * probe and its two PR probes (Issue #1050).
   *
   * Production leaves this unset and gets {@link runGhCommand}. Tests inject
   * a stub because the thing worth testing here is the *wiring*: which
   * account set this factory hands `auditClaimableState`. That question was
   * unanswerable by any test before #1050, and the answer being wrong is
   * what suppressed idle-task filing across the whole fleet for ten days —
   * a fix that only the production factory could activate, with nothing
   * asserting the factory activated it.
   *
   * It is not a factory-wide `gh` override: it answers the idle-detect audit's
   * probes, the fleet-wide fast-failure diagnostic lookup (Issue #2955) the
   * audit and census make through `backedOffRepos`, the census's
   * dependency-release reads (Issue #5763), and the idle-task
   * filer's reads (its back-fill sweep and its fleet-wide startable gate,
   * Issue #3587), so a wiring test can drive the filer's gate without
   * spawning a real `gh`. Production leaves it unset, and the filer then
   * takes its default runner.
   */
  idleDetectGhCommandFn?: (args: string[]) => Promise<string>;

  /**
   * The repositories the host has the disk floor but not the cargo build
   * headroom for, each with its reason (Issue #4751, building on #4540).
   *
   * Production leaves this unset and gets {@link cargoClaimDeferredRepos} from
   * `heavy_build_gate.ts`. Tests inject a stub, because the real function reads
   * the host disk. The idle instruments use the claim scan's snapshot.
   */
  cargoClaimDeferredReposFn?: (
    repos: readonly string[],
    cloneDirFor: (repo: string) => string,
  ) => Promise<Map<string, string>>;

  /**
   * `gh` runner the hard-kill reporter files through (Issue #4254).
   *
   * Production leaves this unset and gets {@link runGhCommandRaw}. Tests inject
   * a stub so the wiring from `reportHardKills` to its failure hook and fleet
   * count can be driven end to end without a real `gh` call.
   */
  hardKillGhFn?: (args: string[]) => Promise<string>;

  /**
   * Attestation recorder the hard-kill reporter files through (Issue #4254).
   *
   * Production leaves this unset and gets the module's own default, the
   * production recorder. Tests inject a fake so a filing never appends to the
   * host's audit journal.
   */
  hardKillRecordFiling?: (filing: SelfDiagnosticFiling) => Promise<boolean>;

  /**
   * `gh` runner for the cross-repo open-PR prefetch (Issue #1486).
   *
   * Production leaves this unset and gets {@link runGhCommand}. Tests inject
   * a stub for the same reason #1050 did: the thing worth asserting is the
   * *wiring* — which author sets this factory hands the prefetch, and that
   * what it writes is what the per-repo listings read back. Scoped to the
   * prefetch, not factory-wide.
   */
  fleetPrefetchGhCommandFn?: (args: string[]) => Promise<string>;

  /**
   * `gh` runner for the built-in label routes' scan and issue read
   * (Issue #5376). Production leaves it unset and gets {@link runGhCommand}.
   * A wiring test injects a stub so `findAndProcessPlanning` and
   * `findAndProcessQuestion` can be driven end to end, which is the only way
   * to pin that those routes opt into the failure cooldown.
   */
  labelRouteGhCommandFn?: (args: string[]) => Promise<string>;
  /**
   * GitHub client the built-in label routes hand their processors
   * (Issue #5376). Production leaves it unset and gets
   * {@link createGitHubClient}.
   */
  labelRouteGitHubClient?: GitHubClient;

  /**
   * Overrides the `gh` runner used by the auto-merge sweep (list, live read,
   * branch update, base-integrity, disarm). Defaults to {@link runGhCommand}
   * (Issue #3517).
   */
  autoMergeGhCommandFn?: (args: string[]) => Promise<string>;
  /** GitHub runner for the blocking-PR stall pass and its guarded refresh. */
  stallRepairGhCommandFn?: (args: string[]) => Promise<string>;
  /** GitHub runner for the PR branch-update lane. */
  branchUpdateGhCommandFn?: (args: string[]) => Promise<string>;
  /** Stall-pass seam for exercising production repair wiring. */
  stallRepairPassFn?: typeof runStallRepairPass;

  /**
   * The weekly-pace gate (Issue #1885). Production leaves it unset and gets
   * one judging the whole Claude credential pool on a pooled host (Issue
   * #2647), or the held token on a single-token host; a wiring test injects a
   * verdict
   * (Issue #2637) so it can prove an engaged guard switches no provider.
   */
  weekPaceGate?: ClaudeWeekPaceGate;

  /**
   * Quota deferral verdict for the idle-task filer (Issue #3628). Production
   * leaves it unset and gets one probing the free GraphQL quota, deferring
   * while `remaining < quota_poll_idle_floor`; a wiring test injects a fixed
   * verdict so run-core's branch is proven without a probe.
   */
  idleFilerQuotaDeferred?: () => Promise<string | null>;

  /**
   * The free GraphQL quota probe (Issue #3628). Production leaves it unset
   * and gets {@link probeGraphqlQuota}; a wiring test injects a fixed
   * reading so the scan's park/idle verdicts are proven without spawning
   * `gh`.
   */
  graphqlQuotaProbe?: () => ReturnType<typeof probeGraphqlQuota>;

  /**
   * The Claude credential pool the health gate rotates through before any
   * fallback provider (Issue #2637). Production leaves it unset and gets one
   * reading the credential directory; a wiring test injects one with known
   * figures.
   */
  claudeCredentialPool?:
    & Pick<
      ClaudeCredentialPool,
      | "recordExhaustion"
      | "candidateCount"
      | "selectAvailable"
      | "applySelection"
      | "readPoolBudgets"
    >
    & Partial<Pick<ClaudeCredentialPool, "relaunchLabel">>;

  /**
   * Establishes a variable in the run environment when the pool rotates the
   * held Claude token (Issue #2637). Defaults to `Deno.env.set`; a test hands
   * in a recorder rather than mutating the environment every test shares.
   */
  setEnv?: (name: string, value: string) => void;

  /**
   * The agent health probe behind `checkClaudeHealth` (Issue #3180).
   * Defaults to {@link claudeHealthCheck}; a test hands in a fake so the
   * wiring can be checked without spawning a real agent.
   */
  agentHealthCheck?: typeof claudeHealthCheck;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * The claim gate's view of the supervisor hard cap (Issues #421/#425).
 *
 * A cap smaller than the kill-and-checkpoint reserve puts the ceiling at or
 * before the run's start, so `windowSeconds` is 0 and every claim is refused —
 * the fail-safe direction, and loudly: the slot logs `stop reason=hard-cap`.
 *
 * @param killAfterSeconds - The worker's own SIGTERM→SIGKILL grace.
 * @returns The cap, or undefined when this run is uncapped.
 */
function resolveClaimHardCap(
  killAfterSeconds: number,
): ClaimHardCap | undefined {
  const resolution = resolveRunHardCap({ killAfterSeconds });
  const base = resolution.capped
    ? {
      ceilingMs: resolution.cap.ceilingMs,
      windowSeconds: Math.max(
        0,
        Math.round(
          (resolution.cap.ceilingMs - resolution.cap.startedMs) / 1000,
        ),
      ),
    }
    : undefined;
  // The timeline is published inside runCoreLoop, after this snapshot. The
  // scan calls anchorClaimCapToFinish again at claim time, which is when the
  // finish deadline is known. Calling it here too keeps a late reader honest.
  return anchorClaimCapToFinish(base, killAfterSeconds);
}

/**
 * Warn when credit logs are stranded in the old work-root location
 * (Issue #1239).
 *
 * The default log directory moved into `<workDir>/.credit-logs`, which the
 * untrusted `agent` account cannot write to or unlink from. A deployment that
 * still points its writer at the work root would leave the ceiling reading an
 * empty directory and treating the day's spend as `$0` — the very bypass this
 * move closes — so the mismatch is reported rather than left silent.
 *
 * @param workDir - The worker work directory
 * @param creditLogDir - The directory the ceiling reads
 * @param logger - Where the warning goes
 */
async function warnOnStrandedCreditLogs(
  workDir: string,
  creditLogDir: string,
  logger: Logger,
): Promise<void> {
  const legacy = `${workDir.replace(/\/+$/, "")}/${LOG_FILE_PREFIX}${
    new Date().toISOString().slice(0, 10)
  }${LOG_FILE_SUFFIX}`;
  try {
    await Deno.lstat(legacy);
  } catch {
    return; // Nothing stranded — the normal case.
  }
  logger.warn(
    `[SPEND_CEILING] Today's credit log still exists at the pre-#1239 ` +
      `location ${legacy}, but the ceiling reads ${creditLogDir}. Spend ` +
      `written there is NOT counted — move the file, or set ` +
      `${CREDIT_LOG_DIR_ENV} to the directory the writer uses.`,
  );
}

/**
 * How many deps factories this process has built (Issue #1098).
 *
 * Scopes each factory's trusted-author cache key, so two factories in one
 * process — or a factory and any other consumer of the resolver — cannot
 * share a cache entry by both counting cycles from one.
 */
let productionDepsFactoryCount = 0;

/**
 * Create production RunCoreDeps wired to real implementations.
 *
 * This factory connects every RunCoreDeps method to its corresponding
 * Deno library function, replacing the shell-level orchestration that
 * previously existed in run_core.sh.
 */
export async function createProductionRunCoreDeps(
  options: ProductionDepsOptions,
): Promise<{ deps: RunCoreDeps; config: RunCoreConfig; cleanup: () => void }> {
  const { repoDir, workDir, githubUser } = options;
  const env = options.env ?? processEnvLookup;
  const setupRepoFn = options.setupRepoFn ?? setupRepo;
  const runGitCommandFn = options.runGitCommandFn ?? runGitCommand;
  const processPrFeedbackFn = options.processPrFeedbackFn ?? processPrFeedback;
  const routeAddRepoFn = options.routeAddRepoInProcessIssueFn ??
    routeAddRepoInProcessIssue;
  const dispatchCustomLabelPrPromptsFn =
    options.dispatchCustomLabelPrPromptsFn ?? dispatchCustomLabelPrPrompts;
  const buildCustomPrPromptFn = options.buildCustomPrPromptFn ??
    buildCustomPrPrompt;

  // Load config
  const configPath = env("CONFIG_PATH") ?? `${repoDir}/.config.json`;
  let config: WorkerConfig;
  try {
    config = options.config ?? await loadConfig(configPath);
  } catch {
    config = buildDefaultWorkerConfig();
  }
  // The milestone gates run repository commands in a bare directory; give
  // them the credentials that directory's repository declared (Issue #4659).
  setGateCredentialSource(async (dir) => {
    // The gates may run in a project nested in the clone, so the repository
    // is the first segment below the work directory, not the last.
    const prefix = `${workDir.replace(/\/+$/, "")}/`;
    if (!dir.startsWith(prefix)) return {};
    const name = dir.slice(prefix.length).split("/")[0];
    const keys = Object.keys(config.repoConfig ?? {}).filter((key) =>
      key.split("/")[1] === name
    );
    // Two repositories sharing a name cannot be told apart by directory.
    const key = keys.length === 1 ? keys[0] : undefined;
    if (key === undefined) return {};
    const resolved = await resolveRepoCredentials(
      key,
      config.repoConfig?.[key]?.qualityCredentials,
    );
    if (!resolved.ok) throw resolved.error;
    return resolved.value.env;
  });
  // Apply phase model config overrides (Issue #1265)
  setPhaseModelConfigOverrides(config.phaseModelOverrides);
  // Apply phase effort config overrides (Issue #1403)
  setPhaseEffortConfigOverrides(config.phaseEffortOverrides);
  // Apply the Codex phase model/effort config overrides (Issue #363)
  setCodexPhaseModelConfigOverrides(config.codexPhaseModelOverrides);
  // a fresh run starts with no refused Codex models (Issue #4221)
  clearRefusedCodexModels();
  setCodexPhaseEffortConfigOverrides(config.codexPhaseEffortOverrides);
  // Apply the Gemini phase model config overrides (Issue #364)
  setGeminiPhaseModelConfigOverrides(config.geminiPhaseModelOverrides);
  // Apply the DeepSeek phase model config overrides (Issue #413)
  setDeepSeekPhaseModelConfigOverrides(config.deepseekPhaseModelOverrides);
  // Wire the suppression author allowlist from the trusted-author snapshot
  // (Issue #253). Unconfigured, the suppression gate fails closed
  // (Issue #3941). Re-applied on every refresh so a later source flip
  // cannot leave the gate holding a start-up copy.

  // Logger writes to both stderr and ~/logs/worker.log (symlinked to the
  // per-PID log file by run_core.sh). No env var or config needed.
  let logger: Logger;
  let logFileHandle: Deno.FsFile | undefined;
  if (options.logger) {
    logger = options.logger;
  } else {
    const home = env("HOME") ?? "~";
    const workerLogPath = `${home}/logs/worker.log`;
    try {
      logFileHandle = await Deno.open(workerLogPath, {
        write: true,
        append: true,
        create: true,
      });
    } catch { /* fall back to stderr-only */ }
    const encoder = new TextEncoder();
    const handle = logFileHandle;
    logger = createLogger({
      debug: env("DEBUG") === "true",
      write: handle
        ? (msg: string) => {
          console.error(msg);
          try {
            handle.writeSync(encoder.encode(msg + "\n"));
          } catch { /* best-effort */ }
        }
        : undefined,
    });
  }

  const providerFallback = fallbackPolicyFromWorkerConfig(config);
  logger.info(
    `[quota] provider fallback ${providerFallback.mode} ` +
      `preferred=${providerFallback.preferred}` +
      (providerFallback.alternatives.length > 0
        ? ` alternatives=${providerFallback.alternatives.join(",")}`
        : ""),
  );
  // --- The Claude credential pool (Issues #2637, #2647) ---
  // One pool per process, built lazily: a host whose run never asks never
  // reads the credential directory or probes a token for it.
  let claudePool = options.claudeCredentialPool;
  function claudeCredentialPool(): NonNullable<typeof claudePool> {
    claudePool ??= createClaudeCredentialPool({
      log: bindLogger(logger),
      provider: resolveAgentProvider(CLAUDE_PROVIDER_ID),
      env,
    });
    return claudePool;
  }
  // --- Weekly Claude quota pace (Issues #1885, #2647) ---
  // One gate for the life of the process. The Priority 2 scan asks it once
  // per scan cycle; the reading behind it is re-probed only once it is older
  // than the credential pool's ten-minute snapshot age, and a host with no
  // Claude subscription token makes no request at all. A pooled host is
  // judged across every credential in the pool (Issue #2647); a single-token
  // host on its one token, exactly as before.
  const weekPaceGate = options.weekPaceGate ?? createClaudeWeekPaceGate({
    // Declared here rather than read ambiently inside the gate (Issue #1177):
    // the one environment value it depends on is visible at the wiring site,
    // and a test factory's `options.env` reaches it like every other lookup.
    token: () => env("CLAUDE_CODE_OAUTH_TOKEN") ?? null,
    readPoolBudgets: (nowMs) => claudeCredentialPool().readPoolBudgets(nowMs),
    logInfo: (message) => logger.info(message),
    logWarn: (message) => logger.warn(message),
    // Issue #2474: the operator's opt-in drain mode — the guard never
    // engages while the held token has budget, so the pool's selection and
    // the outage fallback own the switch-over at exhaustion. One line says
    // the mode is on, so a parked backlog never reads as a projection hold.
    ...(config.claudeWeekPaceDrain === true ? { drain: true } : {}),
  });
  if (config.claudeWeekPaceDrain === true) {
    logger.info(
      "claude-week-pace: drain mode — the guard stays off while any " +
        "budget remains on the held token (Issue #2474)",
    );
  }
  // Issue #3628: one free GraphQL quota probe for the polling gate, shared
  // by the scan and the idle-filer deferral so both read the same account
  // truth. A wiring test injects a fixed reading; production gets the real
  // probe.
  const quotaProbeFn = options.graphqlQuotaProbe ?? probeGraphqlQuota;
  // Issue #2637: the owner drains Claude completely before flipping to a
  // fallback provider. The health gate asks this pool for another Claude
  // credential with budget before it probes `agent_provider_fallback`, and
  // while a fallback stands in it asks again so the run can switch back.
  // The pool is shared with the weekly-pace gate above (Issue #2647).
  const setRunEnv = options.setEnv ??
    ((name: string, value: string) => Deno.env.set(name, value));
  async function selectPreferredClaudeCredential(
    excludeHeld: boolean,
  ): Promise<string | null> {
    // The pool is Claude's; another preferred provider keeps the pre-#2637
    // behaviour (fall back once its one credential is exhausted).
    if (providerFallback.preferred !== CLAUDE_PROVIDER_ID) return null;
    const claudePool = claudeCredentialPool();
    // The health check's usage signal names the credential that was just
    // refused; record it as spent before asking who has budget left.
    await primeClaudePoolFromUsageSignal(
      claudePool,
      config.workDir || workDir,
      {
        log: bindLogger(logger),
      },
    );
    const held = heldProviderCredentialLabel(CLAUDE_PROVIDER_ID);
    // A run whose token came from the environment rather than a pool file
    // cannot say which credential was refused, so rotating could hand it
    // straight back; the pre-#2637 fallback path stands.
    if (excludeHeld && held === undefined) return null;
    const token = await claudePool.selectAvailable(
      excludeHeld ? { exclude: held } : {},
    );
    if (token === null) {
      logger.info(
        `[provider-fallback] every Claude credential in this container is ` +
          `exhausted on its five-hour window or weekly limit (Issues #2637, ` +
          `#5973)`,
      );
      return null;
    }
    try {
      claudePool.applySelection(token, setRunEnv);
    } catch (error) {
      logger.warn(
        `[provider-fallback] could not switch to Claude credential ` +
          `${token.label}: ${
            error instanceof Error ? error.message : String(error)
          } (Issue #2637)`,
      );
      return null;
    }
    return token.label;
  }

  // Issue #5973: the container holds only the pool token the host launcher
  // staged, so rotation above finds nothing in it. The host's staged pool
  // state still names the other labels and their budgets at launch; one with
  // budget ends the launch so the launcher selects it, ahead of any fallback.
  async function relaunchForPreferredClaudeCredential(): Promise<
    string | null
  > {
    if (providerFallback.preferred !== CLAUDE_PROVIDER_ID) return null;
    const pool = claudeCredentialPool();
    if (pool.relaunchLabel === undefined) return null;
    const held = heldProviderCredentialLabel(CLAUDE_PROVIDER_ID);
    return await pool.relaunchLabel(
      held === undefined ? {} : { excludeLabels: [held] },
    );
  }

  // --- Daily spend ceiling (Issue #3684) ---
  // Opt-in: unset or `0` leaves the hook unwired and behaviour unchanged. A
  // malformed value throws here, failing the run at start-up rather than
  // silently disabling the guard.
  const spendCeilingUsd = resolveSpendCeilingUsd(
    env(SPEND_CEILING_ENV),
  );
  const creditLogDir = resolveCreditLogDir(
    workDir,
    env(CREDIT_LOG_DIR_ENV),
  );
  const checkSpendCeiling = createSpendCeilingCheck({
    logDir: creditLogDir,
    ceilingUsd: spendCeilingUsd,
    logError: (msg: string) => logger.error(msg),
  });
  if (checkSpendCeiling) {
    logger.info(
      `Daily spend ceiling: $${
        spendCeilingUsd.toFixed(2)
      } (credit log: ${creditLogDir})`,
    );
    // The default moved out of the work root (Issue #1239). A deployment
    // still writing to the old location would leave the ceiling reading an
    // empty directory — a silent $0 — so say so rather than let the guard go
    // quietly inert.
    await warnOnStrandedCreditLogs(workDir, creditLogDir, logger);
  }

  // Create worker deps for issue processing
  // Share the file-backed logger (Issue #4320): without it every
  // issue-phase line — including the #4169/#4305 progress heartbeats —
  // reached the console but never worker.log, so the file read as a
  // wedged worker while the run was fine.
  const workerDeps = options.workerDeps ?? createDefaultDeps({ logger });
  const inFlightRepos = new InFlightRepoRegistry();
  // The recovery and cleanup passes consult these holds before unassigning
  // anything (Issue #214), so an in-flight claim's assignee is only ever
  // removed by the owning slot's release.
  setLiveSlotHolds(() => inFlightRepos.heldIssues());
  // One process is one run: a fresh run may spawn agents again (Issue #4369).
  resetAgentRunsTerminating();
  let lastStatusLine: string | undefined;
  // Memory-pressure slot governor (Issue #4179): portable probe, bounded
  // cadence; transitions are logged with the reading.
  const probeHostMemory = options.probeHostMemory ??
    (() => probeHostMemoryPressure());
  const slotCeiling = new SlotGovernor({
    probe: probeHostMemory,
    log: bindLogger(logger),
  });
  // Host free-disk monitor (Issue #226): the launcher's df baseline plus
  // the work volume's growth since launch; native mode reads df directly.
  const trimRefused = options.trimRefused ?? workVolumeTrimRefusedForLaunch;
  // Issue #5105: the launcher's log directory also carries the babysitter's
  // host-disk reservations, one file per running repair container.
  // The worker's own growth since each reservation was first seen is taken
  // off the drop before any of it is credited to the babysitter.
  const workerLogDir = `${env("HOME") ?? "~"}/logs`;
  const reservationSightings = new ReservationSightings();
  // `takenAtReadingMs` is the launcher reading the caller's status rests on.
  // When another check adopts a newer one while this probe waits on a walk,
  // the caller's status is stale against the reservation observation: return
  // undefined, with no `observe`, so the caller takes its status again.
  const readReservations = async (takenAtReadingMs?: number) => {
    const nowMs = Date.now();
    const live = await readHostDiskReservationsForProbe(
      `${workerLogDir}/${HOST_DISK_RESERVATIONS_DIR}`,
      nowMs,
      (message) => logger.warn(message),
    );
    // The growth must include the ephemeral cargo root's refresh that this
    // probe's check just started, or a fresh dip reads as unexplained. Only a
    // probe with a reservation to credit waits; the floor verdict never does.
    // That covers a reservation first seen now, one already tracked, and one
    // that has just gone: its release is only recorded by `observe` below.
    // A reservation first seen now takes its growth baseline from a fresh
    // measurement: at `ok` the root is otherwise not measured at all.
    const needsGrowth = reservationSightings.hasUnseen(live) ||
      reservationSightings.tracking;
    if (reservationSightings.hasUnseen(live)) {
      await hostDisk.refreshEphemeralCargoRootNow();
    }
    // Another probe's walk can begin the moment this one settles, and
    // `observe` stores no baseline while one is in flight, which leaves the
    // reservation uncredited for good. So read only with no walk in flight,
    // and with no await between that check and the read.
    while (needsGrowth && hostDisk.ephemeralCargoRootInFlight) {
      await hostDisk.ephemeralCargoRootSettled();
    }
    if (
      takenAtReadingMs !== undefined &&
      hostDisk.launcherReadingMeasuredAtMs !== takenAtReadingMs
    ) return undefined;
    const seen = reservationSightings.observe(
      live,
      hostDisk.workerFootprintGrowthBytes,
      nowMs,
      hostDisk.launcherReadingMeasuredAtMs,
    );
    return {
      hostDiskReservations: live,
      releasedHostDiskReservations: seen.released,
      workerGrowthSinceReservationBytes: seen.workerGrowthBytes,
    };
  };
  // The status and the reservation observation must rest on the same
  // launcher reading (Issue #5105). A newer reading adopted while the probe
  // waits would pair a stale low status with a release another check has
  // just forgotten, and kill a build after the host recovered. Each retry
  // needs a fresh reading, adopted at most every refresh interval, so three
  // attempts bound it; the last observes whatever it finds.
  const checkWithReservations = async () => {
    const MAX_ATTEMPTS = 3;
    for (let attempt = 1;; attempt++) {
      const status = await hostDisk.check({ force: true });
      const readingMs = hostDisk.launcherReadingMeasuredAtMs;
      const reservations = await readReservations(
        attempt < MAX_ATTEMPTS ? readingMs : undefined,
      );
      if (reservations !== undefined) return { status, reservations };
    }
  };
  // Issue #6114: what used the space, measured in the background from the first
  // low reading, so a park can record it without waiting.
  const hostDiskBreakdown = new HostDiskBreakdown({
    probes: createBreakdownProbes({
      workDir,
      monitoredRepos: config.repos ?? [],
      hostTotalBytes: () => hostDisk.status.totalBytes,
      launcherStore: () => hostDisk.containerStore,
    }),
    log: bindLogger(logger),
  });
  const parkDiskFacts = () =>
    hostParkDiskFacts(
      hostDisk.status,
      (t) => hostDisk.floorBytesFor(t),
      hostDiskBreakdown.text,
    );
  const hostDisk = options.hostDisk ?? new HostDiskMonitor({
    workDir,
    onLow: () => hostDiskBreakdown.noteLow(),
    env,
    log: bindLogger(logger),
    // Issue #1550: the launcher's per-tick reading, written to the worker
    // log directory — mounted read-write at `${HOME}/logs` in the container.
    refreshFile: `${workerLogDir}/${HOST_DISK_REFRESH_FILE}`,
    // Issue #732: the floor this deployment states, so the worker claims at
    // the floor the launcher heals at — `.config.json` first, then the
    // environment override, then the default.
    floors: {
      ...(config.hostDiskLowFloorGb === undefined
        ? {}
        : { hostDiskLowFloorGb: config.hostDiskLowFloorGb }),
      ...(config.hostDiskLowFloorPercent === undefined
        ? {}
        : { hostDiskLowFloorPercent: config.hostDiskLowFloorPercent }),
    },
    // Issue #5105: below the floor on a trim-refused runtime, the detail
    // refreshes the ephemeral cargo root in the background, without delaying
    // the floor verdict. A later probing check names the completed figure.
    // The root is the missing term only where the runtime refused the trim,
    // so elsewhere no refresh starts and the detail says nothing about it.
    ephemeralCargoRootApplies: trimRefused,
    measureEphemeralCargoRoot: () =>
      measureEphemeralCargoRootBytesIfTrimRefused({
        trimRefused,
        measure: () => measureEphemeralCargoRoot(),
      }),
  });
  // Work-volume standing totals (Issues #244, #345): one shared reading feeds
  // the log line and the feature report, so a probe
  // that cannot produce a value can never be advertised as `available`.
  const workVolume = new WorkVolumeMonitor({
    workDir,
    monitoredRepos: config.repos ?? [],
  });
  // Cache directories live on the durable work volume (Issue #4303) so a
  // relaunch inside the TTL — restart storms, back-to-back cycles — starts
  // warm instead of re-fetching everything. workDir is user-owned (not a
  // world-writable TMPDIR), so the tmp-privacy hardening is not needed here.
  const issueCache = new IssueCache(
    config.workDir ? `${config.workDir}/.gh-scan-cache` : undefined,
  );
  // Issue #3760: digests already in sync, kept for the whole run (one run per process).
  const prBodyDigestInSync = new Map<string, string>();
  // Issue #181: a close the worker performs drops that repo's stale scan-cache
  // entries, so the next scan cannot rank an issue this run already closed.
  setScanCacheForCloseInvalidation(issueCache);
  // Issue #181: issues this run has already finished with. One process is one
  // run, so the shared registry is exactly this run's history — the `gh`
  // chokepoint records closes into it and `findNextIssue` excludes them.
  const processedIssues = sharedProcessedIssues();
  // Issue #4540: cargo repositories whose claim deferral has been logged, so
  // the scan says so when it starts and when it ends, not every cycle.
  const cargoClaimDeferralLogged = new Set<string>();
  // Issue #4751: the claim scan reads the volatile cargo gate once.
  const cargoClaimDeferredReadFn = options.cargoClaimDeferredReposFn ??
    cargoClaimDeferredRepos;
  const cargoDeferredNow = () =>
    cargoClaimDeferredReadFn(
      config.repos ?? [],
      (repo) => `${workDir}/${repo.split("/")[1]}`,
    );
  // Issue #5658: whether the claim-time disk gates hold this host right now —
  // below its floor, or a cargo repository deferred for the headroom
  // (Issue #4540). A fault reading the cargo gate is a warning, never a stop.
  const hostHeldByDiskGate = async (): Promise<boolean> => {
    if (hostDisk.status.level === "low") return true;
    try {
      return (await cargoDeferredNow()).size > 0;
    } catch (error) {
      logger.warn(
        `host park: the cargo claim deferral could not be read: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return false;
    }
  };
  // Issue #1673: dedicated TTL cache for issue-timeline label events.
  const timelineCache = new TimelineCache(
    config.timelineCacheTtlSeconds,
    config.workDir ? `${config.workDir}/.gh-timeline-cache` : undefined,
  );
  // Issue #1783: iteration-scoped registry that coalesces timeline-batch
  // GraphQL calls across the four candidate collectors. Reset by
  // `resetIterationCaches` at every iteration boundary.
  const timelineBatchRegistry = new TimelineBatchRegistry();

  // Issue #4213: one copy of the claim scan's `label-author-not-allowed`
  // rule. The idle-detect audit passes this as `untrustedLabelIssuesFn` and
  // the census calls it for the same set. The priority filter is
  // `isUnblockedFor` over `top-priority`, `work-on` and `low-priority`
  // (Issue #3571); timelines go through this iteration's batch registry
  // (PR #3963).
  const untrustedLabelIssuesFor = async (
    repo: string,
    issues: readonly {
      number: number;
      labels: readonly string[];
      assignees?: readonly string[];
    }[],
  ): Promise<Set<number>> => {
    const priorityIssues = issues.filter((issue) =>
      [
        LABEL_DEFAULTS.topPriorityLabel,
        LABEL_DEFAULTS.workOnLabel,
        LABEL_DEFAULTS.lowPriorityLabel,
      ].some((label) =>
        isUnblockedFor(
          {
            number: issue.number,
            labels: [...issue.labels],
            assignees: [...(issue.assignees ?? [])],
            milestone: "",
          },
          label,
        )
      )
    );
    const batchedGh = await timelineBatchRegistry.getBatchedGh(
      repo,
      priorityIssues.map((issue) => issue.number),
      options.idleDetectGhCommandFn ?? runGhCommand,
    );
    return await censusUntrustedLabelIssues(
      repo,
      priorityIssues,
      trustedAuthorsFor(config, repo),
      batchedGh,
      timelineCache,
      resolveFleetAuthors(githubUser, [], config.fleetPrAuthors ?? []),
      (msg) => logger.warn(msg),
    );
  };

  // Replace heartbeat functions with machineId-bound wrappers so every
  // production heartbeat publishes a GitHub marker (Issue #1454).

  // Config objects for sub-systems
  const failureConfig: FailureTrackerConfig = {
    workDir,
    maxConsecutiveFailures: 10,
    stateExpirySeconds: 3600,
  };

  // Issue #1242: the counters live in a per-account directory created 0700,
  // not at the fixed `${TMPDIR}/vibe-repo-failures-<pid>` — the pid made that
  // path guessable, not unpredictable, so any local account could plant the
  // failure counts that decide whether a repo is skipped. A directory another
  // account owns is reported rather than written to silently.
  const repoFailureDir = sharedTmpStateDir("vibe-repo-failures", env);
  const repoFailureTrust = await ensureStateDir(repoFailureDir, env);
  if (!repoFailureTrust.trusted) {
    logger.warn(
      `Repo failure directory ${repoFailureDir} is not worker-private: ${
        repoFailureTrust.reason ?? "unknown"
      } (Issue #1242)`,
    );
  }
  const repoFailureFile = `${repoFailureDir}/failures-${Deno.pid}`;
  const repoFailureConfig: RepoFailureTrackerConfig = {
    failureFile: repoFailureFile,
    threshold: 3,
  };

  // Issue #1950: the counters above are per-cycle and PID-scoped, so a
  // repository whose runs die at setup was retried every cycle for a week.
  // The fast-failure tracker is the durable half: it lives on the work
  // volume, keyed by hostname rather than PID, and decays on its own.
  const fastFailurePolicyInput = {
    fastFailureSeconds: config.fastFailureSeconds,
    threshold: config.repoFastFailureThreshold,
    windowHours: config.repoFastFailureWindowHours,
  };
  const fastFailurePolicy = resolveRepoFastFailurePolicy(
    fastFailurePolicyInput,
  );
  const fastFailureOptions: RepoFastFailureOptions = {
    workDir,
    policy: fastFailurePolicyInput,
    warn: (message: string) => logger.warn(message),
    // Issue #2955: an open, fleet-authored diagnostic issue backs the
    // repository off on every host, not only the one that filed it.
    fleetDiagnostics: {
      policy: fastFailurePolicy,
      fleetAuthors: resolveFleetMaintenanceAuthorSet({
        githubUser,
        fleetPrAuthors: config.fleetPrAuthors,
        serviceAccounts: config.serviceAccounts,
      }),
      owners: () => ownersOfRepos(config.repos ?? []),
      // A wiring test's `idleDetectGhCommandFn` stub answers the fleet-wide
      // diagnostic read too, so no unit test spawns a real `gh search`.
      ghCommandFn: options.idleDetectGhCommandFn ?? runGhCommandRaw,
      cache: createFleetDiagnosticCache(),
      warn: (message: string) => logger.warn(message),
    },
  };

  /**
   * Record one fast failure for `repo` locally, then tally it as a marker
   * comment on the repo's one fleet-wide fast-failure diagnostic issue. The
   * diagnostic issue gains the back-off marker once the fleet count within
   * the window reaches the threshold (Issue #2956).
   *
   * Every failure path is reported rather than swallowed: a tracker that
   * quietly stops counting is the fault this module exists to remove.
   */
  async function recordFastFailureAndMaybeFile(
    repo: string,
    issueNumber: number,
    outcome: Extract<RunOutcome, { kind: "no_pr" }>,
  ): Promise<void> {
    const recorded = await recordRepoFastFailure({
      ...fastFailureOptions,
      repo,
      failure: {
        phase: outcome.phase,
        message: outcome.message,
        issueNumber,
        elapsedSeconds: outcome.elapsedSeconds,
      },
    });
    if (!recorded.ok) {
      logger.warn(
        `Could not record a fast failure for ${repo}: ${recorded.error.message}`,
      );
      return;
    }
    const state = recorded.value;
    const windowHours = Math.round(fastFailurePolicy.windowSeconds / 3600);
    logger.info(
      `repo-fast-failures: ${repo} ${state.count} in the last ${windowHours}h ` +
        `(phase ${outcome.phase}, ${outcome.elapsedSeconds}s)` +
        (state.backedOff ? " — backed off" : ""),
    );
    // Every recorded fast failure is tallied on the repo's one fleet-wide
    // diagnostic issue (Issue #2956).
    const decision = await recordRepoFastFailureTally({
      repo,
      phase: outcome.phase,
      failedIssueNumber: issueNumber,
      fleetAuthors: fastFailureOptions.fleetDiagnostics?.fleetAuthors,
      reason: `${outcome.phase} after ${outcome.elapsedSeconds}s: ${
        state.lastDetail ?? outcome.message
      }`,
      machineId,
      policy: fastFailurePolicy,
      ghFn: runGhCommandRaw,
      log: bindLogger(logger),
      warn: (message: string) => logger.warn(message),
    });
    if (decision.action === "suppressed") {
      logger.warn(
        `repo-fast-failures: could not tally the fast failure for ${repo} ` +
          `on its diagnostic issue (${decision.reason})`,
      );
      return;
    }
    // Link the tally issue as this host's diagnostic once, when the local
    // count backs the repo off.
    if (!state.backedOff || state.diagnosticIssue !== undefined) return;
    const attached = await recordRepoFastFailureDiagnostic({
      ...fastFailureOptions,
      repo,
      diagnosticRepo: decision.targetRepo,
      diagnosticIssue: decision.issueNumber,
    });
    if (!attached.ok) {
      logger.warn(
        `Could not attach diagnostic ${decision.targetRepo}#${decision.issueNumber} ` +
          `to ${repo}: ${attached.error.message}`,
      );
    }
  }

  /**
   * Whether a repository's fast-failure diagnostic issue has been closed
   * (Issue #1950). `undefined` means the state could not be read, which the
   * tracker treats as "still open" — an unreadable issue never releases a
   * back-off.
   */
  async function isDiagnosticIssueClosed(
    diagnosticRepo: string,
    diagnosticIssue: number,
  ): Promise<boolean | undefined> {
    const raw = await runGhCommand([
      "issue",
      "view",
      String(diagnosticIssue),
      "--repo",
      diagnosticRepo,
      "--json",
      "state",
      "--jq",
      ".state",
    ]);
    const issueState = raw.trim().toUpperCase();
    if (issueState === "CLOSED") return true;
    if (issueState === "OPEN") return false;
    return undefined;
  }

  /**
   * Whether the PR that reserved a repository for the maintenance lane is
   * closed or merged (Issue #2795). `undefined` for any other state, which
   * keeps the reservation; a failed read throws and the lane logs it.
   */
  async function isReservingPrClosed(
    repo: string,
    pr: number,
  ): Promise<boolean | undefined> {
    const raw = await runGhCommand([
      "pr",
      "view",
      String(pr),
      "--repo",
      repo,
      "--json",
      "state",
      "--jq",
      ".state",
    ]);
    const prState = raw.trim().toUpperCase();
    if (prState === "CLOSED" || prState === "MERGED") return true;
    if (prState === "OPEN") return false;
    return undefined;
  }

  // Issue #580: the CI-check state lives on the work volume, not on a relative
  // path under the read-only checkout. The volume root rather than a repo
  // clone, so the counters survive a re-clone.
  //
  // Issue #552: resolved ONCE and shared, because the scanner and the
  // processor must address the same store. While the scanner kept the old
  // relative default it read retry counters that were never written there, so
  // the cap was never enforced. Issue #1879 moved the auto-fix attempt tally
  // onto the pull request; this directory is the check-run retry counter now.
  const ciCheckStateDir = resolveCiCheckStateDir(workDir);

  // Stable machine identifier used by GitHub heartbeat markers (Issue #1454)
  const machineId = await getMachineId(workDir);
  /**
   * CLI session id per released claim, keyed `owner/repo#number` (Issue
   * #806). Captured at release — before the resume state that holds it is
   * deleted — and consumed by that claim's callbacks, so concurrent slots
   * never read each other's session.
   */
  const releasedSessionIds = new Map<string, string>();
  // Issue #253: trusted-author sets are a per-cycle snapshot, not values
  // captured once at start-up. The production refresh still copies the
  // static config arrays, so observable behaviour is unchanged; the
  // derived fleet-author sets are recomputed on every apply so they
  // cannot drift from the raw arrays (#4023/#4079).
  //
  // Issue #256, #1066: the seed is **empty**, always. The construction-time
  // seed is live until the first refresh lands, so seeding it from
  // `allowed_authors` would make a populated local list genuinely trusted for
  // that window — the exact thing the derived source exists to make
  // impossible. Trust starts closed and is opened only by a successful
  // resolve; if the first resolve fails, the skip-cycle gate stands the cycle
  // down with nobody trusted, which is the correct end state rather than a
  // stale-list fallback.
  const trustSeed = { allowedAuthors: [], authorisedCommenters: [] };
  // Issue #1066: the operator's known-input allowlist (`authorized_commenters`
  // — Copilot, Actions, any other named bot), captured **before** the empty
  // seed is applied. `applyTrustSnapshot` writes the resolved sets back onto
  // `config`, so reading the key off `config` at refresh time would read the
  // seed's empty array and silently stop processing every bot's feedback.
  const knownInputLogins: readonly string[] = [
    ...(config.authorisedCommenters ?? []),
  ];
  const trustHolder = createTrustSnapshotHolder(
    {
      githubUser,
      fleetPrAuthors: config.fleetPrAuthors ?? [],
    },
    trustSeed,
  );
  // Issue #3164: only heartbeat/claim markers posted by a fleet account
  // suppress stale-assignment recovery. Resolve the same fleet-author union
  // (host login + allowed_authors + fleet_pr_authors) the label-authorship
  // and open-PR guards use so a forged marker from a non-fleet commenter
  // cannot pin an issue "in progress".
  let fleetAuthors = trustHolder.read().fleetAuthors;
  // Issue #4024: the single source of truth for "the PRs the fleet owns in
  // this repo". Every PR scan takes its author inputs from this object, and
  // `findOldestIssue` takes the resolved set so the blocking guard and the
  // maintenance scans are checked against each other once per iteration
  // rather than drifting in silence (#4023).
  const fleetPrAuthorInput = {
    githubUser,
    allowedAuthors: trustHolder.read().allowedAuthors,
    fleetPrAuthors: config.fleetPrAuthors ?? [],
  } satisfies FleetAuthorSetInput;
  // Issue #4079: the divergence check is only meaningful when it is fed the
  // set the maintenance scans genuinely use. Since #4076 that is the
  // push-capable set (host + `fleet_pr_authors`), so resolve it the same way
  // the scans do — feeding the wider fleet-owned set here would also make
  // the blocking-PR line's `in-maintenance-set=` flag claim a human's PR is
  // maintained when no scan touches it.
  let maintenanceAuthors = trustHolder.read().maintenanceAuthors;
  // PR-feedback authors are INPUT, so they are checked against the resolved
  // commenter set: collaborators plus the operator's `authorized_commenters`
  // (Copilot, Actions, the fleet reviewer App). It used to be bound to
  // `allowedAuthors`, the directing set, which excludes every bot — so a
  // named bot's CHANGES_REQUESTED review was skipped on every host
  // (VibeCoder#2866, GRQ-AutoTrader#1824).
  let authorisedCommenters = trustHolder.read().authorisedCommenters;
  // The same union gates heartbeat marker adoption (Issue #3751) so a run
  // reuses the fleet's existing marker comment and never adopts a forged one.
  const defaultMarkerOptions: HeartbeatMarkerOptions = {
    machineId,
    allowedAuthors: fleetAuthors,
  };

  const stuckIssueConfig: StuckIssueConfig = {
    workDir,
    stuckIssueTimeout: 7200,
    assignedNoHeartbeatTimeout: 1800,
    staleAssignmentTimeout: 14400,
    repos: config.repos ?? [],
    machineId,
    fleetAuthors,
  };

  /**
   * Push a new snapshot into every consumer that used to hold a
   * construction-time copy (Issue #253).
   */
  function applyTrustSnapshot(
    sets: {
      allowedAuthors: string[];
      authorisedCommenters: string[];
    },
    byRepo: ReadonlyMap<string, TrustedAuthors> = new Map(),
  ): void {
    const snap = trustHolder.apply(sets);
    // Issue #1066: sub-commands (`work_on_issue`, `planning_processor`, the
    // question and revision processors, …) are handed this same `config`
    // object and read `allowedAuthors` / `authorisedCommenters` straight off
    // it. Without the write-back they would keep seeing the load-time value —
    // which is now empty — and every one of them would fail closed on a
    // legitimate collaborator. One assignment keeps them on the same set as
    // the snapshot's own consumers.
    config.allowedAuthors = [...snap.allowedAuthors];
    // Issue #2734: each repository's own writers, for the repository-scoped
    // decisions (`trustedAuthorsFor`). The same resolve as the intersection
    // above, so the two cannot drift.
    const allowedAuthorsByRepo = allowedAuthorsByRepoFrom(byRepo);
    config.allowedAuthorsByRepo = allowedAuthorsByRepo;
    setLiveTrustedAuthors(snap, allowedAuthorsByRepo);
    config.authorisedCommenters = [...snap.authorisedCommenters];
    fleetAuthors = snap.fleetAuthors;
    authorisedCommenters = snap.authorisedCommenters;
    fleetPrAuthorInput.allowedAuthors = snap.allowedAuthors;
    maintenanceAuthors = snap.maintenanceAuthors;
    defaultMarkerOptions.allowedAuthors = snap.fleetAuthors;
    stuckIssueConfig.fleetAuthors = snap.fleetAuthors;
    setSuppressionAuthorAllowlist(snap.allowedAuthors);
    // Issue #334: the service accounts belong in `allowed_authors` for
    // PR-dedup, so the allowlist above will contain them — but the fleet must
    // not be able to waive findings in code it wrote. The exclusion set is
    // `github_user ∪ fleet_pr_authors`, matching #3426: `allowed_authors`
    // itself would strip the humans who legitimately suppress.
    // Issues #334, #338: every fleet identity, including siblings configured
    // under `service_accounts` alone (#209). Hosts run under different git
    // users, so a login omitted from this set can suppress on every host but
    // its own.
    setSuppressionFleetLogins(
      resolveSuppressionExcludedLogins({
        githubUser,
        fleetPrAuthors: config.fleetPrAuthors,
        serviceAccounts: config.serviceAccounts,
      }),
    );
  }

  // Issue #256: identifies the cycle for the resolver's per-cycle cache, so
  // repeated reads inside one cycle cost no further `gh` calls.
  //
  // Issue #1098: the cache is a module singleton keyed by whatever the caller
  // passes, so a bare counter restarting at 1 for every factory lets one
  // consumer's result be served to another in the same process — the second
  // factory's first refresh returned the first's cached verdict, including a
  // cached failure it never made a call for. The id is therefore scoped to
  // this factory as well as to the cycle: repeated reads inside one cycle
  // still hit the cache, and nothing outside this factory can collide with
  // it.
  const trustRefreshScope = `run-core-deps-${++productionDepsFactoryCount}`;
  let trustRefreshCycle = 0;
  /** Issue #2734: the disjoint-writers WARNING last logged, so it logs once. */
  let lastDisjointTrustWarning: string | null = null;

  applyTrustSnapshot(trustSeed);

  // Bind default marker options so every recordHeartbeat/clearHeartbeat call
  // from the processors automatically publishes and maintains the GitHub
  // heartbeat marker (Issue #1454). Callers can still override by passing
  // their own markerOptions.
  const boundRecordHeartbeat: typeof libRecordHeartbeat = (
    w,
    r,
    i,
    nowFn,
    markerOpts,
  ) => libRecordHeartbeat(w, r, i, nowFn, markerOpts ?? defaultMarkerOptions);
  const boundClearHeartbeat: typeof libClearHeartbeat = (
    w,
    r,
    i,
    markerOpts,
  ) => libClearHeartbeat(w, r, i, markerOpts ?? defaultMarkerOptions);
  // Milestones (Issue #3753) share the same marker options so a progress
  // entry PATCHes the heartbeat comment this run already owns.
  const boundRecordMilestone: typeof libRecordMilestone = (
    w,
    r,
    i,
    text,
    markerOpts,
    nowFn,
  ) =>
    libRecordMilestone(
      w,
      r,
      i,
      text,
      markerOpts ?? defaultMarkerOptions,
      nowFn ?? (() => Math.floor(Date.now() / 1000)),
    );
  workerDeps.crashHandling.recordHeartbeat = boundRecordHeartbeat;
  workerDeps.crashHandling.clearHeartbeat = boundClearHeartbeat;
  workerDeps.crashHandling.recordMilestone = boundRecordMilestone;
  // The non-coding processors' shared release helper forwards the run
  // outcome to the marker path (Issue #4330) so their release comments say
  // what happened, exactly as the coding path's do.
  setMarkerReleaseHook(async (repo, issueNumber, outcome) => {
    await libClearHeartbeat(
      workDir,
      repo,
      issueNumber,
      defaultMarkerOptions,
      undefined,
      outcome,
    );
  });

  const crashConfig: CrashNotificationConfig = {
    workerName: "Vibe Coder",
    cooldownSeconds: 600,
    logTailMaxBytes: 50000,
    // The work volume inside the container, ~/.vibe-coder on the host: the
    // in-container ~/.vibe-coder is the root-owned image layer (Issue #515).
    stateDir: resolveCrashStateDir(workDir),
  };

  const cooldownConfig: CooldownConfig = {
    workDir,
    issueRetryCooldown: 600,
  };

  // Issue #2689: a workflow-scope refusal is remembered per install — the
  // uuid in `.machine-id`, never the container hostname, which changes on
  // every hourly launch — in the cooldown state beside it, so the memory
  // survives the relaunch an in-process set would not.
  const installUuid = await getOrCreateMachineUuid(workDir);
  const recordThisHostsWorkflowScopeRefusal = async (
    repo: string,
    issueNumber: number,
  ): Promise<void> => {
    const recorded = await recordWorkflowScopeRefusal(cooldownConfig, {
      repo,
      issueNumber,
      installUuid,
      verdict: workflowScopeState(),
    });
    if (!recorded.ok) {
      logger.warn(
        `Could not record the workflow-scope refusal for ` +
          `${repo}#${issueNumber}; this host may claim it again: ` +
          recorded.error.message,
      );
    }
  };
  /** The claim scan's per-host skip: refused here, under today's verdict. */
  const workflowScopeRefusalsIn = (
    state: Awaited<ReturnType<typeof loadCooldownState>>,
  ): (repo: string, issueNumber: number) => boolean => {
    const verdict = workflowScopeState();
    return (repo, issueNumber) =>
      isWorkflowScopeRefused(state, {
        repo,
        issueNumber,
        installUuid,
        verdict,
      });
  };
  const loadWorkflowScopeRefusals = async () =>
    workflowScopeRefusalsIn(
      await loadCooldownState(
        cooldownConfig.workDir,
        cooldownConfig.issueRetryCooldown,
      ),
    );

  /**
   * The holds this run puts on an issue whatever GitHub says (Issue #655):
   * the persisted retry cooldown, plus this run's processed-issue registry.
   *
   * One source of truth for two readers — the claim scan filters its
   * candidates against it, and the idle-decision census models it. They
   * diverged before: the registry's entries live as long as the process, so
   * `stSoftwareAU/VibeCoder` logged `work_on=2 inversion_signal=true` cycle
   * after cycle for two issues the scan was silently and correctly refusing,
   * and escalated it to a human as a bug in the scan.
   */
  const loadRunLocalHolds = async (): Promise<
    (repo: string, issueNumber: number) => boolean
  > => {
    const cooldownState = await loadCooldownState(
      cooldownConfig.workDir,
      cooldownConfig.issueRetryCooldown,
    );
    // Issue #5376: the entry's own window, not "any entry exists" — a kinded
    // entry is kept for the 48 h escalation history.
    const inCooldown = (repo: string, issueNumber: number): boolean =>
      isHeldByAnyCooldown(
        cooldownState,
        cooldownConfig.issueRetryCooldown,
        repo,
        issueNumber,
      );
    // Issue #2689: this install's workflow-scope refusals hold too, so the
    // census and idle detection model the same skip the scan makes.
    const refused = workflowScopeRefusalsIn(cooldownState);
    return (repo, issueNumber) =>
      inCooldown(repo, issueNumber) ||
      processedIssues.has(repo, issueNumber) ||
      refused(repo, issueNumber);
  };

  /**
   * The hold the idle-detect audit and the idle-task filer put on an issue
   * (Issue #3587): the run-local hold set above, plus the milestone the
   * persisted pacing ledger paces (`milestone-behind`). The claim scan skips
   * every issue of such a milestone, so counting them as startable would
   * suppress or refuse nothing the scan will start.
   */
  const loadIdleDetectionHold = async (): Promise<
    (repo: string, issueNumber: number, milestone: string) => boolean
  > => {
    const runLocalHold = await loadRunLocalHolds();
    const { loadSyncStreaks, milestoneSyncStreakPath } = await import(
      "./milestone_sync_streak.ts"
    );
    const { milestonePacedUntil } = await import("./milestone_presync.ts");
    // same path the scan and census read (config.workDir || workDir)
    const pacingLedger = await loadSyncStreaks(
      milestoneSyncStreakPath(config.workDir || workDir),
    );
    return (repo, issueNumber, milestone) =>
      withholdsFromIdleDetection(
        sharedProcessedIssues(),
        runLocalHold,
        repo,
        issueNumber,
      ) || completionHeld(repo, issueNumber) ||
      milestonePacedUntil(pacingLedger, repo, milestone) !== undefined;
  };

  const circuitBreakerConfig: CircuitBreakerConfig = {
    workDir,
    threshold: 5,
    sleepInterval: config.sleepInterval ?? OPERATIONAL_DEFAULTS.sleepInterval,
    creditWaitInterval: config.creditWaitInterval ?? 300,
    stateExpirySeconds: 3600,
    operationBackoffThreshold: 3,
  };

  // Health cache working directory
  const healthCacheDir = workDir;
  const agentHealthCheck = options.agentHealthCheck ?? claudeHealthCheck;

  // Build RunCoreConfig
  const runCoreConfig = createDefaultRunCoreConfig();
  const coreConfig: RunCoreConfig = {
    // Issue #6206: the target is configurable; its default is unchanged.
    runDurationSeconds: config.runTargetSeconds ??
      runCoreConfig.runDurationSeconds,
    // Issue #4242: the run's finish deadline and the agent kill-after grace,
    // so the run timeline logs the values the run actually uses.
    runFinishSeconds: config.runFinishSeconds ?? runCoreConfig.runFinishSeconds,
    claudeKillAfterSeconds: config.claudeKillAfter,
    sleepInterval: config.sleepInterval ?? runCoreConfig.sleepInterval,
    maxConcurrentIssues: config.maxConcurrentIssues ??
      runCoreConfig.maxConcurrentIssues,
    prScanningEnabled: config.prScanningEnabled ?? true,
    maxConsecutiveFailures: runCoreConfig.maxConsecutiveFailures,
    rateLimitBackoff: runCoreConfig.rateLimitBackoff,
    // (Issue #2055) The health gate consults the operator's ordered
    // fallback alternatives when the preferred provider is usage/rate
    // limited. Already validated against the enabled set at config load.
    agentProviderFallback: config.agentProviderFallback ??
      runCoreConfig.agentProviderFallback,
    claudeWeekPaceDrain: config.claudeWeekPaceDrain ??
      runCoreConfig.claudeWeekPaceDrain,
    // Issue #2473: per-handler watchdog bounds (conservative defaults).
    handlerTimeoutSeconds: runCoreConfig.handlerTimeoutSeconds,
    handlerSoftTimeoutSeconds: runCoreConfig.handlerSoftTimeoutSeconds,
    // Issue #62: the operator's planning agent timeout sizes Planning Mode's
    // watchdog floor, so a longer `planning_timeout` widens the handler
    // budget with it rather than being clipped by the flat 600 s.
    planningTimeoutSeconds: config.planningTimeout ??
      runCoreConfig.planningTimeoutSeconds,
    // Issue #2720: the handler watchdog re-arms on the operator's own
    // `progress_extension_*` settings, the ones the issue path uses.
    handlerProgressExtension: {
      enabled: config.progressExtensionEnabled ??
        OPERATIONAL_DEFAULTS.progressExtensionEnabled,
      grantSeconds: config.progressExtensionGrantSeconds ??
        OPERATIONAL_DEFAULTS.progressExtensionGrantSeconds,
      activityStallSeconds: config.progressExtensionStallSeconds ??
        OPERATIONAL_DEFAULTS.progressExtensionStallSeconds,
    },
    // Issue #2335: the pool's host-local blank-stream lock applies only when
    // runs join a stream's shared conversation.
    enableSessionResume: config.enableSessionResume ??
      runCoreConfig.enableSessionResume,
    // Issue #966: the loop's lane-rotation cursor lives on the work volume.
    // The resolved directory travels in the config rather than being read
    // back out of `WORK_DIR` at the point of use.
    workDir,
  };

  const repos = config.repos ?? [];

  /**
   * The repos this cycle's per-repo Priority 1.x passes poll (Issue #3667).
   * Every monitored repo until the first `selectCyclePollRepos`, then the
   * nice-derived cadence's pick: a `nice > 0` repo is polled every few
   * cycles rather than every cycle, never not at all. Allowlist checks
   * (`isRepoAllowed`), the Priority 2 scan, auto-merge, conflict repair and
   * the idle hooks keep the full `repos`.
   */
  let pollRepos: string[] = repos;
  const pollCadence = createRepoPollCadence({
    lowCycles: config.pollCadenceLowCycles,
    parkCycles: config.pollCadenceParkCycles,
    parkNice: config.quotaPollParkNice,
  });
  let secondaryLatchesSeen = secondaryLatchCount();

  /**
   * A repo's closed/merged fleet PRs, read through the same iteration-scoped
   * `prs_closed_*` cache the Priority 2 scan populates (GRQ#4419).
   *
   * The idle-detect audit and the idle-decision census both need it to model
   * the scan's *permanent* `merged-pr-permanent` gate (Issue #3151). Whichever
   * of the scan, the audit and the census runs first pays for the fetch, so
   * the gate adds no API call on a warm iteration. Best-effort — both callers
   * treat a rejection as "no merged-PR data" and fall back to the pre-GRQ#4419
   * over-count rather than reporting a repo as having nothing to do.
   */
  const fetchMergedPRsForCensus = (
    repo: string,
    // Issue #1050: the audit's probes route through the same injectable
    // runner its issue probe does, so a wiring test costs no network call.
    ghFn: (args: string[]) => Promise<string> = runGhCommand,
  ) =>
    fetchRecentlyClosedPRsForFleet(
      repo,
      resolveFleetPrAuthorSet({
        githubUser,
        allowedAuthors: config.allowedAuthors,
        fleetPrAuthors: config.fleetPrAuthors ?? [],
      }),
      config.closedPrCooldownSeconds ?? 3600,
      issueCache,
      ghFn,
    );

  /**
   * The claim scan's per-issue skip reasons from the most recent scan
   * (Issue #460). Read once at the idle-task filing decision point so the
   * idle-inversion escalation can name the gate that refused each issue the
   * census counted as claimable — the question GRQ#4465 asked a human to
   * answer from a log that never recorded it. Diagnostics only: a stale
   * reading names a gate one scan out of date, never blocks a claim.
   */
  let lastScanBlockedDetails: BlockedCandidateInfo[] = [];
  function completionHeld(repo: string, number: number): boolean {
    return lastScanBlockedDetails.some((row) =>
      row.repo === repo &&
      row.issueNumber === number && row.reason === "completion-mode"
    );
  }

  /**
   * What the last scan parked for quota (Issue #3628). Read by the idle-hooks
   * audit and census so they model the same deliberate deferral instead of
   * crying mis_classification — the Issue #898 principle: never disagree
   * about a repository the scan was deliberately not shown.
   */
  let lastScanParkedRepos: ReadonlySet<string> = new Set();
  let lastScanCargoDeferred: ReadonlySet<string> = new Set();
  let lastScanIdleDeferred = false;

  /**
   * The idle-detect audit's claimable total from the most recent audit
   * (Issue #1052). The `[idle-hooks]` refusal that suppresses the idle-task
   * filer is decided on this number, so the idle-starvation escalation
   * carries it — with the reason it produced — into the issue body instead of
   * asking a human to grep the log for the line the machine already had.
   * Diagnostics only: a stale reading names a number one audit out of date,
   * never gates a claim.
   */
  let lastAuditClaimableTotal = 0;

  /**
   * The two disk signals' shared verdict (Issue #345). A work-volume probe
   * that has not run yet is not a blind probe — only a walk that ran and
   * could not produce a measurement counts against the host.
   */
  const diskTelemetry = () =>
    assessDiskTelemetry({
      hostDiskKnown: hostDisk.status.level !== "unknown",
      hostDiskDetail: hostDisk.status.detail,
      workVolumeKnown: !workVolume.status.probed || workVolume.status.known,
      workVolumeDetail: workVolume.status.reason ??
        `total ${formatGb(workVolume.status.totalBytes ?? 0)}`,
    });

  /**
   * Why the claim scan stopped, for the census (Issue #479).
   *
   * Reads the two host-level gates that make the cycle skip the claim scan
   * outright, so a host declining every issue in the fleet says which gate
   * held it back. Neither gate active means the scan really did run out of
   * cycle, which is #437's deferral and keeps its historical reason.
   */
  const claimGateReason = (): RepoCensusSkipReason => {
    if (hostDisk.status.level === "low") return "host_disk_low";
    if (workVolumeFault() !== null) return "work_volume_fault";
    return "cycle_deadline";
  };

  /**
   * Helper: wrap find-by-label + process into PriorityHandlerResult.
   *
   * Issue #2565: the callback was typed `(ctx: any, deps: any) => Promise<any>`,
   * which erased type checking at every call site. The four processors
   * (refinement, grill-me, planning, question) all take `ctx: IssueContext`
   * and a structurally-identical `*ProcessorDeps` shape, and each returns a
   * `Promise<Result<…>>`. Typing `ctx` as `IssueContext`, the deps as the
   * shared shape, and the result generically over `R extends { ok: boolean }`
   * validates the inline `ctx` literal and `processResult.ok` against real
   * types and removes the `deno-lint-ignore no-explicit-any`.
   */
  async function findAndProcessByLabel<R extends { ok: boolean }>(
    label: string,
    processFn: (
      ctx: IssueContext,
      deps: { ghClient: GitHubClient; logger: Logger; deps: WorkerDeps },
    ) => Promise<R>,
    /** Watchdog deadline for the calling handler, epoch-ms (Issue #58). */
    handlerDeadlineEpochMs?: number,
    /**
     * Apply the `work-on` new-work eligibility gates (Issue #937).
     *
     * The built-in label routes answer an issue and remove their own label
     * on success, so re-dispatch stops itself; a failed planning or question
     * run keeps its label and is paced by `failureCooldown` instead. A custom
     * label route raises a PR and leaves its label in place, so without these
     * gates the next cycle re-ran the whole implementation pipeline against
     * the still-open PR.
     */
    gateNewWork = false,
    /**
     * Hold and record the escalating failure cooldown for a route whose
     * processor records a failure through `handleIssueFailure` (Issue #5376)
     * — planning and question. A failed run keeps its label, so without it
     * the next cycle re-runs the agent.
     */
    failureCooldown = false,
  ): Promise<PriorityHandlerResult> {
    // The retry cooldown this run holds over an issue, plus the issues this
    // process has already worked — the same set the claim scan filters on
    // (Issue #655). Loaded only for a gated scan; the label-removing routes
    // never took it and must keep their behaviour.
    const runLocalHold = gateNewWork ? await loadRunLocalHolds() : undefined;
    const routeFailureCooldown = failureCooldown
      ? await prepareLabelRouteFailureCooldown({
        cooldownConfig,
        workerDeps,
        logger,
      })
      : undefined;

    const labelRouteGh = options.labelRouteGhCommandFn ?? runGhCommand;
    const result = await findIssuesByLabel(config, label, {
      githubUser,
      ghCommandFn: labelRouteGh,
      cache: issueCache,
      timelineCache,
      timelineBatchRegistry,
      ...(routeFailureCooldown
        ? { isIssueInCooldown: routeFailureCooldown.isHeld }
        : {}),
      // The gated hold is a superset, so it wins when both are set.
      ...(gateNewWork
        ? {
          gateNewWork: true,
          isIssueInCooldown: runLocalHold!,
          // Issue #2689: skipped beside the #1475 workflow-scope gate.
          isWorkflowScopeRefused: await loadWorkflowScopeRefusals(),
          closedPrCooldownSeconds: config.closedPrCooldownSeconds,
        }
        : {}),
    });

    if (!result.found || !result.output) {
      return { processed: false };
    }

    const firstLine = result.output.split("\n")[0];
    if (!firstLine) return { processed: false };

    const parts = firstLine.split("|");
    const repo = parts[0] ?? "";
    const issueNumber = parseInt(parts[1] ?? "0", 10);
    // parts[2] = url, parts[3] = milestoneTitle (Issue #1300)
    const milestoneTitle = parts[3] ?? "";
    const issueTitle = parts.slice(4).join("|");

    if (!repo || !issueNumber) return { processed: false };

    logger.info(`Processing ${label} issue: ${repo}#${issueNumber}`);

    const issueData: IssueData = await fetchIssueData(
      repo,
      issueNumber,
      labelRouteGh,
    );
    const ghClient = options.labelRouteGitHubClient ??
      createGitHubClient(logger);
    const processorDeps = {
      ghClient,
      logger,
      deps: routeFailureCooldown?.workerDeps ?? workerDeps,
    };

    const ctx: IssueContext = {
      repo,
      issueNumber,
      issueTitle,
      issueBody: issueData.body ?? "",
      issueLabels: issueData.labels ?? [],
      issueComments: "",
      githubUser,
      // Issue #1300: Pass milestone so label-based processors can use it
      milestoneTitle: milestoneTitle || issueData.milestoneTitle || undefined,
      config,
      ...(handlerDeadlineEpochMs !== undefined
        ? { handlerDeadlineEpochMs }
        : {}),
    };

    const processResult = await processFn(ctx, processorDeps);
    const processed = processResult?.ok ?? false;
    // Issue #937: a gated route that did not produce work cools the issue
    // down, so a persistently failing custom-labelled issue backs off
    // instead of burning a full agent run every cycle. This is what the
    // claim scan's skip/failure paths already do for `work-on`; the label
    // routes run outside that path and recorded nothing.
    if (gateNewWork && !processed) {
      await cooldownRecordFn(cooldownConfig, repo, issueNumber);
    }
    // Issue #859: every "Processing ..." line needs a matching outcome.
    // A declined pickup logged nothing at all, so a processor that looked at
    // an issue and correctly walked away was indistinguishable from one that
    // hung — the shape `agent_progress.ts` already calls out. Observed with
    // four consecutive pickups of one issue and no round started, which took
    // a label inspection to explain.
    logger.info(
      `Processed ${label} issue: ${repo}#${issueNumber} outcome=${
        processed ? "handled" : "declined"
      }`,
    );
    return { processed };
  }

  // Issue #1486: one cross-repo search per owner fills the per-repo
  // per-author open-PR listings the duplicate guard, the PR-maintenance
  // scans and the invitation lookup read, collapsing ~130 GraphQL-backed
  // `gh pr list` calls per cold cycle into one call per owner. Each
  // consumer keeps its own author set - they are resolved differently, and
  // populating one from another's set would leave an entry a scan reads
  // empty. A failed search reuses the last good result inside its window
  // (Issue #2662); failing that, an ordinary failure writes nothing and the
  // scans run their per-repo listings as before.
  const runFleetPrPrefetch = async (): Promise<void> => {
    const guardAuthors = resolveFleetPrAuthorSet(fleetPrAuthorInput);
    const maintenanceKeys = new Set(
      maintenanceAuthors.map((a) => a.toLowerCase()),
    );
    const invitationAuthors = (config.allowedAuthors ?? []).filter((a) =>
      !maintenanceKeys.has(a.trim().toLowerCase())
    );
    const outcome = await prefetchFleetOpenPrs({
      repos: config.repos ?? [],
      guardAuthors,
      maintenanceAuthors,
      invitationAuthors,
      cache: issueCache,
      ghCommandFn: options.fleetPrefetchGhCommandFn ?? runGhCommand,
      log: bindLogger(logger),
    });
    logger.info(
      `[fleet-pr-prefetch] owners=${outcome.ownersServed.length} ` +
        `searches=${outcome.searchCalls} ` +
        `entries=${outcome.entriesWritten} ` +
        `listings-avoided=${outcome.listingsAvoided} ` +
        `reused=${outcome.ownersReused.length} ` +
        `rate-limited=${outcome.ownersRateLimited.length} ` +
        `skipped=${outcome.ownersSkipped.length}`,
    );
    // Issue #2662: rate-limited with nothing to reuse. Every consumer would
    // otherwise list per repo into the same spent quota, so surface the
    // refusal and let the cycle wait for the reset (run_core re-throws a
    // primary rate limit from here into its pause).
    const limited = outcome.ownersRateLimited[0];
    if (limited !== undefined) {
      throw new Error(
        `[fleet-pr-prefetch] ${limited.owner}: ${limited.reason}`,
      );
    }
  };
  /** The prefetch pass in flight, shared by concurrent callers (#2662). */
  let fleetPrefetchInFlight: Promise<void> | null = null;

  // Scope a stall repair to one PR (#2802), or completion work to one repo
  // (#4942), without leaking that scope into concurrent maintenance passes.
  const maintenanceScope = new AsyncLocalStorage<
    { repos: string[]; onlyPrNumber?: number }
  >();
  const stallLaneScope = () => maintenanceScope.getStore() ?? {};
  const completionScheduler = createCompletionScheduler({
    policies: new Map(pollRepos.flatMap((repo) => {
      const policy = config.repoConfig?.[repo]?.completionAdmission;
      return policy ? [[repo, policy] as const] : [];
    })),
    store: (repo) =>
      makeGitHubCompletionStore({
        repo,
        workerId: getWorkerUniqueId(config.workerName),
        fleetAuthors: maintenanceAuthors,
      }),
    defaultBranch: async (repo) => {
      const result = await getRepoDefaultBranch(repo);
      if (!result.ok) throw result.error;
      return result.value;
    },
    repair: (repo) =>
      maintenanceScope.run({ repos: [repo] }, async () => {
        for (
          const process of [
            deps.findAndProcessPrFeedback,
            deps.findAndProcessCiFailure,
            deps.findAndProcessMergeConflict,
          ]
        ) {
          if (!process) continue;
          const result = await process();
          if (!result.ok) throw result.error;
          if (result.value.processed) return true;
        }
        return false;
      }),
    log: (message) => logger.info(message),
  });

  // Issue #2889: shared-clone ref sweep closure state. `checkHostDisk`
  // records a low reading here so the sweep forces a run straight after the
  // episode ends, rather than waiting for the next hourly tick.
  let hostDiskLowSeen = false;
  let lastSharedCloneSweepAtMs: number | undefined;

  // Issue #3178: maintenance that runs a repository build or test reads the
  // same monitor the claim gate does, so below the floor it waits too.
  // `force` skips the 60 s cache so a build sees the launcher's latest
  // file rather than a reading the worker adopted a minute ago (Issue #4360).
  // The file itself is still as fresh as the launcher's refresh interval.
  registerHeavyBuildDiskProbe(async () => {
    const { status, reservations } = await checkWithReservations();
    if (status.level === "low") hostDiskLowSeen = true;
    return {
      status,
      floorBytes: status.totalBytes === undefined
        ? undefined
        : hostDisk.floorBytesFor(status.totalBytes),
      trimRefused: hostDisk.workVolumeTrimRefused,
      ...reservations,
    };
  }, workerLogDir);
  // Built once so a non-fault probe warning is reported once per directory,
  // not once per cycle (Issue #3179).
  const checkRootFs = createRootFilesystemCheck({
    workDir,
    ...(env("TMPDIR") ? { tmpDir: env("TMPDIR") } : {}),
    warn: (message) => logger.warn(message),
  });

  const deps: RunCoreDeps = {
    // -- Environment (Issue #4242: the run timeline reads the hard-kill pin) --
    env,

    // -- Logging --
    log: bindLogger(logger),
    logError: (msg) => logger.error(msg),
    logWarn: (msg) => logger.warn(msg),
    logTiming: (op, dur) => logger.timing(op, dur),
    logWorkerSummary: (processed, dur) => logger.workerSummary(processed, dur),

    // -- PID management (delegated to shell orchestration) --
    checkPidFile: () =>
      Promise.resolve({
        canProceed: true,
        message: "PID check delegated to shell",
      }),
    claimPidFile: () => Promise.resolve(),
    releasePidFile: () => Promise.resolve(),

    // -- Initialisation (some delegated to shell) --
    gitResetToOrigin: () => Promise.resolve({ ok: true, value: undefined }),
    setupLogging: () => Promise.resolve(),
    async loadAndValidateConfig() {
      try {
        await loadConfig(configPath);
        return { ok: true, value: coreConfig };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err : new Error(String(err)),
        };
      }
    },
    checkDependencies: () => Promise.resolve({ ok: true, value: undefined }),
    async checkSoftwareUpdates() {
      try {
        // Issue #2622: per-tool version floors trigger an immediate update
        // when the installed version is below the floor, bypassing the
        // interval gate. Issue #3655: one shared env builder so the skip
        // flags and the release-age quarantine window apply identically on
        // every entry point.
        await checkSoftwareUpdates(
          logger,
          softwareUpdateOptionsFromEnv(config),
        );
      } catch (err) {
        // Best-effort for the cycle, but never silent (Issue #625): a frozen
        // host whose pinned install failed is running on a version its
        // operator did not choose, and swallowing that leaves no trace.
        logger.error(
          `Software update check failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    },
    async checkDiskSpace() {
      try {
        const { result, detail } = await runProductionDiskCheck(workDir);
        if (detail.tier !== "none") {
          logger.info(`Disk space: ${detail.message}`);
        }
        return result;
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err : new Error(String(err)),
        };
      }
    },
    async rotateLogFiles() {
      const logDir = `${env("HOME") ?? "~"}/logs`;
      const maxSizeBytes = 10 * 1024 * 1024; // 10 MB
      const maxRotations = 3;
      try {
        await checkAndRotateLog(
          `${logDir}/run_core.log`,
          maxSizeBytes,
          maxRotations,
        );
      } catch { /* best-effort */ }
    },
    cleanupStaleTempFiles: () => Promise.resolve(),
    async recoverStuckIssues() {
      // Issue #1787: pass `issueCache` so the stuck-recovery scans
      // share the per-iteration `issues_all` cache.
      try {
        await recoverStuckFn(
          stuckIssueConfig,
          githubUser,
          undefined,
          issueCache,
        );
      } catch { /* best-effort */ }
    },
    cleanupStaleBranches: () => Promise.resolve(),
    async recoverStaleAssignments() {
      // Issue #2672: per-cycle GitHub-side stale-assignment recovery.
      // Only the two GitHub scans run here — the local `.heartbeat_*`
      // crash cleanup (`detectAndRecoverStuckHeartbeats`) stays at
      // start-up via `recoverStuckIssues()`. Pass the shared `issueCache`
      // so this reuses the iteration-scoped `issues_all` cache and adds no
      // extra issue-list API call on a quiet cycle. Best-effort — the
      // run-core loop catches and logs any throw.
      await recoverNoHeartbeatFn(
        stuckIssueConfig,
        githubUser,
        undefined,
        undefined,
        issueCache,
      );
      await recoverStaleAssignmentsFn(
        stuckIssueConfig,
        githubUser,
        undefined,
        undefined,
        issueCache,
      );
    },
    async checkFeatureAvailability() {
      const registry = createFeatureRegistry();
      registerBuiltinFeatures(registry);
      // Issue #226: the host's disk is a feature like any other — a `low`
      // reading shows as `Feature host-disk: degraded` in the startup log.
      // Issue #345: so does an `unknown` one. A probe that cannot produce a
      // value is degraded, never available — GRQ-23 advertised `available`
      // with `df` unreadable right up to the crash.
      const disk = await hostDisk.check();
      registry.register(
        "host-disk",
        () => disk.level === "ok",
        `Host filesystem has room for new work — ${disk.detail}`,
      );
      // Issue #229: a work volume that has surfaced an I/O fault.
      // Issue #345: or whose standing totals are not a measurement — an
      // all-zero walk reads as "plenty of room" and is worth less than no
      // reading at all.
      const volume = await workVolume.probe();
      registry.register(
        "work-volume",
        () => workVolumeFault() === null && volume.known,
        volume.known
          ? "Work volume filesystem has surfaced no I/O fault and its standing totals are measurable"
          : `Work volume telemetry is blind — ${volume.reason}`,
      );
      const results = registry.checkAll();
      for (const featureResult of results) {
        logger.info(`Feature ${featureResult.name}: ${featureResult.status}`);
      }
    },

    // -- Health checks --
    async checkClaudeHealth(
      provider?: AgentProviderSelector,
      model?: string,
    ) {
      // Key the cache by the provider actually probed (Issue #2055): the
      // health-gate fallback probes alternatives, and a deepseek success
      // must never be cached as a claude success (or vice versa).
      const probedId = provider === undefined
        ? activeAgentProvider().id
        : typeof provider === "string"
        ? provider
        : provider.id;
      const cacheType = probedId;
      const cacheResult = isHealthCacheValid(
        healthCacheDir,
        cacheType,
        config.healthCacheTtl,
      );
      if (cacheResult.ok && cacheResult.value) {
        return { ok: true, value: { healthy: true } };
      }
      try {
        const result = await agentHealthCheck(
          30,
          logger,
          provider,
          undefined,
          model,
        );
        if (result.healthy) {
          recordHealthCheckSuccess(healthCacheDir, cacheType);
          return { ok: true, value: { healthy: true } };
        }
        invalidateHealthCache(healthCacheDir, cacheType);
        // Rate/usage limited (Issue #4315): write the durable signal so
        // the loop's existing rate-limit pause takes over — instead of
        // re-running this billed probe every sleepInterval for the whole
        // window — and every other worker on the volume waits too.
        if (result.exitCode === 3 && result.pauseSeconds) {
          // Issue #2002: name the provider and the credential that ran out,
          // so a restart holding a different subscription is not paused by
          // this signal and the next start ranks the spent one last.
          const signal = await writeRateLimitSignal(
            workDir,
            result.pauseSeconds,
            undefined,
            "usage",
            {
              provider: probedId,
              credentialLabel: heldProviderCredentialLabel(probedId),
            },
          );
          if (!signal.ok) {
            logger.warn(
              `Could not write the limit signal after the health check: ${signal.error.message}`,
            );
          } else {
            logger.warn(
              `Agent health check reports a rate/usage limit — pausing agent ` +
                `work for ${result.pauseSeconds}s (signal written)`,
            );
          }
        }
        return {
          ok: true,
          value: {
            healthy: false,
            exitCode: result.exitCode,
            message: result.message,
            // (Issue #4014) Surfaced so the health gate can tell a
            // signal-writing quota failure — the class whose pool rotation
            // terminates on the written signal — from a classified outage
            // that deliberately writes none (a signal would pause auto-mode
            // claim routing, defeating the fallback this verdict exists to
            // reach).
            ...(result.pauseSeconds === undefined
              ? {}
              : { pauseSeconds: result.pauseSeconds }),
          },
        };
      } catch (err) {
        invalidateHealthCache(healthCacheDir, cacheType);
        return {
          ok: false,
          error: err instanceof Error ? err : new Error(String(err)),
        };
      }
    },
    // (Issue #2059) The health gate's in-place tier adaptation: when the
    // active provider's health-checked model probed unavailable and the
    // provider names same-provider alternatives, probe each with an
    // explicit-model health check; the first healthy one adapts this run's
    // routing. Operator pins always win (the resolver substitutes only the
    // designed defaults), and providers without the seam return
    // { adapted: false }. (Issue #4221) Codex's alternative is the CLI default
    // (no --model) when a ChatGPT login refuses a built-in default.
    // (Issue #2637) Rotate to a Claude credential with budget before any
    // fallback provider, and find the way back once one reopens.
    selectPreferredCredential: ({ excludeHeld }) =>
      selectPreferredClaudeCredential(excludeHeld),
    relaunchForPreferredCredential: relaunchForPreferredClaudeCredential,
    heldPreferredCredentialLabel: () =>
      providerFallback.preferred === CLAUDE_PROVIDER_ID
        ? heldProviderCredentialLabel(CLAUDE_PROVIDER_ID)
        : undefined,
    async tryModelAdaptation() {
      const provider = activeAgentProvider({ env });
      const failedModel = provider.resolveModel("health", env);
      const alternatives = failedModel
        ? (provider.alternativeModels?.(failedModel, "health", env) ?? [])
        : [];
      for (const alternative of alternatives) {
        const probe = await agentHealthCheck(
          30,
          logger,
          provider,
          undefined,
          alternative,
        );
        if (probe.healthy) {
          provider.applyModelAdaptation?.(failedModel!, alternative, "health");
          return {
            adapted: true,
            detail: `${failedModel} → ${alternative}`,
          };
        }
        logger.warn(
          `[provider-adaptation] ${alternative} probed unhealthy too — ` +
            `trying the next alternative (Issue #2059)`,
        );
      }
      return { adapted: false };
    },
    async recheckAgentAuth() {
      // Issue #4167: always a fresh probe — the cached "healthy" from the
      // cycle-start gate is exactly what a mid-cycle outage invalidates.
      // Issue #4267: resolve the provider once and probe that same one.
      // checkClaudeHealth keys its cache by this id, so a hard-coded
      // "claude" clear leaves a dead Codex credential looking healthy
      // until the TTL expires.
      const provider = activeAgentProvider();
      try {
        const result = await agentHealthCheck(30, logger, provider);
        if (!result.healthy) {
          invalidateHealthCache(healthCacheDir, provider.id);
        }
        return {
          authFailed: !result.healthy && result.exitCode === 2,
          ...(result.message ? { message: result.message } : {}),
        };
      } catch (err) {
        // A probe that cannot run is not auth evidence — stay inert.
        return {
          authFailed: false,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },
    async checkGhAuth() {
      const cacheType = "gh";
      const cacheResult = isHealthCacheValid(
        healthCacheDir,
        cacheType,
        config.healthCacheTtl,
      );
      if (cacheResult.ok && cacheResult.value) {
        return { ok: true, value: { valid: true } };
      }
      try {
        const result = await ghAuthCheck({ logger });
        if (result.ok) {
          recordHealthCheckSuccess(healthCacheDir, cacheType);
          return { ok: true, value: { valid: true } };
        }
        invalidateHealthCache(healthCacheDir, cacheType);
        return { ok: true, value: { valid: false } };
      } catch (err) {
        invalidateHealthCache(healthCacheDir, cacheType);
        return {
          ok: false,
          error: err instanceof Error ? err : new Error(String(err)),
        };
      }
    },
    async checkFableAvailability() {
      // Issue #3230: cached Fable-availability probe. Reuses the same
      // healthCacheTtl gate as the boolean caches so it adds at most one extra
      // Fable call per TTL window. Best-effort — Fable being unavailable only
      // sets the cache; it never fails the health check or blocks the worker,
      // so any error is logged and treated as "available" (optimistic).
      try {
        return await probeFableAvailability({
          workDir: healthCacheDir,
          ttlSeconds: config.healthCacheTtl,
          logger,
        });
      } catch (err) {
        logger.warn(
          `Fable availability check failed (continuing): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return "available";
      }
    },

    // -- Priority 1: PR feedback (Issue #1297 — repo setup + cwd fix) --
    async findAndProcessPrFeedback() {
      const scanPrComments = options.findPrCommentsToFix ?? findPrCommentsToFix;
      const result = await scanPrComments({
        githubUser,
        repos: pollRepos,
        ...stallLaneScope(),
        logger,
        isRepoAllowed: (repo) => isRepoAllowed(repos, repo),
        isAuthorisedCommenter: (author) =>
          isAuthorisedCommenter(author, authorisedCommenters),
        ghCommandFn: runGhCommand,
        // Shared PR-list cache (Issue #4303): one superset listing per
        // repo×author serves every Priority-1.x scan this cycle.
        cache: issueCache,
        shuffleRepos: shuffleArray,
        trustedReviewBots: config.trustedReviewBots ?? [],
        prAuthors: fleetPrAuthorInput.fleetPrAuthors,
        allowedAuthors: fleetPrAuthorInput.allowedAuthors,
      });

      if (!result.ok || result.value === null) {
        return { ok: true, value: { processed: false } };
      }

      const comment = result.value;

      // Issue #213: in the maintenance lane this pass runs beside the issue
      // slots, and both check out into the same `${WORK_DIR}/<repo>` clone.
      // Lease the repository before touching it — a slot already working
      // there means this PR waits for the next cycle rather than fighting it
      // for the working tree. Outside the lane the lease is uncontended.
      const lease = acquireMaintenanceRepoLease(
        comment.repo,
        comment.prNumber,
        { reserve: true },
      );
      if (lease === null) {
        logger.warn(
          "Deferring PR feedback: an issue slot holds the repository" +
            RESERVED_SUFFIX,
          { repo: comment.repo, prNumber: comment.prNumber },
        );
        return { ok: true, value: { processed: false } };
      }
      try {
        // Set up the target repository so Claude runs with correct context.
        // Without this, Claude runs in the worker directory instead of
        // the target repo with the PR branch checked out (Issue #1297).
        const repoSetupResult = await setupRepoFn(comment.repo, workDir);
        if (!repoSetupResult.success) {
          logger.error("Failed to set up repo for PR feedback", {
            repo: comment.repo,
            error: repoSetupResult.message,
          });
          return { ok: true, value: { processed: false } };
        }
        const repoWorkDir = repoSetupResult.message;

        // Checkout and sync the PR branch
        const branchName = comment.branchName;
        try {
          await runGitCommandFn(
            buildFetchArgs("origin", branchName),
            { cwd: repoWorkDir },
          );
          await runGitCommandFn(
            buildCheckoutArgs(branchName),
            { cwd: repoWorkDir },
          );
          await runGitCommandFn(
            buildPullArgs("origin", branchName),
            { cwd: repoWorkDir },
          );
        } catch (err) {
          logger.error("Failed to checkout PR branch for feedback", {
            repo: comment.repo,
            branch: branchName,
            error: err instanceof Error ? err.message : String(err),
          });
          return { ok: true, value: { processed: false } };
        }

        // Decode base64-encoded body
        let decodedBody: string;
        try {
          decodedBody = atob(comment.encodedBody);
        } catch {
          decodedBody = comment.encodedBody;
        }

        // Load quality and custom instructions for this repo. The PR already
        // exists, so describe conditional push checks and the PR-review
        // verifier without promising a full gate (Issue #4876).
        const qualityInstructions = buildQualityInstructions(
          config.repoConfig,
          comment.repo,
          {
            runBudgetSeconds: reactivePhaseTimeout(config, "pr-feedback"),
            pushGuarantee: comment.commentType === "pr_review"
              ? "pr-review-verifier"
              : "pre-flight-only",
          },
        );
        const customInstructions = getCustomInstructions(
          config.repoConfig,
          comment.repo,
        );

        // Issue #1072: Pass workerId for distributed PR comment claiming
        const workerId = getWorkerUniqueId(config.workerName);

        const feedbackResult = await processPrFeedbackFn(
          {
            repo: comment.repo,
            prNumber: comment.prNumber,
            branchName: comment.branchName,
            commentType: comment.commentType,
            commentId: comment.commentId,
            commentBody: decodedBody,
          },
          {
            logger,
            deps: workerDeps,
            workDir: repoWorkDir,
            // Issue #1662: heartbeat and marker state belong in the work
            // root, not the clone `setupRepo` returned above.
            workRoot: workDir,
            baseRefreshCounterDir: workDir,
            qualityInstructions,
            customInstructions,
            // The TokenEconomizer block (Issue #4956); off unless the host enables it.
            tokenEconomizer: config.tokenEconomizer,
            // Issue #213: the dedicated reactive budget, not the issue-work
            // `claude_timeout` this dispatch path used to pass.
            claudeTimeout: reactivePhaseTimeout(config, "pr-feedback"),
            claudeNoOutputTimeout: config.claudeNoOutputTimeout,
            maxRateLimitRetries: config.maxRateLimitRetries,
            // Issue #2160: the trial switch, so PR feedback on an enabled
            // host is offered the same repo-context index the issue runs get.
            codegraphContextEnabled: config.codegraphContext.enabled,
            // Issue #2384: the RTK switch rides beside it, so this path
            // condenses its Bash output on the same enabled host the issue
            // runs do.
            rtkOutputEnabled: config.rtkOutput.enabled,
            workerId,
            // Issue #185: lets the escape-hatch verifier recognise a follow-up
            // the worker filed under its own login as trusted.
            githubUser,
            trustedReviewBots: config.trustedReviewBots ?? [],
            // Issue #3205: whose comments count as owner direction.
            ownerDirectionAuthors: {
              allowedAuthors: config.allowedAuthors ?? [],
              authorisedCommenters: config.authorisedCommenters ?? [],
            },
            repoConfigs: config.repoConfig,
            // Issue #2103: the host switch for the Graft repo-context bundle.
            graftContextEnabled: isGraftContextEnabled(config),
            // Issue #3089: feeds the refreshed PR body's footer.
            workerName: config.workerName,
            // Issue #4707: defer while another fleet worker (the PR
            // babysitter, a takeover) holds the PR's branch-update lock.
            prUpdateLockHeldFn: (repo, prNumber) =>
              prUpdateLockIsHeld(repo, prNumber, {
                ghCommandFn: runGhCommand,
                log: (message: string) => logger.warn(message),
                authorOptions: {
                  fleetAuthors: resolveEffectiveFleetPrAuthors(
                    config.fleetPrAuthors,
                    config.serviceAccounts,
                  ),
                },
              }),
          },
        );

        // Issue #6205: a deferral (branch lock held, comment claimed, cooling,
        // capped) is a successful result that serviced nothing. Reporting it as
        // processed would send an issue slot straight back to the same PR.
        return {
          ok: true,
          value: {
            processed: feedbackResult.ok && feedbackResult.value.processed,
          },
        };
      } finally {
        lease.release();
      }
    },

    // -- Priority 1.5: Spelling checks (Issue #1297 — repo setup + cwd fix) --
    async findAndProcessSpellingFailure() {
      const scanSpellingChecks = options.findFailedPrChecks ??
        findFailedPrChecks;
      const result = await scanSpellingChecks({
        githubUser,
        repos: pollRepos,
        ...stallLaneScope(),
        logger,
        isRepoAllowed: (repo) => isRepoAllowed(repos, repo),
        isAuthorisedCommenter: () => true,
        ghCommandFn: runGhCommand,
        // Shared PR-list cache (Issue #4303): one superset listing per
        // repo×author serves every Priority-1.x scan this cycle.
        cache: issueCache,
        shuffleRepos: shuffleArray,
        prAuthors: fleetPrAuthorInput.fleetPrAuthors,
        allowedAuthors: fleetPrAuthorInput.allowedAuthors,
      });

      if (!result.ok || result.value === null) {
        return { ok: true, value: { processed: false } };
      }

      const check = result.value;

      // Issue #213: lease the shared `${WORK_DIR}/<repo>` clone before the
      // checkout, so this pass and an issue slot never write one tree.
      const lease = acquireMaintenanceRepoLease(check.repo, check.prNumber, {
        reserve: true,
      });
      if (lease === null) {
        logger.warn(
          "Deferring spelling fix: an issue slot holds the repository" +
            RESERVED_SUFFIX,
          { repo: check.repo, prNumber: check.prNumber },
        );
        return { ok: true, value: { processed: false } };
      }
      try {
        // Set up repo and checkout PR branch (Issue #1297)
        const repoSetupResult = await setupRepoFn(check.repo, workDir);
        if (!repoSetupResult.success) {
          logger.error("Failed to set up repo for spelling fix", {
            repo: check.repo,
            error: repoSetupResult.message,
          });
          return { ok: true, value: { processed: false } };
        }
        const repoWorkDir = repoSetupResult.message;

        try {
          await runGitCommandFn(
            buildFetchArgs("origin", check.branchName),
            { cwd: repoWorkDir },
          );
          await runGitCommandFn(
            buildCheckoutArgs(check.branchName),
            { cwd: repoWorkDir },
          );
          await runGitCommandFn(
            buildPullArgs("origin", check.branchName),
            { cwd: repoWorkDir },
          );
        } catch (err) {
          logger.error("Failed to checkout PR branch for spelling fix", {
            repo: check.repo,
            branch: check.branchName,
            error: err instanceof Error ? err.message : String(err),
          });
          return { ok: true, value: { processed: false } };
        }

        // Issue #4907: the same instructions the standalone
        // `pr-spelling-processor` command builds, so the prompt's
        // `<quality_instructions>` block is not empty on the scheduler path.
        const qualityInstructions = buildQualityInstructions(
          config.repoConfig,
          check.repo,
          {
            runBudgetSeconds: config.claudeTimeout,
            pushGuarantee: "pre-flight-only",
          },
        );
        const customInstructions = getCustomInstructions(
          config.repoConfig,
          check.repo,
        );

        const runSpellingFix = options.processSpellingFailure ??
          processSpellingFailure;
        const fixResult = await runSpellingFix(
          {
            repo: check.repo,
            prNumber: check.prNumber,
            branchName: check.branchName,
            checkRunId: check.checkId,
            checkName: check.checkName,
            encodedAnnotations: check.encodedAnnotations,
          },
          {
            logger,
            deps: workerDeps,
            workDir: repoWorkDir,
            // Issue #1662: heartbeat and marker state belong in the work
            // root, not the clone `setupRepo` returned above.
            workRoot: workDir,
            baseRefreshCounterDir: workDir,
            qualityInstructions,
            customInstructions,
            claudeTimeout: config.claudeTimeout,
            claudeNoOutputTimeout: config.claudeNoOutputTimeout,
            maxRateLimitRetries: config.maxRateLimitRetries,
            repoConfigs: config.repoConfig,
          },
        );

        return { ok: true, value: { processed: fixResult.ok } };
      } finally {
        lease.release();
      }
    },

    // -- Priority 1.55: CI checks (Issue #1297 — repo setup + cwd fix) --
    async findAndProcessCiFailure() {
      const scanCiChecks = options.findFailedCiChecks ?? findFailedCiChecks;
      const result = await scanCiChecks({
        githubUser,
        repos: pollRepos,
        ...stallLaneScope(),
        logger,
        isRepoAllowed: (repo) => isRepoAllowed(repos, repo),
        isAuthorisedCommenter: () => true,
        ghCommandFn: runGhCommand,
        // Shared PR-list cache (Issue #4303): one superset listing per
        // repo×author serves every Priority-1.x scan this cycle.
        cache: issueCache,
        shuffleRepos: shuffleArray,
        maxRetries: 3,
        // Issue #552: the same store the processor below writes, so the
        // retry cap is actually observed and a green build really does clear
        // the auto-fix budget recorded against that PR.
        stateDir: ciCheckStateDir,
        // Issue #1878: the parent of the per-repo clones, so the scan can
        // read `.github/workflows` and drop aggregator checks. Never
        // clones — a repo with no clone here is simply not filtered.
        workDir,
        prAuthors: fleetPrAuthorInput.fleetPrAuthors,
        allowedAuthors: fleetPrAuthorInput.allowedAuthors,
      });

      if (!result.ok || result.value === null) {
        return { ok: true, value: { processed: false } };
      }

      const check = result.value;

      // Issue #213: lease the shared `${WORK_DIR}/<repo>` clone before the
      // checkout, so this pass and an issue slot never write one tree.
      const lease = acquireMaintenanceRepoLease(check.repo, check.prNumber, {
        reserve: true,
      });
      if (lease === null) {
        logger.warn(
          "Deferring CI fix: an issue slot holds the repository" +
            RESERVED_SUFFIX,
          {
            repo: check.repo,
            prNumber: check.prNumber,
          },
        );
        return { ok: true, value: { processed: false } };
      }
      try {
        // Set up repo and checkout PR branch (Issue #1297)
        const repoSetupResult = await setupRepoFn(check.repo, workDir);
        if (!repoSetupResult.success) {
          logger.error("Failed to set up repo for CI fix", {
            repo: check.repo,
            error: repoSetupResult.message,
          });
          return { ok: true, value: { processed: false } };
        }
        const repoWorkDir = repoSetupResult.message;

        try {
          await runGitCommandFn(
            buildFetchArgs("origin", check.branchName),
            { cwd: repoWorkDir },
          );
          await runGitCommandFn(
            buildCheckoutArgs(check.branchName),
            { cwd: repoWorkDir },
          );
          await runGitCommandFn(
            buildPullArgs("origin", check.branchName),
            { cwd: repoWorkDir },
          );
        } catch (err) {
          logger.error("Failed to checkout PR branch for CI fix", {
            repo: check.repo,
            branch: check.branchName,
            error: err instanceof Error ? err.message : String(err),
          });
          return { ok: true, value: { processed: false } };
        }

        // Issue #4907: the same instructions the standalone `pr-ci-processor`
        // command builds; the run budget is the CI-fix budget this run uses.
        const ciFixTimeout = reactivePhaseTimeout(config, "ci-fix");
        const qualityInstructions = buildQualityInstructions(
          config.repoConfig,
          check.repo,
          { runBudgetSeconds: ciFixTimeout, pushGuarantee: "ci-fix" },
        );
        const customInstructions = getCustomInstructions(
          config.repoConfig,
          check.repo,
        );

        const runCiFix = options.processCiFailure ?? processCiFailure;
        const fixResult = await runCiFix(
          {
            repo: check.repo,
            prNumber: check.prNumber,
            branchName: check.branchName,
            checkRunId: check.checkId,
            checkName: check.checkName,
            encodedAnnotations: check.encodedAnnotations,
            // Issue #1880: the base branch, so a `Depends on owner/repo#N`
            // claim that the failure is pre-existing there can be verified.
            ...(check.baseRef !== undefined ? { baseRef: check.baseRef } : {}),
            // Issue #1878: so the processor can repeat the scan's
            // aggregator decision against the branch it checked out.
            ...(check.siblingFailedCheckNames !== undefined
              ? { siblingFailedCheckNames: check.siblingFailedCheckNames }
              : {}),
          },
          {
            logger,
            deps: workerDeps,
            workDir: repoWorkDir,
            // Issue #1662: heartbeat, marker and milestone state belong in
            // the work root, not the clone `setupRepo` returned above.
            workRoot: workDir,
            baseRefreshCounterDir: workDir,
            // The TokenEconomizer block (Issue #4956); off unless the host enables it.
            tokenEconomizer: config.tokenEconomizer,
            // Issue #213: the dedicated reactive budget, not the issue-work
            // `claude_timeout` — this dispatch path passing `claudeTimeout` is
            // why a host with `claude_timeout: 3600` logged "Running Claude
            // Code with 3600s timeout" for a CI fix the docs cap at 1800.
            claudeTimeout: ciFixTimeout,
            qualityInstructions,
            customInstructions,
            claudeNoOutputTimeout: config.claudeNoOutputTimeout,
            maxRateLimitRetries: config.maxRateLimitRetries,
            // Issue #2160: the trial switch, so a CI fix on an enabled host
            // is offered the same repo-context index the issue runs get.
            codegraphContextEnabled: config.codegraphContext.enabled,
            // Issue #2384: the RTK switch rides beside it, so this path
            // condenses its Bash output on the same enabled host the issue
            // runs do.
            rtkOutputEnabled: config.rtkOutput.enabled,
            // Issue #3582: cap auto-fix attempts per stable failure signature.
            maxAutoFixAttempts: resolveMaxAutoFixAttempts(config, check.repo),
            // Issue #580: the retry counters live on the work volume, not on
            // a relative path under the read-only checkout. Issue #552: the
            // same store the scan above reads.
            stateDir: ciCheckStateDir,
            repoConfigs: config.repoConfig,
            // Issue #3754: cross-host PR lock so two hosts cannot fix the
            // same PR's CI failure concurrently.
            workerId: getWorkerUniqueId(config.workerName),
            // Issue #1879: the logins whose markers on the PR are the
            // fleet's own attempt record — the push-capable set, because
            // those are the accounts that actually run this lane.
            fleetLogins: resolveFleetMaintenanceAuthorSet(fleetPrAuthorInput),
            // Issue #2103: the host switch for the Graft repo-context bundle.
            graftContextEnabled: isGraftContextEnabled(config),
            // Issue #3089: feed the refreshed PR body's footer.
            workerName: config.workerName,
            githubUser,
          },
        );

        return { ok: true, value: { processed: fixResult.ok } };
      } finally {
        lease.release();
      }
    },

    // -- Priority 1.6: Update PR branches (Issue #1280) --
    async updateOpenPrBranches() {
      try {
        const gh = options.branchUpdateGhCommandFn ?? runGhCommand;
        const getDefaultBranch = async (repo: string): Promise<string> => {
          const branchResult = await getRepoDefaultBranch(
            repo,
            options.branchUpdateGhCommandFn,
          );
          if (branchResult.ok) return branchResult.value;
          return "main"; // allow-hardcoded-branch — fallback after dynamic detection
        };

        // Phase 1: Scan for PRs that need updating
        const scanResult = await scanPrBranchUpdates({
          repos: shuffleArray([...pollRepos]),
          logger,
          isRepoAllowed: (repo: string) => isRepoAllowed(repos, repo),
          getDefaultBranch,
          listPrs: async (repo: string): Promise<PrBranchEntry[]> => {
            // Issue #1787: route through `fetchAllOpenPRs` so the
            // open-PR list shares the iteration-scoped cache used by
            // pr-link / branch-cleanup helpers.
            try {
              const prs = await fetchAllOpenPRs(
                repo,
                issueCache,
                50,
                gh,
              );
              // Worker PRs by body marker (not author) so identity changes
              // don't orphan existing PRs, plus the bot PRs this host has
              // pushed a commit to (Issue #1849) — their bot stops rebasing
              // them, so nobody else brings them up to date.
              return await selectBranchUpdatePrs({
                repo,
                prs,
                githubUser,
                fleetAuthors: [
                  githubUser,
                  ...resolveEffectiveFleetPrAuthors(
                    config.fleetPrAuthors,
                    config.serviceAccounts,
                  ),
                ],
                fetchCommitAuthorLogins: (prRepo, prNumber) =>
                  fetchPrCommitAuthorLogins(prRepo, prNumber, gh),
                log: (message: string) => logger.warn(message),
              });
            } catch {
              return [];
            }
          },
          getBehindBy: async (
            repo: string,
            baseBranch: string,
            headBranch: string,
          ): Promise<number> => {
            const output = await gh([
              "api",
              `repos/${repo}/compare/${baseBranch}...${headBranch}`,
              "--jq",
              ".behind_by // 0",
            ]);
            return Number(output.trim()) || 0;
          },
          // Issue #4424: a base behind a merge queue is not updated for
          // being behind — the queue tests the PR against its future head.
          isMergeQueueBase: makeIsMergeQueueBase(gh),
          getMergeableStatus: async (
            repo: string,
            prNumber: number,
          ): Promise<string> => {
            const output = await gh([
              "pr",
              "view",
              String(prNumber),
              "--repo",
              repo,
              "--json",
              "mergeable",
              "--jq",
              ".mergeable",
            ]);
            return output.trim();
          },
          // Issue #1807: collapse 2N REST calls to one GraphQL call per
          // repo. On any failure (including outage / unsupported field)
          // return null so the scanner falls back to the REST pair above.
          fetchBranchStateBatch: async (
            repo: string,
            prs: readonly PrBranchEntry[],
          ): Promise<Map<number, PrBranchStateEntry> | null> => {
            const result = await fetchPRBranchStateBatch(
              repo,
              prs.map((pr) => ({
                number: pr.number,
                baseRefName: pr.baseRefName || "main", // allow-hardcoded-branch — safe fallback
                // Issue #470: orients the ahead/behind comparison.
                headRefName: pr.headRefName,
              })),
              gh,
              issueCache,
            );
            if (!result.ok) {
              logger.debug(
                "PR branch-state batch fetch failed; falling back to REST",
                {
                  repo,
                  error: result.error.message,
                },
              );
              return null;
            }
            const out = new Map<number, PrBranchStateEntry>();
            for (const [num, state] of result.states) {
              out.set(num, {
                behindBy: state.behindBy,
                mergeable: state.mergeable,
                reviewDecision: state.reviewDecision,
              });
            }
            return out;
          },
        });

        if (!scanResult.ok) {
          return { ok: false, error: scanResult.error };
        }

        const { actions } = scanResult.value;
        if (actions.length === 0) {
          return { ok: true, value: undefined };
        }

        // Phase 2: Execute updates (scan + execute pattern from pr_maintenance.ts)
        // Issue #1281: Pass workerId for distributed lock acquisition
        const workerId = getWorkerUniqueId(config.workerName);
        const execResult = await executePrBranchUpdates(actions, {
          workDir,
          baseRefreshSource: "branch-update-loop",
          baseRefreshCounterDir: workDir,
          logger,
          workerId,
          ...(options.branchUpdateGhCommandFn
            ? {
              acquireLock: (lockOptions) =>
                acquireBranchUpdateLock({
                  ...lockOptions,
                  ghCommandFn: gh,
                  authorOptions: { fleetAuthors: maintenanceAuthors },
                }),
              releaseLock: (lockOptions) =>
                releaseBranchUpdateLock({ ...lockOptions, ghCommandFn: gh }),
            }
            : {}),
          // Issue #335: count consecutive failures per (repo, branch) so a
          // branch that can never be updated is escalated once instead of
          // retried at WARNING on every cycle.
          failureStreak: {
            statePath: prBranchFailureStatePath(workDir),
            cycleId: resolveRunId(),
            ghFn: (args: string[]) => gh(args),
          },
          // Issue #386: re-check the PR is still open at the point of the
          // push. A PR that merged inside the scan→push window is a no-op,
          // not the `(stale info)` push failure it used to be reported as.
          getPrState: makeGhPrStateFetcher(gh),
          // Issue #4613: plain behind updates use GitHub's guarded refresh
          // request and shared per-base owner; conflicts still use repair.
          requestReadyRefresh: (repo, prNumber, base) =>
            requestReadyBranchUpdate(
              repo,
              prNumber,
              gh,
              base,
              undefined,
              undefined,
              { fleetAuthors: maintenanceAuthors },
              "branch-update-loop",
              workDir,
            ),
          // Issue #5691: a behind PR overlapping a fix the base delivered (or
          // uncheckable) must pass a local, no-push trial merge checked by
          // the delivered-fix guard before update-branch runs.
          deliveredFixOverlap: (repo, base, head) =>
            fetchDeliveredFixOverlap(repo, base, head, gh),
          trialMergeDeliveredFixCheck: async (
            { repoPath, branchName, baseBranch },
          ) => {
            const verdict = await trialMergeDeliveredFixCheck(
              branchName,
              baseBranch,
              { cwd: repoPath },
            );
            // Issue #394: leave the lane's worktree detached, as
            // performBranchUpdate does.
            await detachLaneWorktreeHead(repoPath);
            return verdict;
          },
          // Issue #394: this lane works in its **own** worktree, never in the
          // shared `${WORK_DIR}/<repo>` clone. `setupRepo` opens with
          // `reset --hard` + `clean -fd` + `checkout <default>`, so running it
          // here threw away whatever an issue slot had in that tree and moved
          // `HEAD` under it. `ensureRepoClone` only clones when the clone is
          // missing or broken (no repository, or corrupt — Issue #3708), and
          // the worktree gives this lane its own HEAD, index and checkout off
          // the same object store.
          setupRepo: async (repo: string, wd: string) => {
            const clone = await ensureRepoClone(repo, wd);
            if (!clone.ok) {
              return {
                ok: false as const,
                error: new Error(
                  clone.message ?? `Could not clone ${repo} into ${wd}`,
                ),
              };
            }
            return await ensureLaneWorktree({
              workDir: wd,
              repo,
              laneId: PR_BRANCH_UPDATE_LANE_ID,
              repoPath: clone.repoPath,
            });
          },
          getDefaultBranch,
          performBranchUpdate: async (params: {
            repoPath: string;
            branchName: string;
            baseBranch: string;
            defaultBranch: string;
            reason: "behind" | "conflicting";
          }) => {
            const gitOptions = { cwd: params.repoPath };

            const fetchBase = await runGitCommand(
              buildFetchArgs("origin", params.baseBranch),
              gitOptions,
            );
            if (!fetchBase.ok || fetchBase.value.code !== 0) {
              return {
                ok: false as const,
                error: new Error(
                  `Failed to fetch base branch '${params.baseBranch}'`,
                ),
              };
            }

            // Update the PR branch (rebase + force-push). It checks the branch
            // out at its remote head itself (Issue #211), so a stale local
            // branch can no longer invent a conflict the remote PR lacks.
            // Issue #1313: Pass the reason so conflicting PRs are handled
            // even when behindCount is 0 locally.
            const updateResult = await updatePrBranch(
              params.branchName,
              params.baseBranch,
              gitOptions,
              params.reason,
            );

            // Issue #394: leave the lane's worktree detached rather than on
            // the default branch. Branches are shared between worktrees, so a
            // lane parked on `<default>` would block every other lane from
            // moving it — and `git checkout <default>` is itself refused when
            // the shared clone already has it out. Detaching frees the PR
            // branch this pass just used, whatever the outcome.
            await detachLaneWorktreeHead(params.repoPath);

            return updateResult;
          },
        });

        if (!execResult.ok) {
          return { ok: false, error: execResult.error };
        }

        const {
          updatedCount,
          failedCount,
          mergedCount = 0,
          contendedCount = 0,
        } = execResult.value;
        // Issue #1799: invalidate the iteration-scoped open-PR cache for
        // every repo we touched — branch updates may have closed/changed
        // PRs, so the next reader inside the same iteration must see
        // current state. Issue #386: a PR that merged mid-cycle makes the
        // cache stale in exactly the same way.
        if (updatedCount > 0 || mergedCount > 0) {
          const touchedRepos = new Set(actions.map((a) => a.repo));
          await Promise.all(
            [...touchedRepos].map((repo) =>
              issueCache.invalidate(repo, "prs_open_all")
            ),
          );
        }
        // Issue #386: mid-cycle merges are named separately so a genuine
        // push failure is the only thing counted as failed.
        const mergedSuffix = mergedCount > 0
          ? `, ${mergedCount} merged mid-update`
          : "";
        // Issue #394: contention is named in the summary too, so a pass that
        // deferred PRs to another lane is not read as a pass that failed them.
        const contendedSuffix = contendedCount > 0
          ? `, ${contendedCount} deferred (clone held by another lane)`
          : "";
        logger.info(
          `PR branch update complete: ${updatedCount} updated, ${failedCount} failed${mergedSuffix}${contendedSuffix}`,
        );
        return { ok: true, value: undefined };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err : new Error(String(err)),
        };
      }
    },

    // -- Priority 1.61: Resolve conflicting PRs (Issue #84) --
    //
    // Drains the queue rather than taking one PR per cycle (Issue #561) —
    // see `merge_conflict_drain.ts` for the bounds and why they are what
    // they are. This wiring supplies the three side effects: the scan, the
    // repository lease, and one resolution.
    async findAndProcessMergeConflict(opts?: HandlerExecuteOptions) {
      // A marker only dedups when the fleet wrote it: a comment body is text
      // anyone can post, and a dedup that trusts it goes quiet
      // (`marker_dedup_author_manifest.ts`).
      const trustedAuthors = resolveFleetMaintenanceAuthorSet({
        githubUser,
        allowedAuthors: fleetPrAuthorInput.allowedAuthors,
        fleetPrAuthors: fleetPrAuthorInput.fleetPrAuthors,
      });
      const isTrustedAuthor = (login: string) =>
        isFleetAuthor(login, [...trustedAuthors]);
      // Issue #1112: every decision this cycle's scans reached, so the stall
      // watchdog can name the skip reasons recorded for a stalled PR (#1109).
      const scanDecisions: ConflictPrDecision[] = [];
      // Issue #5697, #5720: one owner for the review hold's deps, shared by the
      // drain and the stall watchdog.
      const conflictReviewHoldDeps: ConflictReviewHoldDeps = {
        githubUser,
        isAuthorisedCommenter: (author) =>
          isAuthorisedCommenter(author, authorisedCommenters),
        trustedReviewBots: config.trustedReviewBots ?? [],
        gh: runGhCommand,
        logger,
      };
      // Issue #3001/#3031: the conflict takeover's two resolvers, shared by
      // the drain (a `milestone/**` head goes straight to a milestone-fix PR)
      // and the stall watchdog below.
      const takeoverResolvers = bindConflictTakeoverResolvers({
        checkout: async (repo: string) => {
          const setup = await setupRepo(repo, workDir);
          if (!setup.success) {
            throw new Error(
              `repo setup failed for ${repo}: ${setup.message}`,
            );
          }
          return setup.message;
        },
        agentFn: (request) => {
          const agentTimeoutSeconds = takeoverAgentTimeoutSeconds(
            opts?.deadlineEpochMs,
            config.claudeTimeout,
            Date.now(),
          );
          const bound = bindMilestoneConflictAgent({
            repo: request.repo,
            grant: {
              agentAllowed: true,
              ...(agentTimeoutSeconds !== undefined
                ? { agentTimeoutSeconds }
                : {}),
            },
            config,
            logger,
          });
          if (!bound) {
            return Promise.resolve({
              ok: false,
              error: new Error(
                `no resolution agent for ${request.repo}`,
              ),
            });
          }
          return bound(request);
        },
      });
      const drain = await drainConflictingPrs({
        logger,
        ...(opts?.deadlineEpochMs !== undefined
          ? { deadlineEpochMs: opts.deadlineEpochMs }
          : {}),
        // Issue #1693: the agent timeout one resolution would be granted. The
        // drain never grants more than the handler budget still has, so a
        // resolution is never started on a promise the watchdog then breaks
        // by SIGTERMing the agent mid-edit.
        agentTimeoutMs: config.claudeTimeout * 1000,
        // Issue #1111: the lease, the deadline and the cap each drop a due PR.
        // The cursor on the work volume is what stops the same PR losing that
        // race every cycle in silence, and the notice is what says so on the
        // PR itself once it has.
        deferrals: {
          load: () =>
            readConflictDeferrals(
              workDir,
              undefined,
              Date.now(),
              (message) => logger.warn(message),
            ),
          save: (state) =>
            writeConflictDeferrals(
              workDir,
              state,
              undefined,
              Date.now(),
              (message) => logger.warn(message),
            ),
          announce: (notice) =>
            announceDeferralStreak(notice, {
              ghCommandFn: runGhCommand,
              isTrustedAuthor,
            }),
        },
        findNext: async (exclude, prefer) => {
          const scan = await findConflictingPr({
            githubUser,
            allowedAuthors: fleetPrAuthorInput.allowedAuthors,
            fleetPrAuthors: fleetPrAuthorInput.fleetPrAuthors,
            repos,
            ...stallLaneScope(),
            logger,
            isRepoAllowed: (repo: string) => isRepoAllowed(repos, repo),
            ghCommandFn: runGhCommand,
            // Shared PR-list cache (Issue #4303): one superset listing per
            // repo×author serves every Priority-1.x scan this cycle.
            cache: issueCache,
            shuffleRepos: shuffleArray,
            exclude,
            // Issue #1111: the deferral cursor, so a PR the last pass left
            // behind leads this one.
            ...(prefer !== undefined ? { prefer } : {}),
          });
          // Issue #1109: the scan records every PR it decided on through the
          // logger itself, so the drain needs only the selection. The
          // decisions are kept for the stall watchdog below (Issue #1112).
          if (!scan.ok) return null;
          scanDecisions.push(...scan.value.decisions);
          return scan.value.selected;
        },
        // Issue #213: lease the shared `${WORK_DIR}/<repo>` clone before the
        // merge, so this pass and an issue slot never write one tree.
        acquireLease: (conflict) =>
          acquireMaintenanceRepoLease(conflict.repo, conflict.prNumber, {
            reserve: true,
          }),
        // Issue #1774: the queue comes from a listing up to ten minutes old,
        // so the live state is re-read before the clone, the agent and the
        // merge push.
        prLiveState: (conflict) =>
          readPrLiveState(conflict.repo, conflict.prNumber, runGhCommand),
        // Issue #5697: a sent-back PR waits for the review repair, which merges
        // the base and answers the findings in one push.
        reviewHold: (conflict) =>
          readConflictReviewHold(
            conflict.repo,
            conflict.prNumber,
            conflictReviewHoldDeps,
          ),
        resolve: async (conflict, budget) => {
          const repoSetupResult = await setupRepo(conflict.repo, workDir);
          if (!repoSetupResult.success) {
            logger.error(
              "Failed to set up repo for merge-conflict resolution",
              { repo: conflict.repo, error: repoSetupResult.message },
            );
            return null;
          }

          const result = await processMergeConflict(conflict, {
            logger,
            deps: workerDeps,
            workDir: repoSetupResult.message,
            // Issue #1660: heartbeat and marker state belong in the work
            // root, not the clone `setupRepo` returned above.
            workRoot: workDir,
            customInstructions: getCustomInstructions(
              config.repoConfig,
              conflict.repo,
            ),
            // Issue #1693: the drain's per-attempt grant when the cycle
            // cannot cover the configured timeout, so the agent stops itself
            // inside the handler's budget rather than being killed by it.
            claudeTimeout: budget?.agentTimeoutSeconds ?? config.claudeTimeout,
            claudeNoOutputTimeout: config.claudeNoOutputTimeout,
            maxRateLimitRetries: config.maxRateLimitRetries,
            workerId: getWorkerUniqueId(config.workerName),
            repoConfigs: config.repoConfig,
            // Issue #1247: the abandon rung reads its restart bound off comment
            // markers, so it needs to know whose markers count.
            trustedAuthors,
            // Issue #3089: feed the refreshed PR body's footer.
            workerName: config.workerName,
            githubUser,
            // Issue #3031: a milestone head is resolved through the takeover
            // in this same cycle.
            takeoverResolvers,
            ...(opts?.deadlineEpochMs !== undefined
              ? { deadlineEpochMs: opts.deadlineEpochMs }
              : {}),
          });

          if (!result.ok) {
            logger.error("Merge-conflict resolution failed", {
              repo: conflict.repo,
              prNumber: conflict.prNumber,
              error: result.error.message,
            });
            return null;
          }

          // A pushed merge changes the PR's state, so the iteration-scoped
          // open-PR cache must not serve the stale listing (Issue #1799).
          if (result.value.merged) {
            await issueCache.invalidate(conflict.repo, "prs_open_all");
          }

          logger.info(result.value.summary, {
            repo: conflict.repo,
            prNumber: conflict.prNumber,
          });
          return {
            processed: result.value.processed,
            merged: result.value.merged,
            // Issue #1693: a watchdog kill is not the PR's failure, so the
            // drain must not treat the attempt as one that ran. Issue #1772:
            // `runEnded` is what stops the drain — an uncharged attempt that
            // reached an answer does not.
            ...(result.value.attemptCharged !== undefined
              ? { attemptCharged: result.value.attemptCharged }
              : {}),
            ...(result.value.runEnded !== undefined
              ? { runEnded: result.value.runEnded }
              : {}),
          };
        },
      });

      // Issue #1112: the ladder above is attempt-driven, so it cannot see the
      // stall where no attempt record exists at all. This watchdog instead
      // trips 2 hours after the latest of: the `merge-conflict` label landing,
      // a stand-down, the last resolution attempt, or a head change — then
      // fixes the PR forward through the conflict takeover (Issue #3001)
      // while the shared budget remains, and only once that budget is spent
      // does it climb the guarded abandon-and-redo rung — never
      // `needs-human`, which would remove it from this very lane
      // (Issue #569).
      // Skipped once the cycle's deadline has passed: the drain stops there
      // for the same reason, and a watchdog that observes is never worth
      // running into the next pass's time.
      if (
        opts?.deadlineEpochMs === undefined || Date.now() < opts.deadlineEpochMs
      ) {
        await scanConflictQueueStalls({
          repos: maintenanceScope.getStore()?.repos ?? repos,
          ghCommandFn: runGhCommand,
          logger,
          isTrustedAuthor,
          isRepoAllowed: (repo: string) => isRepoAllowed(repos, repo),
          timelineCache,
          needsHumanLabel: config.needsHumanLabel,
          decisions: [...scanDecisions, ...drain.decisions],
          // Issue #5720: the same hold the drain uses, so the watchdog does not
          // push a merge over an unanswered change request.
          reviewHold: (repo, prNumber) =>
            readConflictReviewHold(repo, prNumber, conflictReviewHoldDeps),
          // Issue #2409: gate the per-repository label listing on the
          // open-PR listing the scan has already cached (same limit, so a
          // warm cache serves it). `listedOpenPrs` refuses a cache entry
          // written before that listing carried labels.
          listOpenPrLabels: async (repo: string) =>
            listedOpenPrs(
              await fetchAllOpenPRs(repo, issueCache, STALL_OPEN_PR_LIMIT),
            ),
          openPrListingLimit: STALL_OPEN_PR_LIMIT,
          // Issue #2803/#3001: both the conflict takeover's shared tally and
          // the guarded abandon-and-redo rung decline without the fleet's own
          // logins to attribute spend to.
          trustedAuthors: [...trustedAuthors],
          workerId: getWorkerUniqueId(config.workerName),
          ...(opts?.deadlineEpochMs !== undefined
            ? { deadlineEpochMs: opts.deadlineEpochMs }
            : {}),
          takeoverResolvers,
        });
      }

      return { ok: true, value: { processed: drain.processed } };
    },

    // Maintenance lane: drop a reservation once its PR closes (#2795).
    isReservingPrClosed,

    // -- Priority 1.05: raise PRs a secondary rate limit refused (#1951) --
    async drainDeferredPrs() {
      const drained = await libDrainDeferredPrs({
        workDir,
        comment: async (repo, issueNumber, body) => {
          // Only for repos this host still monitors: a record can outlive a
          // repo leaving the roster, and commenting there is not our place.
          if (!isRepoAllowed(repos, repo)) return;
          await createGitHubClient(logger).postComment(repo, issueNumber, body);
        },
        log: (m, fields) => logger.info(m, fields),
        warn: (m, fields) => logger.warn(m, fields),
        error: (m, fields) => logger.error(m, fields),
      });
      if (!drained.ok) return { ok: false, error: drained.error };
      const { raised, abandoned, pending } = drained.value;
      if (raised > 0 || abandoned > 0 || pending > 0) {
        logger.info(
          `Deferred PR drain: ${raised} raised, ${pending} still parked, ` +
            `${abandoned} abandoned`,
        );
      }
      return { ok: true, value: undefined };
    },

    // -- Priority 1.62: Nudge stalled CI on Vibe Coder PRs (Issue #2100) --
    async nudgeStalledCi() {
      try {
        const scan = await findPrsNeedingCiNudge({
          githubUser,
          allowedAuthors: fleetPrAuthorInput.allowedAuthors,
          fleetPrAuthors: fleetPrAuthorInput.fleetPrAuthors,
          repos: pollRepos,
          ghCommandFn: runGhCommand,
          // Shared PR-list cache (Issue #4303): reuses the superset
          // listing the earlier Priority-1.x scans already fetched.
          cache: issueCache,
          log: (m) => logger.info(m),
        });
        if (!scan.ok) {
          // Treat scan failures as best-effort: log and continue without
          // failing the priority — this handler never blocks the loop.
          logger.warn("CI nudge scan failed", { error: scan.error.message });
          return { ok: true, value: undefined };
        }

        for (const candidate of scan.value) {
          // For the `none` path, the nudge library needs a checked-out
          // working tree on the PR branch so it can create the empty
          // commit and push. Set up the repo and checkout the PR branch
          // before invoking the nudge.
          let repoWorkDir: string | undefined;
          if (candidate.status === "none") {
            const repoSetupResult = await setupRepo(candidate.repo, workDir);
            if (!repoSetupResult.success) {
              logger.warn("CI nudge: failed to set up repo", {
                repo: candidate.repo,
                error: repoSetupResult.message,
              });
              continue;
            }
            repoWorkDir = repoSetupResult.message;
            try {
              await runGitCommand(
                buildFetchArgs("origin", candidate.headBranch),
                { cwd: repoWorkDir },
              );
              await runGitCommand(
                buildCheckoutArgs(candidate.headBranch),
                { cwd: repoWorkDir },
              );
              // Issue #52: the checkout selects the LOCAL branch from an
              // earlier claim, which is behind origin (PR feedback or a human
              // pushed since). The empty commit would then land on a stale tip
              // and the push is rejected non-fast-forward every pass. The nudge
              // owns nothing local, so hard-reset to the tip we just fetched —
              // the empty commit lands on the current remote head and the push
              // fast-forwards.
              const resetResult = await runGitCommand(
                ["reset", "--hard", "FETCH_HEAD"],
                { cwd: repoWorkDir },
              );
              if (!resetResult.ok || resetResult.value.code !== 0) {
                logger.warn(
                  "CI nudge: could not fast-forward the PR branch to origin — " +
                    "skipping (not nudged)",
                  {
                    repo: candidate.repo,
                    branch: candidate.headBranch,
                    error: resetResult.ok
                      ? resetResult.value.stderr.trim()
                      : resetResult.error.message,
                  },
                );
                continue;
              }
            } catch (err) {
              logger.warn("CI nudge: failed to checkout PR branch", {
                repo: candidate.repo,
                branch: candidate.headBranch,
                error: err instanceof Error ? err.message : String(err),
              });
              continue;
            }
          }

          // Git runner bound to the right cwd for the `none` path; the
          // `queued` path does not need git. Rejects on either an
          // execution failure or a non-zero git exit code so the
          // nudge library's try/catch sees the failure.
          const boundGit = async (args: string[]): Promise<string> => {
            const r = await runGitCommand(
              args,
              repoWorkDir ? { cwd: repoWorkDir } : {},
            );
            if (!r.ok) throw r.error;
            if (r.value.code !== 0) {
              throw new Error(
                `git ${
                  args.join(" ")
                } exited ${r.value.code}: ${r.value.stderr.trim()}`,
              );
            }
            return r.value.stdout;
          };

          const processed = await processCiNudgeCandidate(candidate, {
            ghCommandFn: runGhCommand,
            gitCommandFn: boundGit,
            log: (m) => logger.info(m),
            // Issue #1762: the gated-head stand-down logs through the
            // worker logger, like the other PR passes.
            logger,
          });
          if (!processed.ok) {
            logger.warn("CI nudge: processing failed", {
              repo: candidate.repo,
              prNumber: candidate.prNumber,
              error: processed.error.message,
            });
            continue;
          }
          logger.info(
            `CI nudge: ${candidate.repo}#${candidate.prNumber} ` +
              `action=${processed.value.nudge.action} ` +
              `commentPosted=${processed.value.commentPosted}`,
          );
        }
        return { ok: true, value: undefined };
      } catch (err) {
        // Never throw out of this handler — the priority must not block
        // the main loop. Log and report success-with-no-action.
        logger.warn("CI nudge: unexpected error", {
          error: err instanceof Error ? err.message : String(err),
        });
        return { ok: true, value: undefined };
      }
    },

    // -- Priority 1.63: Blocking-PR stall repair (Issues #4025, #2802) --
    async scanBlockingPrStalls() {
      try {
        const scan = await (options.stallRepairPassFn ?? runStallRepairPass)({
          repos: pollRepos,
          workOnLabel: config.workOnLabel,
          fleetAuthors,
          // Issue #4133: only a fleet-authored PR can block a `work-on`
          // issue, so only a fleet-authored PR can stall one.
          pushCapableAuthors: maintenanceAuthors,
          authorisedCommenters: trustHolder.read().authorisedCommenters,
          config,
          needsHumanLabel: config.needsHumanLabel,
          ghCommandFn: options.stallRepairGhCommandFn ?? runGhCommand,
          // Share the iteration-scoped cache: the watchdog reuses the
          // `issues_all` / `prs_${author}` entries other priorities
          // already fetched.
          cache: issueCache,
          // Issue #2801: a green blocking PR is merged through the worker's
          // own gated merge path, never escalated.
          directMergeFn: directMergePr,
          logger,
          log: (m) => logger.info(m),
          repair: {
            // Issue #2802: only the worker's own PRs are repaired.
            workerAuthors: maintenanceAuthors,
            // Issue #5895: tells an aggregate check's red from a code failure.
            readJobNeeds: (repo) =>
              readJobNeedsFromClone(workDir, repo, logger),
            nowSeconds: () => Math.floor(Date.now() / 1000),
            // Runs under the pass's lease on this repository.
            syncBranch: async (target) => {
              const result = await requestDeliveredFixCheckedRefresh({
                repo: target.repo,
                prNumber: target.prNumber,
                gh: options.stallRepairGhCommandFn ?? runGhCommand,
                expectedBase: target.baseRefName,
                authorOptions: { fleetAuthors: maintenanceAuthors },
                source: "merge-block-repair",
                counterDir: workDir,
              });
              return result.ok
                ? { ok: true, value: "GitHub branch refresh requested" }
                : result;
            },
            // Rerun the owning lane on this PR only; the lane takes its own
            // lease, which the pass has already given back.
            dispatchLane: async (target, lane: StallLane) => {
              return await maintenanceScope.run({
                repos: [target.repo],
                onlyPrNumber: target.prNumber,
              }, async () => {
                const ran = lane === "ci-fix"
                  ? await deps.findAndProcessCiFailure()
                  : await deps.findAndProcessPrFeedback();
                if (!ran.ok) return { ok: false, error: ran.error };
                logger.info(
                  `Stall repair: ${lane} lane rerun on ` +
                    `${target.repo}#${target.prNumber} ` +
                    `(processed=${ran.value.processed})`,
                );
                return { ok: true, value: undefined };
              });
            },
          },
        });
        if (!scan.ok) {
          logger.warn("Blocking-PR stall repair failed", {
            error: scan.error.message,
          });
        }
        return { ok: true, value: undefined };
      } catch (err) {
        // Never throw out of this handler — a watchdog must not be the
        // reason the main loop stops.
        logger.warn("Blocking-PR stall repair: unexpected error", {
          error: err instanceof Error ? err.message : String(err),
        });
        return { ok: true, value: undefined };
      }
    },

    // -- Priority 1.64: Reconcile PR body digests (Issue #3760) --
    async reconcilePrBodyDigests() {
      try {
        await runPrBodyDigestReconcile(
          {
            repos: pollRepos,
            maintenanceAuthors,
            workerName: config.workerName ?? "",
            githubUser,
            runId: getRunId(),
          },
          {
            runGhCommand,
            runGitCommand,
            logger,
            cache: issueCache,
            inSync: prBodyDigestInSync,
          },
        );
      } catch (err) {
        logger.warn("PR body digest reconcile: unexpected error", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return { ok: true, value: undefined };
    },

    // -- Priority 1.65: Auto-merge --
    async ensureAutoMerge(opts?: EnsureAutoMergeOptions) {
      // Issue #1082: the sweep walks the monitored repo list, not the repos
      // with claimable work, and covers every push-capable fleet author —
      // the same set the blocking guard defers `work-on` issues to. A
      // single-login sweep left a sibling account's PR unattended, and with
      // it every issue that PR blocked.
      const gh = options.autoMergeGhCommandFn ?? runGhCommand;
      const refreshOpenPrs = opts?.refreshOpenPrs === true;
      // Issue #2662: the post-scan pass names the repos it claimed from;
      // only those are listed live, the rest read the prefetch-served cache.
      const sweep = await sweepAutoMerge({
        repos,
        isRepoAllowed: (repo: string) => isRepoAllowed(repos, repo),
        fleetAuthors: maintenanceAuthors,
        // Issue #1787: list through the cached helper so the sweep shares
        // the iteration-scoped `prs_${author}` cache.
        // Issue #1136: the post-scan pass forces a live listing — the cache
        // it would otherwise read was filled before this cycle's own PRs
        // existed, so a cached sweep would attempt exactly nothing new.
        listOpenPrs: (repo, authors) =>
          fetchOpenPRsForFleet(
            repo,
            [...authors],
            issueCache,
            gh,
            undefined,
            refreshesRepoLive(opts, repo),
            // Issue #6122: the needs-human skip reads the labels.
            true,
          ),
        // Issue #1774: a PR closed since the cached listing receives no
        // merge attempt — and an unreadable state is never assumed open.
        // Issue #2462: the same read carries `autoMergeRequest` and
        // `mergeStateStatus`, so the sweep can see an armed PR whose head
        // has fallen behind its base.
        prLiveState: (repo, pr) => readPrLiveState(repo, pr.number, gh),
        // Issue #4952: an orphaned fleet draft (no live claim, no hold marker)
        // is marked ready here, and the sweep arms it in the same pass.
        readyOrphanedDraft: (repo, pr) =>
          readyOrphanedDraftPr({
            repo,
            prNumber: pr.number,
            ...(pr.headRefName ? { headRefName: pr.headRefName } : {}),
            gh,
            fleetAuthors: maintenanceAuthors,
            log: (m) => logger.warn(m, { repo, prNumber: pr.number }),
            info: (m) => logger.info(m, { repo, prNumber: pr.number }),
          }),
        // Issue #4613: strict-base refreshes share required-check readiness
        // and per-base ownership with the other updater lanes.
        updateBranchFn: (repo, prNumber, base) =>
          base
            ? requestDeliveredFixCheckedRefresh({
              repo,
              prNumber,
              gh,
              expectedBase: base,
              authorOptions: { fleetAuthors: maintenanceAuthors },
              source: "auto-merge-sweep",
              counterDir: workDir,
            })
            : Promise.resolve({
              ok: false,
              error: new Error("PR base is unknown"),
            }),
        branchRefreshRefusals: {
          update: (change) => updateBranchRefreshRefusals(workDir, change),
          notify: async (event) => {
            await notifyBranchRefreshRefusal(
              event,
              gh,
              (login) => isFleetAuthor(login, maintenanceAuthors),
            );
          },
        },
        // Issue #4424: an armed PR behind a merge queue is not updated — the
        // queue tests it against its future head and lands it.
        isMergeQueueBase: makeIsMergeQueueBase(gh),
        // Issue #3433: auto-merge follows the base — re-read it first.
        checkBaseIntegrity: async (repo, pr, armed) => {
          const integrity = await checkPrBaseIntegrity({
            repo,
            pr,
            armed,
            gh,
            log: (m: string) => logger.warn(m),
          });
          // Issue #5693: a fleet arming on a base needing the gated merge is removed first.
          if (
            integrity.action === "proceed" && !integrity.disarmed && armed &&
            !isMilestoneSyncBranch(pr.headRefName) &&
            await disarmStaleArming({
              repo,
              prNumber: pr.number,
              baseRefName: pr.baseRefName ?? "",
              fleetAuthors: maintenanceAuthors,
              ghCommandFn: gh,
              log: bindLogger(logger),
            })
          ) return { action: "proceed", disarmed: true };
          return integrity;
        },
        attemptMerge: (repo, pr) =>
          enableAutoMerge({
            repo,
            prNumber: pr.number,
            // Issue #3909: pass the head branch so the milestone
            // open-children gate needs no extra lookup.
            headRefName: pr.headRefName,
            // Issue #4375: the base decides between GitHub's --auto
            // (protected: waits for checks) and the gated direct
            // merge (unprotected: --auto would merge immediately).
            baseRefName: pr.baseRefName,
            // Issue #1082: lets the gated merge tell a genuine review
            // from a sibling fleet account's approval.
            fleetAuthors: maintenanceAuthors,
            log: (message: string) => logger.warn(message),
            // Issue #2005: one in-cycle sync per milestone, then re-arm.
            // Shared with completion so a child raised this cycle and a
            // sibling the sweep already saw do not climb the ladder twice.
            syncBehindMilestone: async (info) => {
              const defaultBranch = await getRepoDefaultBranch(
                repo,
                runGhCommand,
              );
              if (!defaultBranch.ok) {
                return {
                  status: "deferred" as const,
                  detail:
                    `default branch could not be read (${defaultBranch.error.message})`,
                };
              }
              const root = config.workDir || workDir;
              return presyncMilestoneOnceForArming({
                repo,
                milestoneTitle: info.milestoneBranch.replace(
                  /^milestone\//,
                  "",
                ),
                milestoneBranch: info.milestoneBranch,
                defaultBranch: defaultBranch.value,
                cwd: `${root}/${repoDirName(repo)}`,
                workDir: root,
                config,
                logger,
                syncMilestoneBranchFn:
                  workerDeps.git.syncMilestoneBranchWithDefault,
                countCommitsAheadFn: workerDeps.git.countCommitsAhead,
                runGitCommandFn: workerDeps.git.runGitCommand,
                runAgentFn: workerDeps.claude.runClaudeWithRetry,
                ghCommandFn: runGhCommand,
              });
            },
            // Issue #4243: this sweep sync is a new unit of work, so it is
            // deferred once the run target has passed. The issue-run
            // completion phase does not set this flag (its claim is active).
            deferSyncPastRunTarget: true,
          }),
        // Issue #470: this outcome used to be discarded. A gate that
        // refused every merge in the fleet was therefore invisible —
        // the priority logged its name and a duration while nothing
        // merged, no milestone child closed, and no milestone ever
        // completed. A gate may refuse; it may not refuse silently.
        recordOutcome: (repo, prNumber, outcome) =>
          logAutoMergeOutcome(logger, repo, prNumber, outcome),
        // Issue #1799: enabling auto-merge can immediately close a PR when
        // all checks already pass. Invalidate every author's cached
        // open-PR list for this repo so the next reader inside the same
        // iteration sees current state.
        invalidateOpenPrCache: async (repo: string) => {
          for (const author of maintenanceAuthors) {
            await issueCache.invalidate(repo, `prs_${author}`);
          }
        },
        logger,
      });
      if (!sweep.ok) return { ok: false, error: sweep.error };
      // Say what the sweep covered. A silent sweep is how a coverage gap
      // hides: the single-login version attempted nothing in a repo whose
      // PR belonged to a sibling account, and looked identical to a sweep
      // with nothing to do (Issue #1082).
      logger.info("Auto-merge sweep complete", {
        repos: sweep.value.reposVisited.length,
        prsAttempted: sweep.value.prsAttempted,
        // Issue #1774: PRs the live-state re-read stood the sweep down on.
        prsSkippedNotOpen: sweep.value.prsSkippedNotOpen,
        // Issue #1136: name the repos that offered nothing, and which pass
        // this was, so "swept and found nothing" is legible in the log.
        reposWithNoCandidates: sweep.value.reposWithNoCandidates.join(", ") ||
          "none",
        pass: refreshOpenPrs ? "post-scan" : "priority-1.65",
        authors: maintenanceAuthors.join(", "),
      });
      return { ok: true, value: undefined };
    },

    // -- Priority 1.66: Branch cleanup --
    async cleanupMergedBranches() {
      // Issue #1787: pass `issueCache` so the merged-PR fetch and the
      // per-branch open-PR safety check share the iteration-scoped
      // cache. Issue #4255, #2832: the persisted processed set skips PRs
      // already swept on earlier cycles, and the summary line makes this step's
      // cost visible — it used to be a 12–20 minute silent hole.
      const startedAt = Date.now();
      const result = await cleanupMergedPrBranches(
        repos,
        githubUser,
        {
          cache: issueCache,
          watermarkPath: mergedSweepWatermarkPath(workDir),
          workDir,
        },
      );
      const seconds = Math.round((Date.now() - startedAt) / 1000);
      if (result.ok) {
        const v = result.value;
        logger.info(
          `[startup] cleanupMergedBranches: ${repos.length} repos, ` +
            `${v.deletedCount} deleted, ` +
            `${v.skippedMissingCount ?? 0} skipped-missing, ` +
            `${v.assessedCount ?? 0} assessed, ` +
            `${v.skippedCount} skipped-unsafe, ${seconds}s`,
        );
      }
      return result.ok
        ? { ok: true, value: undefined }
        : { ok: false, error: result.error };
    },

    // -- Priority 1.67: Close issues for merged PRs --
    async closeIssuesForMergedPrs() {
      try {
        // Issue #1787: pass `issueCache` so the merged-PR list reuses
        // `prs_merged_${user}`. Issue #4256: the reconcile watermark
        // skips PRs already reconciled on earlier cycles — this priority
        // used to spend 4–6 minutes and up to 840 GraphQL issue views
        // per cycle re-discovering that old issues are still closed.
        const startedAt = Date.now();
        const closed = await prIssueCloseForMerged(
          pollRepos,
          githubUser,
          undefined,
          config.planningLabel,
          issueCache,
          {
            watermarkPath: mergedReconcileWatermarkPath(workDir),
            // Reserve GitHub capacity for issue claims, including the first
            // cycle before a previous quota reading exists. Rotate so a
            // repeatedly held-back PR cannot starve other repos or PRs.
            maxPullRequests: 20,
            maxGhCalls: 100,
            rotation: Math.floor(Date.now() / 3_600_000),
            // Issue #1770: a child reopened by a milestone roll-back stays
            // reopened. Only the fleet's own roll-back marker suppresses the
            // close, so the maintenance author set is what is trusted here.
            fleetAuthors: maintenanceAuthors,
            // Issue #4175: a level-aware sink, so a rollup that cannot be
            // created reaches logger.warn.
            logFn: bindLogger(logger),
            // Issue #2831: a failed fetch or state save is logged, not lost.
            logger,
          },
        );
        const seconds = Math.round((Date.now() - startedAt) / 1000);
        logger.info(
          `Close Issues for Merged PRs: ${repos.length} repos, ` +
            `${closed} closed, ${seconds}s`,
        );
        return { ok: true, value: undefined };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err : new Error(String(err)),
        };
      }
    },

    // -- Priority 1.68: Recover assigned with closed PRs --
    async recoverAssignedWithClosedPr() {
      try {
        // Issue #1787: pass `issueCache` so the assigned-issue and
        // merged-PR scans reuse the iteration-scoped cache.
        await recoverClosedPrFn(
          stuckIssueConfig,
          githubUser,
          config.planningLabel,
          undefined,
          issueCache,
        );
        await recordClosedLifecyclePrs(
          { workDir, repos, githubUser, cache: issueCache },
          runGhCommand,
          logger,
        );
        await refreshSubscriptionAllocation(
          config,
          (message) => logger.info(message),
        );
        return { ok: true, value: undefined };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err : new Error(String(err)),
        };
      }
    },

    // -- Priority 1.72: Milestone branch sync (Issue #1238) --
    async syncMilestoneBranches(opts?: HandlerExecuteOptions) {
      if (!config.syncMilestoneBranches) {
        return { ok: true, value: undefined };
      }
      try {
        await syncMilestoneBranchesFn(
          pollRepos,
          config,
          logger,
          env,
          opts?.deadlineEpochMs,
        );
        return { ok: true, value: undefined };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err : new Error(String(err)),
        };
      }
    },

    // -- Priority 1.73: Shared clone ref sweep (Issue #2889) --
    async sweepSharedCloneRefs() {
      try {
        // Defence in depth: the lane pause in run_core.ts normally keeps
        // this handler off the ladder while the host disk is low, but a
        // reading taken here too avoids a fetch/ref write landing mid
        // episode on a path that reached this handler regardless.
        const disk = await hostDisk.check();
        if (disk.level === "low") {
          return { ok: true, value: undefined };
        }
        // A low episode ended since the last time this ran — sweep now
        // regardless of the hourly cadence, because that is exactly the
        // condition that leaves NUL-filled refs behind.
        const force = hostDiskLowSeen;
        const { isSweepDue, sweepSharedClones } = await import(
          "./shared_clone_ref_sweep.ts"
        );
        if (!force && !isSweepDue(lastSharedCloneSweepAtMs, Date.now())) {
          return { ok: true, value: undefined };
        }
        const sweepWorkDir = config.workDir || env("HOME") || ".";
        const home = env("HOME");
        const logsDir = home ? `${home}/logs` : undefined;
        logger.info(
          `[SHARED_CLONE_REF_SWEEP] sweeping ${repos.length} shared clones (reason: ${
            force ? "after HOST_DISK_LOW" : "hourly"
          })`,
        );
        const outcomes = await sweepSharedClones(repos, sweepWorkDir, {
          log: bindLogger(logger),
          logError: (message: string) => logger.error(message),
          logsDir,
        });
        lastSharedCloneSweepAtMs = Date.now();
        hostDiskLowSeen = false;
        const repaired = outcomes.reduce(
          (sum, o) => sum + o.repaired.length,
          0,
        );
        const skipped = outcomes.filter((o) => o.skipped !== null).length;
        const escalated = outcomes.filter((o) => o.escalated).length;
        logger.info(
          `[SHARED_CLONE_REF_SWEEP] done: ${outcomes.length} repos, ` +
            `${repaired} refs repaired, ${skipped} skipped, ${escalated} escalated`,
        );
        return { ok: true, value: undefined };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err : new Error(String(err)),
        };
      }
    },

    // -- Priority 1.7: Milestone completions --
    async checkMilestoneCompletions() {
      try {
        await checkAndHandleMilestoneCompletionsFn(
          pollRepos,
          logger,
          config.serviceAccounts ?? [],
          config.repoConfig,
          maintenanceAuthors,
          refusedLabelNames(config),
          issueCache,
          (repo) => trustedAuthorsFor(config, repo),
        );
        return { ok: true, value: undefined };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err : new Error(String(err)),
        };
      }
    },

    // -- Priority 1.71: Milestone-close housekeeping (Issue #2338) --
    // Once per scan per monitored repository, and independent of
    // `enable_session_resume`: with resume off there is simply no stream
    // session record to drop, and the worktree and branch sweep is unchanged.
    async sweepClosedMilestones() {
      for (const repo of pollRepos) {
        try {
          const outcome = await libSweepClosedMilestones(
            { repo, workDir },
            { gh: runGhCommand, log: bindLogger(logger) },
          );
          for (const problem of [...outcome.errors, ...outcome.failures]) {
            logger.warn(
              `[milestone-close] ${repo}: ${problem} (retrying next scan)`,
            );
          }
        } catch (err) {
          // Housekeeping never fails a run — but it is never silent either.
          // A warning, not an error: the loop continues to the next repo and
          // the next scan retries this one.
          logger.warn(
            `[milestone-close] ${repo} threw (continuing): ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
      return { ok: true, value: undefined };
    },

    // -- Priority 1.75: Refinement --
    async findAndProcessRefinement() {
      const result = await findAndProcessByLabel(
        config.refineIssueLabel,
        processIssueRefinement,
      );
      return { ok: true, value: result };
    },

    // -- Priority 1.78: Grill-me clarification (Issue #1619) --
    async findAndProcessGrillMe() {
      const result = await findAndProcessByLabel(
        config.grillMeLabel,
        processGrillMe,
      );
      return { ok: true, value: result };
    },

    // -- Priority 1.79: Quorum plan-off (Issue #4112) --
    // Ahead of planning: Quorum decides what the plan is, planning splits it.
    async findAndProcessQuorum() {
      const result = await findAndProcessByLabel(
        config.quorumLabel,
        processQuorum,
      );
      return { ok: true, value: result };
    },

    // -- Priority 1.80: Planning --
    async findAndProcessPlanning(opts) {
      // Issue #58: the dispatcher's watchdog deadline rides into the planning
      // context so the post-publication Failure-Detection self-repair defers
      // offenders it cannot finish rather than being killed mid-repair.
      const result = await findAndProcessByLabel(
        config.planningLabel,
        processIssuePlanning,
        opts?.deadlineEpochMs,
        false,
        true,
      );
      return { ok: true, value: result };
    },

    // -- Priority 1.81: Failure-Detection repair resume (Issue #60) --
    // Finishes what a partially-repaired planning run left outstanding: it
    // re-gates each labelled parent's native sub-issues and repairs only what
    // still offends, so a sub-issue fixed by hand costs no Claude call at all.
    async resumeFailureDetectionRepairs(opts) {
      try {
        const result = await runFailureDetectionResumePass({
          repos: pollRepos,
          ghClient: createGitHubClient(logger),
          ghCommandFn: runGhCommand,
          runClaude: buildRepairResumeRunClaude(
            workerDeps.claude,
            config,
            logger,
          ),
          logger,
          needsHumanLabel: config.needsHumanLabel,
          githubUser,
          // Issue #2409: discovery reads the open-issue listing the scan has
          // already cached, not one `gh issue list --label` per repository per
          // cycle. The limit matches the scan's own, so a warm cache serves it.
          listOpenIssues: (repo: string) =>
            fetchAllIssues(repo, issueCache, RESUME_LISTING_LIMIT),
          listingLimit: RESUME_LISTING_LIMIT,
          // Issue #58: the dispatcher's watchdog deadline bounds the repair so
          // offenders it cannot finish are deferred, not killed mid-flight.
          ...(opts?.deadlineEpochMs !== undefined
            ? { deadlineMs: opts.deadlineEpochMs }
            : {}),
        });
        return {
          ok: true,
          value: { processed: result.outcomes.length > 0 },
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err : new Error(String(err)),
        };
      }
    },

    // -- Priority 1.85: Question answering --
    async findAndProcessQuestion() {
      const result = await findAndProcessByLabel(
        config.questionLabel,
        processIssueQuestion,
        undefined,
        false,
        true,
      );
      return { ok: true, value: result };
    },

    // -- Priority 1.86: Custom label prompts (Issue #848, part of #843) --
    // Wired only when the operator configured a mapping, so an unconfigured
    // fleet keeps a byte-identical priority ladder. Each configured label is
    // tried in configuration order and the first issue found is worked; a
    // mapped prompt file that has gone missing throws from the processor
    // rather than falling back to the built-in template.
    // Issue #849: only mappings that dispatch a *new* label belong here. One
    // that overrides a built-in label (`planning`, `grill-me`, …) replaces
    // that phase's template and is worked by that phase's own handler —
    // scanning for it here would run a planning issue through the
    // implementation phase.
    // Issue #1008: only `issue`-phase mappings belong here. A config carrying
    // only `pr` mappings must not add an issue-scanning row that can never
    // match.
    ...(customDispatchMappings(config, "issue").length > 0
      ? {
        async findAndProcessCustomLabelPrompts(
          opts?: { deadlineEpochMs: number },
        ) {
          const value = await dispatchCustomLabelPrompts(
            customDispatchMappings(config, "issue"),
            // Issue #937: the only PR-producing label route, so the only one
            // that opts into the `work-on` eligibility gates.
            (scanLabel, scanProcessFn, scanDeadlineEpochMs) =>
              findAndProcessByLabel(
                scanLabel,
                scanProcessFn,
                scanDeadlineEpochMs,
                true,
              ),
            {
              ...(opts?.deadlineEpochMs !== undefined
                ? { deadlineEpochMs: opts.deadlineEpochMs }
                : {}),
              onFault: (fault) => logger.error(fault.message),
            },
          );
          return { ok: true as const, value };
        },
      }
      : {}),

    // -- Priority 1.87: PR-phase custom label prompts (Issue #1011, #938) --
    // The PR half of the same family: an open PR carrying a configured `pr`
    // mapping's label gets a full checkout plus `gh`, and the operator's
    // private prompt decides what happens next. The run consumes the label,
    // so each application dispatches at most one run. Wired only when a `pr`
    // mapping is configured, so an operator who never opts in keeps a
    // byte-identical ladder and pays for no PR scan.
    ...(customDispatchMappings(config, "pr").length > 0
      ? {
        async findAndProcessCustomLabelPrPrompts(
          opts?: { deadlineEpochMs: number },
        ) {
          // The repo clone the checkout landed in, so the agent runs — and the
          // push is verified — in the PR's own working tree rather than the
          // worker directory. Set by `checkout`, read by the two seams after
          // it; scoped to this invocation, so no cycle sees another's.
          let prRunWorkDir: string | undefined;
          const value = await dispatchCustomLabelPrPromptsFn({
            logger,
            ghCommandFn: runGhCommand,
            findCandidates: () =>
              findCustomLabelPrCandidates({
                repos,
                mappings: config.customLabelPrompts,
                // The per-cycle collaborator-derived set (Issue #1066) —
                // empty until it resolves, so trust starts closed.
                allowedAuthors: config.allowedAuthors,
                // "Is this the fleet": service accounts, sibling PR authors
                // and this host, so the worker cannot self-dispatch by
                // labelling its own PR.
                fleetWorkerLogins: resolveFleetMaintenanceAuthorSet({
                  githubUser,
                  fleetPrAuthors: config.fleetPrAuthors,
                  serviceAccounts: config.serviceAccounts ?? [],
                }),
                ghCommandFn: runGhCommand,
                logger,
                timelineCache,
              }),
            checkout: async (candidate) => {
              // Issue #213: lease the repository, as PR feedback does — a
              // slot already working there owns the working tree.
              const lease = acquireMaintenanceRepoLease(
                candidate.repo,
                candidate.prNumber,
                { reserve: true },
              );
              if (lease === null) {
                return {
                  ok: false,
                  reason: "checkout_failed",
                  detail: "an issue slot holds the repository this cycle",
                };
              }
              try {
                const setup = await setupRepo(candidate.repo, workDir);
                if (!setup.success) {
                  return {
                    ok: false,
                    reason: "checkout_failed",
                    detail: setup.message,
                  };
                }
                prRunWorkDir = setup.message;
                return await preparePrBranch(candidate.headRefName, {
                  logger,
                  git: workerDeps.git,
                  cwd: prRunWorkDir,
                });
              } finally {
                lease.release();
              }
            },
            buildPrompt: (candidate) =>
              buildCustomPrPromptFn({
                repo: candidate.repo,
                prNumber: String(candidate.prNumber),
                mapping: candidate.mapping,
                prTitle: candidate.title,
                qualityInstructions: buildQualityInstructions(
                  config.repoConfig,
                  candidate.repo,
                  {
                    runBudgetSeconds: reactivePhaseTimeout(
                      config,
                      "pr-feedback",
                    ),
                    pushGuarantee: "agent-pre-push",
                  },
                ),
                customInstructions: getCustomInstructions(
                  config.repoConfig,
                  candidate.repo,
                ),
              }),
            runAgent: async (candidate, parts) => {
              // Issue #2720: the watchdog's abandonment line names it.
              noteAgentRunWorkItem(`${candidate.repo}#${candidate.prNumber}`);
              const run = await workerDeps.claude.runClaudeWithRetry(
                buildCustomPrAgentRequest({
                  repo: candidate.repo,
                  baseBranch: candidate.baseRefName,
                  parts,
                  timeoutSeconds: reactivePhaseTimeout(config, "pr-feedback"),
                  noOutputTimeout: config.claudeNoOutputTimeout,
                  cwd: prRunWorkDir ?? workDir,
                  logger,
                }),
                { maxRetries: config.maxRateLimitRetries },
              );
              if (!run.ok) throw run.error;
              if (run.value.finishDeadline) {
                logger.info(
                  `Custom PR prompt for ${candidate.repo}#${candidate.prNumber} released on schedule: the finish deadline was reached`,
                );
                return "finish-deadline";
              }
              if (run.value.timedOut) {
                throw new Error(
                  run.value.timeoutReason === "no-output"
                    ? `the agent produced no output for ${config.claudeNoOutputTimeout} seconds`
                    : "the agent timed out",
                );
              }
              return "completed";
            },
            verifyPush: (candidate) =>
              verifyPushLanded(candidate.headRefName, {
                cwd: prRunWorkDir ?? workDir,
              }),
            ...(opts?.deadlineEpochMs !== undefined
              ? { deadlineEpochMs: opts.deadlineEpochMs }
              : {}),
          });
          return { ok: true as const, value };
        },
      }
      : {}),

    // -- Priority 1.9: Stale workflow detection (Issue #1240) --
    async scanStaleWorkflowIssues(opts) {
      try {
        await scanStaleWorkflowIssuesFn(
          pollRepos,
          config,
          logger,
          opts.shouldShutdown,
          issueCache,
        );
        return { ok: true, value: undefined };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err : new Error(String(err)),
        };
      }
    },

    // -- Priority 2: Issue scanning --
    ...(pollRepos.some((repo) => config.repoConfig?.[repo]?.completionAdmission)
      ? {
        processCompletionWork: async () => ({
          ok: true as const,
          value: { processed: await completionScheduler.process() },
        }),
      }
      : {}),
    processedIssues,

    // Issue #219: a slot that lost the acquire race drops the winner's
    // cached issue list, so its next scan re-reads that repo instead of
    // being served the same ranking from the 600 s cache.
    async invalidateRepoIssueCache(repo: string) {
      await issueCache.invalidateRepo(repo);
    },

    async findNextIssue(options?: {
      excludeRepos?: ReadonlySet<string>;
      inFlightClaims?: readonly InFlightClaim[];
      excludeIssues?: ReadonlySet<string>;
      onScanSummary?: (summary: DiagnosticSummary) => void;
    }) {
      // Load the run-local holds once before scanning (synchronous check
      // per issue). Issue #655: the same set the census models.
      const runLocalHold = await loadRunLocalHolds();
      // Issue #2689: issues this install was refused for want of the scope.
      const workflowScopeRefused = await loadWorkflowScopeRefusals();
      // Issue #1780: a milestone branch its conflict ledger is pacing cannot
      // take the default branch down yet, and a child run refuses to cut a
      // branch off a base that is behind — so claiming one of the milestone's
      // issues would claim it, defer it and comment on it again every cycle.
      // The ledger is read once per scan: one local file, no API call.
      const { loadSyncStreaks, milestoneSyncStreakPath } = await import(
        "./milestone_sync_streak.ts"
      );
      const { milestonePacedUntil, MILESTONE_BEHIND } = await import(
        "./milestone_presync.ts"
      );
      // The same directory the two writers use — the setup phase
      // (`config.workDir`) and the periodic sweep (`config.workDir` with the
      // factory's own as its fallback). A reader that resolved it differently
      // would read a file nobody writes and silently pass every paced
      // milestone through.
      const pacingLedger = await loadSyncStreaks(
        milestoneSyncStreakPath(config.workDir || workDir),
      );
      // One line per paced milestone per scan, not one per issue in it.
      const pacingLogged = new Set<string>();
      // Issue #1885: read once per scan cycle, before the tiers are ranked.
      // Engaged means the weekly Claude quota is projected to run out before
      // its window resets, so this scan claims no `low-priority` or
      // `idle-task` issue and the quota left goes to `top-priority` and
      // `work-on` work. An unknown reading never refuses work.
      // Issue #2637: a pace *projection* never moves work to the fallback
      // provider — Claude is drained first, and only the health gate's
      // all-credentials-exhausted path switches provider. So an engaged
      // guard drops the backlog tiers here and switches nothing.
      const weekPaceEngaged = await weekPaceGate.isEngaged();
      // Issue #3628: one free GraphQL quota probe per scan — the reading
      // parks expensive repositories and defers idle-task collection while
      // the fleet's shared quota is low. A failed probe defers nothing
      // (fail-open) and says so once, so the gate never newly blocks work
      // when GitHub's numbers are unreadable.
      const quotaProbe = await quotaProbeFn();
      const quotaReading = quotaProbe.ok
        ? {
          limit: quotaProbe.value.limit,
          remaining: quotaProbe.value.remaining,
        }
        : null;
      if (!quotaProbe.ok) {
        logger.warn(
          `GraphQL quota probe failed — polling gate reads as off this ` +
            `cycle: ${quotaProbe.error.message}`,
        );
      }
      // Issue #1950: repositories whose runs keep dying at setup are not
      // claimed again until the window lapses or their diagnostic issue is
      // closed. The probe runs first so a repaired repository is released
      // promptly, and it only touches repositories that are actually backed
      // off and carry a diagnostic — bounded by how many are broken.
      await refreshRepoFastFailureBackOffs({
        ...fastFailureOptions,
        isIssueClosed: isDiagnosticIssueClosed,
        log: bindLogger(logger),
      });
      // Issue #2955: `backedOffRepos` returns this host's sidecar plus
      // any open, fleet-authored diagnostic for the repository, so a
      // repository another host already backed off is excluded here too.
      const fastFailureBackOff = await backedOffRepos(fastFailureOptions);
      // Issue #4540: a cargo repository the host cannot build yet — above
      // the floor, short of the cargo headroom — is not claimed, so the slot
      // goes to work that can run instead of a claim the in-flight park
      // releases at once. Said once when it starts and once when it ends.
      const cargoDeferred = await cargoDeferredNow();
      lastScanCargoDeferred = new Set(cargoDeferred.keys());
      for (const [repo, reason] of cargoDeferred) {
        if (cargoClaimDeferralLogged.has(repo)) continue;
        cargoClaimDeferralLogged.add(repo);
        logger.info(
          `Not claiming ${repo} issues while the host is short of the cargo ` +
            `build headroom; other repositories are claimed first ` +
            `(Issue #4540): ${reason}`,
        );
      }
      for (const repo of [...cargoClaimDeferralLogged]) {
        if (cargoDeferred.has(repo)) continue;
        cargoClaimDeferralLogged.delete(repo);
        logger.info(
          `${repo} is claimable again: the host has the cargo build ` +
            `headroom (Issue #4540)`,
        );
      }
      const scanExcluded = [...fastFailureBackOff, ...cargoDeferred.keys()];
      const excludedRepos = scanExcluded.length > 0
        ? new Set([...(options?.excludeRepos ?? []), ...scanExcluded])
        : options?.excludeRepos;
      const result = await findOldestIssue(config, {
        completionAdmissionGate: completionScheduler.gate,
        githubUser,
        weekPaceEngaged,
        quotaReading,
        ghCommandFn: runGhCommand,
        cache: issueCache,
        timelineCache,
        timelineBatchRegistry,
        // Issue #181: the persisted cooldown OR this run's own memory. The
        // cached issue list has a 600 s TTL, so without the second term an
        // issue this run just finished — or closed — is re-offered seconds
        // later by the very same stale list.
        // Issue #245: an issue this cycle deferred for the adaptive claim
        // floor is skipped by the same per-issue filter, so the scan ranks
        // the next candidate instead of re-offering the one that cannot fit
        // the runway left. The worker log states the real reason; the
        // finder's own counts tally it with the cooldown skips.
        isIssueInCooldown: (repo, num) =>
          runLocalHold(repo, num) ||
          options?.excludeIssues?.has(issueClaimKey(repo, num)) === true,
        isWorkflowScopeRefused: workflowScopeRefused,
        // Issue #1780: beside the scan's `milestone-occupied` gate — that one
        // refuses a stream a sibling holds, this one refuses a stream whose
        // branch is behind the default branch and paced by the ledger.
        milestonePacedUntil: (repo, milestone) => {
          const paced = milestonePacedUntil(pacingLedger, repo, milestone);
          if (paced === undefined) return undefined;
          const key = `${repo}|${milestone}`;
          if (!pacingLogged.has(key)) {
            pacingLogged.add(key);
            logger.info(
              `skipped: ${MILESTONE_BEHIND} (${paced}) — ` +
                `${repo} milestone '${milestone}'`,
            );
          }
          return paced;
        },
        // Repositories the maintenance lane has leased wholesale (Issues
        // #4176, #213, narrowed by #1091), unioned with the ones backed off
        // for fast failures (Issue #1950): skipped before any eligibility
        // check, because that pass may touch any branch of the clone.
        ...(excludedRepos ? { excludeRepos: excludedRepos } : {}),
        // Issue #1091: the streams sibling slots hold, carried as the claims
        // that occupy them, so `isMilestoneOccupied` refuses those streams
        // and the rest of the repository stays claimable.
        ...(options?.inFlightClaims
          ? { inFlightClaims: options.inFlightClaims }
          : {}),
        closedPrCooldownSeconds: config.closedPrCooldownSeconds,
        // Issue #4024: the set the PR-maintenance scans actually use, so
        // any divergence from the blocking guard warns this iteration.
        maintenanceAuthors,
      });

      // Issue #460: keep the scan's own per-issue skip reasons so the
      // idle-inversion escalation can name the gate that refused each issue
      // the census called claimable. Diagnostics only — overwritten by each
      // scan, read once at the filing decision point.
      lastScanBlockedDetails = result.blockedDetails ?? [];

      // Issue #3628: one line per condition per cycle, never per repository.
      // The finder reports what it parked; the summary is logged here, where
      // the injected logger makes "one line, once" testable and the idle
      // instruments below read the same verdict the scan acted on.
      const gateThresholds = {
        parkFloor: config.quotaPollParkFloor,
        parkNice: config.quotaPollParkNice,
        idleFloor: config.quotaPollIdleFloor,
      };
      lastScanParkedRepos = new Set(result.parkedRepos ?? []);
      lastScanIdleDeferred = quotaReading !== null &&
        pollingGateVerdict(0, quotaReading, gateThresholds).deferIdle;
      // Issue #4063: the gate parking or deferring is the expected path —
      // quota exhaustion is normal and parks quietly, so INFO, not WARNING.
      if (lastScanParkedRepos.size > 0 && quotaReading !== null) {
        logger.info(
          formatPollingGateParkLine(
            quotaReading,
            lastScanParkedRepos.size,
            gateThresholds,
          ),
        );
      }
      if (lastScanIdleDeferred && quotaReading !== null) {
        logger.info(formatPollingGateIdleLine(quotaReading, gateThresholds));
      }

      // Issue #219: hand the scan's counts to the caller before returning,
      // so a slot that gets nothing back logs why rather than retiring in
      // silence.
      if (result.diagnosticSummary) {
        options?.onScanSummary?.(result.diagnosticSummary);
      }

      if (!result.found || !result.output) {
        return { ok: true, value: null };
      }

      const parts = result.output.split("|");
      const repo = parts[0] ?? "";
      const issueNumber = parseInt(parts[1] ?? "0", 10);
      const milestoneTitle = parts[3] ?? "";
      const issueTitle = parts.slice(4).join("|");

      if (!repo || !issueNumber) {
        return { ok: true, value: null };
      }

      return {
        ok: true,
        value: {
          repo,
          issueNumber,
          issueTitle,
          milestoneTitle,
          ...(result.bundleCompanions && result.bundleCompanions.length > 0
            ? { bundleCompanions: result.bundleCompanions }
            : {}),
        },
      };
    },

    // Issue #3760: claim-boundary safety net. A heartbeat interval still
    // active here was leaked by a previous claim's processor (every
    // start/stop pair should have closed it in a `finally`). Left running,
    // its marker refreshes are refused once the next claim reseeds the
    // write-repo allowlist — `WRITE_REPO_BLOCKED` … `heartbeat_failure
    // (consecutive: N)` — and sibling hosts' stuck-detection can steal the
    // issue. Stop and log each leak so the offending processor is
    // identifiable from the worker log.
    // One registry of held repositories for the whole process (Issue
    // #4176): the pool, the slot-aware heartbeat sweep and the status line
    // all read the same holds.
    inFlightRepos,
    slotCeiling,
    // Issue #6162: no claim on a guest that is short of memory.
    checkGuestMemory: () => readGuestMemoryClaimStatus(probeHostMemory),
    describeGuestMemoryHolders: () =>
      describeLargestProcesses(() => readAgentProcessTable()),
    checkHostDisk: async () => {
      const result = await hostDisk.check();
      // Issue #2889: record a low reading so the shared-clone ref sweep
      // forces a run straight after the episode ends.
      if (result.level === "low") {
        hostDiskLowSeen = true;
      }
      return result;
    },
    // Issue #242: before the disk gate stops this cycle claiming, drop the
    // work root's disposable tier — the sibling/data clones a gate pulled
    // in — largest first, then re-read the disk so a host that healed
    // claims normally.
    reclaimDiskSpace: async () => {
      if (config.repos.length === 0) {
        // Without a monitored list every clone would read as disposable —
        // fail loud rather than reclaim the wrong tier.
        return {
          bytesReclaimed: 0,
          detail:
            "no monitored repositories — refusing to tier the work root (Issue #242)",
          healed: false,
        };
      }
      // Issue #1725: regenerable build output first — every `target/` in an
      // idle clone or lane worktree (a live heartbeat for the repository
      // protects both). Only what is still short after that comes out of
      // the disposable tier, whose clones cost a re-download.
      // Issue #2080: on a runtime that returns nothing the guest frees,
      // deleting build artefacts here only makes the next maintenance pass
      // rebuild them into fresh image blocks — that loop IS the ratchet.
      const guestVerdict = judgeGuestReclaim(
        hostDisk.workVolumeTrimRefused,
        hostDisk.workVolumeRatchet,
      );
      if (guestVerdict.futile) {
        logger.warn(
          `[HOST_DISK_LOW] guest reclaim skipped: ${guestVerdict.reason}`,
        );
        return {
          bytesReclaimed: 0,
          detail: `guest reclaim skipped — ${guestVerdict.reason}`,
          healed: false,
        };
      }
      const artefacts = await pruneWorkVolume({
        workDir,
        artefactsOnly: true,
        artefactMaxTotalBytes: 0,
      });
      for (const error of artefacts.errors) {
        logger.warn(`[HOST_DISK_LOW] build-artefact reclaim: ${error}`);
      }
      const stillNeeded = Math.max(
        0,
        hostDisk.shortfallBytes - artefacts.artefacts.bytesReclaimed,
      );
      const result = await reclaimWorkVolumeTiers({
        workDir,
        monitoredRepos: config.repos,
        mode: "disk-low",
        bytesNeeded: stillNeeded,
        log: bindLogger(logger),
      });
      const after = await hostDisk.check({ force: true });
      // Issue #384: on a containerised host the sweep above deleted files
      // INSIDE the volume image, and the floor it is measured against is on
      // the host — the image keeps every block it was ever allocated. Say
      // that plainly instead of logging a reclaim that reads as a failure;
      // on a native host `df` is the host, so the bytes are genuinely free
      // and there is nothing to explain away.
      const hostReturn = after.source === "launch-baseline"
        ? ` — ${
          describeGuestReclaimToHost(
            result.bytesReclaimed,
            hostDisk.workVolumeRatchet,
          )
        }`
        : "";
      return {
        bytesReclaimed: result.bytesReclaimed +
          artefacts.artefacts.bytesReclaimed,
        detail: `${summariseWorkVolumePrune(artefacts)}; ${
          summariseWorkVolumeTiers(result)
        }${hostReturn} — host disk now ${after.level}: ${after.detail}`,
        healed: after.level !== "low",
      };
    },
    // Issue #244: what the volume is holding right now, one depth-1 `du`
    // walk per top-level directory under a single 120 s budget. Logged at
    // cycle start next to `Concurrency:` so growth is visible in the worker
    // log before the disk gate trips, and again at end of run (Issue #345)
    // where the volume is at its fullest. Issue #5105: on a trim-refused
    // runtime the line also carries the ephemeral cargo root (the container's
    // own layer, outside the volume), and the host-disk monitor is told its size.
    reportWorkVolumeUsage: (options) =>
      reportWorkVolumeWithEphemeralRoot(options, {
        report: (o) => workVolume.report(o),
        trimRefused,
        measure: () => measureEphemeralCargoRoot(),
        record: (bytes) => hostDisk.recordEphemeralCargoRootBytes(bytes),
      }),
    // Issue #345: both disk signals blind is a health condition — the state
    // GRQ-23 was in for days before it crashed out of disk.
    checkDiskTelemetry: () => diskTelemetry(),
    checkWorkVolumeFault: () => {
      const fault = workVolumeFault();
      return fault === null
        ? { faulted: false, detail: "" }
        : { faulted: true, detail: `${fault.detail} (${fault.command})` };
    },
    // Issue #4369: no agent runs detached or is relaunched after run end.
    terminateActiveAgentRuns: async (
      reason: string,
      options?: { keepTerminating?: boolean; owner?: string },
    ) => {
      await terminateActiveAgentRuns(reason, logger, options);
    },
    // Issue #2720: the handler watchdog re-arms while its agent works.
    agentRunActivity,

    // Minimum claim runway (Issues #4304/#425, VibeCoder#170): default 5
    // minutes — only a claim that cannot even finish setup is refused. Since
    // Issue #420 a claim keeps its full execute budget however late in the
    // cycle it is taken, so the floor is measured against the supervisor hard
    // cap below, not the cycle deadline. 0 disables the floor.
    //
    // Resolved by `loadConfig` (Issue #289) from `.config.json`
    // `min_claim_runway_seconds`, falling back to MIN_CLAIM_RUNWAY_SECONDS.
    // Reading the environment here was inert on a containerised host:
    // `container_launch.ts` forwards only the variables it sets itself,
    // so an operator's override never crossed the boundary and the floor
    // stayed at its default while the docs said otherwise.
    minClaimRunwaySeconds: config.minClaimRunwaySeconds,

    // The supervisor cap both runway floors measure against (Issues
    // #421/#425), published by loop.sh as VIBE_RUN_MAX_SECONDS and anchored
    // by VIBE_RUN_STARTED_EPOCH. Absent env — a CLI run, a host that disabled
    // the cap — leaves both floors inert, which the scan loop logs once.
    claimHardCap: resolveClaimHardCap(config.claudeKillAfter),

    // Adaptive claim floor (Issues #245/#425): the configured execute budget
    // sizes the runway an issue with evidence of a long job must have to the
    // hard cap before it is claimed.
    executeBudgetSeconds: config.claudeTimeout,

    // The evidence that floor reads: one `gh issue view` per candidate,
    // trusting only fleet-authored comments (Issue #245).
    gatherIssueClaimEvidence: (issue: DiscoveredIssue) =>
      fetchIssueClaimEvidence({
        repo: issue.repo,
        issueNumber: issue.issueNumber,
        ghCommandFn: runGhCommand,
        fleetAuthors,
        longJobLabels: config.claimLongJobLabels,
      }),

    // Issue #375: the floor's deferral gets a memory, so a host whose cycle
    // can never satisfy it stops stranding the issue for ever. Counted per
    // *cycle* — `resolveRunId()` is stable for the whole run — because a slot
    // re-scans repeatedly within it.
    recordAdaptiveFloorDeferral: (key: string) =>
      recordAdaptiveFloorDeferral({
        statePath: adaptiveFloorStatePath(workDir),
        key,
        cycleId: resolveRunId(),
        log: (message: string) => logger.warn(message),
      }),
    clearAdaptiveFloorDeferral: (key: string) =>
      clearAdaptiveFloorDeferral(
        adaptiveFloorStatePath(workDir),
        key,
        (message: string) => logger.warn(message),
      ),

    // Slot-aware sweep (Issue #4178): only heartbeats no live hold owns are
    // stopped, so a sibling slot's — or the maintenance lane's (Issue #391) —
    // healthy heartbeat is never mistaken for a leak. The pool calls this;
    // the serial loop keeps the variant below.
    async sweepLeakedHeartbeatsExcept(live) {
      const leaked = await stopHeartbeatsExcept(live);
      for (const handle of leaked) {
        logger.warn(
          `Swept leaked heartbeat before next claim: ${handle.kind} ` +
            `${handle.repo}#${handle.issueNumber} — its owning processor ` +
            `failed to stop it (Issue #3760); live holds: ${live.length}`,
        );
      }
    },
    async sweepLeakedHeartbeats() {
      const leaked = await stopAllHeartbeats();
      for (const handle of leaked) {
        logger.warn(
          `Swept leaked heartbeat before next claim: ${handle.repo}#${handle.issueNumber} — ` +
            `its owning processor failed to stop it (Issue #3760)`,
        );
      }
    },

    async processIssue(
      issue: DiscoveredIssue,
      cycleDeadlineEpochMs?: number,
      laneId?: string,
    ) {
      const vetOfferedCompanions = async (
        lead: DiscoveredIssue,
      ): Promise<BundleCompanion[]> => {
        const offered = lead.bundleCompanions ?? [];
        if (offered.length === 0 || resolveBundleMaxSize(config) < 2) {
          return [];
        }
        const reads = new Map<number, IssueData>();
        const { kept, dropped } = await vetBundleCompanions({
          numbers: offered.slice(0, resolveBundleMaxSize(config) - 1),
          longJobLabels: config.claimLongJobLabels ?? [],
          read: async (n) => {
            const data = await fetchIssueData(
              lead.repo,
              n,
              workerDeps.github.runGhCommand,
            );
            reads.set(n, data);
            return companionReadFromIssue(data, {
              fleetAuthors,
              workflowScope: workflowScopeState(),
              allowedAuthors: config.allowedAuthors ?? [],
              authorisedCommenters: config.authorisedCommenters ?? [],
            });
          },
          isRouted: (title, body) =>
            isAddRepoTitle(title) || isSeedIdleTasksTitle(title) ||
            findIdleTaskTemplate({
                repo: lead.repo,
                issueTitle: title,
                issueBody: body,
              }) !==
              null,
          contentApproved: async (n, read) => {
            const data = reads.get(n);
            const check = await verifyPickupContentIntegrity({
              repo: lead.repo,
              issueNumber: n,
              issueTitle: read.title,
              issueBody: read.body,
              issueLabels: read.labels,
              issueAuthor: data?.author,
              issueUpdatedAt: data?.updatedAt ?? null,
              config,
              githubUser,
            }, { ghFn: workerDeps.github.runGhCommand, timelineCache });
            return !check.blocked;
          },
          // Issue #5690: every claim revalidates intent. A companion's
          // record is not in the bundle prompt, so vetting keeps only a
          // companion whose record is clear (companionRevalidationDrop).
          revalidate: async (n, read) => {
            const r = await collectIntentRevalidation({
              repo: lead.repo,
              issueNumber: n,
              issueBody: read.body,
              // A companion with trusted comments was already dropped.
              trustedComments: [],
            }, workerDeps.github.runGhCommand);
            const line = intentRevalidationRecordLine(r);
            const where = { repo: lead.repo, issueNumber: n };
            if (r.status === "unverified") logger.warn(line, where);
            else logger.info(line, where);
            return r;
          },
        });
        for (const d of dropped) {
          logger.info(
            `[issue-bundle] ${lead.repo}#${lead.issueNumber}: companion #${d.number} dropped (${d.reason})`,
          );
        }
        if (kept.length > 0) {
          logger.info(
            `[issue-bundle] ${lead.repo}#${lead.issueNumber}: bundling ${
              kept.map((c) => `#${c.number}`).join(", ")
            }`,
          );
        }
        return kept;
      };

      const issueData: IssueData = await fetchIssueData(
        issue.repo,
        issue.issueNumber,
        workerDeps.github.runGhCommand,
      );

      // Issue #3878: verify — and then use — the title this fetch observed,
      // not the one captured during discovery. The scan-time title was never
      // re-read, so a title-only edit hashed as unchanged and the unapproved
      // text still reached the prompt.
      const issueTitle = issueData.title;

      // Issue #2100: the workflow this dispatch served, from the configured
      // implementation label. Carried to the post-run callbacks so a fleet
      // archive can tell an implementation run from an idle-task sweep
      // without reading a transcript.
      const mode = resolveCallbackRunMode(issueData.labels ?? [], {
        workOnLabel: config.workOnLabel,
      });

      // Issue #3647: re-verify the content-approval snapshot against the
      // bytes just fetched — the scan-time check (Issue #1341) verified a
      // different, earlier copy and discarded it, leaving a TOCTOU window
      // of tens of seconds to minutes of fleet-wide scanning. The pair
      // checked here is exactly the pair that reaches the model.
      const integrity = await verifyPickupContentIntegrity({
        repo: issue.repo,
        issueNumber: issue.issueNumber,
        issueTitle,
        issueBody: issueData.body ?? "",
        issueLabels: issueData.labels ?? [],
        issueAuthor: issueData.author,
        issueUpdatedAt: issueData.updatedAt ?? null,
        config,
        githubUser,
      }, { ghFn: workerDeps.github.runGhCommand, timelineCache });
      if (integrity.blocked) {
        logger.warn(
          `Skipped ${issue.repo}#${issue.issueNumber}: ${integrity.reason}`,
        );
        return { ok: true, value: { success: false, skipped: true } };
      }

      // Issue #2689: the fleet parked this issue after repeated
      // workflow-scope refusals. A host whose token is not known to have the
      // scope leaves it, before claiming and before any agent run, and
      // remembers it; a host whose token has the scope carries on.
      if (
        isParkedForMissingWorkflowScope(
          issueData.comments ?? [],
          fleetAuthors,
          workflowScopeState(),
        )
      ) {
        logger.info(
          `Skipped ${issue.repo}#${issue.issueNumber}: parked for a host ` +
            `whose token has the workflow scope (Issue #2689)`,
        );
        await recordThisHostsWorkflowScopeRefusal(
          issue.repo,
          issue.issueNumber,
        );
        return { ok: true, value: { success: false, skipped: true } };
      }

      // Issue #2118: route idle-task wrappers through the template
      // runner before the standard issue pipeline. Without this branch
      // the orchestrator's `idle_task_guard` (in `issue_worker.ts`)
      // refuses every wrapper claimed by the main loop — the routing
      // previously only lived in the `work-on-issue` CLI command path,
      // which the main loop bypasses.
      const idleTemplate = findIdleTaskTemplate({
        repo: issue.repo,
        issueTitle,
        issueBody: issueData.body ?? "",
      });
      const ownerRequested =
        OPT_IN_IDLE_TASK_TEMPLATES.has(idleTemplate?.name ?? "") &&
        await verifyOwnerRequestedIdleTask({
          repo: issue.repo,
          issueNumber: issue.issueNumber,
          labels: issueData.labels ?? [],
          workOnLabel: config.workOnLabel,
          trustedAuthors: trustedAuthorsFor(config, issue.repo),
          gh: workerDeps.github.runGhCommand,
          fleetIdentityLogins: idleRouteOptInInput({
            githubUser,
            issueAuthor: issueData.author,
            config,
          }).fleetIdentityLogins,
        });
      const idleRoute = await routeIdleTaskInProcessIssue(
        {
          repo: issue.repo,
          issueNumber: issue.issueNumber,
          issueTitle,
          issueLabels: issueData.labels ?? [],
          issueBody: issueData.body ?? "",
          ownerRequested,
          // Issue #5096: opt-in templates (test-audit) need an owner request.
          // Checked against fleet-only logins, so an owner in allowed_authors
          // counts as a request.
          configuredProvider: config.agentProvider?.trim(),
          ...idleRouteOptInInput({
            githubUser,
            issueAuthor: issueData.author,
            config,
          }),
          workDir: config.workDir,
          // Issue #1139: the wrapper is claimed on GitHub before the scan
          // runs, so a sibling host working from a stale issue list stands
          // down instead of repeating the audit.
          githubUser,
          fleetAuthors,
          pushCapableAuthors: maintenanceAuthors,
          // Issue #186: the scan is bounded by the cycle deadline, exactly as
          // the execute phase is (Issue #4254) — a wrapper claimed minutes
          // before the deadline must not hold its slot past it.
          ...(cycleDeadlineEpochMs !== undefined
            ? { cycleDeadlineEpochMs }
            : {}),
        },
        { logger },
      );
      if (idleRoute.routed) {
        // Issue #1139: a wrapper a sibling host holds is a skip that releases
        // nothing (`claimNotHeld`); a claim that failed for any other reason
        // is reported as the failure it is. Neither is an ordinary success.
        return {
          ok: true,
          value: {
            ...routeRunResult(
              idleRoute,
              "claimLost" in idleRoute
                ? config.agentProvider
                : idleRoute.provider,
            ),
            ...(mode ? { mode } : {}),
          },
        };
      }

      // Issue #2579: route a `work-on` issue titled `add-repo: owner/repo`
      // to the `process-add-repo` command instead of the standard coding/PR
      // flow (which would try to open a code PR — wrong for an add-repo
      // request). The route claims the request itself (Issue #1193); the
      // allowed-author gate on the claim path already applies, and the slug
      // is re-validated downstream by `process-add-repo` (defence in depth).
      const addRepoRoute = await routeAddRepoFn(
        {
          repo: issue.repo,
          issueNumber: issue.issueNumber,
          issueTitle,
          config,
          // Issue #1193: the request is claimed on GitHub before
          // `process-add-repo` runs, so a sibling host working from a stale
          // issue list stands down instead of adding the repo twice.
          githubUser,
          workDir: config.workDir,
          fleetAuthors,
          pushCapableAuthors: maintenanceAuthors,
        },
        { logger },
      );
      if (addRepoRoute.routed) {
        // Issue #1193: a request a sibling host holds is a skip that releases
        // nothing (`claimNotHeld`); a claim that failed for any other reason
        // is reported as the failure it is.
        return {
          ok: true,
          value: {
            ...routeRunResult(addRepoRoute, config.agentProvider),
            ...(mode ? { mode } : {}),
          },
        };
      }

      // Issue #3860: route an issue titled
      // `seed-idle-tasks: owner/repo` to `process-seed-idle-tasks` instead
      // of the standard coding/PR flow. The agent's baked `gh` allowlist
      // carries only this issue's own repo (#3643), so an agent-driven
      // sweep of another repo is refused with WRITE_REPO_BLOCKED. The
      // worker performs the seeding itself, after re-validating the target
      // against the operator-controlled `.config.json` `repos` list.
      const seedRoute = await routeSeedIdleTasksInProcessIssue(
        {
          repo: issue.repo,
          issueNumber: issue.issueNumber,
          issueTitle,
          config,
          // Issue #1193: claimed before the seeding runs, so two hosts
          // cannot file every wrapper issue in the target repo twice.
          githubUser,
          workDir: config.workDir,
          fleetAuthors,
          pushCapableAuthors: maintenanceAuthors,
        },
        { logger },
      );
      if (seedRoute.routed) {
        return {
          ok: true,
          value: {
            ...routeRunResult(seedRoute, config.agentProvider),
            ...(mode ? { mode } : {}),
          },
        };
      }

      // The issue's comments (Issue #1910). This is the fleet's own
      // implementation route, and it used to hand the agent an empty blob —
      // so a maintainer who replied on the issue was invisible unless the
      // description itself was edited. The comments are already in
      // `issueData`; selection and trust annotation are shared with the
      // `work-on-issue` command rather than repeated here.
      const commentContext = buildImplementationCommentContext(
        issueData.comments ?? [],
        {
          allowedAuthors: config.allowedAuthors ?? [],
          authorisedCommenters: config.authorisedCommenters ?? [],
          includeUntrustedComments: config.includeUntrustedComments ?? true,
          workerLogin: githubUser,
        },
      );
      for (const auditMsg of commentContext.securityAuditMessages) {
        logger.warn(auditMsg, {
          repo: issue.repo,
          issueNumber: issue.issueNumber,
        });
      }

      // Owner direction on the milestone parent (Issue #3205), shared with
      // the `work-on-issue` command: a design the owner replaced on the
      // parent after this sub-issue was written.
      const parentOwnerDirection = await fetchMilestoneParentDirection({
        repo: issue.repo,
        issueNumber: issue.issueNumber,
        milestoneTitle: issue.milestoneTitle || issueData.milestoneTitle,
        allowedAuthors: config.allowedAuthors ?? [],
        authorisedCommenters: config.authorisedCommenters ?? [],
        workerLogin: githubUser,
      });

      // Issue #5690: runs on every claim, including a resumed WIP branch, so
      // a resume revalidates against the current head.
      const intentRevalidation = await fetchIntentRevalidation({
        repo: issue.repo,
        issueNumber: issue.issueNumber,
        issueBody: issueData.body ?? "",
        trustedComments: trustedOwnerCommentBodies(issueData.comments ?? [], {
          allowedAuthors: config.allowedAuthors ?? [],
          authorisedCommenters: config.authorisedCommenters ?? [],
          workerLogin: githubUser,
        }),
        milestoneTitle: issue.milestoneTitle || issueData.milestoneTitle,
      }, { gh: workerDeps.github.runGhCommand, logger });

      // Issue #6281: re-read and vet the companions the scan offered. Each
      // must pass the same content-approval check this issue just passed.
      const bundleCompanions = await vetOfferedCompanions(issue);

      const ctx = {
        repo: issue.repo,
        issueNumber: issue.issueNumber,
        issueTitle,
        issueBody: issueData.body ?? "",
        issueLabels: issueData.labels ?? [],
        issueComments: commentContext.issueComments,
        ...(bundleCompanions.length > 0 ? { bundleCompanions } : {}),
        ...(commentContext.commentBoundaryId
          ? { commentBoundaryId: commentContext.commentBoundaryId }
          : {}),
        // Issue #1385: the main loop builds its own context, so the
        // untrusted-image observation is made here too — the gate in the
        // no-changes phase is only a control on the routes that observe.
        untrustedImages: observeUntrustedIssueImages(
          issueData.author ?? "",
          issueData.body ?? "",
          {
            allowedAuthors: config.allowedAuthors ?? [],
            authorisedCommenters: config.authorisedCommenters ?? [],
          },
        ),
        githubUser,
        deferTerminalRelease: true,
        milestoneTitle: issue.milestoneTitle || undefined,
        ...(parentOwnerDirection ? { parentOwnerDirection } : {}),
        ...(intentRevalidation ? { intentRevalidation } : {}),
        config,
        // Issue #4254: bound the execute timeout by the cycle deadline.
        cycleDeadlineEpochMs,
        // Issue #923: which lane is running this, so the setup phase can
        // give it its own worktree instead of the shared clone.
        ...(laneId === undefined ? {} : { laneId }),
      };

      let result = await (options.workOnIssue ?? workOnIssue)(ctx, workerDeps);
      // Issue #1487: if the worker escalated by adding `needs-human` during
      // this run (success or failure), strip the discovery labels so the
      // issue is not re-picked on the next scan. The label_security layer
      // treats the worker's own label adds as untrusted and removes them
      // from the in-memory label list — removing the discovery labels on
      // the server side keeps the issue out of `fetchIssuesByLabel` results
      // entirely.
      await stripDiscoveryLabelsOnEscalation(
        issue.repo,
        issue.issueNumber,
        config,
        workerDeps.github.runGhCommand,
      );

      // The state can change after completion returned but before bookkeeping.
      result = await reconcileAlreadyLandedFailure(result, ctx, workerDeps);
      // Issue #175: a phase can declare its own bounce (`expectedSkip`) — a
      // run that neither resolved the issue nor failed. It cools the issue
      // down without failure tracking and without counting as processed.
      const isExpectedSkip = isExpectedSkipResult(result);
      if (!result.success) {
        logIssueRunFailure(
          logger,
          `${issue.repo}#${issue.issueNumber}`,
          result,
          isExpectedSkip,
        );
      }

      // Terminal coding-run failure disposition (Issue #4304, broadened by
      // Issue #1949). Every failure that is not transient infrastructure
      // now enters the same `failed-once` → `failed` ladder the planning
      // and question processors use, AND feeds the escalating re-claim
      // cooldown — a fast failure is stronger evidence of a stuck issue
      // than a slow one, not weaker. Transient infrastructure (rate limit,
      // interruption, scheduled release, deadline-bound timeout) keeps the
      // flat base cooldown and consumes no attempt.
      // A phase that already stepped the ladder (today: the quality gate,
      // with the raw gate output) is not stepped again here — that would
      // take an unlabelled issue straight to `failed` in one run — but its
      // attempt is still counted by the cooldown.
      // A setup fault (Issue #2954) is released unlabelled and consumes no
      // attempt — the fault is the host's or the repository's, not the
      // issue's.
      const transcript = await readCodexTranscriptItems(
        issue.issueNumber,
        env,
        (message) => logger.info(message),
      );
      const plan = planCodingFailure({
        success: result.success,
        expectedSkip: isExpectedSkip,
        ...(result.skipCooldownKind
          ? { skipCooldownKind: result.skipCooldownKind }
          : {}),
        reason: result.reason,
        category: result.category,
        classification: result.classification,
        ...(transcript ? { transcript } : {}),
        ...(result.ladderApplied ? { ladderApplied: true } : {}),
        ...(result.phase ? { phase: result.phase } : {}),
      });
      const failureKind: CooldownFailureKind | undefined = plan.cooldownKind;
      if (plan.applyLadder) {
        const ladderOutcome = await applyCodingFailureLadder({
          repo: issue.repo,
          issueNumber: issue.issueNumber,
          githubUser,
          failureReason: result.reason,
          category: result.category,
          classification: result.classification,
          ...(transcript ? { transcript } : {}),
          ...(result.phase ? { failurePhase: result.phase } : {}),
          labels: {
            failedLabel: config.failedLabel,
            failedOnceLabel: config.failedOnceLabel,
            needsHumanLabel: config.needsHumanLabel,
            planningLabel: config.planningLabel,
            questionLabel: config.questionLabel,
          },
        }, { handleIssueFailure: workerDeps.github.handleIssueFailure });
        if (ladderOutcome.error) {
          // Never swallowed: the run already failed and its claim still has
          // to be released, so this is reported rather than thrown.
          logger.warn("Failure ladder could not be applied (non-fatal)", {
            repo: issue.repo,
            issueNumber: issue.issueNumber,
            error: ladderOutcome.error.message,
          });
        } else {
          logger.info("Coding-run failure disposition", {
            repo: issue.repo,
            issueNumber: issue.issueNumber,
            disposition: ladderOutcome.decision.disposition,
            failureClass: ladderOutcome.decision.failureClass,
            markedAsFailedOnce: ladderOutcome.ladder?.markedAsFailedOnce ??
              false,
          });
        }
      }

      // Keep this install's refusal memory immediately. The fleet-wide bound
      // reads the durable attempt tally after final claim release below.
      if (plan.decision?.failureClass === "token-scope") {
        await recordThisHostsWorkflowScopeRefusal(
          issue.repo,
          issue.issueNumber,
        );
      }

      return {
        ok: true,
        value: {
          success: result.success,
          skipped: isExpectedSkip,
          // Issue #2404: which claim-path check refused it, so the no-work
          // line names what really made an eligible issue unclaimable.
          ...(isExpectedSkip && claimRefusalReason(result.reason)
            ? { claimRefusal: claimRefusalReason(result.reason)! }
            : {}),
          // Issue #2100: which workflow this run served. Reported for a skip
          // too — it costs nothing and the callbacks ignore skips anyway.
          ...(mode ? { mode } : {}),
          // Issue #1193: the setup phase was refused the claim, so this run
          // holds nothing to release — releasing would strip the winner's
          // assignee and clear its heartbeat marker under the shared login.
          ...(result.claimNotHeld ? { claimNotHeld: true } : {}),
          ...(failureKind ? { failureKind } : {}),
          // Issue #855: the phase a real failure died at, so the fleet
          // success rate can say *where* the 13 failures happened.
          ...(!result.success && !isExpectedSkip && result.phase
            ? { failurePhase: result.phase }
            : {}),
          // The run outcome travels to the claim release (Issue #4325);
          // a skip is not an outcome of a run that never ran.
          ...(result.outcome && (!isExpectedSkip ||
              (result.outcome.kind === "claim_stale" &&
                result.outcome.reason === "work_already_merged"))
            ? { outcome: result.outcome }
            : {}),
          // Token and cost telemetry for the post-run callbacks (Issue
          // #806); a skip never ran an agent, so it reports none.
          ...(result.telemetry && !isExpectedSkip
            ? { telemetry: result.telemetry }
            : {}),
          ...(result.telemetryAbsentReason && !isExpectedSkip
            ? { telemetryAbsentReason: result.telemetryAbsentReason }
            : {}),
          // What the run's Graft collection did (Issue #2104), for the
          // callback context. A skip never reached the collection.
          ...(result.graftContext && !isExpectedSkip
            ? { graftContext: result.graftContext }
            : {}),
          ...(result.phase && !isExpectedSkip ? { phase: result.phase } : {}),
          // The CodeGraph figures for the post-run callbacks (Issue #2162);
          // a skip never ran the index step, so it reports none.
          ...(result.codegraph && !isExpectedSkip
            ? { codegraph: result.codegraph }
            : {}),
          // The RTK outcome for the same callbacks (Issue #2386); a skip
          // never reached the preparation, so it reports none.
          ...(result.rtk && !isExpectedSkip ? { rtk: result.rtk } : {}),
          // What TokenEconomizer did and cost (Issue #4958); a skip never
          // reached the agent, so it reports none.
          ...(result.tokenEconomizer && !isExpectedSkip
            ? { tokenEconomizer: result.tokenEconomizer }
            : {}),
          // The provider that served the run (Issue #5163); a skip spawned no
          // agent and the issue worker already reports the configured one.
          ...(result.provider ? { provider: result.provider } : {}),
        },
      };
    },

    // -- Failure tracking --
    async trackFailure(key: string) {
      await failureTrackerTrack(failureConfig, key);
    },
    async resetFailures() {
      await failureTrackerReset(failureConfig);
    },
    async shouldExitOnFailures() {
      return await failureTrackerShouldExit(failureConfig);
    },
    async recordIssueCooldown(
      repo: string,
      issueNumber: number,
      failureKind?: CooldownFailureKind,
    ) {
      // Issue #4158: the cooldown is the whole response to a repeated
      // failure. It escalates 2 h → 6 h → 24 h, so a failing issue is
      // retried at most daily, and never handed to a human: an assigned
      // issue is completed, never parked.
      await cooldownRecordFn(
        cooldownConfig,
        repo,
        issueNumber,
        failureKind,
      );
    },

    // -- Circuit breaker --
    async circuitBreakerReset() {
      await circuitBreakerResetFn(circuitBreakerConfig);
    },
    async circuitBreakerRecordZeroProgress() {
      await recordZeroProgress(circuitBreakerConfig);
    },
    async circuitBreakerGetSleepInterval() {
      return await circuitBreakerGetSleep(circuitBreakerConfig);
    },
    providerAvailability: latestAutomaticProviderAvailability,

    async isRateLimitActive() {
      // Issue #1696: a Claude usage signal must not drain a host that
      // still has a healthy Codex (or other) provider.
      return await isHostRateLimitPauseActive(
        workDir,
        config.enabledAgentProviders,
        undefined,
        // Issue #5952: the operator's configured metered fallback is the
        // last resort when every subscription is exhausted or unavailable.
        (config.agentProviderFallback ?? []).length > 0
          ? { meteredFallbackIds: config.agentProviderFallback }
          : undefined,
      );
    },

    async getRateLimitRemainingSeconds() {
      const signalResult = await rateLimitSignalIsActive(workDir);
      if (signalResult.ok && signalResult.value.active) {
        return signalResult.value.remainingSeconds;
      }
      return 0;
    },

    // Issue #855: which limit the signal is reporting, so the pause is
    // booked as GitHub rate-limited or model token-blocked, not both.
    async getRateLimitBlockKind() {
      return await readRateLimitBlockKind(workDir);
    },

    // Issue #855: persist the fleet totals beside the other worker state.
    // Fails loud in the log — a telemetry write that quietly does nothing
    // is exactly the silent failure this telemetry exists to surface.
    async writeFleetTelemetrySummary() {
      const written = await writeFleetTelemetryFile(workDir, {
        warn: (message) => logger.warn(message),
      });
      if (!written.ok) {
        logger.warn(
          `Could not write the fleet telemetry sidecar: ${written.error.message}`,
        );
      }
    },

    async getRateLimitReset() {
      // The GraphQL probe is free and answers while rate-limited, so it is
      // safe to invoke from inside a rate-limit handler (Issue #1780). Its
      // headers are the bucket's own accounting; `gh api rate_limit` has
      // reported the GraphQL bucket as untouched while the headers said it
      // was a third spent, so it is only the fallback (Issue #1456).
      const probe = await probeGraphqlQuota();
      if (probe.ok && Number.isFinite(probe.value.reset)) {
        return probe.value.reset;
      }
      try {
        const raw = await runGhCommand(["api", "rate_limit"]);
        const parsed = JSON.parse(raw) as {
          resources?: {
            graphql?: { reset?: number };
            core?: { reset?: number };
          };
        };
        const reset = parsed.resources?.graphql?.reset ??
          parsed.resources?.core?.reset;
        if (typeof reset === "number" && Number.isFinite(reset)) {
          return reset;
        }
      } catch { /* fall through to default */ }
      return Math.floor(Date.now() / 1000) + 3600;
    },

    async preflightGitHubRateLimit() {
      // Issue #1675: env var escape hatch to disable the file-backed cache
      // (e.g. for debugging or when an operator wants every cycle to do a
      // fresh round-trip). Defaults to cache-enabled.
      const noCacheEnv = Deno.env.get("VIBE_PREFLIGHT_NO_CACHE");
      const noCache = noCacheEnv === "1" || noCacheEnv === "true";
      return await preflightGitHubRateLimit({
        workDir,
        nowSeconds: () => Math.floor(Date.now() / 1000),
        // The truthful numbers come from the GraphQL response headers,
        // rendered in the `rate_limit` shape the gate already parses and
        // caches. The REST document is the fallback only when the probe
        // cannot run at all — see graphql_quota_probe.ts for why.
        runGhRateLimit: async () => {
          const probe = await probeGraphqlQuota();
          if (probe.ok) return toRateLimitDocument(probe.value);
          logger.warn(
            `GraphQL quota probe failed — falling back to gh api rate_limit: ${probe.error.message}`,
          );
          return await runGhCommandRaw(["api", "rate_limit"]);
        },
        log: (m) => logger.info(m),
        noCache,
      });
    },

    // Issue #1888: the same free probe, as numbers, for the pause path's
    // "has the window reopened?" check.
    async readGraphqlQuota() {
      const probe = await probeGraphqlQuota();
      if (!probe.ok) return null;
      const { limit, remaining, reset } = probe.value;
      return { limit, remaining, reset };
    },

    async describeGraphqlQuota() {
      const probe = await probeGraphqlQuota();
      if (!probe.ok) {
        logger.warn(`GraphQL quota probe failed: ${probe.error.message}`);
        return null;
      }
      const reading = probe.value;
      const spent = lastGraphqlQuotaReading
        ? graphqlSpendBetween(lastGraphqlQuotaReading, reading)
        : undefined;
      lastGraphqlQuotaReading = reading;
      return formatGraphqlQuotaLine(
        reading,
        Math.floor(Date.now() / 1000),
        spent,
      );
    },

    // -- Repo failure tracking --
    // Issue #2793: await the read-modify-write file I/O so overlapping calls
    // cannot clobber each other (lost-update race) and a write failure is not
    // silently swallowed by a floating promise.
    async resetRepoFailures() {
      await repoTrackerReset(repoFailureConfig);
    },
    async recordRepoFailure(repo: string, issueNumber?: number) {
      await repoTrackerRecordFailure(repoFailureConfig, repo, issueNumber);
    },
    async recordRepoSuccess(repo: string) {
      await repoTrackerRecordSuccess(repoFailureConfig, repo);
      // Issue #1950: a run that got somewhere proves the repository's
      // environment works, so its fast-failure history goes with it.
      const cleared = await clearRepoFastFailures({
        ...fastFailureOptions,
        repo,
      });
      if (!cleared.ok) {
        logger.warn(
          `Could not clear the fast-failure history for ${repo}: ${cleared.error.message}`,
        );
      } else if (cleared.value) {
        logger.info(`repo-fast-failures: ${repo} cleared after a success`);
      }
    },

    // Issue #1950: the cycle-summary line naming every repository with a
    // live fast failure and how long each is backed off for. Issue #2955:
    // also names a repository backed off fleet-wide by an open diagnostic
    // this host never filed.
    async describeRepoFastFailures() {
      return await describeRepoFastFailureBackOffs(fastFailureOptions);
    },

    // -- Crash handling --
    async sendCrashNotification(details: string) {
      try {
        await crashNotifyFn(crashConfig, {
          exitCode: 1,
          plannedShutdown: false,
          repo: "",
          issueNumber: 0,
          logTail: details,
          claudeOutput: "",
          workStage: "run-core",
          workStartTime: Math.floor(Date.now() / 1000),
        });
      } catch { /* best-effort */ }
    },
    async clearHeartbeat() {
      try {
        await libClearHeartbeat(workDir, "", 0);
      } catch { /* best-effort */ }
    },
    // Issue #2670: release a specific issue's claim — unassign the worker AND
    // clear the heartbeat/marker. Wired with the real githubUser and the
    // machineId-bound marker options so the failure path no longer leaves the
    // issue assigned (root cause of incident #2648). Best-effort.
    async releaseClaim(
      repo: string,
      issueNumber: number,
      outcome?: RunOutcome,
    ) {
      // Issue #806: the run's CLI session id is read *before* the resume
      // state is deleted below, so the post-run callbacks can identify the
      // session even on the ordinary path that clears it.
      if (hasAnyRunCallback(config.callbacks)) {
        try {
          const resume = await loadResumeState(workDir, repo, issueNumber);
          const key = `${repo}#${issueNumber}`;
          // Set OR clear: a later claim on the same issue with no session of
          // its own must never be handed the previous run's id, and a skip
          // (which fires no callbacks) must not leave an entry behind.
          if (resume?.sessionId) {
            releasedSessionIds.set(key, resume.sessionId);
          } else {
            releasedSessionIds.delete(key);
          }
        } catch (error) {
          // Never silent: the hook simply sees no session id, and the log
          // says why rather than leaving an unexplained gap in the context.
          logger.warn(
            `Could not read the session id for ${repo}#${issueNumber}'s ` +
              `post-run callbacks: ${
                error instanceof Error ? error.message : String(error)
              }`,
          );
        }
      }
      try {
        await libReleaseClaim(workDir, repo, issueNumber, {
          githubUser,
          markerOptions: defaultMarkerOptions,
          ...(outcome ? { outcome } : {}),
        });
      } catch { /* best-effort */ }
      // Existing no-PR follow-up controls run after final claim release.
      if (outcome?.kind === "no_pr") {
        // Read only durable attempts after trying the final marker write.
        // A failed write contributes nothing; a later refusal retries.
        if (outcome.category === "token_scope") {
          try {
            const bound = await enforceTokenScopeFleetBound({
              repo,
              issueNumber,
              fleetAuthors,
            }, { ghFn: runGhCommand });
            logger.info("Workflow-scope refusal recorded", {
              repo,
              issueNumber,
              consecutiveRefusals: bound.consecutive,
              parked: bound.parked,
              parkedNow: bound.posted,
            });
          } catch (err) {
            logger.warn(
              "Workflow-scope fleet bound could not be checked (non-fatal)",
              {
                repo,
                issueNumber,
                error: err instanceof Error ? err.message : String(err),
              },
            );
          }
        }
        // Code-fixable failures raise a deduped worker-fault issue (Issue
        // #4329), best-effort so this cannot stop claim release.
        try {
          const marker = await readMarkerState(workDir, repo, issueNumber);
          const transcript = await readCodexTranscriptItems(
            issueNumber,
            env,
            (message) => logger.info(message),
          );
          const decision = await fileRunFailureIssue({
            report: {
              sourceRepo: repo,
              sourceIssueNumber: issueNumber,
              outcome,
              machineId,
              ...(transcript ? { transcript } : {}),
              ...(marker?.commentId
                ? {
                  releaseCommentUrl:
                    `https://github.com/${repo}/issues/${issueNumber}#issuecomment-${marker.commentId}`,
                }
                : {}),
            },
            ghFn: runGhCommandRaw,
            workDir,
            log: bindLogger(logger),
          });
          if (
            decision.action === "suppressed" && decision.reason === "gh_failed"
          ) {
            logger.warn(
              `Run-failure issue filing failed for ${repo}#${issueNumber} (class ${decision.failureClass}) — the release comment carries the diagnosis`,
            );
          }
        } catch { /* best-effort — never blocks the release */ }
      }
      // Issue #2958: a clone that corrupted twice within 24 h means
      // something keeps damaging the clone — the host, not the issue. Back
      // the repository off fleet-wide and escalate to a human straight
      // away, rather than counting towards the ordinary tally threshold
      // below. The repeat payload rides in the setup error message, so the
      // parse is what tells the two corruptions apart. It reads only a
      // setup-phase outcome's own line, so a later phase's message quoting the
      // payload never escalates (Issue #3446).
      const repeatCorruption = cloneCorruptRepeatFromOutcome(outcome);
      if (repeatCorruption !== null) {
        try {
          const decision = await escalateRepeatCloneCorruption({
            repo,
            failedIssueNumber: issueNumber,
            repeat: repeatCorruption,
            policy: fastFailurePolicy,
            ghFn: runGhCommandRaw,
            log: bindLogger(logger),
            warn: (message) => logger.warn(message),
            error: (message) => logger.error(message),
          });
          if (decision.action === "suppressed") {
            logger.warn(
              `Repeat clone corruption escalation failed for ${repo} ` +
                `(${decision.reason})`,
            );
          }
        } catch (err) {
          // Best-effort — never blocks the release, but never silent either.
          logger.warn(
            `Repeat clone corruption escalation failed for ${repo}#${issueNumber}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
      // Issue #1950: a run that died before the agent produced output, or
      // inside `fast_failure_seconds`, failed at claim or setup — the
      // repository's environment, not the issue. Counted durably so three
      // of them in a day back the repository off and file one diagnostic,
      // instead of the whole week of retries the fleet used to spend.
      // A setup fault (Issue #2954) always counts, regardless of how long it
      // took to surface.
      // A repeat clone corruption is skipped here: it was already escalated
      // above, and posting a tally marker on the same issue would double up.
      if (
        outcome?.kind === "no_pr" &&
        repeatCorruption === null &&
        isFastFailure(
          {
            category: outcome.category,
            elapsedSeconds: outcome.elapsedSeconds,
            message: outcome.message,
            phase: outcome.phase,
            setupFault: isSetupFault({
              phase: outcome.phase,
              reason: outcome.message,
              category: outcome.category,
            }),
          },
          fastFailurePolicy,
        )
      ) {
        try {
          await recordFastFailureAndMaybeFile(repo, issueNumber, outcome);
        } catch (err) {
          // Best-effort — never blocks the release, but never silent either.
          logger.warn(
            `Fast-failure tracking failed for ${repo}#${issueNumber}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
      // Issue #4170: a released claim ends the attempt deliberately, so the
      // durable resume state must not make the next attempt "resume" it.
      // Issue #148 carves out the one release that did NOT end deliberately:
      // a timed-out run that preserved its work as a WIP commit on the issue
      // branch. There the pointer is how the next claim finds that commit, so
      // deleting it would leave the work stranded on the branch.
      if (resumeStateSurvivesRelease(outcome)) {
        logger.info(
          outcome?.kind === "pr_deferred"
            ? `Keeping the resume state for ${repo}#${issueNumber} — the PR ` +
              `is parked for the deferred-PR drain, and the next claim ` +
              `resumes the branch if that never raises it (Issue #1951)`
            : `Keeping the resume state for ${repo}#${issueNumber} — the run ` +
              `preserved WIP on its issue branch, so the next claim resumes ` +
              `from it (Issue #148)`,
        );
      } else {
        await deleteResumeState(workDir, repo, issueNumber);
      }
    },

    /**
     * Post-run callbacks for one terminal issue run (Issue #806, parent
     * #796).
     *
     * Builds the versioned context from what this host can state truthfully —
     * absent facts are omitted, never guessed — and hands it to
     * `invokeRunCallbacks`, which bounds, captures and reports each hook
     * without ever altering the run's own outcome.
     */
    async runIssueCallbacks(run) {
      await refreshSubscriptionAllocation(
        config,
        (message) => logger.info(message),
      );
      // Issue #5658: a host-disk park is a wait, so no run hook fires for it.
      // Its record is what the cycle hook reads as `hostPark`.
      if (hasCycleCallback(config.callbacks)) {
        await recordHostParkOutcome(
          config.workDir,
          run,
          parkDiskFacts(),
          { logWarn: (message) => logger.warn(message) },
        );
      }
      if (!hasAnyRunCallback(config.callbacks)) return;
      const key = `${run.repo}#${run.issueNumber}`;
      const sessionId = releasedSessionIds.get(key);
      releasedSessionIds.delete(key);
      const invocations = await invokeRunCallbacks({
        callbacks: config.callbacks,
        // Issue #2162: a run that never reported a CodeGraph step still
        // publishes the block, and on a switched-on host it says `failed`
        // rather than `off` — see `codegraphNotRun`.
        context: buildIssueRunCallbackContext({
          ...run,
          codegraph: run.codegraph ??
            codegraphNotRun(config.codegraphContext.enabled),
          // Issue #2386: and RTK's, for the same reason — a run that carried
          // no outcome states the host's real switch, never a fabricated
          // `enabled: false`.
          rtk: run.rtk ?? rtkNotRun(config.rtkOutput.enabled),
          // Issue #4958: likewise, the host's real switch when the run
          // carried no TokenEconomizer stats.
          tokenEconomizer: run.tokenEconomizer ??
            tokenEconomizerNotRun(config.tokenEconomizer.enabled),
        }, {
          // Issue #4254: a hard-kill report names the killed run's id; every
          // other caller reports the current run.
          runId: run.runId ?? getRunId(),
          host: Deno.hostname(),
          ...(config.workerName ? { workerName: config.workerName } : {}),
          ...(sessionId ? { sessionId } : {}),
          // Same fallback order the transcript writer itself uses.
          ...(homeDirectory(env) ? { home: homeDirectory(env)! } : {}),
        }),
        log: bindLogger(logger),
        logError: (message) => logger.error(message),
      });
      // Issue #2297: the fleet summary says how many hook invocations failed
      // this run, so `claims=3 successes=2 failures=0` cannot read as healthy
      // while every heartbeat the host published was lost.
      const failedHooks = invocations.filter((i) => i.status !== "ok").length;
      if (failedHooks > 0) recordHookFailure(failedHooks);
      // Issues #1092, #2111: a hook that fails on every issue costs slot time
      // on every issue and, until now, raised nothing across days of runs. The
      // streak crossing the threshold writes exactly one error record to this
      // host's own log; a success clears it. Nothing is filed on GitHub, and
      // it never throws.
      //
      // Issue #2297: the count is also published to the host log directory —
      // the one directory that survives a `vibe-work` reset, and the one the
      // host's own health reporting can read.
      const hostLogDir = hostLogDirectory(env);
      await recordCallbackOutcomes(
        config.workDir,
        invocations,
        { repository: run.repo, issueNumber: run.issueNumber },
        {
          ...(hostLogDir === null ? {} : { hostLogDir }),
          log: bindLogger(logger),
          logError: (message) => logger.error(message),
          // A streak copy that could not be read or written degrades the
          // record without stopping the run — a warning, not a fault.
          logWarn: (message) => logger.warn(message),
        },
      );
    },
    async runCycleCallback(cycle) {
      await withPhaseProgress(
        {
          label: "cycle_end_allocation_refresh",
          log: (message) => logger.info(message),
        },
        () =>
          refreshSubscriptionAllocation(
            config,
            (message) => logger.info(message),
          ),
      );
      if (!hasCycleCallback(config.callbacks)) return;
      // Issue #5658: the park, for as long as the host stays on its disk floor.
      // A host the claim-time gates hold (below its floor, or the scan deferred
      // cargo repositories for the headroom, Issue #4540) parks no run, so the
      // cycle's own disk reading is what reports it.
      const hostPark = await hostParkForCycle(
        config.workDir,
        parkDiskFacts(),
        {
          log: (message) => logger.info(message),
          logWarn: (message) => logger.warn(message),
        },
        await hostHeldByDiskGate(),
      );
      await invokeCycleCallback({
        callbacks: config.callbacks,
        context: buildCycleCallbackContext(cycle, {
          runId: getRunId(),
          host: Deno.hostname(),
          ...(config.workerName ? { workerName: config.workerName } : {}),
        }, hostPark),
        log: bindLogger(logger),
        logError: (message) => logger.error(message),
      });
    },
    /**
     * Report the hard-kill evidence files the launcher watchdog left in the
     * host log directory (Issue #4254). Each signature is filed once, its
     * failure callback runs through the same `runIssueCallbacks` path as any
     * other run, and the kill is counted in the first scan cycle's fleet
     * summary (the cycle that runs this report). Never throws.
     */
    async reportHardKills() {
      const evidenceDir = hostLogDirectory(env);
      if (evidenceDir === null) {
        logger.info(
          "Hard-kill reporting skipped: no HOME, so no host log directory (Issue #4254).",
        );
        return;
      }
      try {
        const summary = await reportPendingHardKills({
          evidenceDir,
          ghFn: options.hardKillGhFn ?? runGhCommandRaw,
          runFailureCallback: async (run) => {
            await deps.runIssueCallbacks?.(run);
          },
          countFailure: () => recordOutcome("failure", HARD_KILL_FAILURE_CLASS),
          recordFiling: options.hardKillRecordFiling,
          log: (message) => logger.info(message),
          logError: (message) => logger.error(message),
          logWarn: (message) => logger.warn(message),
        });
        if (summary.found > 0) {
          logger.info(
            `Hard-kill reporting: found ${summary.found}, reported ${summary.reported}, kept ${summary.kept} for the next start (Issue #4254).`,
          );
        }
      } catch (error) {
        logger.warn(
          `Hard-kill reporting faulted: ${
            error instanceof Error ? error.message : String(error)
          }. The scan cycle continues.`,
        );
      }
    },
    async cleanupInProgressIssue() {
      try {
        await crashCleanupFn({
          repo: "",
          issueNumber: 0,
          githubUser,
          workDir,
        });
      } catch { /* best-effort */ }
    },

    // -- Status (best-effort, non-blocking) --
    // The aggregate slot table (Issue #4181) is the one status worth a
    // log line: `Status: s1 o/a#1 | s2 o/b#2`, written when it changes so
    // an operator reading worker.log can see every live slot at a glance.
    // Idle/success/failure transitions stay silent — the phase lines
    // already say so.
    setStatusIdle: () => {
      lastStatusLine = undefined;
      return Promise.resolve();
    },
    setStatusWorking: (details: string) => {
      if (details !== lastStatusLine) {
        lastStatusLine = details;
        if (details.includes(" | ")) logger.info(`Status: ${details}`);
      }
      return Promise.resolve();
    },
    setStatusSuccess: () => Promise.resolve(),
    setStatusFailure: () => Promise.resolve(),
    resetWindowTitle() {/* Terminal title — shell concern */},

    // -- Signal handling --
    addSignalListener(signal: string, handler: () => void) {
      try {
        if (signal === "SIGTERM" || signal === "SIGINT") {
          Deno.addSignalListener(signal as Deno.Signal, handler);
        }
      } catch { /* May not be available in all environments */ }
    },
    removeSignalListener(signal: string, handler: () => void) {
      try {
        if (signal === "SIGTERM" || signal === "SIGINT") {
          Deno.removeSignalListener(signal as Deno.Signal, handler);
        }
      } catch { /* best-effort */ }
    },

    // -- Fault tolerance observability (Issue #1173) --
    async writeFaultToleranceSummary() {
      try {
        await writeFtSummary(workDir);
      } catch { /* best-effort */ }
    },

    // -- Daily spend ceiling (Issue #3684) --
    // Present only when an operator configured a ceiling; otherwise the run
    // loop skips the check entirely.
    ...(checkSpendCeiling ? { checkSpendCeiling } : {}),

    // -- Root filesystem (Issue #3179) --
    // The container's scratch and state volumes, probed at the top of every
    // cycle; a read-only or I/O-faulted one ends the run for a fresh
    // container rather than failing the health check until the launch cap.
    checkRootFilesystem: async () => {
      const root = await checkRootFs();
      if (root) return root;
      // Below the floor with the trim refused, nothing inside this container
      // returns the bytes a build wrote. Ending the launch discards the
      // ephemeral layer; the launcher then recreates the volume if the host is
      // still short, or, when it declined to recreate or a recreate it ran left
      // the host short (Issue #4498), says the space is elsewhere on the host
      // (Issue #4360). The same status as a
      // read-only root, so the launcher relaunches promptly, and the log names
      // the floor.
      const { status, reservations } = await checkWithReservations();
      const stop = hostDiskLaunchStopReason({
        status,
        floorBytes: status.totalBytes === undefined
          ? undefined
          : hostDisk.floorBytesFor(status.totalBytes),
        trimRefused: hostDisk.workVolumeTrimRefused,
        recreateDeclined: hostDisk.workVolumeRecreateDeclined,
        recreateUnrecovered: hostDisk.workVolumeRecreateUnrecovered,
        largestHostDirectories: hostDisk.largestHostDirectories,
        ...reservations,
      });
      if (!stop) return null;
      return { path: "host disk", detail: stop };
    },

    // -- Misc --
    touchPidFile: () => Promise.resolve(),
    sleep: (ms?: number, signal?: AbortSignal) =>
      systemClock.sleep(ms ?? 30000, signal),
    now: () => Date.now(),

    // Issue #2473: watchdog timer for the per-handler hard timeout. The timer
    // is unref'd so a handler that completes quickly (the common case) leaves
    // behind a pending timer that never delays process exit — the loop moves
    // on without awaiting it.
    watchdogDelay: (ms: number) =>
      new Promise<void>((resolve) => {
        const id = setTimeout(resolve, ms);
        Deno.unrefTimer(id);
      }),

    // Issue #1783: drop the timeline-batch registry's accumulated
    // entries at the iteration boundary. Run-core calls this just
    // after `resetGhCallMetrics`.
    // Issue #1841: also clear the per-iteration comment cache so
    // entries from the previous iteration cannot leak into this one.
    // Issue #4039: and forget the last `[repo-access]` status line, so an
    // ongoing outage logs exactly one line per iteration — no more
    // (per-call-site spam) and no less (a silent, unrecoverable outage).
    resetIterationCaches: () => {
      timelineBatchRegistry.reset();
      clearCommentCache();
      resetRepoAccessLogState();
      resetMilestoneArmSyncMemo();
      resetBehindSyncComments();
    },

    // Issue #3667: once per cycle, pick the repos the per-repo Priority 1.x
    // passes poll. A burst (secondary) limit taken since the last pick holds
    // the due low-priority repos one more cycle.
    selectCyclePollRepos: (): RepoPollSelection => {
      const latches = secondaryLatchCount();
      const burst = latches !== secondaryLatchesSeen;
      secondaryLatchesSeen = latches;
      const selection = pollCadence.select(
        repos,
        (repo) => getRepoNice(config.repoConfig, repo),
        burst,
      );
      pollRepos = selection.due;
      stuckIssueConfig.repos = selection.due;
      const line = formatRepoPollCadenceLine(selection);
      if (line !== null) logger.info(line);
      return selection;
    },

    // Issue #1486: see `runFleetPrPrefetch` above.
    prefetchFleetOpenPrs: () => {
      // Issue #2662: the cycle start, every slot's scan and the post-scan
      // pass all refresh the prefetch; concurrent slots share one pass.
      fleetPrefetchInFlight ??= runFleetPrPrefetch().finally(() => {
        fleetPrefetchInFlight = null;
      });
      return fleetPrefetchInFlight;
    },

    // Issue #256, #1066: the per-cycle trusted-author refresh. There is no
    // mode switch — this is the only source of trust.
    //
    // It resolves write/maintain/admin collaborators minus the Vibe Coder
    // logins, minus bots, minus the optional `exclusion_team` (Issue #254),
    // and folds them to the fleet-wide set. Three rules, all of them the
    // parent issue's:
    //
    //  1. A resolve failure returns `{ ok: false }`. It never falls back to
    //     the local arrays, even when those arrays are populated — the
    //     skip-cycle gate in run_core then stands the cycle down. A
    //     fallback would mean a GitHub outage silently restores whatever
    //     stale list sits in `.config.json`, which is the failure mode the
    //     whole sub-issue exists to prevent. What it MAY serve on a
    //     transient failure is the resolver's own in-memory snapshot of a
    //     real, timestamped fetch (Issue #1453) — and a monitored repo this
    //     login cannot list is skipped and named, not treated as an outage.
    //  2. The fold is an intersection, not a union: write access on one
    //     monitored repo must not confer trust on another. Repository-scoped
    //     decisions read that repo's own set instead (Issue #2734).
    //  3. `applyTrustSnapshot` is the only way in, so the comment-trust
    //     path, the fleet-PR guards, the heartbeat marker allowlist and
    //     the suppression allowlist all move together or not at all.
    refreshTrustedAuthors: async () => {
      trustRefreshCycle++;
      const resolve = options.resolveTrustedAuthors ?? resolveDerivedAuthors;
      const resolved = await resolve(
        {
          repos: config.repos ?? [],
          serviceAccounts: config.serviceAccounts ?? [],
          fleetPrAuthors: config.fleetPrAuthors ?? [],
          githubUser,
          exclusionTeamSlug: config.exclusionTeam,
          // Axis 2's known half: the operator's `authorized_commenters`
          // (Copilot, Actions, …). The resolver adds the Vibe Coder logins.
          knownInputLogins,
        },
        {
          cycleId: `${trustRefreshScope}:${trustRefreshCycle}`,
          log: bindLogger(logger),
          warn: (message: string) => logger.warn(message),
          // Issue #1453: reuse a successful resolve for the configured
          // window instead of re-listing every monitored repo each cycle.
          snapshotTtlSeconds: Math.round(
            config.trustedAuthorsCacheHours * 3600,
          ),
        },
      );

      if (!resolved.ok) {
        return {
          ok: false as const,
          reason: `could not resolve trusted authors from ` +
            `${resolved.failedSource}: ${resolved.reason} — refusing to fall ` +
            `back to the local allowed_authors arrays`,
        };
      }

      const folded = intersectDerivedAuthors(resolved.byRepo);
      // The fold summary is worth one line per fetch, not one per cycle: a
      // snapshot served inside its TTL changed nothing since it was logged.
      if (resolved.servedFrom?.snapshot !== "within-ttl") {
        logger.info(formatDerivedAuthorsFoldSummary(resolved.byRepo, folded));
      }
      // Issue #2734: organisations with disjoint writers fold to nothing.
      // Not an outage — every repository keeps its own set — so one WARNING
      // while it holds, not one per cycle, and the cycle carries on.
      const disjoint = formatDisjointTrustWarning(resolved.byRepo, folded);
      if (disjoint !== null && disjoint !== lastDisjointTrustWarning) {
        logger.warn(disjoint);
      }
      lastDisjointTrustWarning = disjoint;
      applyTrustSnapshot(folded, resolved.byRepo);
      return { ok: true as const };
    },

    // Issue #2005, #2023: idle-task issue filer. Invoked from the main
    // loop after a fully-idle pass (no priority work and no claimable
    // issue). The filer shuffles the monitored-repo list, picks the
    // first repo with no open `idle-task` issue, and files a real
    // `idle-task` issue — no last-scan timestamps or idle-cycle counters
    // are required. The next iteration claims it through the standard
    // priority dispatch. Best-effort — any throw is caught here and
    // logged via `logger.warn` so a filer crash never aborts the main
    // loop.
    // Issue #1915: the idle hooks ask the same gate the scan consulted, so
    // filing is deferred while the pace guard is engaged — an idle-task the
    // filer raises could not be picked up before the weekly window resets,
    // and deciding where to raise it walks every monitored repository.
    // `lastEngaged` is the recorded verdict: no probe, no request, no line —
    // the one verdict the scan, the census and the filer all share.
    weekPaceEngaged: () => weekPaceGate.lastEngaged(),

    // Issue #3628: the filer-side twin of the scan's idle deferral, judged
    // from one free probe per idle-hooks invocation. An unreadable quota
    // defers nothing (fail-open).
    idleFilerQuotaDeferred: options.idleFilerQuotaDeferred ??
      (async () => {
        const probe = await quotaProbeFn();
        if (!probe.ok) return null;
        const reading = {
          limit: probe.value.limit,
          remaining: probe.value.remaining,
        };
        const thresholds = {
          parkFloor: config.quotaPollParkFloor,
          parkNice: config.quotaPollParkNice,
          idleFloor: config.quotaPollIdleFloor,
        };
        return pollingGateVerdict(0, reading, thresholds).deferIdle
          ? `remaining=${reading.remaining}/${reading.limit} below idle_floor=${thresholds.idleFloor}`
          : null;
      }),

    runTranscriptScan: homeDirectory(env) === undefined
      ? async () => {
        logger.warn(
          "[agent-transcript-scan] no home directory; scan unavailable",
        );
      }
      : createScheduledTranscriptScan({
        logDir: agentTranscriptDir(homeDirectory(env)!),
        warn: (message) => logger.warn(message),
        info: (message) => logger.info(message),
      }),

    runIdleTaskFiler: async () => {
      try {
        // Issue #2158: rescue any orphan `Run a security scan` wrappers
        // (filed unlabelled when the per-issue retry in
        // `maybe-file-idle-task` exhausted its REAPPLY_MAX_ATTEMPTS
        // budget) before deciding whether to file a new one. The
        // sweep is the same helper #2131 wired into `setup.sh`, but
        // run on every idle tick so mean-time-to-rescue drops from
        // "next worker restart" to "next idle tick".
        await runIdleTaskFilerCycle({
          repos,
          log: (line) => logger.info(line),
          // Issue #3587: a wiring test's stub answers the back-fill sweep
          // too. Undefined (production) means the default runner.
          ghCommandFn: options.idleDetectGhCommandFn,
          fileFn: async () => {
            // Issue #1050: the filer's fleet-global gate asks "can any of
            // this be started right now?", and work this run is holding
            // back — the persisted retry cooldown plus its processed-issue
            // registry, and (Issue #3587) a milestone the pacing ledger
            // paces — cannot be. Resolved from the one hold set the scan,
            // the census and the audit already share, so all four
            // instruments agree.
            const idleDetectionHold = await loadIdleDetectionHold();
            await maybeFileIdleTaskCommand.execute(
              {
                "monitored-repos": repos.join(","),
                "github-user": githubUser,
                "worker-user": githubUser,
                // Issue #1083: how many slots are idle right now, from the
                // #925 ledger — the authority on slot occupancy. The filer
                // bounds every one of its gates by this rather than by a
                // constant, so it raises enough idle work to fill the empty
                // slots and no more.
                "idle-slots": String(getIdleSlotCapacity()),
                // Issue #2467: the `worker-repo`/queue-gate (#2082) arg
                // was removed because the gate fired on every open
                // `work-on` issue in the worker repo and starved
                // idle-task creation across the monitored set. Other
                // gates (#2092, #2104, #2054/#2440, #2441) already
                // bound overcreation.
                // Issue #2018: route the filer's `[idle-task] ...` progress
                // lines through the shared worker Logger so they land in
                // `~/logs/worker-*.log` alongside everything else. The
                // command otherwise logs via `console.log`, which Deno
                // inherits from the parent shell's tty and never reaches
                // the worker log — making "filer never fires" indistinguishable
                // from "filer fired but silently failed". Same root cause
                // and same fix shape as PR #2016 for the fleet heartbeat.
                __testDeps: {
                  log: (line: string) => logger.info(line),
                  // Issue #2405: a hold the claim path made by deferring the issue
                  // does not hide it — the census draws the same line.
                  runLocalHoldFn: idleDetectionHold,
                  // Issue #3587: the filer's fleet-wide startable gate reads
                  // through the same stub when a wiring test sets one;
                  // undefined (production) means the filer's default runner.
                  ghCommandFn: options.idleDetectGhCommandFn,
                },
              },
              config,
            );
          },
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn("Idle-task filer trigger failed", { error: msg });
      }
    },

    // Issue #2106: idle-detection audit. Invoked from the loop at the
    // same gate as `runIdleTaskFiler` so its `[idle-detect] ...` lines
    // appear immediately before the filer's `[idle-task] ...` lines in
    // the worker log. The audit probes every monitored repo
    // independently of the Priority 2 scan and raises a
    // `mis_classification` alert when its verdict disagrees with the
    // scan's `foundClaimableIssue` flag. Logs route through the shared
    // `logger.info` for the same reason as the filer above.
    runIdleDetectAudit: async (
      { tick, scanFoundClaimable, scanExcludedRepos },
    ) => {
      const { auditClaimableState } = await import(
        "./idle_detect_diagnostics.ts"
      );
      // Issue #1050: production leaves the override unset and gets the real
      // runner; a wiring test hands in a stub for all three probes.
      const auditGh = options.idleDetectGhCommandFn ?? runGhCommand;
      try {
        // Issue #655: the same holds the claim scan and the census read, so
        // the audit stops counting work this run is itself withholding — the
        // over-count that kept `mis_classification` firing, and the audit's
        // own `claimableTotal` suppressing the idle-task filer, for the life
        // of the process. Issue #3587: and the milestone the pacing ledger
        // paces, which the scan skips as `milestone-behind`.
        const idleDetectionHold = await loadIdleDetectionHold();
        // Issue #2085: the repositories backed off for fast failures (Issue
        // #1950), which `findNextIssue` unions into the scan's
        // `excludeRepos`. The scan was never shown them, so it cannot have
        // disagreed with the audit about them — the same reasoning
        // `heldRepos` already applies to a maintenance-lane lease. Read from
        // the same durable sidecar the scan reads, unioned with any open
        // fleet-wide diagnostic (Issue #2955) — the latter cached per owner
        // for 600 s, so this costs at most one `gh search issues` per owner.
        // Issue #4751: the same holds for the cargo repositories the host
        // cannot build yet (Issue #4540), which the scan drops before any
        // collector runs.
        const scanBackedOff = await backedOffRepos(fastFailureOptions);
        const result = await auditClaimableState({
          repos,
          workerUser: githubUser,
          // Issue #1050: the scan calls a work stream occupied when an
          // account the fleet operates holds an issue in it, so the audit
          // must be asked the same question over the same set — without it
          // one sibling assignment left a whole repository's backlog
          // reading as claimable here and as `milestone-occupied` to the
          // scan, and `claimable_total` suppressed the filer fleet-wide for
          // ten days. Issue #1064: the push-capable set, resolved and kept
          // live by `applyTrustSnapshot` — never `allowedAuthors`, which is
          // a permission list holding humans whose assignments must never
          // park a stream.
          pushCapableAuthors: maintenanceAuthors,
          tick,
          scanFoundClaimable,
          // Issue #1915: the scan's own verdict, read without a probe or a
          // log line (the census reads the same one). A tier the pace gate
          // dropped is a modelled refusal, not claimable work the scan
          // mysteriously passed over — counting GRQ-25's 87 pace-suppressed
          // `low-priority` issues as claimable is what made every cycle a
          // disagreement and drove the idle-task filer through its bound.
          weekPaceEngaged: weekPaceGate.lastEngaged(),
          ghCommandFn: auditGh,
          // The audit used to list every repo's open issues itself, uncached,
          // on every idle tick — a full duplicate of the scan's read. Serve it
          // from the iteration's shared `issues_all` cache instead, through
          // the same runner so a wiring test's stub still answers
          // (Issue #1456).
          openIssuesFn: (repo: string, limit: number) =>
            fetchAllIssues(repo, issueCache, limit, auditGh),
          // Issue #4223: read each repo's open PRs through the same shared
          // `prs_open_all` cache the census uses (Issue #3526), so the audit
          // stops counting PR-blocked work as claimable. Whichever of the two
          // runs first populates the cache, so the gate adds no API call.
          // `auditClaimableState` catches a rejection itself and falls back to
          // no PR blocking.
          openPRsFn: (repo: string) =>
            fetchAllOpenPRs(repo, issueCache, 50, auditGh),
          // Issue #2663: the per-repo slot cap the scan applies, so the
          // audit and the scan agree on a default-branch hold.
          fleetPrSlotsFor: (repo: string) => resolveFleetPrSlots(config, repo),
          // GRQ#4419: an issue named by a merged fleet PR is refused
          // permanently by the scan, so counting it as claimable kept the
          // `mis_classification` ALERT firing against a scan that was right.
          mergedPRsFn: (repo: string) => fetchMergedPRsForCensus(repo, auditGh),
          // Issue #2533: the repo's open milestone titles, read through the
          // same `milestones_open_counts` cache entry the scan's
          // `createOpenMilestoneLookup` and the census (Issue #2455) already
          // use — so the audit knows whether the cross-milestone hold (Issue
          // #2173) can fire, for one cached read per repo.
          // `auditClaimableState` catches a rejection itself and falls back to
          // no cross-milestone hold.
          openMilestonesFn: async (repo: string) =>
            new Set(
              (await fetchOpenMilestoneClosedCounts(repo, issueCache, auditGh))
                .keys(),
            ),
          // Issue #5763: serves the dependency states the scan already read.
          issueCache,
          // Issue #655: this run's persisted retry cooldown and its
          // processed-issue registry, resolved above from the one hold set
          // `findNextIssue` filters its candidates against. Issue #3587: and
          // a milestone the pacing ledger paces, as the scan's
          // `milestone-behind` skip does.
          // Issue #2405: a hold the claim path made by deferring the issue
          // does not hide it — the census draws the same line.
          runLocalHoldFn: idleDetectionHold,
          // Issue #479: while a host-level gate is active the scan never ran,
          // so `mis_classification` is guaranteed to fire and says nothing.
          // Read from the same signals the census and the fleet-board note
          // use, so all three agree about why this host is idle.
          claimGateActive: claimGateReason() !== "cycle_deadline",
          // Issue #898: a repo the maintenance lane leased was skipped by the
          // scan before any eligibility check ran, so the two never disagreed
          // about it. The claimable counts stay; the ALERT goes, exactly as
          // it does for a claim gate. Issue #1091: a sibling slot's hold is
          // no longer in this set — the scan evaluated that repository and
          // refused only the held stream, so a disagreement about the rest of
          // it is real. Issue #3628: a repo the polling gate parked was also
          // deliberately not scanned — same treatment as a lease.
          heldRepos: scanBackedOff.size > 0 || lastScanCargoDeferred.size > 0 ||
              lastScanParkedRepos.size > 0
            ? [
              ...new Set([
                ...scanExcludedRepos,
                ...scanBackedOff,
                ...lastScanCargoDeferred,
                ...lastScanParkedRepos,
              ]),
            ]
            : scanExcludedRepos,
          // Issue #3628: while the scan deferred the idle tier, an
          // idle-task-only issue is refused by a rule the fleet applied
          // deliberately — not a misclassification.
          quotaIdleDeferred: lastScanIdleDeferred,
          // Issue #4213: the census's untrusted-label set. An issue whose
          // priority label an untrusted author added is reported as
          // `label_author_not_allowed`. The census calls this same closure.
          untrustedLabelIssuesFn: untrustedLabelIssuesFor,
          log: (line: string) => logger.info(line),
        });
        // Return the claimable total so the run-core gate can skip
        // the idle-task filer this iteration when the audit already
        // sees claimable work (Issue #2106 + private-repo-10 #45-#48
        // budget guard).
        // Issue #1052: keep the number the idle-hooks refusal is decided
        // on, so the idle-starvation escalation can name it as evidence.
        lastAuditClaimableTotal = result.claimableTotal;
        return { claimableTotal: result.claimableTotal };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn("Idle-detect audit failed (continuing)", { error: msg });
        return undefined;
      }
    },

    // Issue #2811: idle-decision claimable-work census. Invoked at the
    // idle-task filing decision point so the idle-vs-work-on inversion is
    // observable from the log alone. For every monitored repo it logs a
    // structured `[idle-census] ...` block recording availability, the
    // resolved `nice` tier, the open unblocked priority/work-on/
    // low-priority/idle-task counts, and the inversion signal. Reads
    // through the iteration-scoped `IssueCache`/`fetchAllIssues` so a
    // quiet cycle adds no extra issue-list call (whichever of this and the
    // Priority 2 scan ran first populates the shared `issues_all` cache).
    // Logs route through `logger.info` for the same visibility reason as
    // the filer and audit above. Best-effort — any throw is caught here
    // and logged so a census failure never reaches the loop's catch.
    runIdleDecisionCensus: async (
      {
        decisionPoint,
        claimScanCompleted,
        claimedRepos,
        scanExcludedRepos,
        blankStreamHeldRepos,
      },
    ) => {
      try {
        // Issue #2800: repos whose blank stream a slot on this host holds.
        const heldBlankStreams = new Set(blankStreamHeldRepos ?? []);
        const host = `${Deno.hostname()}:${Deno.pid}`;
        // Issue #898: the repos this cycle's eligibility pass was never shown
        // because the maintenance lane leased them (Issue #1091: a slot's
        // hold no longer hides a repository — it occupies one work stream).
        // Issue #3628: repos the polling gate parked join the same set — the
        // scan deliberately never saw them either.
        const heldRepos = new Set([
          ...scanExcludedRepos,
          ...lastScanParkedRepos,
        ]);
        // Issue #655: the same holds the claim scan filtered its candidates
        // against, so the two instruments cannot disagree about them.
        const runLocalHold = await loadRunLocalHolds();
        // Issue #3464: the milestone pacing ledger the claim scan reads, from
        // the same path and through the same loader, once for every repo. A
        // missing or corrupt file reads as empty here exactly as it does in
        // the scan, so the two cannot disagree about it.
        const { loadSyncStreaks, milestoneSyncStreakPath } = await import(
          "./milestone_sync_streak.ts"
        );
        const { pacedMilestoneIssueNumbers } = await import(
          "./milestone_presync.ts"
        );
        const pacingLedger = await loadSyncStreaks(
          milestoneSyncStreakPath(config.workDir || workDir),
        );
        // Issue #2085: the repositories this host has backed off for fast
        // failures (Issue #1950). `findNextIssue` unions them into
        // `findOldestIssue`'s `excludeRepos`, which drops a repository before
        // any collector runs — so it records no per-issue skip reason, and
        // reading it as "scanned and refused" is what escalated
        // stSoftwareAU/GRQ-FX-validation's eight-issue backlog on three
        // consecutive cycles while VibeCoder#2079 already named the real
        // fault. Read from the same durable sidecar the scan reads, unioned
        // with any open fleet-wide diagnostic (Issue #2955), exactly as the
        // run-local holds above are.
        const scanBackedOff = await backedOffRepos(fastFailureOptions);
        // Issue #4751: use the scan's snapshot of the volatile cargo gate.
        const perRepo = await Promise.all(
          repos.map(async (repo) => {
            const issues = await fetchAllIssues(repo, issueCache);
            const deployedPrerequisites = await collectDeployedPrerequisites(
              repo,
              issues,
              runGhCommand,
            );
            // Issue #3526: read the repo's open PRs (through the shared
            // `prs_open_all` cache) so the census can exclude issues the
            // Priority 2 scan would refuse under getBlockingPRForIssue —
            // otherwise a PR-blocked backlog raises the inversion signal
            // and starves the idle-task filer. Best-effort: on a fetch
            // failure the census falls back to no PR blocking, which at
            // worst files an idle-task while work exists (bounded harm).
            let openPRs: Awaited<ReturnType<typeof fetchAllOpenPRs>> = [];
            try {
              openPRs = await fetchAllOpenPRs(repo, issueCache);
            } catch {
              openPRs = [];
            }
            // GRQ#4419: read the repo's merged fleet PRs so an issue the scan
            // refuses permanently (`merged-pr-permanent`, Issue #3151) stops
            // holding `inversion_signal=true` for ever — the exact strand that
            // filed GRQ#4419 and VibeCoder#429. Same best-effort contract as
            // the open-PR fetch above.
            let mergedPRs: Awaited<
              ReturnType<typeof fetchRecentlyClosedPRsForFleet>
            > = [];
            try {
              mergedPRs = await fetchMergedPRsForCensus(repo);
            } catch {
              mergedPRs = [];
            }
            // Issue #2455: the repo's open milestones, read through the same
            // `milestones_open_counts` cache entry the scan's
            // `createOpenMilestoneLookup` uses — so the census can model the
            // cross-milestone hold (Issue #2173) that kept refusing
            // GRQ-AutoTrader#662 while the census called it claimable. Same
            // best-effort contract as the PR fetches above: on failure the
            // hold is not modelled, which at worst files an idle-task while
            // work exists (bounded harm).
            let openMilestones: Set<string>;
            try {
              openMilestones = new Set(
                (await fetchOpenMilestoneClosedCounts(repo, issueCache)).keys(),
              );
            } catch {
              openMilestones = new Set<string>();
            }
            // Issue #5763: which closed dependencies the claim gate releases.
            // A dependency still held is the expected path, so its line is INFO.
            const milestoneReleasedIssues =
              await collectMilestoneReleasedIssues(
                repo,
                issues,
                openMilestones,
                options.idleDetectGhCommandFn ?? runGhCommand,
                { cache: issueCache, log: (line) => logger.info(line) },
              );
            // Issue #3571 / #4213: the claim scan's label-author gate, from
            // the one closure the idle-detect audit also passes. A failed
            // timeline read counts the issue trusted and is logged loudly.
            const untrustedLabelIssues = await untrustedLabelIssuesFor(
              repo,
              issues,
            );
            return {
              repo,
              monitored: true,
              // Issue #437: honest about what the claim scan actually did.
              // The pool stops before its next claim on the cycle deadline /
              // runway floor, a shutdown or a drain — on such a cycle the
              // backlog was never evaluated, so the repo was not scanned and
              // its claimable work was deferred rather than refused.
              //
              // Issue #479: name the gate that actually refused the work. A
              // host below its disk floor (#226) or carrying a work-volume
              // fault (#229) stops claiming for the whole host, and
              // recording that as `cycle_deadline` is what let GRQ-23 sit
              // gated for three days — #437's carve-out declined to escalate
              // because "nothing refused the work", true of a deadline and
              // false of a gate, so the real cause was never named and an
              // operator reading the census went looking at cycle duration.
              //
              // Issue #898: and a repo a slot held is not covered by either
              // verdict — the scan skipped it before any eligibility check
              // ran, so it recorded no reason for a single one of its issues.
              //
              // Issue #2085: and a repo this host has backed off is not
              // covered by any of them — the scan skipped the whole
              // repository, for a cause that persists across cycles and
              // already carries its own diagnostic issue.
              //
              // Issue #4751: and a cargo repo the host cannot build yet is
              // not either — the scan dropped it before any collector ran,
              // and it is named apart from a back-off, which needs fixing.
              ...resolveRepoScanState({
                repo,
                claimScanCompleted,
                scanExcludedRepos: heldRepos,
                scanBackedOffRepos: scanBackedOff,
                scanCargoDeferredRepos: lastScanCargoDeferred,
                claimGateReason,
              }),
              nice: getRepoNice(config.repoConfig, repo),
              issues: issues.map((i) => ({
                number: i.number,
                labels: i.labels,
                assignees: i.assignees,
                milestone: i.milestone,
                // Issue #460: `fetchAllIssues` already requests `body`, so
                // the census's dependency gate costs no extra call.
                body: i.body,
                // Issue #3314: native sub-issue counts, same call as above.
                subIssuesSummary: i.subIssuesSummary,
              })),
              openPRs,
              // Issue #2663: the per-repo slot cap the scan applies, so the
              // census counts the same default-branch hold (#460 / #2563).
              fleetPrSlots: resolveFleetPrSlots(config, repo),
              // Issue #2800: the pool refuses every non-milestone issue of a
              // repo whose blank stream a slot holds, whatever its tier.
              blankStreamHeld: heldBlankStreams.has(repo),
              mergedPRs,
              // Issue #655: the candidates `find_oldest_issue.ts` drops after
              // every collector has passed them — a persisted retry cooldown,
              // or an issue this run has already finished with. Unmodelled,
              // they held `inversion_signal=true` open for the life of the
              // process.
              // Issue #3464: unioned with the issues whose milestone the
              // persisted pacing ledger holds (`milestone-behind`), read
              // through the same `milestonePacedUntil` the scan uses.
              // Unmodelled, a persistently paced milestone raised a false
              // `inversion_signal` every cycle.
              runLocalHolds: new Set([
                ...issues
                  .filter((i) =>
                    runLocalHold(repo, i.number) ||
                    completionHeld(repo, i.number)
                  )
                  .map((i) => i.number),
                ...pacedMilestoneIssueNumbers(
                  pacingLedger,
                  repo,
                  issues.map((i) => ({
                    number: i.number,
                    milestone: i.milestone,
                  })),
                ),
              ]),
              // Issue #2405: the holds the claim path created by *deferring*
              // an issue nobody is working. Swallowed into `run_local_hold`
              // they hid a 23-hour stream-affinity deadlock from the
              // inversion signal; named here they stay claimable work the
              // scan refused.
              deferredHolds: new Set(
                issues
                  .filter((i) =>
                    isClaimDeferral(
                      sharedProcessedIssues().claimRefusalFor(repo, i.number),
                    )
                  )
                  .map((i) => i.number),
              ),
              openMilestones,
              milestoneReleasedIssues,
              deployedPrerequisites,
              untrustedLabelIssues,
            };
          }),
        );
        const census = buildIdleDecisionCensus({
          decisionPoint,
          workerUser: githubUser,
          // Issue #753: the selector refuses a milestone held by another
          // fleet account, not just this worker's own. Without the same set
          // here, a sibling taking three milestone issues reads as three
          // claimable issues the scan keeps refusing — and files an
          // inversion issue about work that is simply in flight.
          //
          // Issue #1071: the same set the selector uses, which since Issue
          // #1064 is the fleet identity resolved by
          // `resolveFleetMaintenanceAuthorSet` and kept live by
          // `applyTrustSnapshot`. Never `config.allowedAuthors` — that is a
          // permission list holding humans, and there is no scheduling
          // between humans and Vibe Coders, so a human's assignment must not
          // read as an occupied stream here either.
          pushCapableAuthors: maintenanceAuthors,
          repos: perRepo,
          // Issue #460: a repo the scan claimed from this cycle was served,
          // not refused — whatever the run's outcome. The census withdraws
          // it from the escalation set and reports it as served.
          claimedRepos,
          // Issue #1885: the scan's own verdict, read without a probe or a
          // log line. A tier the pace gate refused is a modelled refusal, not
          // claimable work the scan mysteriously passed over.
          weekPaceEngaged: weekPaceGate.lastEngaged(),
        });
        const censusLines = formatIdleDecisionCensus(census, host);
        for (const line of censusLines) {
          logger.info(line);
        }

        // Issue #321: give the signal a memory. These ALERT lines fired on
        // every cycle for over a day while VibeCoder#187/#188 sat
        // unclaimable, and escalated to nothing — the cause (Issue #319) was
        // found by a human asking why, not by the alert. Count consecutive
        // *cycles* (the census runs several times per cycle) and file one
        // issue against a repo whose inversion persists. Best-effort: the
        // idle path must never fail because its own reporting did.
        //
        // Issue #437: count only the repos the claim scan actually evaluated
        // this cycle. A cycle that ended on the deadline refused nothing, so
        // it is neither evidence for the streak nor a clean cycle that clears
        // it — such a repo is left exactly as it was.
        try {
          const statePath = idleInversionStatePath(workDir);
          const cycleId = resolveRunId();
          const served = new Set(census.servedInversionRepos);
          const escalating = new Set(census.escalationRepos);
          for (const repo of census.escalationRepos) {
            const snapshot = census.perRepo.find((r) => r.repo === repo);
            const decision = await recordIdleInversion({
              statePath,
              cycleId,
              report: {
                repo,
                claimable: snapshot
                  ? snapshot.unblocked.topPriority +
                    snapshot.unblocked.workOn +
                    snapshot.unblocked.lowPriority
                  : 0,
                claimableIssues: snapshot?.claimableIssues ?? [],
                // Issue #460: the scan's own reason for refusing each issue
                // the census called claimable — the disagreement, named.
                // Issue #2405: and the claim path's, which the finder never
                // sees — it passed the issue.
                scanSkips: withClaimRefusals(
                  lastScanBlockedDetails
                    .filter((b) =>
                      b.repo === repo &&
                      (snapshot?.claimableIssues ?? []).includes(b.issueNumber)
                    )
                    .map((b) => ({ issue: b.issueNumber, reason: b.reason })),
                  snapshot?.claimableIssues ?? [],
                  (n) => sharedProcessedIssues().claimRefusalFor(repo, n),
                ),
                detail: censusLines.filter((l) => l.includes(repo)).join("\n"),
              },
              ghFn: (args: string[]) => runGhCommand(args),
              log: (message: string) => logger.warn(message),
            });
            if (decision.action === "filed") {
              logger.warn(
                "Idle inversion escalated: filed an issue for a repo the " +
                  "claim scan keeps refusing (Issue #321)",
                {
                  repo,
                  issue: decision.issueNumber,
                  consecutiveCycles: decision.count,
                },
              );
            } else if (decision.action === "counted") {
              logger.warn(
                "Idle inversion persisting (Issue #321)",
                { repo, consecutiveCycles: decision.count },
              );
            }
          }
          // A repo that scanned cleanly this cycle has nothing to escalate.
          // An unscanned repo is left untouched (Issue #437): the cycle
          // proves neither a refusal nor a clean pass.
          for (const snapshot of census.perRepo) {
            // Issue #460: a served repo clears its streak — the next cycle
            // starts from zero rather than resuming a stale count.
            if (
              (snapshot.scannedThisCycle || served.has(snapshot.repo)) &&
              !escalating.has(snapshot.repo)
            ) {
              await clearIdleInversion(
                statePath,
                snapshot.repo,
                (m) => logger.warn(m),
              );
            }
          }
        } catch (err) {
          logger.warn("Idle-inversion escalation failed (continuing)", {
            error: err instanceof Error ? err.message : String(err),
          });
        }

        // Issue #1052: escalate on the *outcome* an operator cares about —
        // the fleet filing no idle task while measured slot capacity sits
        // idle. The three instruments that surround this call (the #925 slot
        // accounting, this census, and the `[idle-hooks]` refusal it feeds)
        // each reported that state correctly for ten days, and all three end
        // at `log(...)`. The per-repo #321 streak above does not cover it:
        // this is a fleet-level condition, and no single repo's inversion
        // need be sustained enough to trip a per-repo detector.
        //
        // Wired here, beside the inversion streak, because this is the seam
        // where the census, the audit's claimable total and the slot ledger
        // are all in scope at once. Best-effort — a reporting failure must
        // never derail the idle path — and persisted, because the counter it
        // replaces (#1051) lived in memory for one run's lifetime and so
        // never reached any threshold.
        try {
          const nowMs = Date.now();
          const idleSlotSeconds = getSlotUtilisation(nowMs).idleSlotSeconds;
          // `maybe-file-idle-task` raises one wrapper per repository, up to
          // the fleet's idle capacity (Issue #1083), so the episode ends
          // only when there are as many open idle tasks as idle slots.
          // Counted from the labels rather than the census's `unblocked`
          // tally, which excludes a wrapper the moment a slot is assigned
          // it — the fleet is supplied either way.
          const openIdleTasks = perRepo.reduce(
            (total, entry) =>
              total +
              entry.issues.filter((i) => i.labels.includes(IDLE_TASK_LABEL))
                .length,
            0,
          );
          const decision = await recordIdleStarvationObservation({
            statePath: idleStarvationStatePath(workDir),
            observation: {
              nowMs,
              // The #925 ledger restarts with the process, so the episode
              // banks each run's reading as a delta against this id.
              runId: resolveRunId(),
              idleSlotSeconds,
              openIdleTasks,
              // Issue #1915: filing is deferred while the pace guard holds,
              // so an empty idle-task set is the policy, not starvation.
              weekPaceEngaged: weekPaceGate.lastEngaged(),
              // Issue #1083: one wrapper is health beside one idle slot and
              // a shortfall beside six.
              expectedIdleTasks: getIdleSlotCapacity(),
              evidence: {
                slotUtilisation: formatSlotUtilisationSummary(nowMs),
                refusalReason: describeIdleHooksRefusal({
                  inversionDetected: census.inversionDetected,
                  claimableTotal: lastAuditClaimableTotal,
                  // Issue #1915: the refusal that outranks both — while the
                  // pace guard holds, the filer is deferred whatever the
                  // other two say, so the evidence must name it.
                  weekPaceEngaged: weekPaceGate.lastEngaged(),
                }),
                claimableTotal: lastAuditClaimableTotal,
                censusLines,
              },
            },
            ghFn: (args: string[]) => runGhCommand(args),
            log: (message: string) => logger.warn(message),
          });
          // One greppable line per observation, so "the detector ran and
          // decided nothing" stays distinguishable from "the detector never
          // ran" — which is the failure this whole issue is about.
          logger.info(
            `[idle-starvation] action=${decision.action} ` +
              `hours=${
                "hours" in decision ? decision.hours.toFixed(1) : "0.0"
              } ` +
              `idle_slot_seconds=${idleSlotSeconds} ` +
              `open_idle_tasks=${openIdleTasks}`,
          );
          if (decision.action === "filed") {
            logger.warn(
              "Idle starvation escalated: the fleet has filed no idle task " +
                "while slot capacity sat idle (Issue #1052)",
              {
                issue: decision.issue,
                hours: Number(decision.hours.toFixed(1)),
                idleSlotSeconds: decision.idleSlotSeconds,
              },
            );
          }
        } catch (err) {
          logger.warn("Idle-starvation escalation failed (continuing)", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        // Issue #2813: hand the fleet-global inversion verdict back to the
        // loop so it can suppress the idle-task filer when an open,
        // unblocked top-priority/work-on/low-priority issue exists
        // anywhere in the monitored set — even one merely deferred this
        // cycle by nice/rotation/cooldown. Cache-backed: this reuses the
        // issues already read through `fetchAllIssues`/`IssueCache` above,
        // so no extra issue-list call is made.
        // Issue #855: the same rows also name the one reason the fleet was
        // idle this cycle, so the loop can book its idle seconds against
        // it instead of leaving "how long was the fleet idle, and why"
        // to a `grep` over rotated logs.
        return {
          inversionDetected: census.inversionDetected,
          idleReason: deriveIdleReason(census.perRepo),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn("Idle-decision census failed (continuing)", {
          error: msg,
        });
        // A census failure is treated as "no inversion detected" so the
        // filer still runs — never silently disabled by a transient hiccup.
        return;
      }
    },

    // Issue #2479: combined liveness guard. Invoked best-effort at the end
    // of every loop cycle (run-core bounds the real `gh` cost to one run per
    // LIVENESS_CHECK_CADENCE cycles). Unions the #2476 productive-work signal
    // with the #2477 idle-task-claim signal across the monitored fleet and
    // alerts once a dual-silent window exceeds the 8h threshold. The guard's
    // own signal collectors and `gh` runner default to the production
    // implementations; we thread the shared logger so the `[liveness] ALERT`
    // line and the per-tick decision line land in `~/logs/worker-*.log`
    // rather than the inherited tty (same fix shape as the idle-task filer
    // and the fleet heartbeat). Best-effort: any throw is caught here and
    // logged so a guard failure never reaches the loop's catch.
    checkLivenessWindow: async ({ tick }: { tick: number }) => {
      try {
        const result = await checkLivenessWindow({
          workDir,
          repos,
          ghCommandFn: runGhCommand,
          log: (line: string) => logger.info(line),
        });
        if (result.ok) {
          const v = result.value;
          // Issue #2297: the one line per cycle a host-side reader already
          // parses also carries each run hook's consecutive-failure streak, so
          // GRQ-health reports `hooks failing` rather than `dead` while the
          // worker is working and only its heartbeat hook is broken. Read from
          // the published file (work volume, else the host copy), so a reset
          // volume does not read as a healthy zero.
          const hostLogDir = hostLogDirectory(env);
          const hookFields = formatHookFailureFields(
            callbackFailureStreakCounts(
              await readCallbackFailureSnapshot({
                // `config.workDir`, the directory `runIssueCallbacks` writes
                // the streak to — the two must name the same file.
                workDir: config.workDir,
                ...(hostLogDir === null ? {} : { hostLogDir }),
                warn: (message: string) => logger.warn(message),
              }),
            ),
          );
          // Per-tick decision line so operators can confirm from the log
          // alone that the guard ran this cadence tick and what it saw.
          // Issue #4225: the same line, and only when the guard returned
          // ok (this branch), also carries MemAvailable and the two PSI
          // files. A file that cannot be read is `unavailable` on that
          // field. The read does not throw, so a missing file does not
          // drop the tick line.
          const pressureFields = formatLivenessPressureFields(
            await readLivenessTickPressure(),
          );
          logger.info(
            `${LIVENESS_TICK_MARKER}${tick} alerted=${v.alerted} ` +
              `live_epoch=${v.liveEpoch ?? "none"} ` +
              `last_idle_claimed=${v.lastIdleClaimedEpoch ?? "none"} ` +
              `last_productive=${v.lastProductiveEpoch ?? "none"} ` +
              `${hookFields} ${pressureFields}`,
          );
        } else {
          logger.warn("Liveness guard write failed (continuing)", {
            error: result.error.message,
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn("Liveness guard failed (continuing)", { error: msg });
      }
    },

    // Issue #2427: per-host scan cursor. The filename embeds the hostname
    // (not the PID) so the cursor survives a worker restart and two workers
    // on different hosts never trample each other. WORK_DIR holds the file.
    loadScanCursor: () => readScanCursor(scanCursorPath(workDir)),
    saveScanCursor: async (priority: number) => {
      await writeScanCursor(scanCursorPath(workDir), {
        priority,
        repoIndex: 0,
      });
    },
    resetScanCursor: async () => {
      await resetScanCursor(scanCursorPath(workDir));
    },
  };

  const stopAllocationRefresh = startSubscriptionAllocationRefresh(
    config,
    (message) => logger.info(message),
  );
  /** Stop periodic evaluation and close the log file handle (if any). */
  const cleanup = () => {
    stopAllocationRefresh();
    if (logFileHandle) {
      try {
        logFileHandle.close();
      } catch { /* already closed */ }
    }
  };

  // Issue #4815: the end-of-cycle tick never runs during an issue run, so a
  // guest that freezes mid-run left no reading taken after the claim. Each
  // run logs its own pressure line every minute until it settles, and the
  // hard-kill facts read the newest one back from the worker log tail.
  // Issue #6090: agent-backed priority handlers (PR feedback, CI fix and the
  // other agent passes) log the same line too.
  const runPressure = <T>(work: () => Promise<T>) =>
    withRunPressureTicks(work, { log: (message) => logger.info(message) });
  const processIssueUnticked = deps.processIssue;
  deps.processIssue = (issue, cycleDeadlineEpochMs, laneId) =>
    runPressure(() =>
      processIssueUnticked(issue, cycleDeadlineEpochMs, laneId)
    );
  deps.withRunPressureTicks = runPressure;

  return { deps, config: coreConfig, cleanup };
}

/** What {@link syncMilestoneBranchForSweep} needs for one branch. */
export interface SweepMilestoneSyncInput {
  repo: string;
  milestoneBranch: string;
  defaultBranch: string;
  /** The cycle's grant for this branch, including any merge-only reason. */
  syncOptions: import("./milestone_branch_sync.ts").SyncBranchOptions;
  workDir: string;
  config: WorkerConfig;
  logger: Logger;
  /** Injected for tests; production runs the real sync. */
  syncFn?: typeof import("./git_pull.ts").syncMilestoneBranchWithDefault;
  /** Injected for tests; production runs the real agent. */
  runAgent?: typeof import("./claude_runner.ts").runClaudeWithRetry;
}

/**
 * One branch of the milestone sweep: bind the agent rung, then sync with the
 * gates and agent the cycle's budget calls for (Issue #4326).
 *
 * Exported so a test can drive the sweep's own binding rather than only the
 * helper it calls.
 */
export async function syncMilestoneBranchForSweep(
  input: SweepMilestoneSyncInput,
) {
  const { syncMilestoneBranchWithDefault } = await import("./git_pull.ts");
  const { bindMilestoneConflictAgent } = await import(
    "./milestone_conflict_agent_binding.ts"
  );
  const { runClaudeWithRetry } = await import("./claude_runner.ts");
  const { repo, syncOptions } = input;
  // Issue #2309: every behind branch is offered the agent rung, and only the
  // handler's remaining budget refuses one. A branch that was not granted it
  // is handed no agent at all, so the ladder stops after the deterministic
  // rules rather than starting a run the watchdog would kill mid-edit
  // (Issues #1778, #1693).
  // Issue #1780: bound once, in `milestone_conflict_agent_binding.ts`, so this
  // sweep and a child run's pre-cut sync hand the ladder exactly the same
  // rung — including the grant's own timeout.
  const agentFn = bindMilestoneConflictAgent({
    repo,
    grant: syncOptions,
    config: input.config,
    logger: input.logger,
    runAgent: input.runAgent ?? runClaudeWithRetry,
  });
  // Issue #4326: a merge-only sync swaps in the gates and agent that land the
  // merge without the repository's build for a cargo tree.
  return syncWithMergeOnlyBindings({
    syncFn: input.syncFn ?? syncMilestoneBranchWithDefault,
    milestoneBranch: input.milestoneBranch,
    defaultBranch: input.defaultBranch,
    options: { cwd: `${input.workDir}/${repo.split("/")[1]}` },
    repo,
    mergeOnly: syncOptions.mergeOnly,
    agentFn,
    logger: input.logger,
  });
}

/** Helper: sync milestone branches using lib function (Issue #1238). */
async function syncMilestoneBranchesFn(
  repos: string[],
  config: WorkerConfig,
  logger: Logger,
  env: EnvLookup,
  /**
   * The handler's watchdog deadline (Issue #1778). The sweep offers a
   * conflict-agent rung to each behind branch only while this still covers a
   * whole agent run (Issue #2309); absent, the pass is unbounded and every
   * rung is offered on its own merits.
   */
  deadlineEpochMs?: number,
): Promise<void> {
  const { syncMilestoneBranches } = await import("./milestone_branch_sync.ts");
  const { milestoneSyncCursorPath, milestoneSyncStreakPath } = await import(
    "./milestone_sync_streak.ts"
  );
  const { readLocalDefaultTip } = await import("./milestone_default_tip.ts");
  const { selfHealMilestoneBranches } = await import(
    "./milestone_branch_self_heal.ts"
  );
  const { ensureMilestoneBranchExists } = await import("./git_branch.ts");
  const { ensureDefaultBranchCurrent } = await import("./git_push.ts");
  const { trustedLocalCloneExists } = await import("./broken_clone.ts");

  const workDir = config.workDir || env("HOME") || ".";

  // Issue #1519: skip repos that have not been cloned locally.
  const localCloneExistsFn = async (repo: string): Promise<boolean> => {
    const path = `${workDir}/${repo.split("/")[1]}`;
    return await trustedLocalCloneExists(
      path,
      (message) => logger.warn(message),
    );
  };

  // Issue #3912: repair before syncing — an open milestone that gained
  // children after its branch was merged and deleted has no branch to sync,
  // and its child PRs are stranded on the default branch.
  await selfHealMilestoneBranches({
    repos,
    ghCommandFn: runGhCommand,
    defaultBranchFn: getRepoDefaultBranch,
    ensureBranchFn: async (repo, milestoneBranch, defaultBranch) =>
      await ensureMilestoneBranchExists(
        milestoneBranch,
        defaultBranch,
        { cwd: `${workDir}/${repo.split("/")[1]}` },
        ensureDefaultBranchCurrent,
      ),
    localCloneExistsFn,
    // Issue #2030: the pass runs in the maintenance lane; each repository's
    // clone is leased against the issue pool for the repair.
    leaseRepoFn: (repo) => acquireMaintenanceRepoLease(repo),
    // Issue #2220: the refusal sweep may only remove the labels this
    // deployment actually uses, which are operator-configurable.
    failureLabels: {
      failedLabel: config.failedLabel,
      failedOnceLabel: config.failedOnceLabel,
    },
    // Issue #2022: a fleet PR is not retargeted onto a milestone branch it
    // would conflict with. A dry run in the host's clone: fetch both refs,
    // then `merge-tree --write-tree`, which exits 1 on conflicts and writes
    // nothing to the working tree.
    mergeWouldConflictFn: async (repo, milestoneBranch, headRefName) => {
      const cwd = `${workDir}/${repo.split("/")[1]}`;
      try {
        assertSafeGitRef(milestoneBranch, "merge dry-run base");
        assertSafeGitRef(headRefName, "merge dry-run head");
        for (const ref of [milestoneBranch, headRefName]) {
          const fetched = await runGitCommand(buildFetchArgs("origin", ref), {
            cwd,
          });
          if (!fetched.ok || fetched.value.code !== 0) return null;
        }
        const tree = await runGitCommand(
          [
            "merge-tree",
            "--write-tree",
            "--end-of-options",
            `origin/${milestoneBranch}`,
            `origin/${headRefName}`,
          ],
          { cwd },
        );
        if (!tree.ok) return null;
        if (tree.value.code === 0) return false;
        if (tree.value.code === 1) return true;
        return null;
      } catch {
        return null;
      }
    },
    log: bindLogger(logger),
  });

  // Issue #5797: one hold per repository, taken by its pass's first gate call and
  // released when that pass ends. Later gate calls in the same pass reuse it.
  const repoBuildHolds = new Map<string, CargoBuildHold>();
  await syncMilestoneBranches({
    repos,
    ghCommandFn: runGhCommand,
    defaultBranchFn: getRepoDefaultBranch,
    // Issue #3178: a sync that merges is verified by the repository's own
    // build and test; below the host floor it waits. The clone's ephemeral
    // target dirs go when the pass ends rather than at the relaunch. Issue
    // #4326: over the ephemeral cargo budget the sync lands without the build.
    // Issue #5797: an admitted sync holds its headroom until the repository's
    // pass ends, so an agent admitted meanwhile does not count the same space.
    heavyBuildGateFn: (repo) => {
      const path = `${workDir}/${repo.split("/")[1]}`;
      let hold = repoBuildHolds.get(repo);
      if (hold === undefined) {
        hold = newCargoBuildHold(path);
        repoBuildHolds.set(repo, hold);
      }
      return heavyBuildAdmission(path, undefined, { hold });
    },
    releaseBuildHoldFn: async (repo) => {
      const hold = repoBuildHolds.get(repo);
      if (hold !== undefined) {
        await finishCargoBuildHold(hold, (level, line) => logger[level](line));
      }
      repoBuildHolds.delete(repo);
    },
    releaseBuildArtefactsFn: async (repo) => {
      if (!workVolumeTrimRefusedForLaunch()) return;
      const released = await releaseCheckoutTargetDirs(
        `${workDir}/${repo.split("/")[1]}`,
      );
      for (const error of released.errors) {
        logger.warn(
          `Could not release an ephemeral target dir of ${repo}: ${error} ` +
            `(Issue #3178)`,
        );
      }
    },
    syncBranchFn: (repo, milestoneBranch, defaultBranch, syncOptions) =>
      syncMilestoneBranchForSweep({
        repo,
        milestoneBranch,
        defaultBranch,
        syncOptions,
        workDir,
        config,
        logger,
      }),
    localCloneExistsFn,
    // Issue #2309: longest-behind first within each repository. The
    // measurement itself lives in `milestone_behind_count.ts`, where both its
    // failure paths are reachable from a test; a count that cannot be read is
    // returned as the failure git gave, never as a zero.
    behindCountFn: async (repo, milestoneBranch, defaultBranch) => {
      const { measureMilestoneBehindCount } = await import(
        "./milestone_behind_count.ts"
      );
      return await measureMilestoneBehindCount({
        milestoneBranch,
        defaultBranch,
        cwd: `${workDir}/${repo.split("/")[1]}`,
        log: (message: string) => logger.warn(message),
      });
    },
    // Issue #2030: lane lease per repository, and a cross-host claim per
    // branch so two hosts never resolve the same sync at once.
    leaseRepoFn: (repo) => acquireMaintenanceRepoLease(repo),
    claimSyncFn: (repo, milestoneBranch) =>
      claimMilestoneSync({
        milestoneBranch,
        options: { cwd: `${workDir}/${repo.split("/")[1]}` },
        hostLabel: getWorkerUniqueId(config.workerName),
      }),
    // Issue #2965: a takeover that already holds the PR lock owns the head.
    // The sync stands down rather than spending a second attempt beside it.
    prUpdateLockHeldFn: (repo, prNumber) =>
      prUpdateLockIsHeld(repo, prNumber, {
        ghCommandFn: runGhCommand,
        log: (message: string) => logger.warn(message),
        authorOptions: {
          fleetAuthors: resolveEffectiveFleetPrAuthors(
            config.fleetPrAuthors,
            config.serviceAccounts,
          ),
        },
      }),
    acquireHeadLockFn: async (repo, prNumber) => {
      const workerId = getWorkerUniqueId(config.workerName);
      const lock = await acquireBranchUpdateLock({
        repo,
        prNumber,
        workerId,
        ghCommandFn: runGhCommand,
        authorOptions: {
          fleetAuthors: resolveEffectiveFleetPrAuthors(
            config.fleetPrAuthors,
            config.serviceAccounts,
          ),
        },
        log: (message: string) => logger.warn(message),
        note: `🔀 Syncing the milestone branch (worker \`${workerId}\`).`,
      });
      if (
        !lock.ok || !lock.value.acquired ||
        lock.value.lockCommentId === undefined
      ) {
        return { acquired: false, release: () => Promise.resolve() };
      }
      const lockCommentId = lock.value.lockCommentId;
      const renewal = startBranchUpdateLockRenewal({
        repo,
        lockCommentId,
        workerId,
        ghCommandFn: runGhCommand,
        note: `🔀 Syncing the milestone branch (worker \`${workerId}\`).`,
        onError: (message: string) =>
          logger.warn(
            `milestone_sync_lock=renew-failed ${message}`,
            { repo, prNumber },
          ),
      });
      return {
        acquired: true,
        release: async () => {
          renewal.stop();
          await releaseBranchUpdateLock({
            repo,
            prNumber,
            lockCommentId,
            ghCommandFn: runGhCommand,
          });
        },
      };
    },
    dedupAuthors: {
      fleetAuthors: resolveEffectiveFleetPrAuthors(
        config.fleetPrAuthors,
        config.serviceAccounts,
      ),
    },
    releaseSyncClaimFn: async (repo, milestoneBranch) => {
      const released = await releaseMilestoneSyncClaim(milestoneBranch, {
        cwd: `${workDir}/${repo.split("/")[1]}`,
      });
      if (!released.ok) {
        logger.warn(
          "Milestone sync claim could not be released; it expires by TTL " +
            "(Issue #2030)",
          { repo, milestoneBranch, reason: released.reason },
        );
      }
    },
    log: bindLogger(logger),
    // Issue #1776: the cadence signal — one `git rev-parse` per repo, so a
    // cycle in which the default tip did not move syncs nothing.
    defaultTipShaFn: (repo, defaultBranch) =>
      readLocalDefaultTip(defaultBranch, `${workDir}/${repo.split("/")[1]}`),
    // Issue #4260: every failed sync leaves a forensic self-heal record,
    // and a branch stuck for consecutive cycles escalates once to its
    // tracking issue (proposal 2).
    emitSelfHealEvent: (event) => emitSelfHealEventAuto(event),
    streakPath: milestoneSyncStreakPath(workDir),
    cursorPath: milestoneSyncCursorPath(workDir),
    // Issue #1778: the conflict ledger's pacing and the one-agent-per-cycle
    // bound both read the handler's own budget. The agent timeout stated
    // here is the one `runMergeConflictAgent` is bound to above, so a rung
    // is never started on a promise the watchdog then breaks (#1693).
    ...(deadlineEpochMs !== undefined ? { deadlineEpochMs } : {}),
    agentTimeoutMs: config.claudeTimeout * 1000,
    // PR #4344 review: the sync's own merge gate judges a rebuilt tree in the
    // same clone before it is delivered.
    rebuildGateFn: async (repo) => {
      const { checkMergedTree } = await import("./milestone_merge_gate.ts");
      return checkMergedTree(`${workDir}/${repo.split("/")[1]}`);
    },
    // Issue #1781: the default roll-back runs executeRollback in the
    // same clone the sync just used.
    rollbackGitFn: async (repo, args) => {
      const { runGitCommand } = await import("./git_timeout.ts");
      const cwd = `${workDir}/${repo.split("/")[1]}`;
      const result = await runGitCommand(args, { cwd });
      if (!result.ok) {
        return { code: 1, stdout: "", stderr: result.error.message };
      }
      return {
        code: result.value.code,
        stdout: result.value.stdout,
        stderr: result.value.stderr,
      };
    },
  });
}

/** Helper: check and handle milestone completions using lib function. */
async function checkAndHandleMilestoneCompletionsFn(
  repos: string[],
  logger: Logger,
  serviceAccounts: string[],
  repoConfigs: Record<string, RepoConfig> | undefined,
  fleetAuthors: readonly string[],
  refusedLabels: readonly string[],
  cache?: IssueCache,
  trustedAuthorsForRepo?: (repo: string) => readonly string[],
): Promise<void> {
  const { checkAndHandleMilestoneCompletions } = await import(
    "./milestone_completion.ts"
  );
  const { getGithubUser } = await import("./claude_runner.ts");
  const result = await checkAndHandleMilestoneCompletions({
    repos,
    refusedLabels,
    trustedAuthorsForRepo,
    ghCommandFn: runGhCommand,
    defaultBranchFn: getRepoDefaultBranch,
    cache,
    // Issue #3528: re-check the live `gh` login against the service-account
    // allowlist before any milestone write.
    serviceAccounts,
    resolveActualLogin: async () => {
      const r = await getGithubUser();
      return r.ok ? r.value : null;
    },
    // Issue #2458: the summary PR is armed at creation, so it honours the
    // same `skip_auto_merge` setting the Auto-Merge sweep honours.
    skipAutoMerge: (repo: string) =>
      getRepoConfig(repoConfigs, repo, "skipAutoMerge") === "true",
    // Issue #1082: the same push-capable fleet logins the Auto-Merge sweep
    // passes, so the summary PR's gated direct merge on an unprotected
    // default branch can read a genuine outside approval.
    fleetAuthors,
    log: bindLogger(logger),
  });
  // Fail loud — never let an identity mismatch (ok: false) be silently
  // dropped by ignoring the returned Result (Issue #3528).
  if (!result.ok) {
    throw result.error;
  }
}

/** Helper: scan for stale workflow issues using lib function (Issue #1240). */
async function scanStaleWorkflowIssuesFn(
  repos: string[],
  config: WorkerConfig,
  logger: Logger,
  shouldShutdown: () => boolean,
  issueCache: IssueCache,
): Promise<void> {
  const {
    scanForStaleWorkflowIssues,
    STALE_WORKFLOW_DEFAULTS,
  } = await import("./stale_workflow_detector.ts");
  const { fetchIssuesByLabel } = await import("./issue_query.ts");

  const ghClient = createGitHubClient(logger);

  // Issue #1784: route through the shared `issues_all` cache so stale-
  // workflow no longer fires its own per-label `gh issue list` for every
  // repo on every iteration. The cache's projection now includes
  // `updatedAt` (see `fetchAllIssues`), which is the only field stale-
  // workflow needs beyond what was already cached.
  const listIssuesByLabel = async (
    repo: string,
    label: string,
  ): Promise<Array<import("../types.ts").GitHubIssue>> => {
    const issues = await fetchIssuesByLabel(repo, label, issueCache);
    return issues.map((i) => ({
      number: i.number,
      title: i.title,
      body: i.body ?? "",
      labels: i.labels,
      author: i.author,
      assignees: i.assignees,
      createdAt: i.createdAt,
      updatedAt: i.updatedAt ?? "",
    }));
  };

  await scanForStaleWorkflowIssues(
    {
      repos,
      // Issue #2031: needs-clarification reminder/close branch retired.
      labels: {
        failed: config.failedLabel ?? "failed",
        failedOnce: config.failedOnceLabel ?? "failed-once",
        planning: config.planningLabel ?? "planning",
      },
      thresholds: {
        failedDiagnosticDays: config.staleFailedDiagnosticDays ??
          STALE_WORKFLOW_DEFAULTS.failedDiagnosticDays,
        planningWarningDays: config.stalePlanningWarningDays ??
          STALE_WORKFLOW_DEFAULTS.planningWarningDays,
      },
    },
    {
      listIssuesByLabel,
      getIssueComments: (repo, issueNumber) =>
        ghClient.getIssueComments(repo, issueNumber),
      postComment: async (repo, issueNumber, body) => {
        // Adapter: drop the GitHubComment return value so the
        // StaleWorkflowDeps shape (Promise<void>) is satisfied.
        await ghClient.postComment(repo, issueNumber, body);
      },
      closeIssue: async (repo, issueNumber) => {
        await runGhCommand([
          "issue",
          "close",
          String(issueNumber),
          "--repo",
          repo,
        ]);
      },
      log: bindLogger(logger),
      now: () => Date.now(),
      nowSeconds: () => Math.floor(Date.now() / 1000),
      shouldShutdown,
      sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
      getRateLimitReset: async () => {
        const raw = await runGhCommand(["api", "rate_limit"]);
        const parsed = JSON.parse(raw) as {
          resources?: {
            graphql?: { reset?: number };
            core?: { reset?: number };
          };
        };
        const reset = parsed.resources?.graphql?.reset ??
          parsed.resources?.core?.reset;
        if (typeof reset !== "number" || !Number.isFinite(reset)) {
          return Math.floor(Date.now() / 1000) + 3600;
        }
        return reset;
      },
    },
  );
}

/**
 * The agent request for a PR-phase custom-label run (priority 1.87). It
 * carries `repo` so the agent's own `git push` runs that repo's pre-flight
 * through the pre-push hook (Issue #3394).
 */
export function buildCustomPrAgentRequest(input: {
  repo: string;
  baseBranch?: string;
  parts: PromptParts;
  timeoutSeconds: number;
  noOutputTimeout: number;
  cwd: string;
  logger: Logger;
}) {
  return {
    prompt: input.parts.prompt,
    systemPrompt: input.parts.systemPrompt,
    timeoutSeconds: input.timeoutSeconds,
    noOutputTimeout: input.noOutputTimeout,
    phase: "pr_feedback" as const,
    repo: input.repo,
    ciCargoCompareRef: prBaseCompareRef(input.baseBranch),
    cwd: input.cwd,
    logger: input.logger,
  };
}

// ---------------------------------------------------------------------------
// Disk-check helpers (Issue #2000)
// ---------------------------------------------------------------------------

/**
 * Build the {@link DiskCheckOptions} for the production disk-cleanup call.
 *
 * Wires both the aggressive threshold (90%) and the gentle threshold (80%)
 * so the two-tier policy from Issue #1499 engages from the main loop.
 */
export function buildProductionDiskCheckOptions(
  workDir: string,
): DiskCheckOptions {
  return {
    workDir,
    threshold: DEFAULT_DISK_CLEANUP_THRESHOLD,
    gentleThreshold: DEFAULT_DISK_CLEANUP_GENTLE_THRESHOLD,
  };
}

/** Shape returned by {@link runProductionDiskCheck}. */
export interface ProductionDiskCheckOutcome {
  result: { ok: true; value: undefined } | { ok: false; error: Error };
  detail: DiskCheckResult;
}

/**
 * Run the two-tier disk-cleanup check for the given work directory.
 *
 * @param workDir  The root work directory to check.
 * @param runner   Injected runner (defaults to {@link checkAndCleanupDiskSpace}).
 *                 Tests pass a fake here to avoid touching the filesystem.
 */
export async function runProductionDiskCheck(
  workDir: string,
  runner: (opts: DiskCheckOptions) => Promise<DiskCheckResult> =
    checkAndCleanupDiskSpace,
): Promise<ProductionDiskCheckOutcome> {
  const opts = buildProductionDiskCheckOptions(workDir);
  const detail = await runner(opts);

  if (detail.tier === "aggressive") {
    return {
      result: {
        ok: false,
        error: new Error(detail.message),
      },
      detail,
    };
  }

  return { result: { ok: true, value: undefined }, detail };
}
