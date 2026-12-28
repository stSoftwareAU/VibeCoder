import type { CheckEvidenceRef } from "./check_evidence.ts";
import type { BundleCompanion } from "./issue_bundling.ts";
import type { TokenEconomizerLaunch } from "./token_economizer_plugin.ts";
/**
 * Shared types for the issue worker phase pipeline.
 *
 * These types flow between the orchestrator in issue_worker.ts and
 * the individual phase modules under lib/phases/. Keeping them in a
 * separate file avoids circular imports between the orchestrator and
 * each phase module (Issue #1527).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type { RunFailureClassification } from "./run_outcome_classifier.ts";
import type { FailureCategory } from "./failure_diagnosis.ts";
import type { RunOutcome, RunTermination } from "./run_outcome.ts";
import type { WorkerConfig } from "../types.ts";
import type { CooldownFailureKind } from "./cooldown_state.ts";
import type { HeartbeatHandle } from "./heartbeat.ts";
import type { SessionResumeState } from "./session_resume.ts";
import type { JoinedStream } from "./stream_session.ts";
import type { FailedCheck, GenericFinding } from "./baseline_gate.ts";
import type { QualityGateAttemptOutcome } from "./issue_run_stats_comment.ts";
import type { GateStageOutcome } from "./gate_stage_outcome.ts";
import type { BumpInfo } from "./bump_deps.ts";
import type { PhaseClaudeResult } from "./phase_run_stats.ts";
import type { GraftContextResult } from "./graft_context.ts";
import type { CodegraphContextResult } from "./codegraph_context.ts";
import type { RtkOutputResult } from "./rtk_output.ts";
import type { TokenEconomizerRunStats } from "./token_economizer_run_stats.ts";
import type { AgentRefusalOutcome } from "./haiku_refusal_retry.ts";
import type { MemoryPressureReading } from "./memory_pressure.ts";
import type { ExtensionTelemetry } from "./timeout_extension_telemetry.ts";
import type { PreprReviewFinding } from "./prepr_review_record.ts";
import type { PreservedWip } from "./preserved_wip_branch.ts";
// Lost in the 1f2c10e merge into this milestone branch, leaving `deno check`
// red on a type this file still uses (added by Issue #806).
import type {
  CallbackRunTelemetry,
  TelemetryAbsentReason,
} from "./run_callbacks.ts";
import type { ImageReference } from "./untrusted_image_signal.ts";
import type { SecurityGateRunVerdict } from "./security_fix_gate_retry.ts";
import type { SummaryRuleRunVerdict } from "./summary_rule_gate_retry.ts";
import type { ScreenshotGateBlock } from "./screenshot_gate_retry.ts";
import type { PrBodyLengthBlock } from "./pr_body_length.ts";
import type { PostMergeReapproval } from "./reapproval_superseded_close.ts";
import type { PrePrVerifierRecord } from "./pre_pr_verifier_record.ts";

/** Data shared across phases within a single workOnIssue invocation. */
export interface IssueContext {
  repo: string;
  issueNumber: number;
  issueTitle: string;
  issueBody: string;
  issueLabels: string[];
  issueComments: string;
  /**
   * Boundary id whose per-comment headers inside `issueComments` are genuine
   * (Issue #3637). Set when `issueComments` came from
   * `prepareTrustAnnotatedComments`; absent for raw comment formatting. Prompt
   * builders use it to keep genuine trust headers intact through their own
   * sanitiser pass, so a forged header stays distinguishable.
   */
  commentBoundaryId?: string;
  /**
   * Image references an **untrusted** author put in the issue body
   * (Issue #1385), observed in TypeScript before the agent saw any of it.
   *
   * The agent's suspicious-image self-check asks the injection target to
   * report itself, and an image can instruct it to stay quiet; this cannot be
   * suppressed that way, so it is what `image_conclusion_gate.ts` withholds a
   * privileged conclusion on. Both routes into `workOnIssue` set it — the
   * `work-on-issue` command and the main loop's `processIssue` — because a
   * gate is only a control on the routes that observe. Empty for a trusted
   * author and for a body with no images; absent where nothing classified the
   * body (the label-route processors, tests), which a phase must read as
   * "not observed", never as "observed none".
   */
  untrustedImages?: readonly ImageReference[];
  githubUser: string;
  milestoneTitle?: string;
  /**
   * Trusted-author comments on the milestone parent, formatted by
   * `owner_direction.ts` (Issue #3205). Absent when the issue has no
   * milestone parent or the parent carries no owner direction.
   */
  parentOwnerDirection?: string;
  /**
   * The worker's per-claim revalidation record (Issue #5690), rendered by
   * `intent_revalidation.ts`: the commits dated since the issue opened
   * (by commit date, not merge time) that touch a file it names or INTENT.md.
   * Absent where no route computed it.
   */
  intentRevalidation?: string;
  /**
   * Small related issues this run also works and its PR also closes (Issue
   * #6281). Vetted in `processIssue` (open, no milestone, small, not a
   * routed issue, content approved) before the run starts; the setup phase
   * claims each and drops any it loses. Absent when bundling is off.
   */
  bundleCompanions?: BundleCompanion[];
  /** Milestone number (API ID) for session branching (Issue #1322). */
  milestoneNumber?: number;
  config: WorkerConfig;
  /**
   * Epoch-millisecond deadline of the current run cycle (Issue #4254).
   * When set, the execute phase bounds its Claude timeout so a claim taken
   * late in the cycle cannot run a full `claudeTimeout` past the planned
   * shutdown — one stuck run used to stretch a 3 h 46 m cycle to 11 h 30 m.
   * Absent (tests, CLI single-issue runs): the configured timeout stands.
   */
  cycleDeadlineEpochMs?: number;
  /**
   * Epoch-millisecond deadline at which the dispatch watchdog will abandon the
   * handler running this issue (Issue #58). Set by the priority dispatcher from
   * the very budget the watchdog arms, so the two cannot drift. Consumed by
   * post-publication work (the Failure-Detection self-repair) to stop cleanly
   * and defer what it cannot finish, instead of being killed mid-way. Absent
   * (tests, CLI single-issue runs): that work is unbounded, as before.
   */
  handlerDeadlineEpochMs?: number;
  /**
   * Absolute host path of the operator's custom prompt template (Issue #848,
   * part of #843). Set when a `custom_label_prompts` label dispatched this
   * run: the execute phase builds the prompt from that file instead of the
   * built-in `prompts/issue/` template, with everything else — the untrusted
   * fences, the boundary-integrity instruction, the branch/commit/PR flow —
   * unchanged. Absent for every other route, which behaves exactly as before.
   */
  customPromptPath?: string;
  /** The custom label that dispatched this run, named in errors (Issue #848). */
  customPromptLabel?: string;
  /**
   * Stable id of the lane running this issue (Issue #923) — `s1`, `s2`, or
   * `serial`. The setup phase gives the lane its own git worktree off the
   * shared clone, so two slots working one repository never share a working
   * tree, `HEAD`, the index, a Claude session or resume state. Absent (CLI
   * single-issue runs, tests): the shared clone, exactly as before.
   */
  laneId?: string;
  /** Production releases failures and landed skips after its final merge/failure decision (#3977). */
  deferTerminalRelease?: boolean;
}

