/**
 * Phase 4 — Quality Gate (with remediation).
 *
 * Runs quality, tries one optional bump rollback when applicable, then
 * invokes Claude and reruns if the saved graph also fails. Bounded to an
 * initial check, one optional fallback check and one remediation cycle. Reports a detailed failure (with baseline
 * context) if the gate still fails after the fix attempt. Single
 * responsibility: ensure quality passes or record a diagnostic failure.
 *
 * Extracted from worker/deno/lib/issue_worker.ts (Issue #1527).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { issueRunCompareRef } from "../git_push.ts";
import type {
  IssueContext,
  PhaseResult,
  PhaseState,
} from "../issue_worker_types.ts";
import type { WorkerDeps } from "../issue_worker_wiring.ts";
import type { BumpInfo } from "../bump_deps.ts";
import {
  formatQualityFailureMessage,
  GATE_EXCERPT_HEAD_CHARS,
  GATE_EXCERPT_TAIL_CHARS,
} from "../quality_helpers.ts";
import { formatDetailedFailureMessage } from "../failure_message.ts";
import {
  formatGateStageOutcomes,
  type GateStageOutcome,
  stageOutcomesFrom,
} from "../gate_stage_outcome.ts";
import { redactedHeadTail } from "../redacted_text.ts";
import {
  DEPENDENCY_SELECTION_GATE_MARKER,
  detectFailureCategory,
  isInfrastructureFailure,
} from "../failure_diagnosis.ts";
import { shouldRetryInfrastructureFailure } from "../infra_retry.ts";
import {
  CARGO_BUILD_SKIPPED_FOR_MERGE,
  deferralSkipsCargoForMerge,
  HostDiskParkError,
  parkInFlightBuild,
} from "../heavy_build_gate.ts";
import { protectiveStopOf } from "../protective_stop.ts";
import { isBaselineAwareQualityGateEnabled } from "../baseline_aware_gate.ts";
import {
  decideGateBypass,
  decidePreExistingGateFailure,
  failedChecks,
  formatCarryoverFindings,
} from "../baseline_gate.ts";
import { expectedNoPrOutcome } from "../run_outcome.ts";
import { formatBaselineCarryoverNote } from "../quality_helpers.ts";
import { fenceQualityOutput } from "../untrusted_quality_output.ts";
import { buildBoundaryIntegrityInstruction } from "../prompt_delimiter.ts";
import { resolveComparableBaseRef } from "../git_base_ref.ts";
import { alreadyLandedPhaseResult } from "../claim_freshness.ts";
import { formatBeforeGate } from "../repo_formatters.ts";
import { AgentTurnLimitError } from "../claude_turn_limit.ts";
import { hostDiskInfrastructureFailure } from "../host_fault.ts";
import {
  GUEST_MEMORY_FLOOR_MARKER,
  GuestMemoryFloorError,
} from "../guest_memory_floor.ts";
import {
  releaseInterruptedRun,
  releaseRunAtFinishDeadline,
} from "./run_wip_preservation.ts";

/**
 * Result of a single quality-gate body pass — see `runQualityGateBody`.
 *
 * The body intentionally does NOT call `handleIssueFailure`. That call is
 * made only by the outer `workOnIssueQualityGate` after the in-process
 * infrastructure retry has been exhausted (Issue #1550).
 */
interface QualityGateBodyResult {
  phaseResult: PhaseResult;
  /** A policy stop cannot be converted into success by another gate or audit. */
  agentTurnLimit?: true;
  /**
   * If the quality gate ultimately failed, this is the raw quality-output
   * failure message (not the formatted reason) that should be passed to
   * `handleIssueFailure`. `undefined` when the phase succeeded or when the
   * failure is not from the quality gate itself (e.g. runQualityGate errored).
   */
  qualityFailureMessage?: string;
}

/**
 * The stage recorded when the cargo headroom is short with the host above its
 * floor (Issue #5739), so the run-stats comment says cargo was left to CI.
 */
const CARGO_DEFERRED_STAGE: GateStageOutcome = {
  name: "cargo builds",
  status: "SKIPPED",
  reason: `${CARGO_BUILD_SKIPPED_FOR_MERGE} (Issue #4326): the host is above ` +
    `its disk floor but short of the cargo headroom (Issue #5739)`,
};

/**
 * Release the run for a host-disk park at the quality gate, keeping the
 * agent's work on the issue branch (Issues #5077, #5739).
 */
