/**
 * Diagnostic logger for the issue finder pipeline (Issue #1062).
 *
 * Provides structured logging for each filtering stage in the issue
 * finder, gated behind the ISSUE_FINDER_DEBUG environment variable
 * to avoid noise in normal operation.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import type { FleetAuthorSetDivergence } from "./fleet_authors.ts";
import type { DependencyBlocker } from "./issue_dependencies.ts";
import type { ChainIssueRef } from "./dependency_chain_promotion.ts";

/**
 * Skip reason codes for issue filtering.
 *
 * Declared as a runtime tuple, not a bare type union, so other modules can
 * enumerate the gates rather than restate them (Issue #460). The census's
 * `CENSUS_SCAN_GATE_COVERAGE` is a total map over this list, so adding a
 * reason here fails the type check until the census classifies it — the
 * check that #3526, #3852 and GRQ#4419 each went without.
 */
export const SKIP_REASONS = [
  "repo-not-allowed",
  "repo-deprioritised",
  "repo-busy",
  "fetch-error",
  "assigned",
  "blocking-label",
  "milestone-occupied",
  /**
   * Issue #2532: a sibling slot **on this host** already holds this exact
   * issue. Distinct from `assigned`, which is GitHub's own assignee state: the
   * hold here is host-local, visible only through the `applyInFlightClaims`
   * overlay, and it clears by itself when that run ends. The stream-sharing
   * tiers no longer take `milestone-occupied`, so this is what remains of the
   * one-slot-per-issue guarantee for them.
   */
  "slot-in-flight",
  "pr-blocked",
  "closed-pr-cooldown",
  /**
   * Issue #319: a **merged** fleet PR blocks permanently (Issue #3151),
   * unlike the cooldown-windowed closed-unmerged case. Distinct so the
   * scan tally does not report a permanent strand as a passing cooldown.
   */
  "merged-pr-permanent",
  "dependency-blocked",
  /**
   * Issue #2873: the issue body records a `Deferred until` time still in
   * the future — the agent reported the data it needs is not there yet.
   * Distinct from `dependency-blocked` because nothing else needs to
   * finish first; the issue simply waits out its own clock.
   */
  "time-deferred",
  /** Issue #2473: blocking dependency is unclaimable — escalated and dropped */
  "cooldown",
  "cross-worker-cooldown",
  "completion-mode",
  /**
   * Issue #1780: the issue's milestone branch is behind the default branch and
   * its conflict ledger is pacing the next merge attempt. Claiming the issue
   * would only defer it again, so the whole milestone waits out the deferral.
   */
  "milestone-behind",
  "label-author-not-allowed",
  "non-wrapper-title",
  "untrusted-operational-label",
  "content-modified-after-approval",
  /** Issue #3649: approval baseline unusable — fail closed rather than bless */
  "content-check-error",
  /** Issue #3715: the actor behind the edit could not be resolved */
  "content-editor-unresolved",
  /**
   * PR #4944 review, Issues #4804 and #4947: more body edits or title renames
   * than GitHub's newest-100 window, and the window cannot place the snapshot —
   * escalated, not a transient fault
   */
  "content-edit-history-truncated",
  /** Issue #3874: workDir names no store, so no baseline exists to verify */
  "content-store-unconfigured",
  /** Issue #3868: the refreshed approval baseline could not be persisted */
  "content-snapshot-persist-failed",
  /** Issue #3876: no approval baseline to verify the prompt content against */
  "no-approval-snapshot",
  "filtered-out",
  /** Issue #1470: worker-to-human escalation — skip issues with needs-human */
  "needs-human",
  /** Issue #5946: routed to the backtesting fleet — not generic work */
  "backtesting-routed",
  /**
   * Issue #2752: milestone-tracking issue labelled work-on — the dead label
   * is stripped by the worker (Issue #4298)
   */
  "dead-label-tracker-stripped",
  /** Issue #4078: blocked by a human-authored PR — nudged and escalated */
  "human-pr-blocked-escalated",
  /**
   * Issue #505: an auto-filed worker diagnostic the self-scheduling path
   * refused this scan — the in-flight cap is full, or the decision could
   * not be recorded/announced. Distinct so a refusal is never mistaken for
   * "no diagnostic was there".
   */
  "self-schedule-refused",
  /**
   * Issue #505: a diagnostic a merged PR names — closed as resolved by the
   * worker (Issue #4298)
   */
  "self-schedule-resolved",
  /**
   * Issue #1475: the issue is workflow work and this host's token lacks the
   * `workflow` scope, so the push would be rejected — skipped, not claimed.
   */
  "workflow-scope-missing",
] as const;