/** Mutable state set by early phases, consumed by later phases. */
export interface PhaseState {
  branchName: string;
  baseBranch: string;
  defaultBranch: string;
  milestoneBranch?: string;
  repoPath: string;
  clarityStatus: "not_assessed" | "skipped" | "assessed_clear";
  claudeOutput: string;
  /**
   * Wall-clock start of the whole `work-on` run (Issue #3088). Set once when
   * the state is built. A later execute attempt resets `executeStartTime`
   * and must not move this.
   */
  runStartTime?: number;
  executeStartTime: number;
  baselineQualityPassed: boolean;
  baselineQualityOutput: string;
  /**
   * A phase has already applied the `failed-once` → `failed` ladder for this
   * run (Issue #1949). The quality-gate remediation phase does so with the
   * raw gate output, which is more useful than the phase reason — so the
   * main loop must not apply the ladder a second time, which would take the
   * issue from unlabelled to permanently `failed` in a single run.
   */
  failureLadderApplied?: boolean;
  /**
   * The claim the setup phase is taking (Issue #5128): its worker id, and
   * whether `claimIssue` has returned `claimed`. Lets a run whose setup missed
   * its deadline tell a claim it holds from one it never took.
   */
  setupClaim?: { workerId: string; won: boolean };
  /**
   * The setup phase missed its deadline and was abandoned (Issue #5128).
   * Setup checks it at each step boundary and returns without a further side
   * effect.
   */
  setupAbandoned?: boolean;
  /**
   * The run itself released (or will release) the claim when it ended on the
   * setup deadline (Issue #5128), so a late `claimIssue` must not release it
   * a second time.
   */
  setupClaimReleasedByRun?: boolean;
  /**
   * Check-agnostic diffable findings captured during the baseline quality
   * check (Issue #2604). Populated by `workOnIssueBaselineQuality` and
   * consumed by the post-Claude quality gate to compute a generic
   * baseline-aware bypass across mermaid, markdownlint, and the docs
   * prompt-version check. `undefined` when baseline capture was not
   * attempted; an empty array when no diffable findings were present.
   */
  baselineGateFindings?: GenericFinding[];
  /**
   * The checks that failed on the untouched tree, with what each printed
   * (Issue #1852). Populated by `workOnIssueBaselineQuality` and read by the
   * post-Claude gate to tell a failure the repository already had from one
   * this run introduced. `undefined` when no baseline outcome was captured,
   * or when it came from a cache entry written before this comparison
   * existed — the gate then behaves exactly as it did before.
   */
  baselineFailedChecks?: FailedCheck[];
  /**
   * Seconds the baseline quality gate took on this repository this run
   * (Issue #1138). The execute phase quotes it in the agent's quality
   * instructions, so the agent can weigh the gate against the run budget it
   * has left instead of against a fleet-wide assumption. `undefined` when the
   * gate did not actually run — a reused baseline or a gate that errored has
   * no duration to report.
   */
  baselineQualityDurationSeconds?: number;
  /**
   * What the post-change quality gate did this run (Issue #2345) — passed on
   * its first attempt, passed after the single remediation cycle, or failed.
   * Set by `workOnIssueQualityGate`; read by the completion phase, which
   * renders it on the run-stats comment so the pilot's first-attempt pass rate
   * is readable on the issue rather than only in the host's worker log.
   * `undefined` when the run never reached the gate.
   */
  qualityGateOutcome?: QualityGateAttemptOutcome;
  /**
   * The stage outcomes (passed, skipped with reason, failed) of the latest
   * gate run in the quality-gate phase (Issue #3726). Rendered on the
   * run-stats comment so an audit can tell a skipped local stage from a
   * passed one. `undefined` when the gate did not complete a run.
   */
  qualityGateStages?: readonly GateStageOutcome[];
  /**
   * What the pre-PR verifier did on the latest completion attempt (Issue
   * #6277), rendered on the run-stats comment. `undefined` when the run never
   * reached it.
   */
  prePrVerifierRecord?: PrePrVerifierRecord;
  /**
   * Outcome of the per-repo `bump-deps.sh` phase (Issue #1613). Set by
   * `workOnIssueBumpDeps`. Consumed by the quality-gate audit (which
   * may flip the status to `rejected_by_audit`) and by the completion
   * phase, which posts a PR comment when the bump was rejected.
   */
  bumpInfo?: BumpInfo;
  heartbeatHandle?: HeartbeatHandle;
  /**
   * The bundled companions this run claimed, each with its own heartbeat
   * (Issue #6281). Set by the setup phase; the run's cleanup stops each
   * heartbeat and releases each claim. Absent when the run bundles nothing.
   */
  companionClaims?: (BundleCompanion & { heartbeat: HeartbeatHandle })[];
  /** Session resume state for CLI-level session continuity (Issue #1324). */
  sessionResumeState?: SessionResumeState;
  /**
   * The stream whose conversation {@link sessionResumeState} belongs to
   * (Issue #2333), and the provider slot it was taken from, set by the setup
   * phase when this run joined a stream.
   *
   * Its presence is what tells the execute phase to write the session it ends
   * up on back to the stream record: absent — a run kind that keeps a
   * per-issue session, or a stream that could not be resolved — no stream
   * record is read or written for this run.
   */
  streamSession?: JoinedStream;
  /**
   * True when setup resumed the issue branch from a prior attempt's WIP
   * checkpoint (Issue #4170). The execute phase tells the agent prior
   * progress exists so it continues rather than restarting.
   */
  resumedFromCheckpoint?: boolean;
  /**
   * Handover the interrupted run committed to the resumed branch (Issue #771),
   * as read from the checked-out tree by the setup phase. The execute phase
   * splices it into the prompt; absent when the branch carries no handover
   * file, which is every branch preserved before #769 shipped.
   */
  handoverNote?: string;
  /**
   * HEAD SHA captured immediately before the agent ran (Issue #148).
   *
   * The completion phase compares it with the branch tip to answer "did this
   * run advance the branch?" — a resumed claim that adds nothing must not
   * raise a PR from an earlier run's WIP commits alone. Absent when Claude
   * never ran or the capture failed; the gate then fails open.
   */
  executeStartHeadSha?: string;
  /**
   * Per-phase in-process infrastructure retry counter (Issue #1550).
   *
   * Tracks how many times each phase has already been retried in-process for
   * an infrastructure-category failure within the current workOnIssue
   * invocation. Each phase is capped at one retry — see `infra_retry.ts`.
   */
  infraRetryCounts?: Record<string, number>;
  /** A failed post-PR ready step must not replay completion's side effects. */
  completionDraftReadyFailed?: boolean;
  /**
   * True once the execute phase has discarded a resumed session the agent CLI
   * refused as `Prompt is too long` and retried on a fresh one (Issue #2682).
   * Caps that uncounted retry at one per `workOnIssue` invocation.
   */
  promptTooLongRetried?: boolean;
  /**
   * Memory-pressure reading taken when the execute run was SIGKILLed
   * (Issue #4374). Set by the killed branch of the execute phase for the
   * most recent attempt; the #1550 retry wrapper refuses to retry a kill
   * whose reading is `high` — the retry re-runs the same workload into the
   * same memory. Cleared at the start of each attempt.
   */
  lastKillMemoryPressure?: MemoryPressureReading;
  /**
   * What the re-armable deadline did to the execute run (Issue #768). Set by
   * the timeout branch of the execute phase, and carried onto the run outcome
   * so the claim-release comment names the extensions granted and why the
   * last check was refused. Absent when the progress extension was not
   * active for the run.
   */
  extensionTelemetry?: ExtensionTelemetry;
  /**
   * Completed Claude invocations from the execute phase (Issue #3756).
   *
   * A `work-on` issue is auto-closed by its merged PR with no worker attached,
   * so the cost/model stats comment is posted at PR-raise time instead. The
   * execute phase records each invocation here (there can be more than one —
   * the #1550 infrastructure retry re-runs it) and the completion phase posts
   * the aggregate. Absent when Claude never ran.
   */
  claudeRunStats?: PhaseClaudeResult[];
  /** Stable assignment carried to every PR this issue raises (Issue #3720). */
  assignmentId?: string;
  /**
   * What the Graft repo-context collection did for this run (Issue #2102,
   * part of #2060).
   *
   * Set by the execute phase beside {@link PhaseState.claudeRunStats}, and
   * read by the run-stats comment (Issue #2105) and by
   * {@link WorkOnIssueResult.graftContext}, which carries it to the post-run
   * callback context (Issue #2104). Absent when the run never reached the
   * collection — the callback block reports that as `off` against the host's
   * real switch setting.
   */
  graftContext?: GraftContextResult;
  /**
   * What this run's CodeGraph step produced (Issue #2159, part of #2145).
   *
   * Set by the execute phase beside {@link claudeRunStats}, and for the same
   * reason: the trial's figures — status, index seconds, node and
   * relationship counts, and the `codegraph_explore` queries the agent made —
   * are read after the run, by a reader with no handle on the phase body.
   */
  codegraphContext?: CodegraphContextResult;
  /**
   * What this run's RTK shell-output filtering produced (Issue #2383, part of
   * #2328).
   *
   * Set by the execute phase for the same reason as {@link codegraphContext}:
   * the trial's figures — the switch setting, the status, and the tokens the
   * filter saved — are read after the run by a reader with no handle on the
   * phase body.
   */
  rtkOutput?: RtkOutputResult;
  /**
   * What TokenEconomizer did in this run and what it cost (Issue #4958, part
   * of #4953).
   *
   * Set by the execute phase once its agent invocations have finished, from
   * the plugin's own state; absent when the run ended before the agent spawned.
   * The run-stats comment and the post-run callback read it after the run.
   */
  tokenEconomizerRun?: TokenEconomizerRunStats;
  /**
   * Every `TOKENECONOMIZER_HOME` a launch in this run used (Issue #4958),
   * deduplicated, in launch order. Held for the whole run, not per execute
   * body: an in-process retry re-runs the body, and
   * {@link tokenEconomizerRun} must sum every attempt's plugin state.
   */
  tokenEconomizerHomes?: string[];
  /** Launch identities retain actual pull/push outcomes across retries. */
  tokenEconomizerLaunches?: TokenEconomizerLaunch[];
  /**
   * A safety refusal the execute phase saw and what the one sonnet retry did
   * (Issue #3406). Once set, every later execute attempt in this run resolves
   * its sub-agent tier to `REFUSAL_RETRY_TIER`. Absent on a run with no
   * refusal.
   */
  agentRefusal?: AgentRefusalOutcome;
  /**
   * The PR this run raised or recovered (Issue #4325): set by the
   * completion phase so the run outcome can name it at claim release.
   */
  prUrl?: string;
  prNumber?: number;
  /**
   * Where an interrupted run's work was preserved (Issue #770). Set by
   * `preserveRunWip` only when the work is genuinely on the pushed branch, and
   * read at claim release so the comment names that branch (and the handover
   * file on it) instead of a generic "WIP preserved".
   */
  preservedWip?: PreservedWip;
  /**
   * Fingerprint of a resumed branch this run left unchanged (Issue #5726),
   * set by `preserveRunWip` when there was nothing to preserve. Carried onto
   * the `no_pr` outcome so the attempt tally shows the run made no progress.
   */
  workFingerprint?: string;
  /**
   * Security-fix gate verdicts observed during THIS run (Issue #1575), oldest
   * first.
   *
   * The completion phase appends one entry per block. The first entry triggers
   * the in-run retry — a fresh agent invocation carrying the verdict, then the
   * quality gate and the completion gates again — so a single false block no
   * longer costs the whole run. A second entry ends the run in `failure`, and
   * one comment carries both verdicts.
   */
  securityGateBlocks?: SecurityGateRunVerdict[];
  /**
   * PR-summary rule verdicts observed during THIS run (Issue #2189), oldest
   * first — closure, independent review and reproduction alike.
   *
   * The completion phase appends the run's first entry whether or not a PR
   * already exists for this run's branch — an agent-raised PR gets the same
   * in-run recovery turn a no-PR run gets, rather than being finalised
   * straight off that first block (Issue #3163). A second (or later) entry is
   * appended only when there is still no PR; when a PR exists a later block
   * finalises it instead. The first entry triggers the in-run recovery — one
   * agent invocation carrying the gate's own remediation comment, then the
   * quality gate and the completion gates again — so a documentation
   * shortfall no longer costs a whole run. A later report does not fail the
   * run: the pull request is raised and what the completion re-run reports is
   * one comment for the reviewer (Issue #4234).
   */
  summaryRuleBlocks?: SummaryRuleRunVerdict[];
  /**
   * Completion-gate findings the re-run reported after the one in-session
   * note (Issue #4234); they may include findings the agent was never given
   * (Issue #5656). Posted once on the pull request for the reviewer, joined
   * with {@link screenshotAdvisoryComment}. It never fails the run, adds a
   * label, or disarms auto-merge. When the note was undelivered
   * ({@link completionNoteUndelivered}) it holds the first report plus each
   * section only the re-run reported (Issue #5659).
   */
  completionAdvisoryComment?: string;
  /**
   * Set when the one in-session completion note never reached the agent,
   * because its recovery invocation was refused before it started (a host-disk
   * or cargo-budget park, Issue #5659). The reviewer comment then carries the
   * first report, and its intro says the run saw none of it.
   */
  completionNoteUndelivered?: boolean;
  /**
   * Screenshot evidence still missing after the one extra turn (Issue #4234).
   * Recorded once, apart from the summary-gate findings, and joined with
   * {@link completionAdvisoryComment} into the one reviewer comment.
   */
  screenshotAdvisoryComment?: string;
  /**
   * Review-style findings from the pre-PR verifier that
   * survived the in-run recovery (Issue #4236). The summary claim check
   * was removed (Issue #4234). The completion phase raises
   * the pull request and posts these as a change-request record instead of
   * failing the run. Absent when this run is not on that path.
   */
  preprReviewFindings?: PreprReviewFinding[];
  /**
   * The screenshot gate's verdict for THIS run (Issue #2960), when it has
   * blocked. Set by the completion phase on the first block; the in-run
   * recovery reads it, then clears it before the one extra agent turn runs,
   * so a second block in the same run fails as before rather than looping.
   */
  screenshotGateBlock?: ScreenshotGateBlock;
  /**
   * The screenshot gate's one extra agent turn (Issue #2960) has already been
   * tried this run. A later miss is recorded once on
   * {@link screenshotAdvisoryComment} and does not fail the run (Issue #4234).
   */
  screenshotRetryAttempted?: boolean;
  /**
   * The pre-push gate's one extra agent turn (Issue #4128) has already been
   * tried this run. Caps it at once per run across every gate call in the
   * completion phase — the first push and the retry push after push recovery.
   */
  prePushRetryAttempted?: boolean;
  /**
   * The record of the last pre-push gate that passed on a clean commit, for
   * the pre-PR verifier (Issue #6049). Cleared before each gate, so a failed
   * gate leaves none.
   */
  checkEvidence?: CheckEvidenceRef;
  /** Pre-push gates run so far; numbers this run's evidence records. */
  prePushGateRuns?: number;
  /**
   * The pull request body was over GitHub's limit (Issue #4359). Set on the
   * first observation; the summarise turn reads the prompt, then clears it
   * before the agent runs, so the re-run cannot ask a second time.
   */
  prBodyLengthBlock?: PrBodyLengthBlock;
  /**
   * The one summarise turn for an over-long pull request body (Issue #4359)
   * has already been tried. A body that is still over the limit is shortened
   * mechanically and the pull request is still raised.
   */
  prBodyLengthRetryAttempted?: boolean;
  /**
   * The trusted discovery label the merged-PR pre-check found added *after*
   * the linked PR merged (Issue #1862), when there was one.
   *
   * Set by `workOnIssueMergedPrPrecheck` on the path where the re-approval
   * stops it closing the issue (Issue #1618). Read once at the end of the
   * run: a re-approved issue whose fresh run then ended superseded had
   * nothing to do, so it is handed to a human instead of being re-claimed
   * every cycle. Absent on every other run, which behaves exactly as before.
   */
  postMergeReapproval?: PostMergeReapproval;
  /**
   * Short facts to state on the claim-release comment (Issue #210) —
   * currently a follow-up reference the agent named that does not exist.
   * Attached to whatever outcome the run produced, so a human sees the
   * mistake even on a run that raised a PR.
   */
  releaseNotes?: string[];
}