function releaseHostDiskPark(
  ctx: IssueContext,
  state: PhaseState,
  deps: WorkerDeps,
  stop: HostDiskParkError,
): Promise<PhaseResult> {
  return releaseInterruptedRun(ctx, state, deps, {
    category: "host_disk",
    cause: "host-disk-park",
    prefix: stop.message,
    logMessage:
      "The host disk is below its floor at the quality gate; parking and " +
      "preserving the work for the next claim (Issue #5739)",
    agentStarted: true,
    error: stop,
  });
}

/** Characters of quality output carried into the fix prompt. */
const FIX_PROMPT_OUTPUT_CHARS = 2000;

/**
 * Head and tail budgets for the failure message's snippet (Issue #1852).
 * Their sum plus the elision marker stays inside the 500-character cap
 * `formatDetailedFailureMessage` applies, which cuts from the tail — a wider
 * excerpt would lose the head again at that sink.
 */
const SNIPPET_HEAD_CHARS = 200;
const SNIPPET_TAIL_CHARS = 280;

/**
 * Build the Claude fix prompt from failing `quality.sh` output (Issue #3706,
 * SEC-9ba5e2c704f1).
 *
 * The output tail used to be interpolated raw — no delimiter scrub, no secret
 * redaction, no fence — even though it is produced by tests, linters and build
 * tools on the branch under repair and routinely echoes credentials. It now
 * goes through the same chokepoint as the shell-driven remediation prompt, and
 * the boundary-integrity instruction naming this run's nonce is appended so the
 * fenced span is explicitly covered.
 *
 * The worker-authored framing (the focused new-findings override, the "fix all
 * failing checks" instruction) stays outside the fence — it is task
 * instruction, not data.
 *
 * @param qualityOutput - Raw stdout/stderr from the failing quality script
 * @param newFindingsPromptOverride - Focused findings framing, when available
 * @param boundaryId - Optional fixed boundary id (tests only)
 * @returns The fix prompt
 */
export function buildQualityFixPrompt(
  qualityOutput: string,
  newFindingsPromptOverride = "",
  boundaryId?: string,
): string {
  const { block, boundaryId: usedId } = fenceQualityOutput(
    qualityOutput.slice(-FIX_PROMPT_OUTPUT_CHARS),
    boundaryId,
  );
  const integrity = buildBoundaryIntegrityInstruction(usedId);

  if (newFindingsPromptOverride) {
    return `${newFindingsPromptOverride}

Full quality output for context (last ${FIX_PROMPT_OUTPUT_CHARS} chars):

${block}

${integrity}`;
  }

  return `The quality checks failed. The output is below.

${block}

Please fix all failing quality checks. Do not modify any test files unless they are testing code you changed.

${integrity}`;
}

/**
 * Run quality checks and attempt remediation if they fail.
 *
 * Runs the quality gate, and if it fails, runs Claude again with
 * fix instructions. Retries up to a configurable maximum.
 *
 * Issue #1550: Wraps the phase body with a bounded in-process retry for
 * infrastructure-category failures. Only invokes `handleIssueFailure`
 * after the retry has been exhausted (or was not applicable), so a
 * transient infrastructure blip on the first attempt does not apply the
 * `failed-once` label.
 *
 * Issue #2345: records `state.qualityGateOutcome` **once per run** — the first
 * call's outcome stands, so a recovery path that re-runs this phase cannot
 * relabel an implementation gate that needed remediation as a first-attempt
 * pass. Within one call the infrastructure retry's own gate result is the one
 * recorded, since that retry replaces the blipped run rather than following it.
 */
