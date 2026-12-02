/**
 * Run outcome carried from a coding run to the claim-release site (Issue
 * #4325, part of #4291).
 *
 * A claim release used to say only "released this claim" — nothing about
 * whether a PR was raised or why not (four such comments on #4174). The
 * outcome never reached the release site: `WorkOnIssueResult` dropped the
 * PR URL and `processIssue` narrowed everything to booleans. This module
 * defines the outcome that now travels the whole chain, and the one builder
 * that derives it from a `WorkOnIssueResult`.
 *
 * Worker failures carry their source-declared category and any boundary
 * diagnostic refinement. The existing text diagnosis remains the adapter for
 * legacy/raw callers; callback and filing consumers retain the source record.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  detectFailureCategory,
  type FailureCategory,
} from "./failure_diagnosis.ts";
import {
  classifyRunFailure,
  type RunFailureClassification,
} from "./run_outcome_classifier.ts";
import type { ClaudeRunResult } from "./claude_runner.ts";
import type { ClaimStaleReason, StaleClaim } from "./claim_freshness.ts";
import type { ExtensionTelemetry } from "./timeout_extension_telemetry.ts";
import type { PreservedWip } from "./preserved_wip_branch.ts";

/** Existing runner diagnostics retained verbatim, without inferring a stop cause. */
export type RunTermination = Pick<
  ClaudeRunResult,
  | "timedOut"
  | "timeoutReason"
  | "scheduledRelease"
  | "terminated"
  | "killed"
  | "externalSigterm"
  | "rawExitCode"
  | "watchdogLateSeconds"
  | "killIncompleteSeconds"
>;

/**
 * Short facts a run wants stated on the release comment alongside whatever it
 * achieved (Issue #210) — a follow-up reference the agent named that does not
 * exist, for instance. Independent of `kind`: a run can raise a PR *and* have
 * got a reference wrong.
 */
export interface RunOutcomeNotes {
  notes?: string[];
}

/**
 * A step *after* the PR existed failed the run (Issue #2044, part of #1947).
 *
 * The changed-workflow gate is the case that named it: it runs whether or not
 * a PR already exists, by design, so an agent-raised PR on the run's own head
 * was recorded as a run that delivered nothing and diagnosed `unknown` — for
 * a block the worker itself had written the reason for. The work is on the
 * PR; one finding is outstanding, and both halves are stated.
 */
export interface PrBlockedAfterRaise {
  categories?: readonly FailureCategory[];
  /** Source-declared diagnosis, retained without re-reading quoted prose. */
  classification?: RunFailureClassification;
  /** Phase the block came from. */
  phase: string;
  /** Diagnosed category of the block — never `unknown` for a worker gate. */
  category: FailureCategory;
  /** The blocking step's own reason, as it reached the issue thread. */
  reason: string;
}