/**
 * Skip reason codes for issue filtering. Derived from {@link SKIP_REASONS}
 * so the type and the enumerable list cannot drift.
 */
export type SkipReason = typeof SKIP_REASONS[number];

/**
 * Repo classification for diagnostic output.
 */
export type RepoClassification =
  | "free"
  | "busy"
  | "deprioritised"
  | "not-allowed"
  /** Held by another slot on this host (Issue #4176). */
  | "in-flight"
  | "error";

/**
 * Claim race outcome for diagnostic logging (Issue #1090).
 */
export type ClaimRaceOutcome = "won" | "lost";

/**
 * Diagnostic summary counts, keyed by skip reason.
 */
export type DiagnosticSummary = {
  totalConsidered: number;
  totalEligible: number;
  skippedByReason: Partial<Record<SkipReason, number>>;
  /** Number of claim races won during this scan cycle (Issue #1090). */
  claimRaceWins: number;
  /** Number of claim races lost during this scan cycle (Issue #1090). */
  claimRaceLosses: number;
};

/**
 * Description of a configured-label issue that was considered for
 * selection but blocked at one of the per-issue eligibility checks
 * (Issue #1718). Surfaced in the selection-reasoning diagnostic so the
 * user can see exactly which top-priority issues were skipped, and why,
 * when a lower-priority work-on candidate is processed instead.
 */
export interface BlockedCandidateInfo {
  /** Repository in "owner/repo" format. */
  repo: string;
  /** Issue number. */
  issueNumber: number;
  /** Milestone title (empty string if no milestone). */
  milestone: string;
  /** Skip reason that caused the issue to be blocked. */
  reason: SkipReason;
  /**
   * The dependencies that blocked the issue (Issue #2494). Recorded so the
   * chain-promotion resolver can walk the chain straight from the blocked
   * list instead of re-fetching each candidate's dependencies.
   *
   * Populated by the configured-label and work-on collectors on a
   * `dependency-blocked` skip. Other writers of that reason — and every
   * other skip reason — leave it absent, so a consumer must treat
   * `undefined` as "not recorded", never as "no blockers".
   */
  blockers?: DependencyBlocker[];
  /**
   * The open pull request that held the issue (Issue #2534), recorded on a
   * `pr-blocked` skip by the configured-label and work-on collectors so a
   * gate comment can name the PR the issue is waiting on.
   *
   * Every other skip reason — and every other writer of `pr-blocked` —
   * leaves it absent, so a consumer must treat `undefined` as "not
   * recorded", never as "no blocking PR".
   */
  blockingPr?: number;
  /**
   * Discovery tier the issue was skipped from (Issue #4362).
   * `configured-label` is top-priority and is named first on the
   * selection-reasoning line so a truncated `blocked=` list still
   * carries its skip reason.
   */
  tier?: "configured-label" | "work-on";
  /**
   * Set on a `pr-blocked` skip of a non-milestone issue when the fleet's
   * open PRs on the default-branch stream reached the slot cap
   * (Issue #2663), so the gate comment states the count against the cap
   * rather than naming one PR as the blocker. Absent otherwise.
   */
  fleetPrCap?: { open: number; cap: number };
}

/**
 * Identifying details of the issue ultimately selected by
 * `selectHighestPriority`. Only the fields needed to render the
 * selection-reasoning line are included so callers don't have to leak
 * the full `IssueCandidate` shape into the logger.
 */
export interface SelectionReasoningSubject {
  repo: string;
  number: number;
  source: string;
}

/**
 * Details of an open PR found to be blocking `work-on` issues in a repo
 * (Issue #4024).
 *
 * `inMaintenanceSet` is the fleet invariant made visible: a blocking PR
 * whose author is *not* in the PR-maintenance scan set is a PR nothing
 * will fix, answer, or merge — the #4023 stall, findable by a log grep
 * instead of a code read. An author that cannot be determined renders as
 * `(unknown)` and counts as *not* covered, because coverage could not be
 * confirmed.
 */