export async function workOnIssueQualityGate(
  ctx: IssueContext,
  state: PhaseState,
  deps: WorkerDeps,
): Promise<PhaseResult> {
  // Issue #2345: the gate this phase ran first is the implementation gate the
  // pilot's pass rate is read from. The in-run recovery paths
  // (`recoverFromSecurityGateBlock`, `recoverFromSummaryRuleBlock`) call this
  // phase again before the stats comment is posted, so an already-recorded
  // outcome is restored below rather than overwritten by a later gate.
  const recordedOutcome = state.qualityGateOutcome;

  let { phaseResult, qualityFailureMessage, agentTurnLimit } =
    await runQualityGateBody(
      ctx,
      state,
      deps,
    );

  if (
    phaseResult.status === "failure" &&
    phaseResult.category === "scheduled_release"
  ) {
    // A refused recovery is not a failed quality attempt. Do not retry the
    // gate or audit a dependency bump after the scheduled release.
    if (recordedOutcome) state.qualityGateOutcome = recordedOutcome;
    return phaseResult;
  }

  // A guest-memory stop is never retried in-process: another quality run
  // would start the same workload in the guest that just fell below its
  // floor (Issue #4815).
  const guestMemoryStop = phaseResult.status === "failure" &&
    phaseResult.reason.startsWith(GUEST_MEMORY_FLOOR_MARKER);
  if (phaseResult.status === "failure" && !agentTurnLimit && !guestMemoryStop) {
    // Only infrastructure-category quality failures qualify for the extra
    // in-process retry — real quality-check failures are not retried.
    // A host-disk stop is infrastructure, but another quality run would
    // write onto a full disk (Issue #4360). The category stays
    // internal_error so the issue is not charged failed-once.
    const category = phaseResult.category;
    if (
      isInfrastructureFailure(category) &&
      hostDiskInfrastructureFailure(phaseResult.reason) === null
    ) {
      const shouldRetry = await shouldRetryInfrastructureFailure(
        "quality_gate",
        qualityFailureMessage ?? phaseResult.reason,
        state,
        deps.logger,
        {
          category,
          backoffMs: ctx.config.infraRetryBackoffMs,
          cycleDeadlineEpochMs: ctx.cycleDeadlineEpochMs,
        },
      );
      if (shouldRetry) {
        ({ phaseResult, qualityFailureMessage, agentTurnLimit } =
          await runQualityGateBody(
            ctx,
            state,
            deps,
          ));
      }
    }
  }

  // Issue #1613: Dependency-bump audit gate. If the gate has ultimately
  // failed and a `bump-deps.sh` bump is still applied (the pre-repair
  // fallback in `runQualityGateBody` did not pass, or did not run), revert
  // the bump and re-run the gate once more. A repair commit made during
  // this run may only pass without the bump; the substantive change still
  // ships and the bump is recorded as `rejected_by_audit`.
  if (
    phaseResult.status === "failure" &&
    !agentTurnLimit &&
    !guestMemoryStop &&
    hostDiskInfrastructureFailure(phaseResult.reason) === null &&
    state.bumpInfo?.status === "applied"
  ) {
    const auditResult = await attemptBumpAudit(state, deps);
    if (auditResult !== null) {
      phaseResult = auditResult;
      qualityFailureMessage = undefined;
    }
  }

  if (phaseResult.status === "failure" && qualityFailureMessage !== undefined) {
    const landed = await alreadyLandedPhaseResult(
      ctx,
      state,
      deps,
      "quality_gate",
    );
    if (landed) {
      phaseResult = landed;
    } else {
      await deps.github.handleIssueFailure({
        repo: ctx.repo,
        issueNumber: ctx.issueNumber,
        githubUser: ctx.githubUser,
        failureMessage: qualityFailureMessage,
        // Issue #3445: the gate output is repository-authored, never a host fault.
        qualityGateOutput: true,
        category: phaseResult.category,
        labels: {
          failedLabel: ctx.config.failedLabel,
          failedOnceLabel: ctx.config.failedOnceLabel,
          // Issue #2031: clarification handoff is via needs-human.
          needsHumanLabel: ctx.config.needsHumanLabel,
          planningLabel: ctx.config.planningLabel,
          questionLabel: ctx.config.questionLabel,
        },
      });
      // Issue #1949: the main loop now applies the same ladder to every
      // non-transient coding failure. Tell it this one is already done, so a
      // single run cannot step the issue twice and land it on `failed`.
      state.failureLadderApplied = true;
    }
  }

  if (recordedOutcome) state.qualityGateOutcome = recordedOutcome;
  return phaseResult;
}

/**
 * Attempt the optional bump fallback before paid remediation (Issue #5751).
 *
 * Undoes the bump commit with `git revert`, re-runs `quality.sh` once, and:
 *
 * - On pass — flips `state.bumpInfo.status` to `rejected_by_audit`,
 *   records a rejection reason, and returns `{ status: "continue" }`
 *   so the substantive (pre-bump) change still ships — with the revert
 *   commit on top of the branch for the completion phase to push.
 * - On fail — drops the audit's own revert commit (which is the only
 *   commit made since `HEAD` was captured, and was never pushed) and
 *   returns `null` so the caller proceeds with normal failure handling.
 *
 * Why a revert and not `git reset --hard <beforeBumpSha>` (Issue #1714):
 * the reset also dropped every commit made AFTER the bump. Since the
 * remediation loop commits and pushes its fix run (Issue #1684) those
 * commits can already be on origin, so the reset left the local branch
 * *behind* origin — `pushUnpushedCommits` then had nothing to push and the
 * PR was raised from a remote head that still carried the bump the audit
 * had just rejected. A revert only ever moves history forward: every
 * published commit stays an ancestor of `HEAD`, the branch ends ahead of
 * origin, and the push that follows is a fast-forward.
 *
 * Returns `null` if the audit cannot run (no `beforeBumpSha`, the bump
 * commit cannot be identified, the revert does not apply cleanly, etc.)
 * so the calling failure path stays intact. A revert that conflicts is
 * aborted, leaving the tree exactly as it was — never a rewind.
 */