/** The stats-bearing fields of one invocation; the (large) output is never kept. */
function statsEntryOf(result: PhaseClaudeResult): PhaseClaudeResult {
  return {
    ...(result.runStats ? { runStats: result.runStats } : {}),
    ...(result.fallbackModel ? { fallbackModel: result.fallbackModel } : {}),
    ...(result.preflightDegraded
      ? {
        preflightDegraded: true,
        ...(result.preflightDegradedReason
          ? { preflightDegradedReason: result.preflightDegradedReason }
          : {}),
      }
      : {}),
    // Extension telemetry (Issue #4298) — the per-issue stats comment reports
    // how often the re-armable deadline fired.
    ...(result.extensions ? { extensions: result.extensions } : {}),
  };
}

/**
 * Record an execute-phase Claude invocation on the phase state for the
 * end-of-issue cost/model stats comment (Issue #3756).
 *
 * Copies only the stats-bearing fields so the (potentially large) Claude output
 * is not retained for the lifetime of the run. An orchestrated run's other
 * provider calls (Issue #4595) are recorded first, one entry each, so the
 * comment and the fleet figures cover the plan and executor spend too.
 */
export function recordClaudeRunStats(
  state: PhaseState,
  result: PhaseClaudeResult,
): void {
  state.claudeRunStats = [
    ...(state.claudeRunStats ?? []),
    ...(result.orchestrationCalls ?? []).map((call) => {
      const entry = statsEntryOf(call);
      // Earlier calls contribute spend only. The returned call continues to
      // drive executeWithRefusalRetry, as it did before orchestration stats.
      if (entry.runStats) {
        entry.runStats = { ...entry.runStats };
        delete entry.runStats.refusals;
      }
      return entry;
    }),
    statsEntryOf(result),
  ];
}