export interface BlockingPrInfo {
  /** Repository in "owner/repo" format. */
  repo: string;
  /** The blocking PR's number. */
  prNumber: number;
  /** The PR author's login ("" when unknown). */
  author: string;
  /** The PR's base branch. */
  baseRef: string;
  /** Numbers of the `work-on` issues this PR deferred. */
  blockedIssues: number[];
  /** Whether the author is covered by the PR-maintenance scan set. */
  inMaintenanceSet: boolean;
}

/**
 * A close-out selection decision (Issue #2009).
 *
 * Logged once per scan when a leftover in a started, fleet-viable
 * milestone is chosen ahead of a candidate that would have opened a
 * new work stream.
 */
export interface CloseOutSelectionInfo {
  remainingViable: number;
  selectedRepo: string;
  selectedNumber: number;
  passedOverRepo?: string;
  passedOverNumber?: number;
  passedOverSource?: string;
}

/**
 * Interface for the issue finder diagnostic logger.
 */
export interface IssueFinderDiagnostics {
  /** Whether diagnostics are enabled */
  readonly enabled: boolean;
  /** Log repo classification (free/busy/deprioritised) */
  logRepoClassification(repo: string, classification: RepoClassification): void;
  /** Log an issue being considered */
  logIssueConsidered(repo: string, issueNumber: number, title: string): void;
  /** Log an issue being skipped with reason */
  logIssueSkipped(
    repo: string,
    issueNumber: number,
    reason: SkipReason,
    detail?: string,
  ): void;
  /** Log an issue being selected as eligible */
  logIssueEligible(repo: string, issueNumber: number): void;
  /**
   * Log the open-PR duplicate guard decision for a repo (Issue #3138).
   *
   * Records the fleet authors queried and the per-author open-PR counts so
   * a future duplicate-PR miss can be diagnosed from the logs alone: an
   * author present in the fleet set with a `0` count that should have been
   * non-zero points at a stale per-user cache; an author *absent* from the
   * fleet set points at a missing fleet-account config.
   */
  logFleetPrGuard(
    repo: string,
    authors: string[],
    perAuthorCounts: Record<string, number>,
    totalPrs: number,
  ): void;
  /**
   * Warn that the blocking-guard author set and the PR-maintenance scan
   * set have diverged (Issue #4024).
   *
   * Emitted once per iteration and written unconditionally (like
   * `logSelectionReasoning`) — this is the in-production signal that the
   * #4023 class of bug has returned, and it must not need
   * `ISSUE_FINDER_DEBUG` to be visible. A consistent pair emits nothing,
   * so callers may call this unconditionally.
   */
  logFleetAuthorSetDivergence(divergence: FleetAuthorSetDivergence): void;
  /**
   * Log that an open PR is blocking one or more `work-on` issues
   * (Issue #4024). Written unconditionally for the same reason as the
   * divergence warning.
   */
  logBlockingPr(info: BlockingPrInfo): void;
  /**
   * Log that a dependency was promoted into the tier of the blocked issue
   * waiting on it (Issue #2495). Written unconditionally: a scan that
   * works the chain instead of the labelled issue must be explicable from
   * the ordinary worker log, without `ISSUE_FINDER_DEBUG`.
   */
  logDependencyPromoted(
    repo: string,
    issueNumber: number,
    promotedBy: ChainIssueRef,
  ): void;
  /**
   * Log that a chain root is already assigned to the fleet (Issue #2495).
   * Debug-gated — nothing was promoted and nothing needs doing, but the
   * resolver's verdict is still recorded rather than silently dropped.
   */
  logChainRootFleetWorking(
    repo: string,
    issueNumber: number,
    assignee: string,
  ): void;
  /** Log the final candidate selection */
  logFinalSelection(repo: string, issueNumber: number, source: string): void;
  /**
   * Log that the selected candidate was a pending merge-conflict redo
   * (Issue #3034) — its restart claim made it the next pickup in its repo.
   * Written unconditionally, like `logCloseOutSelection`, so the reorder is
   * auditable without `ISSUE_FINDER_DEBUG`.
   */
  logConflictRedoSelection(info: {
    repo: string;
    number: number;
    source: string;
    restartedAt: string;
  }): void;
  /**
   * Log the small related issues that could share the selected issue's PR
   * (Issue #6281). Observation only: nothing is claimed or bundled. Written
   * unconditionally, so how often bundling would apply is visible before it
   * is switched on.
   */
  logBundlePreview(info: {
    repo: string;
    number: number;
    companions: readonly number[];
  }): void;
  /**
   * Log that a started, fleet-viable milestone was closed out ahead of
   * a lower-tier candidate that would have opened a new stream
   * (Issue #2009). Written unconditionally so the choice is auditable
   * without `ISSUE_FINDER_DEBUG`.
   */
  logCloseOutSelection(info: CloseOutSelectionInfo): void;
  /**
   * Log that the open-milestone listing failed, so this repo contributes
   * no close-out keys (Issue #2009). Written unconditionally — a failed
   * listing must not look like "no started milestones".
   */
  logCloseOutListingFailed(repo: string, detail: string): void;
  /** Log a claim race outcome (Issue #1090) */
  logClaimRaceOutcome(
    repo: string,
    issueNumber: number,
    outcome: ClaimRaceOutcome,
    competingWorkers: number,
  ): void;
  /**
   * Emit a structured `selection-reasoning` line explaining why a
   * work-on candidate was selected even though configured-label
   * candidates were considered or blocked (Issue #1718). Always
   * written to the underlying sink regardless of `enabled`, because it
   * answers a question the user is asking right now (#1717). Callers
   * are responsible for invoking it only in the cases described in
   * the issue's acceptance criteria.
   */
  logSelectionReasoning(
    selected: SelectionReasoningSubject,
    configuredLabelConsidered: number,
    blockedEntries: BlockedCandidateInfo[],
  ): void;
  /** Log and return the accumulated summary */
  getSummary(): DiagnosticSummary;
  /** Get all logged messages (for testing) */
  getMessages(): string[];
}