async function attemptBumpAudit(
  state: PhaseState,
  deps: WorkerDeps,
): Promise<PhaseResult | null> {
  const logger = deps.logger;
  const bumpInfo = state.bumpInfo;
  if (!bumpInfo || bumpInfo.status !== "applied" || !bumpInfo.beforeBumpSha) {
    return null;
  }

  const clean = await deps.git.runGitCommand(["status", "--porcelain"], {
    cwd: state.repoPath,
  });
  if (!clean.ok || clean.value.code !== 0 || clean.value.stdout.trim() !== "") {
    logger.warn(
      "bump audit: working tree is not verified clean; rollback refused",
    );
    return null;
  }

  // Capture HEAD now so we can restore on a failed audit. May include
  // Claude's remediation commits added on top of the bump.
  const currentHead = await deps.git.runGitCommand(
    ["rev-parse", "--verify", "HEAD"],
    { cwd: state.repoPath },
  );
  if (!currentHead.ok) {
    logger.warn("bump audit: cannot capture current HEAD, skipping audit", {
      error: currentHead.error.message,
    });
    return null;
  }
  const restoreSha = currentHead.value.stdout.trim();
  if (currentHead.value.code !== 0 || restoreSha === "") {
    logger.warn("bump audit: current HEAD is unverified; rollback refused");
    return null;
  }

  const bumpSha = await resolveBumpCommitSha(state, deps, bumpInfo);
  if (bumpSha === null) {
    return null;
  }

  logger.info("bump audit: reverting bump and re-running quality gate", {
    beforeBumpSha: bumpInfo.beforeBumpSha,
    bumpSha,
    currentHead: restoreSha,
  });

  // Undo the bump with a forward-moving revert commit (Issue #1714). Later
  // commits — including a pushed #1684 remediation commit — stay in place.
  const revert = await deps.git.runGitCommand(
    ["revert", "--no-edit", bumpSha],
    { cwd: state.repoPath },
  );
  if (!revert.ok || revert.value.code !== 0) {
    const error = revert.ok
      ? revert.value.stderr.trim() || `exit code ${revert.value.code}`
      : revert.error.message;
    logger.warn(
      "bump audit: git revert of the bump commit did not apply cleanly, skipping audit",
      { bumpSha, error },
    );
    // A conflicted revert leaves the index and tree mid-operation; abort it
    // so the caller's failure path sees the tree it had before the audit.
    await deps.git.runGitCommand(["revert", "--abort"], {
      cwd: state.repoPath,
    });
    return null;
  }

  // Re-run quality once — no remediation, no auto-fix. We only need a
  // pass/fail signal to attribute the failure to the bump or not.
  const recheck = await deps.quality.runQualityGate({
    scriptDir: state.repoPath,
    options: { strict: false, sequential: false, validatePrompts: false },
  });

  // The recheck's stages describe the reverted tree; they stand only when the
  // revert is kept. A bump that is not exonerated is re-applied below, so its
  // gate stages must still describe the failure being reported.
  const stagesBeforeRecheck = state.qualityGateStages;
  state.qualityGateStages = recheck.ok
    ? stageOutcomesFrom(recheck.value.checks)
    : [];
  const afterCheck = await deps.git.runGitCommand(["status", "--porcelain"], {
    cwd: state.repoPath,
  });
  if (
    !afterCheck.ok || afterCheck.value.code !== 0 ||
    afterCheck.value.stdout.trim() !== ""
  ) {
    return {
      status: "failure",
      // Not `internal_error`: that category is retried in-process as
      // infrastructure, which would re-enter the audit on a tree it refused.
      category: "dependency_selection",
      reason:
        `${DEPENDENCY_SELECTION_GATE_MARKER}: the fallback quality check left an unverified or dirty working tree; automatic restoration refused`,
    };
  }
  const passedWithoutBump = recheck.ok && recheck.value.passed;

  if (passedWithoutBump) {
    logger.warn(
      "bump audit: quality passes without the bump — accepting reverted state",
      { files: bumpInfo.files.length },
    );
    state.bumpInfo = {
      ...bumpInfo,
      status: "rejected_by_audit",
      rejectionReason:
        "Quality gate failed with the bump applied but passed once it was reverted. The bump has been dropped from this PR.",
    };
    return { status: "continue" };
  }

  // Audit did not exonerate the bump. Drop the audit's own revert commit
  // so the caller's failure-reporting machinery sees the same tree it would
  // have seen without the audit. This reset only discards the revert made
  // above — `restoreSha` is the head the branch had before the audit, so
  // nothing that was ever pushed is rewound (Issue #1714).
  logger.info("bump audit: quality still fails without bump, restoring HEAD");
  state.qualityGateStages = stagesBeforeRecheck;
  const restore = await deps.git.runGitCommand(
    ["reset", "--hard", restoreSha],
    { cwd: state.repoPath },
  );
  if (!restore.ok || restore.value.code !== 0) {
    return {
      status: "failure",
      category: "dependency_selection",
      reason:
        `${DEPENDENCY_SELECTION_GATE_MARKER}: the fallback could not restore the pre-audit HEAD; automatic repair stopped`,
    };
  }
  return null;
}