/** What a run achieved, as reported in the claim-release comment. */
export type RunOutcome =
  & (
    | {
      kind: "pr";
      prUrl: string;
      prNumber: number;
      /**
       * Set only when the run raised (or recovered) this PR and a later step
       * then failed the run (Issue #2044). Absent on the ordinary PR path, so
       * a delivered run reads exactly as it did before.
       */
      blocked?: PrBlockedAfterRaise;
    }
    | {
      kind: "no_pr";
      categories?: readonly FailureCategory[];
      /** Existing classification retained from a declared source cause. */
      classification?: RunFailureClassification;
      termination?: RunTermination;
      /** Failure category from failure_diagnosis.ts (#4298's corrected diagnosis). */
      category: FailureCategory;
      /** Phase that died — the `phase` field of WorkOnIssueResult. */
      phase: string;
      /** Wall-clock seconds from claim to release. */
      elapsedSeconds: number;
      /** Raw failure message, for downstream classification/filing. */
      message: string;
      /**
       * What the re-armable deadline did to the run (Issue #768), so the
       * release comment states the grants and the last refusal rather than
       * leaving a timeout kill unexplained.
       */
      extensions?: ExtensionTelemetry;
      /**
       * Where the run's work in progress was preserved (Issue #770). Present
       * only when preservation put it on a pushed branch, so the release
       * comment can name that branch instead of a generic "WIP preserved".
       */
      preservedWip?: PreservedWip;
      /**
       * Fingerprint of a resumed branch the run left unchanged (Issue #5726).
       * Set only when {@link preservedWip} is absent; a preserved branch
       * carries its own `workFingerprint`.
       */
      workFingerprint?: string;
    }
    | { kind: "no_pr_expected"; phase: string; summary: string }
    /**
     * The issue was resolved by another PR while this run was working on it
     * (Issue #218) — a sibling host's PR merged mid-run on VibeCoder#185. The
     * run raised no PR and nothing failed, so it is neither a `no_pr` failure
     * (which files a run-failure issue and labels the issue) nor a plain
     * `no_pr_expected` (which says nothing about what resolved the issue).
     */
    | {
      kind: "superseded";
      /** Phase that discovered the superseding PR. */
      phase: string;
      prUrl: string;
      prNumber: number;
      prState: "MERGED" | "CLOSED";
      /** WIP this run preserved on its branch before stopping, if any. */
      wipNote?: string;
    }
    /**
     * The run's work reached a PR, but a PR-summary document rule was not
     * satisfied (Issue #1140) — a criterion entry naming no `reviewer:`
     * verdict, a missing `## Acceptance Criteria` heading, an unrecorded
     * reproduction status.
     *
     * Neither `pr` nor `no_pr` says that. Reporting it as `no_pr` is what
     * cost the fleet: on 2026-09-05 four runs raised a PR that later merged
     * and were recorded `failure` 25-68 seconds afterwards, which returned
     * each issue to the claimable pool for another host to redo at a mean
     * $10.80 a run. The work is done and the PR is open; the summary is what
     * is short, so the outcome says exactly that and the issue stays attached
     * to its PR.
     */
    | {
      kind: "summary_incomplete";
      category?: FailureCategory;
      categories?: readonly FailureCategory[];
      classification?: RunFailureClassification;
      /** Phase that found the shortfall. */
      phase: string;
      prUrl: string;
      prNumber: number;
      /** The rule the summary broke, as the gate reported it. */
      problem: string;
    }
    /**
     * The claim was still legitimate when it was taken, but the world moved
     * before the PR went up (Issue #344) — the issue closed mid-cycle, or a
     * PR overtook this run. The run stopped cleanly rather than opening a PR
     * against resolved work, so it is not a failure and must not feed the
     * failure streak.
     */
    | {
      kind: "claim_stale";
      /** Proven integration target; a milestone is distinct from default delivery. */
      baseBranch?: string;
      defaultBranch?: string;
      mergeCommit?: string;
      /** Phase that found the claim stale. */
      phase: string;
      /** Which freshness rule fired. */
      reason: ClaimStaleReason;
      /** One sentence naming what changed. */
      detail: string;
      /** Branch this run's work is on, when it pushed one. */
      branch?: string;
      /** The PR that overtook this run, when one did. */
      prUrl?: string;
      prNumber?: number;
    }
    /**
     * The work is finished and pushed, and GitHub's **secondary**
     * (content-creation) rate limit refused the pull request for longer than
     * the run had left (Issue #1951).
     *
     * Not a failure, and emphatically not a `no_pr`: nothing about the run
     * went wrong, the branch carries the whole change, and the PR is parked
     * in `deferred_pr_store.ts` for the next cycle's drain to raise with no
     * agent run at all. Recording it as a failure is what orphaned the branch
     * and charged a completed run to the host's failure streak — while the
     * classifier called a self-clearing GitHub throttle an account usage
     * limit.
     */
    | {
      kind: "pr_deferred";
      /** Phase that parked the PR. */
      phase: string;
      /** Head branch the finished work is on. */
      branch: string;
      /** Base branch the pending PR targets. */
      base: string;
      /** The refusal, in one line. */
      reason: string;
    }
  )
  & RunOutcomeNotes;