/**
 * Maximum length for an untrusted field once interpolated into a log
 * line (Issue #2797). Clamps attacker-controlled titles/details so a
 * single log entry cannot be padded out to obscure the surrounding
 * diagnostic trail.
 */
function closeOutPassedOverTier(source: string): string {
  switch (source) {
    case "configured-label":
      return "tier-1";
    case "work-on":
      return "tier-2";
    case "self-diagnostic":
    case "split-verification":
      return "tier-2b";
    case "low-priority":
      return "tier-3";
    case "idle-task":
      return "tier-4";
    default:
      return source;
  }
}

const MAX_UNTRUSTED_FIELD_LENGTH = 200;

/**
 * Cap for the `blocked=` field on a selection-reasoning line (Issue #4362).
 * External log shipping truncates long lines, and a top-priority skip that
 * sits at the tail is then invisible. Configured-label entries are placed
 * first and kept; other entries are dropped to stay inside this length.
 */
const MAX_SELECTION_BLOCKED_LENGTH = 1024;

/**
 * Render `blocked=` so a truncated line still names every configured-label
 * skip (Issue #4362). Entries without a tier keep their input order.
 * When the field would exceed {@link MAX_SELECTION_BLOCKED_LENGTH},
 * non-top-priority entries are dropped first and the omitted count is
 * appended as `+N`.
 */
function formatSelectionBlockedField(
  entries: readonly BlockedCandidateInfo[],
): string {
  const ranked = entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const rank = (tier: BlockedCandidateInfo["tier"]): number =>
        tier === "configured-label" ? 0 : 1;
      const byTier = rank(a.entry.tier) - rank(b.entry.tier);
      return byTier !== 0 ? byTier : a.index - b.index;
    })
    .map((rankedEntry) => rankedEntry.entry);

  const tokens = ranked.map((entry) =>
    `${entry.repo}#${entry.issueNumber}(${entry.reason})`
  );
  const kept: string[] = [];
  let index = 0;
  while (
    index < ranked.length && ranked[index]?.tier === "configured-label"
  ) {
    kept.push(tokens[index]!);
    index++;
  }
  while (index < tokens.length) {
    const remainingAfter = tokens.length - index - 1;
    const candidate = [...kept, tokens[index]!];
    const suffix = remainingAfter > 0 ? `,+${remainingAfter}` : "";
    if (
      `${candidate.join(",")}${suffix}`.length > MAX_SELECTION_BLOCKED_LENGTH
    ) {
      break;
    }
    kept.push(tokens[index]!);
    index++;
  }
  const omitted = tokens.length - kept.length;
  if (omitted > 0) kept.push(`+${omitted}`);
  return kept.join(",");
}