/**
 * The commit the audit reverts (Issue #1714).
 *
 * `runBumpDeps` records the bump commit as `bumpInfo.sha`. When that is
 * missing, the bump is the first commit after `beforeBumpSha` on the
 * current branch — `bump-deps.sh` commits immediately after the SHA is
 * captured, so nothing else can sit between them. Returns `null`, with a
 * warning, when no such commit exists: the audit then does not run rather
 * than reverting the wrong commit.
 */
async function resolveBumpCommitSha(
  state: PhaseState,
  deps: WorkerDeps,
  bumpInfo: BumpInfo,
): Promise<string | null> {
  if (bumpInfo.sha) return bumpInfo.sha;

  const listed = await deps.git.runGitCommand(
    [
      "rev-list",
      "--reverse",
      "--ancestry-path",
      `${bumpInfo.beforeBumpSha}..HEAD`,
    ],
    { cwd: state.repoPath },
  );
  const first = listed.ok && listed.value.code === 0
    ? listed.value.stdout.trim().split("\n")[0]?.trim() ?? ""
    : "";
  if (!first) {
    deps.logger.warn(
      "bump audit: cannot identify the bump commit after beforeBumpSha, skipping audit",
      {
        beforeBumpSha: bumpInfo.beforeBumpSha,
        error: listed.ok
          ? listed.value.stderr.trim() || undefined
          : listed.error.message,
      },
    );
    return null;
  }
  return first;
}

/**
 * The PR base the formatters scope the branch's changes against — the one the
 * completion phase's pre-push gate uses. Undefined when it cannot be
 * resolved, which narrows the formatters to commits on no remote, as the
 * gate's own fallback does. Never throws.
 */