/**
 * Attach notes to an outcome for the release comment (Issue #210).
 *
 * Blank notes are dropped and existing ones are preserved, so a caller can
 * add a note without knowing what the run already recorded.
 */
export function withRunOutcomeNotes(
  outcome: RunOutcome,
  notes: readonly string[],
): RunOutcome {
  const extra = notes.map((note) => note.trim()).filter((note) => note !== "");
  if (extra.length === 0) return outcome;
  return { ...outcome, notes: [...(outcome.notes ?? []), ...extra] };
}

/** The subset of a work result the builder reads. */
export interface RunOutcomeSource {
  categories?: readonly FailureCategory[];
  classification?: RunFailureClassification;
  termination?: RunTermination;
  success: boolean;
  category?: FailureCategory;
  phase: string;
  reason: string;
  timings?: Record<string, number>;
  /** PR raised by the run, when one was (completion or self-heal). */
  prUrl?: string;
  prNumber?: number;
  /** Wall-clock seconds for the run; defaults to the sum of `timings`. */
  elapsedSeconds?: number;
  /**
   * Extension telemetry from a timed-out run (Issue #768), recorded by the
   * execute phase. Travels onto a `no_pr` outcome so the release comment can
   * name the grants and the last refusal.
   */
  extensions?: ExtensionTelemetry;
  /**
   * Branch the run's work in progress was pushed to (Issue #770), from
   * `PhaseState.preservedWip`. Carried onto a `no_pr` outcome so the release
   * comment names it; ignored when the run raised a PR.
   */
  preservedWip?: PreservedWip;
  /** `PhaseState.workFingerprint`: a resumed, unchanged branch (Issue #5726). */
  workFingerprint?: string;
}

/** PR number parsed from a GitHub PR URL, or 0. */
export function prNumberFromUrl(prUrl: string): number {
  const match = /\/pull\/(\d+)/.exec(prUrl);
  return match ? parseInt(match[1]!, 10) : 0;
}

/**
 * Derive the outcome of a coding run.
 *
 * - a run that raised a PR → `pr` (URL and number);
 * - a failed run → `no_pr` with the diagnosed category, the dying phase,
 *   the elapsed seconds and the raw reason;
 * - a successful run that deliberately raised no PR (merged-PR pre-check
 *   short-circuit, no-changes hand-off, context-budget exit) →
 *   `no_pr_expected` with the reason as the summary.
 */
export function deriveRunOutcome(source: RunOutcomeSource): RunOutcome {
  const classification = source.classification ??
    (source.category !== undefined
      ? classifyRunFailure(source.category, source.reason, true)
      : undefined);
  if (source.prUrl) {
    return {
      kind: "pr",
      prUrl: source.prUrl,
      prNumber: source.prNumber && source.prNumber > 0
        ? source.prNumber
        : prNumberFromUrl(source.prUrl),
      // A PR-then-later-step failure keeps the PR *and* says what blocked
      // (Issue #2044): reporting only the PR loses the outstanding finding,
      // and reporting only the failure loses the delivered work.
      ...(source.success ? {} : {
        blocked: {
          ...(classification ? { classification } : {}),
          ...(source.categories ? { categories: source.categories } : {}),
          phase: source.phase,
          category: source.category ?? detectFailureCategory(source.reason),
          reason: source.reason,
        },
      }),
    };
  }
  if (source.success) {
    return {
      kind: "no_pr_expected",
      phase: source.phase,
      summary: source.reason,
    };
  }
  const elapsedSeconds = source.elapsedSeconds ??
    Object.values(source.timings ?? {}).reduce((a, b) => a + b, 0);
  return {
    kind: "no_pr",
    ...(source.categories ? { categories: source.categories } : {}),
    ...(classification ? { classification } : {}),
    ...(source.termination ? { termination: source.termination } : {}),
    category: source.category ?? detectFailureCategory(source.reason),
    phase: source.phase,
    elapsedSeconds: Math.max(0, Math.round(elapsedSeconds)),
    message: source.reason,
    ...(source.extensions ? { extensions: source.extensions } : {}),
    // Only when the work reached a pushed branch (Issue #770) — the source
    // field is set by preservation itself, never guessed from the title.
    ...(source.preservedWip ? { preservedWip: source.preservedWip } : {}),
    ...(!source.preservedWip && source.workFingerprint
      ? { workFingerprint: source.workFingerprint }
      : {}),
  };
}