/** Result code from a phase function. */
export type PhaseResult =
  | { status: "continue" }
  | {
    status: "early_exit";
    reason: string;
    category: FailureCategory;
    /**
     * The phase ended the run without resolving the issue and without
     * failing (Issue #175) — a bounce. The orchestrator reports it as
     * {@link WorkOnIssueResult.expectedSkip} so the main loop cools the
     * issue down instead of counting it as a processed issue.
     */
    expectedSkip?: boolean;
    /**
     * Outcome the phase determined for itself (Issue #218) — used by the
     * superseded-by-a-merged-PR stop, whose outcome cannot be derived from
     * `success`/`reason` alone. The orchestrator carries it through to the
     * claim-release comment unchanged; absent, the outcome is derived as
     * before.
     */
    outcome?: RunOutcome;
    /**
     * The phase stopped because the claim was **refused** (Issue #1193), so
     * this run holds nothing to release. The fleet shares one GitHub login,
     * so releasing anyway strips the winner's assignee and clears its live
     * heartbeat marker. The orchestrator carries it out on
     * {@link WorkOnIssueResult.claimNotHeld}.
     */
    claimNotHeld?: true;
  }
  | {
    status: "failure";
    reason: string;
    category: FailureCategory;
    termination?: RunTermination;
    classification?: RunFailureClassification;
    categories?: readonly FailureCategory[];
  };