/**
 * C0 (`0x00`-`0x1F`) and C1 (`0x7F`-`0x9F`) control-character ranges.
 * Built via RegExp constructor so the source file itself stays free of
 * literal control bytes.
 */
// deno-lint-ignore no-control-regex -- stripping control bytes is the point.
const CONTROL_CHARS = new RegExp("[\\x00-\\x1F\\x7F-\\x9F]", "g");

/**
 * Sanitise an untrusted, externally-controlled string before it is
 * interpolated into a structured log line (Issue #2797).
 *
 * GitHub issue titles (and skip details derived from them) are fully
 * attacker-controlled. Without sanitisation an embedded newline can
 * forge a `[issue-finder] …` log line, ANSI/terminal escapes can
 * manipulate an operator's terminal, and an embedded `"` can break the
 * `key="value"` field framing. This strips the C0/C1 control ranges
 * (replacing each with a space), escapes embedded double quotes, and
 * clamps the length.
 *
 * @param value - The untrusted string to sanitise.
 * @returns A single-line, control-character-free, length-clamped string.
 */
export function sanitiseLogField(value: string): string {
  return value
    .replace(CONTROL_CHARS, " ")
    .replace(/"/g, "'")
    .slice(0, MAX_UNTRUSTED_FIELD_LENGTH);
}

/**
 * Render a scan's counts as one log field set (Issue #219).
 *
 * A pool slot that finds no work logs this line, so "no eligible work" is
 * always accompanied by *why* — without needing `ISSUE_FINDER_DEBUG`, which
 * is off in production. `skipped` is the number of skip decisions taken
 * (the sum of `skippedByReason`), which counts repo-level skips that never
 * reach the per-issue `considered` tally.
 *
 * @param summary - Counts collected during the scan.
 * @param topReasons - How many skip reasons to name, busiest first.
 * @returns A single-line `key=value` summary.
 */
export function formatScanSummary(
  summary: DiagnosticSummary,
  topReasons = 3,
): string {
  const counts = Object.entries(summary.skippedByReason)
    .map(([reason, count]) => [reason, count ?? 0] as const)
    .filter(([, count]) => count > 0);
  const skipped = counts.reduce((total, [, count]) => total + count, 0);
  const top = counts
    .sort((a, b) => b[1] - a[1])
    .slice(0, Math.max(0, topReasons))
    .map(([reason, count]) => `${reason}=${count}`)
    .join(",");
  return `considered=${summary.totalConsidered} ` +
    `eligible=${summary.totalEligible} skipped=${skipped} ` +
    `top-skips=${top || "(none)"}`;
}

/**
 * What the three counters actually measure (Issue #1573).
 *
 * `considered` and `eligible` tally **issues** that reached the per-issue
 * filter; `skipped` tallies **skip decisions**, repo-level ones included,
 * which never enter the `considered` count. The three therefore need not
 * sum, and a reader who assumes they do goes looking for a counting bug
 * that is not there.
 */
export const SCAN_COUNT_POPULATIONS =
  "(considered/eligible are per-issue; skipped counts skip decisions " +
  "including repo-level ones, so the three need not sum)";

/**
 * Render a scan's outcome as the sentence a slot logs (Issue #1573).
 *
 * `formatScanSummary` renders the counters; this renders the claim built
 * around them, and the two must agree. Saying "no eligible work" beside
 * `eligible=3` reads as a self-contradiction and costs a human real
 * investigation time before they establish it was benign — the counters
 * measure different things: `eligible` is "passed the per-issue filter",
 * while the slot stopped because nothing was **claimable** (the streams
 * holding that work were occupied by another slot).
 *
 * So a scan that found eligible-but-unclaimable work says exactly that, and
 * names what refused it: the **claim path's** refusals (`claim-refusals`,
 * Issue #2404). It used to point at `top-skips`, which tallies the finder's
 * skips of the issues that were *never* eligible — so a fleet-wide
 * `stream_affinity` deadlock read as `needs-human=13,pr-blocked=13`. Only a
 * genuinely empty scan reads "no eligible work".
 *
 * @param summary - Counts collected during the scan.
 * @param topReasons - How many skip reasons to name, busiest first.
 * @returns A single-line outcome sentence carrying the counter fields.
 */
export function formatScanOutcome(
  summary: DiagnosticSummary,
  topReasons = 3,
  /**
   * Why the claim path refused the eligible issues, by reason (Issue #2404).
   * `top-skips` cannot answer that: it tallies the *finder's* skips, taken
   * before an issue is eligible.
   */
  claimRefusals?: Readonly<Record<string, number>>,
): string {
  const counters = `${
    formatScanSummary(summary, topReasons)
  } ${SCAN_COUNT_POPULATIONS}`;
  if (summary.totalEligible <= 0) return `no eligible work: ${counters}`;
  return `${summary.totalEligible} eligible, none claimable: ` +
    `claim-refusals=${formatClaimRefusals(claimRefusals, topReasons)} ` +
    `| ${counters}`;
}

/** The claim-refusal tally, busiest first; never an empty field. */
function formatClaimRefusals(
  claimRefusals: Readonly<Record<string, number>> | undefined,
  topReasons: number,
): string {
  const top = Object.entries(claimRefusals ?? {})
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, Math.max(0, topReasons))
    .map(([reason, count]) => `${reason}=${count}`)
    .join(",");
  // Eligible issues nobody recorded a refusal for is itself worth seeing: it
  // means a refusing path is not tallied, or a sibling slot holds the stream.
  return top || "(none recorded)";
}