async function resolveFormatBase(
  state: PhaseState,
  deps: WorkerDeps,
): Promise<string | undefined> {
  try {
    const base = await resolveComparableBaseRef(
      deps.git.runGitCommand,
      state.milestoneBranch ?? state.defaultBranch,
      { cwd: state.repoPath },
    );
    return base.ok ? base.value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Single-pass quality gate logic — tries optional rollback before one Claude fix attempt
 * if the first run fails. Returns the phase outcome plus, when the gate
 * itself failed, the raw quality-output failure message for
 * `handleIssueFailure`. Does NOT call `handleIssueFailure` itself; that is
 * the outer wrapper's responsibility (Issue #1550).
 *
 * Every exit records `state.qualityGateOutcome` (Issue #2345) — the attempt the
 * gate passed on, or `failed` — so the completion phase can report it on the
 * run-stats comment instead of leaving it in the host's private worker log.
 */
async function runQualityGateBody(
  ctx: IssueContext,
  state: PhaseState,
  deps: WorkerDeps,
): Promise<QualityGateBodyResult> {
  const { repo, config } = ctx;
  const logger = deps.logger;
  const maxAttempts = 2; // Initial check + 1 fix attempt

  // Below the floor no build step starts, and the park is the host's fault,
  // not a failed gate (Issue #4360). The agent has already produced the work,
  // so the run is released through the protective stop that keeps it on the
  // issue branch, as the execute phase does (Issues #5077, #5739).
  const park = await (deps.quality.parkBuild ?? parkInFlightBuild)(
    state.repoPath,
  );
  if (park && !deferralSkipsCargoForMerge(park)) {
    return {
      phaseResult: await releaseHostDiskPark(
        ctx,
        state,
        deps,
        new HostDiskParkError(park, true),
      ),
    };
  }
  // Above the floor and short only of the cargo headroom: this gate runs no
  // cargo build (cargo runs in the pre-push gate and in CI), so it runs as
  // usual and records the cargo builds as deferred to CI, as a merge-only sync
  // does (Issues #4326, #5739). The PR is raised and CI is the cargo gate.
  if (park) {
    logger.warn(
      `Cargo headroom is short with the host above its floor; the quality ` +
        `gate runs without cargo builds and ${CARGO_BUILD_SKIPPED_FOR_MERGE} ` +
        `(Issue #5739): ${park}`,
      { repo },
    );
  }

  // Holds a focused Claude retry prompt when the post-Claude run only
  // introduced specific new diffable findings versus the baseline
  // (Issue #1549). When non-empty, supplied to Claude in place of the
  // raw quality output so Claude focuses on what it actually broke.
  let newFindingsPromptOverride = "";
  // Captures the diff carryover for the failure message when the gate
  // ultimately fails — helps reviewers see what was pre-existing.
  let lastDiffCarryover = 0;

  // Issue #2345: the gate has not passed until it says so. Recorded up front so
  // every exit below — including one nobody anticipated — reports `failed`
  // rather than leaving the run-stats comment silent about a gate that ran.
  // The two passing exits overwrite it with the attempt they passed on.
  state.qualityGateOutcome = { status: "failed" };
  // Issue #3726: stages from an earlier run must not outlive a gate that
  // errors before reporting its own.
  delete state.qualityGateStages;

  // The repo's own formatters first, before every attempt (part of #2932):
  // a formatting-only miss is fixed and committed rather than spending the
  // agent's remediation round on it. Same files the pre-push gate checks.
  // Agent-authored Markdown stays unformatted; the worker's archive notes are
  // formatted afterwards. A formatter that fails or throws is logged and the
  // gate still reports the problem.
  const formatBase = await resolveFormatBase(state, deps);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await formatBeforeGate(deps, state.repoPath, formatBase);
    const qualityResult = await deps.quality.runQualityGate({
      scriptDir: state.repoPath,
      options: { strict: false, sequential: false, validatePrompts: false },
    });

    if (!qualityResult.ok) {
      return {
        phaseResult: {
          category: "internal_error",
          status: "failure",
          reason: `Quality gate error: ${qualityResult.error.message}`,
        },
      };
    }

    // Issue #3726: what each stage did, so an audit can tell a skipped stage
    // from a passed one.
    state.qualityGateStages = [
      ...stageOutcomesFrom(qualityResult.value.checks),
      ...(park ? [CARGO_DEFERRED_STAGE] : []),
    ];
    logger.info("Quality gate stage outcomes", {
      attempt,
      stages: formatGateStageOutcomes(state.qualityGateStages),
    });

    if (qualityResult.value.passed) {
      logger.info("Quality gate passed", { attempt });
      state.qualityGateOutcome = { status: "passed", attempt };
      return { phaseResult: { status: "continue" } };
    }

    // Generic baseline-aware bypass (Issue #2604): when every current
    // diffable finding (mermaid, markdownlint, workflow hygiene — Issue
    // #1641) was already present at baseline, treat the gate as passed so a
    // pre-existing residue in an untouched artefact does not consume a
    // `failed-once` attempt. Reasoning over ALL failing checks at once
    // also closes the shellcheck-only hole (Issue #1549): a genuinely-new
    // non-shellcheck failure is never waved through. Only invoke the
    // (subprocess-heavy) capture when the feature is enabled.
    if (isBaselineAwareQualityGateEnabled(config, repo)) {
      const failingChecks = qualityResult.value.checks
        .filter((c) => c.status === "FAILED")
        .map((c) => c.name);
      const currentFindings = await deps.quality.collectDiffableGateFindings(
        state.repoPath,
      );
      const decision = decideGateBypass(
        state.baselineGateFindings ?? [],
        currentFindings,
        failingChecks,
      );
      if (decision.bypass) {
        logger.warn(
          "Quality gate bypassed — every current diffable finding was already present on the baseline",
          {
            preExistingCount: decision.preExisting.length,
            failingChecks,
            repo,
          },
        );
        // Issue #2605: file the pre-existing breakage on its own line as a
        // deduplicated `needs-human` tracker so a human fixes it
        // independently rather than letting it silently rot. Non-fatal —
        // never blocks the bypass.
        await deps.quality.fileBaselineCarryoverTracker(
          repo,
          decision.preExisting,
          { logger },
        );
        // The run proceeds, but the gate never went green: the outcome stays
        // `failed` (Issue #2345). Reporting a bypass as a pass would inflate
        // the very first-attempt pass rate the line exists to measure.
        return { phaseResult: { status: "continue" } };
      }
      lastDiffCarryover = decision.preExisting.length;
      if (decision.newFindings.length > 0) {
        // Stash the new-findings prompt so the Claude retry below uses it
        // instead of the raw quality output.
        newFindingsPromptOverride = formatCarryoverFindings(
          decision.newFindings,
        );
      }
    }

    // Check-agnostic pre-existing failure (Issue #1852): the repository's own
    // gate is red on the untouched tree and this run reproduced exactly that.
    // The bypass above cannot see it — a non-diffable check produces no
    // findings to diff — so every run used to fail here, record a host health
    // failure and cool the issue down, after which the next claim repeated the
    // same doomed run. Nothing the agent can do to its own change clears a
    // check that fails without it, so stop: no PR, no failure tracking, no
    // `failed-once` label, and one deduplicated tracker naming what is red.
    // The issue takes the ordinary bounce cooldown, not the failure path.
    if (isBaselineAwareQualityGateEnabled(config, repo)) {
      const failing = failedChecks(qualityResult.value.checks);
      // An environment fault reproduces itself perfectly — a host without
      // `deno` fails the baseline and the post-change gate with byte-identical
      // output — so without this guard a broken HOST would be reported as a
      // repository whose gate is red, silencing the very health failure an
      // operator needs and filing a tracker on an innocent repo. The
      // diagnosis comes from the single classification path.
      const infrastructure = failing.find((check) =>
        isInfrastructureFailure(detectFailureCategory(check.output))
      );
      const preExisting = infrastructure
        ? undefined
        : decidePreExistingGateFailure(
          {
            passed: state.baselineQualityPassed,
            ...(state.baselineFailedChecks
              ? { failedChecks: state.baselineFailedChecks }
              : {}),
          },
          failing,
        );
      if (infrastructure) {
        logger.warn(
          "Quality gate failed on an infrastructure-class check — treated as " +
            "a worker failure, not a pre-existing repository failure " +
            "(Issue #1852)",
          { repo, check: infrastructure.name },
        );
      }
      if (preExisting?.preExisting) {
        const named = preExisting.checks.join(", ");
        logger.warn(
          "Quality gate failed on checks already red on the untouched tree — " +
            "ending the run as a pre-existing gate failure (Issue #1852)",
          { repo, checks: named, attempt },
        );
        // Non-fatal, deduplicated: the repository's own gate is what needs
        // fixing, and it needs a human, not another run.
        await deps.quality.fileRedCheckTracker(repo, preExisting.checks, {
          logger,
        });
        return {
          phaseResult: {
            category: "unknown",
            status: "early_exit",
            reason: `pre_existing_gate_failure: ${named}`,
            expectedSkip: true,
            outcome: expectedNoPrOutcome(
              "quality_gate",
              `No PR raised — \`${named}\` is already failing on ` +
                `${repo}'s default branch, so this change could not clear it.`,
            ),
          },
        };
      }
    }

    // Optional refresh failure gets one deterministic rollback before a paid
    // repair. The same required gate must pass on the saved graph.
    const rawFailure = qualityResult.value.output;
    if (
      attempt === 1 && state.bumpInfo?.status === "applied" &&
      !isInfrastructureFailure(detectFailureCategory(rawFailure)) &&
      !rawFailure.startsWith(GUEST_MEMORY_FLOOR_MARKER) &&
      hostDiskInfrastructureFailure(rawFailure) === null
    ) {
      const fallback = await attemptBumpAudit(state, deps);
      if (fallback !== null) {
        if (fallback.status === "continue") {
          state.qualityGateOutcome = { status: "passed", attempt };
        }
        return { phaseResult: fallback };
      }
    }

    if (attempt >= maxAttempts) {
      logger.warn("Quality gate failed after fix attempt", {
        // Head as well as tail (Issue #1852) — the gate names a check as it
        // starts it, so a tail-only excerpt cannot say what is red.
        output: redactedHeadTail(
          qualityResult.value.output,
          GATE_EXCERPT_HEAD_CHARS,
          GATE_EXCERPT_TAIL_CHARS,
        ),
      });

      // Report failure with baseline context (Issue #1183).
      // Issue #1549: when a baseline-aware diff was computed, append a
      // distinct note that calls out which findings were pre-existing
      // versus introduced by the change so reviewers can tell at a glance.
      const carryoverNote = formatBaselineCarryoverNote(lastDiffCarryover);
      const failureMessage = formatQualityFailureMessage(
        qualityResult.value.output,
        state.baselineQualityPassed,
        state.baselineQualityOutput,
      ) + (carryoverNote ? `\n\n${carryoverNote}` : "");

      // Issue #1188 — detailed failure reason with diagnostic context
      const elapsedSeconds = state.executeStartTime > 0
        ? Math.round((Date.now() - state.executeStartTime) / 1000)
        : 0;
      // Head and tail within the 500-character snippet budget the detailed
      // failure message applies (Issue #1852), so the failing check's name
      // survives that sink's own tail cut.
      const snippet = redactedHeadTail(
        qualityResult.value.output,
        SNIPPET_HEAD_CHARS,
        SNIPPET_TAIL_CHARS,
      );
      const detailedReason = formatDetailedFailureMessage(
        "Quality gate failed after remediation attempt",
        {
          elapsedSeconds,
          clarityStatus: state.clarityStatus,
          baselineQualityPassed: state.baselineQualityPassed,
          lastOutputSnippet: snippet || undefined,
        },
      );
      // This is the raw external gate output, not the worker's wrapper prose.
      // Preserve its established infrastructure adapter once at this boundary.
      const rawCategory = detectFailureCategory(qualityResult.value.output);
      const category = isInfrastructureFailure(rawCategory)
        ? rawCategory
        : "quality_check";
      return {
        phaseResult: {
          category,
          status: "failure",
          reason: detailedReason,
        },
        qualityFailureMessage: failureMessage,
      };
    }

    // Attempt Claude fix.
    // Issue #1549: when the baseline-aware decision identified specific
    // new shellcheck findings introduced by the current change, supply
    // ONLY those to Claude so it focuses on the regression rather than
    // pre-existing carryover.
    logger.info("Quality gate failed, running Claude fix attempt", {
      focusedOnNewFindings: newFindingsPromptOverride.length > 0,
    });
    const fixPrompt = buildQualityFixPrompt(
      qualityResult.value.output,
      newFindingsPromptOverride,
    );

    const fixResult = await deps.claude.runClaudeWithRetry(
      {
        prompt: fixPrompt,
        timeoutSeconds: config.claudeTimeout,
        killAfterSeconds: config.claudeKillAfter,
        phase: "quality_fix",
        repo,
        cwd: state.repoPath,
        // The run base, so a CI cargo failure the base already has is no verdict on
        // the agent's own push (Issue #4630 review).
        ciCargoCompareRef: issueRunCompareRef(state),
        logger,
      },
    );

    if (fixResult.ok && fixResult.value.finishDeadline) {
      return {
        phaseResult: await releaseRunAtFinishDeadline(ctx, state, deps),
      };
    }
    if (!fixResult.ok) {
      logger.warn("Claude fix attempt failed", {
        error: fixResult.error.message,
      });
      if (fixResult.error instanceof AgentTurnLimitError) {
        return {
          phaseResult: {
            category: "interrupted",
            status: "failure",
            reason: fixResult.error.message,
          },
          agentTurnLimit: true,
        };
      }
      // The fix agent was stopped at the guest memory floor. Release the run
      // as interrupted, keeping the work: the loop's next pass would start
      // another quality run in the guest that just ran low (Issue #4815).
      if (fixResult.error instanceof GuestMemoryFloorError) {
        return {
          phaseResult: {
            category: "interrupted",
            status: "failure",
            reason: fixResult.error.message,
          },
        };
      }
      // The fix agent was parked for the host disk. Release the run keeping
      // the work, as the gate's own park does (Issue #5739); the loop's next
      // pass would start another quality run (Issue #4360).
      const stop = protectiveStopOf(fixResult.error);
      if (stop instanceof HostDiskParkError) {
        return {
          phaseResult: await releaseHostDiskPark(ctx, state, deps, stop),
        };
      }
      // An untyped disk-full failure stays an infrastructure failure.
      const hostDisk = hostDiskInfrastructureFailure(fixResult.error.message);
      if (hostDisk) return { phaseResult: hostDisk };
    }
  }

  return {
    phaseResult: {
      category: "quality_check",
      status: "failure",
      reason: "Quality gate loop exhausted",
    },
  };
}