/** Result of the full workOnIssue orchestration. */
export type WorkOnIssueResult =
  & WorkOnIssueResultBase
  & (
    | { success: true; category?: FailureCategory }
    | { success: false; category: FailureCategory }
  );

interface WorkOnIssueResultBase {
  categories?: readonly FailureCategory[];
  classification?: RunFailureClassification;
  termination?: RunTermination;
  /** Ephemeral branch context for a final read before failure bookkeeping. */
  branchContext?:
    & Pick<
      PhaseState,
      "branchName" | "repoPath" | "defaultBranch" | "milestoneBranch"
    >
    & { reapproved: boolean };
  phase: string;
  reason: string;
  timings: Record<string, number>;
  /**
   * What the run achieved — PR link, failure diagnosis, or a deliberate
   * no-PR — for the claim-release comment (Issue #4325, part of #4291).
   */
  outcome?: RunOutcome;
  /**
   * The run neither resolved the issue nor failed (Issue #175): a
   * deliberate bounce, such as a merged-PR pre-check that cannot close the
   * issue because the merge never landed. The main loop treats it as a
   * skip — cooldown recorded, no failure tracking, not counted in
   * `WORKER_SUMMARY` — so one unresolvable issue cannot livelock the pool.
   */
  expectedSkip?: boolean;
  /**
   * Cool this skip down on the failure ladder rather than for the flat ten
   * minutes (Issue #5989). For a skip whose answer cannot change until somebody
   * outside the fleet acts, so asking again every few minutes is only churn.
   */
  skipCooldownKind?: CooldownFailureKind;
  /**
   * Token and cost telemetry summed across the run's agent invocations
   * (Issue #806), for the post-run callback context. Absent when no
   * invocation reported usage the worker could parse.
   */
  telemetry?: CallbackRunTelemetry;
  /**
   * Why telemetry is absent (Issue #1948). Present exactly when `telemetry`
   * is not, so a callback context never has neither.
   */
  telemetryAbsentReason?: TelemetryAbsentReason;
  /**
   * What the run's Graft repo-context collection did (Issue #2104, part of
   * #2060), lifted from {@link PhaseState.graftContext} so the main loop can
   * carry it into the post-run callback context.
   *
   * Present on every result the pipeline returns: a run that ended before the
   * collection reports `status: "off"` with `enabled` read from the host's
   * real switch, so an archive never mistakes an early exit on a Graft host
   * for a host that never opted in. Absent only when the run threw.
   */
  graftContext?: GraftContextResult;
  /**
   * The setup phase was refused the claim (Issue #1193): another host holds
   * the issue, so this run has nothing to release. The main loop passes it
   * to `releaseIssueClaim`, which then releases nothing — without it the
   * refused host unassigns the **winner** (one shared login) and clears the
   * winner's heartbeat marker, leaving a live run claimable by a third host.
   */
  claimNotHeld?: boolean;
  /**
   * A phase already applied the `failed-once` → `failed` ladder for this
   * failure (Issue #1949), so the main loop records the escalating cooldown
   * but leaves the labels alone.
   */
  ladderApplied?: boolean;
  /**
   * What this run's CodeGraph step produced (Issue #2162, part of #2145),
   * read from {@link PhaseState.codegraphContext} once the run is over so
   * the query tally is final. Carried to the post-run callback context.
   */
  codegraph?: CodegraphContextResult;
  /**
   * What this run's RTK preparation decided (Issue #2386, part of #2328),
   * read from {@link PhaseState.rtkOutput} once the run is over so the
   * saved-token figure is the recorded one. Carried to the post-run callback
   * context; absent on a run that ended before the preparation.
   */
  rtk?: RtkOutputResult;
  /**
   * What TokenEconomizer did in this run (Issue #4958), read from
   * {@link PhaseState.tokenEconomizerRun} once the run is over. Carried to the
   * post-run callback context.
   */
  tokenEconomizer?: TokenEconomizerRunStats;
  /**
   * Agent provider that served the run (Issue #5163), from
   * `servedRunProvider`: the one provider every agent launch through the
   * runner reported; the host's configured provider when the run launched no
   * agent; absent when a launch reported none, the launches reported several,
   * or the run never reported. Carried to the post-run callback context.
   */
  provider?: string;
}

/**
 * Whether a work result is a skip rather than a failure (Issue #175).
 *
 * A skip cools the issue down and is left out of the processed-issue count,
 * but never trips failure tracking or the circuit breaker. Two shapes qualify:
 *
 * - a phase that declared its own bounce via {@link WorkOnIssueResult.expectedSkip}
 *   — the merged-PR pre-check that cannot close an issue whose merge never
 *   landed; and
 * - the setup phase's claim rejections, which mean another worker holds the
 *   issue (or the claim churned) rather than that anything went wrong.
 */
export function isExpectedSkipResult(
  result: Pick<WorkOnIssueResult, "success" | "phase" | "reason"> & {
    expectedSkip?: boolean;
  },
): boolean {
  if (result.success) return false;
  if (result.expectedSkip === true) return true;
  return result.phase === "setup" &&
    (result.reason.startsWith("Issue not available:") ||
      result.reason === "claim_churn_escalation");
}