/** How a setup-phase claim refusal opens its reason (`setup_branch_phase.ts`). */
const CLAIM_REFUSAL_PREFIX = "Issue not available:";

/** A refusal reason key, as `claim_issue.ts` spells them. */
const CLAIM_REFUSAL_KEY_RE = /^[a-z][a-z_]{1,39}$/;

/**
 * The reason key of a claim the worker was refused (Issue #2404).
 *
 * The setup phase reports a refused claim as `Issue not available: <reason>`
 * or `Issue not available: <reason>: <detail>`; a claim lost to a named winner
 * carries free text instead. Every refusal is counted — one that names no
 * recognisable key is `other`, never dropped, because an untallied refusal is
 * what hid the 2026-09-18 affinity deadlock.
 *
 * @param reason - A failed run's `reason`.
 * @returns The reason key, `other`, or `null` when this is not a claim refusal.
 */
export function claimRefusalReason(reason: string): string | null {
  if (!reason.startsWith(CLAIM_REFUSAL_PREFIX)) return null;
  const rest = reason.slice(CLAIM_REFUSAL_PREFIX.length).trim();
  const key = rest.split(":", 1)[0]?.trim() ?? "";
  return CLAIM_REFUSAL_KEY_RE.test(key) ? key : "other";
}

/**
 * Claim refusals that mean another worker holds the issue or it is already
 * done — the expected path, logged at INFO (Issue #4063). Everything else
 * (`not_assignable`, `forbidden`, `verification_failed`, free text, ...) is
 * degraded and stays at WARNING.
 */
const ROUTINE_CLAIM_REFUSALS: ReadonlySet<string> = new Set([
  "already_assigned",
  "already_closed",
  "race_lost",
  "heartbeat_active",
  "recent_claim",
  "fleet_pr_exists",
  "completion_mode",
]);

/**
 * Whether a failed run's reason is a routine claim refusal (Issue #4063).
 *
 * @param reason - A failed run's `reason`.
 * @returns True only for the expected refusals in {@link ROUTINE_CLAIM_REFUSALS}.
 */
export function isRoutineClaimRefusal(reason: string): boolean {
  const key = claimRefusalReason(reason);
  return key !== null && ROUTINE_CLAIM_REFUSALS.has(key);
}

/**
 * Check whether issue finder diagnostics are enabled.
 *
 * Reads from the ISSUE_FINDER_DEBUG environment variable.
 * Returns true when set to "true" or "1".
 */
export function isDiagnosticsEnabled(): boolean {
  const value = Deno.env.get("ISSUE_FINDER_DEBUG");
  return value === "true" || value === "1";
}

/**
 * Create an issue finder diagnostic logger.
 *
 * When enabled, logs structured messages to stderr via the provided
 * write function. When disabled, all methods are no-ops (except
 * getSummary which still tracks counts).
 *
 * @param options - Configuration options
 * @returns Diagnostic logger instance
 */