/** One-word label for logs (`kind`, plus category for failures). */
export function describeRunOutcome(outcome: RunOutcome | undefined): string {
  if (!outcome) return "none";
  switch (outcome.kind) {
    case "pr":
      return outcome.blocked
        ? `pr:#${outcome.prNumber}:blocked:${outcome.blocked.category}`
        : `pr:#${outcome.prNumber}`;
    case "no_pr":
      return `no_pr:${outcome.category}:${outcome.phase}`;
    case "no_pr_expected":
      return `no_pr_expected:${outcome.phase}`;
    case "superseded":
      return `superseded:pr#${outcome.prNumber}`;
    case "claim_stale":
      return `claim_stale:${outcome.reason}`;
    case "summary_incomplete":
      return `summary_incomplete:pr#${outcome.prNumber}`;
    case "pr_deferred":
      return `pr_deferred:${outcome.branch}`;
  }
}

/**
 * Outcome for a run whose issue was resolved by another PR mid-run (Issue
 * #218). Not a failure: no category, no `unknown` class, nothing filed.
 */
export function supersededOutcome(options: {
  phase: string;
  prUrl: string;
  prNumber: number;
  prState: "MERGED" | "CLOSED";
  wipNote?: string;
}): RunOutcome {
  return {
    kind: "superseded",
    phase: options.phase,
    prUrl: options.prUrl,
    prNumber: options.prNumber,
    prState: options.prState,
    ...(options.wipNote ? { wipNote: options.wipNote } : {}),
  };
}

/**
 * Outcome for a run whose work reached a PR the summary does not fully
 * document (Issue #1140).
 *
 * Like {@link supersededOutcome} this is not a failure: no category, no
 * `unknown` class, nothing filed, and no contribution to the failure streak.
 * Unlike it, the run delivered — `prUrl` is the PR the work is on, and
 * `problem` is the rule the gate found broken, which the gate has already
 * commented on the issue.
 */
export function summaryIncompleteOutcome(options: {
  category?: FailureCategory;
  categories?: readonly FailureCategory[];
  phase: string;
  prUrl: string;
  prNumber: number;
  problem: string;
}): RunOutcome {
  return {
    kind: "summary_incomplete",
    ...(options.category
      ? {
        category: options.category,
        classification: classifyRunFailure(
          options.category,
          options.problem,
          true,
        ),
      }
      : {}),
    ...(options.categories ? { categories: options.categories } : {}),
    phase: options.phase,
    prUrl: options.prUrl,
    prNumber: options.prNumber,
    problem: options.problem,
  };
}

/**
 * Outcome for a run that had already raised (or recovered) its PR when a
 * later step failed the run (Issue #2044).
 *
 * Unlike {@link summaryIncompleteOutcome} this IS a failure — the caller
 * returns `status: "failure"` and the ladder runs as before — so the two are
 * not interchangeable: a summary shortfall is a documentation gap, and this
 * is a defect in the change that must be fixed on the PR before it merges.
 * What it fixes is the *reporting*: the outcome names the PR the work is on
 * and the diagnosed category of the block, instead of a `no_pr` failure with
 * no number and an `unknown` cause.
 *
 * @param options.category - The block's category; diagnosed from `reason`
 *   when the caller does not already hold it.
 */