export function createDiagnostics(options: {
  enabled?: boolean;
  write?: (message: string) => void;
} = {}): IssueFinderDiagnostics {
  const enabled = options.enabled ?? isDiagnosticsEnabled();
  const write = options.write ?? ((msg: string) => console.error(msg));
  const messages: string[] = [];

  let totalConsidered = 0;
  let totalEligible = 0;
  const skippedByReason: Partial<Record<SkipReason, number>> = {};
  let claimRaceWins = 0;
  let claimRaceLosses = 0;

  function emit(msg: string): void {
    messages.push(msg);
    if (enabled) {
      write(msg);
    }
  }

  return {
    get enabled() {
      return enabled;
    },

    logRepoClassification(
      repo: string,
      classification: RepoClassification,
    ): void {
      emit(`[issue-finder] repo=${repo} classification=${classification}`);
    },

    logIssueConsidered(repo: string, issueNumber: number, title: string): void {
      totalConsidered++;
      emit(
        `[issue-finder] repo=${repo} issue=#${issueNumber} status=considered title="${
          sanitiseLogField(title)
        }"`,
      );
    },

    logIssueSkipped(
      repo: string,
      issueNumber: number,
      reason: SkipReason,
      detail?: string,
    ): void {
      skippedByReason[reason] = (skippedByReason[reason] ?? 0) + 1;
      const detailStr = detail ? ` detail="${sanitiseLogField(detail)}"` : "";
      emit(
        `[issue-finder] repo=${repo} issue=#${issueNumber} skipped=${reason}${detailStr}`,
      );
    },

    logIssueEligible(repo: string, issueNumber: number): void {
      totalEligible++;
      emit(`[issue-finder] repo=${repo} issue=#${issueNumber} status=eligible`);
    },

    logFleetPrGuard(
      repo: string,
      authors: string[],
      perAuthorCounts: Record<string, number>,
      totalPrs: number,
    ): void {
      const breakdown = authors
        .map((a) => `${sanitiseLogField(a)}=${perAuthorCounts[a] ?? 0}`)
        .join(",");
      emit(
        `[issue-finder] repo=${repo} fleet-pr-guard authors=${authors.length} per-author=${
          breakdown || "(none)"
        } total-open-prs=${totalPrs}`,
      );
    },

    logFleetAuthorSetDivergence(divergence: FleetAuthorSetDivergence): void {
      if (!divergence.diverged) return;
      const render = (authors: string[]) =>
        authors.map((a) => sanitiseLogField(a)).join(",") || "(none)";
      // Issue #4024: written unconditionally — a divergence means a fleet
      // PR can block work that no scan maintains, and an operator must see
      // it without enabling debug diagnostics.
      const message = `[issue-finder] fleet-author-set-divergence ` +
        `missing-from-maintenance=${
          render(divergence.missingFromMaintenance)
        } ` +
        `missing-from-blocking=${render(divergence.missingFromBlocking)}`;
      messages.push(message);
      write(message);
    },

    logBlockingPr(info: BlockingPrInfo): void {
      const blocked = info.blockedIssues.map((n) => `#${n}`).join(",") ||
        "(none)";
      const author = info.author.trim().length > 0
        ? sanitiseLogField(info.author)
        : "(unknown)";
      // Issue #4024: written unconditionally so a stalled fleet PR is
      // diagnosable from the ordinary worker log.
      const message = `[issue-finder] repo=${info.repo} pr-blocks-work-on ` +
        `pr=#${info.prNumber} author=${author} ` +
        `base=${sanitiseLogField(info.baseRef)} blocked-issues=${blocked} ` +
        `in-maintenance-set=${info.inMaintenanceSet}`;
      messages.push(message);
      write(message);
    },

    logDependencyPromoted(
      repo: string,
      issueNumber: number,
      promotedBy: ChainIssueRef,
    ): void {
      const message = `[issue-finder] promoted-dependency=${
        sanitiseLogField(repo)
      }#${issueNumber} for #${promotedBy.number}`;
      messages.push(message);
      write(message);
    },

    logChainRootFleetWorking(
      repo: string,
      issueNumber: number,
      assignee: string,
    ): void {
      emit(
        `[issue-finder] chain-root-in-progress repo=${
          sanitiseLogField(repo)
        } issue=#${issueNumber} assignee=${sanitiseLogField(assignee)}`,
      );
    },

    logFinalSelection(repo: string, issueNumber: number, source: string): void {
      emit(
        `[issue-finder] selected repo=${repo} issue=#${issueNumber} source=${source}`,
      );
    },

    logConflictRedoSelection(info: {
      repo: string;
      number: number;
      source: string;
      restartedAt: string;
    }): void {
      const message = `[issue-finder] selected repo=${
        sanitiseLogField(info.repo)
      } issue=#${info.number} reason=conflict-redo source=${
        sanitiseLogField(info.source)
      } restarted-at=${sanitiseLogField(info.restartedAt)}`;
      messages.push(message);
      write(message);
    },

    logBundlePreview(info: {
      repo: string;
      number: number;
      companions: readonly number[];
    }): void {
      const message = `[issue-finder] bundle-preview repo=${
        sanitiseLogField(info.repo)
      } issue=#${info.number} companions=${
        info.companions.map((n) => `#${n}`).join(",")
      }`;
      messages.push(message);
      write(message);
    },

    logCloseOutSelection(info: CloseOutSelectionInfo): void {
      const selected = `${
        sanitiseLogField(info.selectedRepo)
      }#${info.selectedNumber}`;
      let message =
        `[issue-finder] close-out: has ${info.remainingViable} viable ` +
        `issues left, selecting ${selected}`;
      if (
        info.passedOverRepo !== undefined &&
        info.passedOverNumber !== undefined &&
        info.passedOverSource !== undefined
      ) {
        const passedOver = `${
          sanitiseLogField(info.passedOverRepo)
        }#${info.passedOverNumber}`;
        message += ` over ${closeOutPassedOverTier(info.passedOverSource)} ` +
          passedOver;
      }
      messages.push(message);
      write(message);
    },

    logCloseOutListingFailed(repo: string, detail: string): void {
      const message = `[issue-finder] close-out: listing-failed repo=${
        sanitiseLogField(repo)
      } detail="${sanitiseLogField(detail)}"`;
      messages.push(message);
      write(message);
    },

    logClaimRaceOutcome(
      repo: string,
      issueNumber: number,
      outcome: ClaimRaceOutcome,
      competingWorkers: number,
    ): void {
      if (outcome === "won") {
        claimRaceWins++;
      } else {
        claimRaceLosses++;
      }
      emit(
        `[issue-finder] repo=${repo} issue=#${issueNumber} claim_race=${outcome} competing_workers=${competingWorkers}`,
      );
    },

    logSelectionReasoning(
      selected: SelectionReasoningSubject,
      configuredLabelConsidered: number,
      blockedEntries: BlockedCandidateInfo[],
    ): void {
      // Issue #1718: this line is emitted unconditionally so the user
      // can see why top-priority was passed over without having to set
      // ISSUE_FINDER_DEBUG=true. All other diagnostic lines remain
      // debug-gated.
      const blockedList = formatSelectionBlockedField(blockedEntries);
      const blockedField = blockedList.length > 0
        ? ` blocked=${blockedList}`
        : "";
      const message =
        `[issue-finder] selection-reasoning selected=${selected.repo}#${selected.number} ` +
        `source=${selected.source} configured-label-considered=${configuredLabelConsidered} ` +
        `configured-label-blocked=${blockedEntries.length}${blockedField}`;
      messages.push(message);
      write(message);
    },

    getSummary(): DiagnosticSummary {
      const summary: DiagnosticSummary = {
        totalConsidered,
        totalEligible,
        skippedByReason: { ...skippedByReason },
        claimRaceWins,
        claimRaceLosses,
      };

      if (enabled) {
        const totalSkipped = totalConsidered - totalEligible;
        const reasonParts = Object.entries(skippedByReason)
          .map(([reason, count]) => `${reason}=${count}`)
          .join(" ");
        const raceParts = claimRaceWins + claimRaceLosses > 0
          ? ` claim_race_wins=${claimRaceWins} claim_race_losses=${claimRaceLosses}`
          : "";
        emit(
          `[issue-finder] summary total_considered=${totalConsidered} total_eligible=${totalEligible} total_skipped=${totalSkipped}${
            reasonParts ? ` ${reasonParts}` : ""
          }${raceParts}`,
        );
      }

      return summary;
    },

    getMessages(): string[] {
      return [...messages];
    },
  };
}