export function prBlockedAfterRaiseOutcome(options: {
  phase: string;
  prUrl: string;
  prNumber: number;
  reason: string;
  category?: FailureCategory;
}): RunOutcome {
  return {
    kind: "pr",
    prUrl: options.prUrl,
    prNumber: options.prNumber,
    blocked: {
      phase: options.phase,
      category: options.category ?? detectFailureCategory(options.reason),
      reason: options.reason,
    },
  };
}

/**
 * Outcome for a run whose finished work could not be turned into a PR because
 * GitHub's secondary (content-creation) rate limit held for longer than the
 * run had left (Issue #1951).
 *
 * Like {@link summaryIncompleteOutcome} this is not a failure: no category,
 * no `unknown` class, nothing filed, and no contribution to the failure
 * streak. The branch named here is where the work lives until the deferred-PR
 * drain raises the parked PR.
 */
export function prDeferredOutcome(options: {
  phase: string;
  branch: string;
  base: string;
  reason: string;
}): RunOutcome {
  return {
    kind: "pr_deferred",
    phase: options.phase,
    branch: options.branch,
    base: options.base,
    reason: options.reason,
  };
}

/**
 * Outcome for a run that stopped because its claim went stale (Issue #344) —
 * the issue closed mid-cycle, or a PR overtook the run. Like
 * {@link supersededOutcome} this is the system working: no category, no
 * `unknown` class, nothing filed, and no contribution to the failure streak.
 */
export function claimStaleOutcome(options: {
  phase: string;
  stale: StaleClaim;
  /** Branch the work is on, when the run pushed one. */
  branch?: string;
}): RunOutcome {
  const { phase, stale, branch } = options;
  return {
    kind: "claim_stale",
    ...(stale.baseBranch ? { baseBranch: stale.baseBranch } : {}),
    ...(stale.defaultBranch ? { defaultBranch: stale.defaultBranch } : {}),
    ...(stale.mergeCommit ? { mergeCommit: stale.mergeCommit } : {}),
    phase,
    reason: stale.reason,
    detail: stale.detail,
    ...(branch ? { branch } : {}),
    ...(stale.prUrl ? { prUrl: stale.prUrl } : {}),
    ...(stale.prNumber ? { prNumber: stale.prNumber } : {}),
  };
}

// ---------------------------------------------------------------------------
// Non-coding terminal paths (Issue #4330, part of #4291)
// ---------------------------------------------------------------------------

/** A deliberate no-PR outcome for a non-coding phase (planning, question…). */
export function expectedNoPrOutcome(
  phase: string,
  summary: string,
): RunOutcome {
  return { kind: "no_pr_expected", phase, summary };
}

/** A genuine failure inside a non-coding phase — the same shape the coding path reports. */
export function failedRunOutcome(
  phase: string,
  message: string,
  elapsedSeconds: number,
): RunOutcome {
  return {
    kind: "no_pr",
    category: detectFailureCategory(message),
    phase,
    elapsedSeconds: Math.max(0, Math.round(elapsedSeconds)),
    message,
  };
}

/**
 * Outcome for a non-coding processor's `Result`: ok → the deliberate
 * no-PR (with the result's own summary when it has one); not ok → a
 * failure diagnosed by `detectFailureCategory`.
 */
export function outcomeForNonCodingResult(
  phase: string,
  result: { ok: true; value: unknown } | { ok: false; error: Error },
  elapsedSeconds: number,
  defaultSummary: string,
): RunOutcome {
  if (result.ok) {
    const summary = (result.value as { summary?: unknown } | null)?.summary;
    return expectedNoPrOutcome(
      phase,
      typeof summary === "string" && summary.trim().length > 0
        ? summary
        : defaultSummary,
    );
  }
  return failedRunOutcome(phase, result.error.message, elapsedSeconds);
}

/** Outcome for a non-coding processor that threw. */
export function outcomeForThrown(
  phase: string,
  err: unknown,
  elapsedSeconds: number,
): RunOutcome {
  return failedRunOutcome(
    phase,
    err instanceof Error ? err.message : String(err),
    elapsedSeconds,
  );
}
