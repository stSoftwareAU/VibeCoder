/**
 * Idle-detection audit diagnostics (Issue #2106).
 *
 * The Priority 2 scan in `run_core.ts` walks every monitored repo and
 * sets `tracker.foundClaimableIssue = true` when an issue is claimed.
 * When that flag is `false` at end-of-cycle the worker calls the
 * idle-task filer — and PRs #2046 / #2089 / #2092 / #2095 have all been
 * landed because the filer was firing more often than expected.
 *
 * The fix shape proposed in #2106 is observability, not yet another
 * filter: emit per-repo per-tick diagnostics so operators can see, from
 * the log alone, whether the worker truly had no claimable work, and
 * cross-check the scan's verdict. The audit also tags every line with a
 * host identifier so concurrent multi-host idle declarations are visible
 * in aggregated logs.
 *
 * # What "claimable" means here
 *
 * The audit re-classifies open issues using the same signals the
 * Priority 2 scan and `findOldestIssue` use, but reads them off a single
 * `gh issue list` per repo so the probe is cheap. An issue is
 * *claimable* when every gate below passes:
 *
 *   1. Carries at least one approved-work label
 *      (`top-priority`, `work-on`, `low-priority`, `idle-task`).
 *   2. Carries no blocking label (`failed`, `needs-revision`,
 *      `refine-issue`, `planning`, `question`, `needs-human`,
 *      `backtesting`).
 *   3. Has no assignees (`filterByAssignee` in `issue_filter.ts`).
 *   3a. Its priority label was added by a trusted author (Issue #4212).
 *      Issues named by `untrustedLabelIssues` are excluded as
 *      `label_author_not_allowed`, matching the claim scan's
 *      `label-author-not-allowed` skip. Absent, the gate is skipped.
 *   3b. Is not a milestone-tracking issue — `filterAndSort` drops those
 *      in the same pass (Issue #1134, gate added by Issue #1050).
 *   4. Its work stream — the milestone title, or `""` for default
 *      branch — is not already occupied. The verdict comes from the
 *      scan's own `isMilestoneOccupied`, over the scan's own account
 *      set: `workerUser` plus the caller's `pushCapableAuthors` (Issues
 *      #1050, #1064). Supply that set, or a stream a sibling worker
 *      holds reads as free here and as `milestone-occupied` to the
 *      scan — the divergence behind the ten-day fleet-wide idle-task
 *      drought of 2026-08-26, when one assignment in the
 *      default-branch stream made a 24-issue backlog unclaimable while
 *      the audit went on counting all 24.
 *   5. No open PR blocks its work stream under the scan's own
 *      milestone-aware rule (`getBlockingPRForIssue`), unless the issue
 *      carries `ignore-open-prs` (Issue #4223). Requires the caller to
 *      supply PRs via `openPRsFn`; without them this gate is skipped.
 *   6. This run is not holding the issue back (Issue #655) — the
 *      `isIssueInCooldown` predicate `find_oldest_issue.ts` filters every
 *      tier's candidates against, covering the persisted retry cooldown and
 *      the per-run processed-issue registry. The predicate is also handed
 *      the issue's milestone title so a paced milestone can be held (Issue
 *      #3587). Requires the caller to supply `runLocalHoldFn`; without it
 *      this gate is skipped.
 *
 * The probe deliberately stops short of the remaining run-local filters
 * (the closed-PR cooldown, the per-cycle adaptive floor) so the diagnostic
 * answers the cross-fleet question "is there work GitHub *could* hand to a
 * worker right now?" rather than "did this particular worker pick something
 * up this cycle?".
 *
 * Gate 6 is the exception that proves the rule, and it is here because the
 * registry's entries live as long as the process does. On 2026-08-30 two
 * `stSoftwareAU/VibeCoder` issues this run had already handed back were
 * refused silently by the scan on every later cycle while the audit went on
 * counting them, so `mis_classification` fired for the life of the run and
 * the audit's own `claimableTotal` suppressed the idle-task filer with it
 * (VibeCoder#655). The census models the same hold set from the same
 * source, so the three instruments cannot drift apart again.
 *
 * Gate 5 is not one of those run-local filters either. An issue whose PR is
 * already open and awaiting review is work GitHub *cannot* hand to a
 * worker, and open PRs awaiting review are this fleet's normal steady
 * state — so without it the audit disagreed with a correct scan on
 * essentially every tick (1512 alerts in a single log on host-3), drowning
 * the genuine #2106 symptom it exists to surface and suppressing the
 * idle-task filer for as long as any PR was open.
 *
 * # Mis-classification alert
 *
 * When the audit reports `claimable_total > 0` but the caller reports
 * the scan claimed nothing (`foundClaimableIssue=false`), a single
 * `[idle-detect] ... ALERT mis_classification ...` line is emitted
 * listing the offending repos. That is the "audit catches the original
 * symptom" acceptance criterion: log scrapers can grep for the literal
 * `mis_classification` token.
 *
 * # Probe-failure classification (Issue #4035)
 *
 * Every `gh issue list` failure used to collapse into a single
 * `reason=probe_error` line, so a repo the worker could no longer *see*
 * (#4028) looked identical to a five-second network blip.
 * {@link classifyProbeFailure} splits those into `access_denied`,
 * `transient` and `parse_failed`, recorded on the snapshot and appended
 * to the log line as `failure_kind=<kind>`.
 *
 * Australian English spelling used throughout (behaviour, organisation).
 */

import { runGhCommand } from "./github.ts";
import {
  type ClosedPR,
  getBlockingPRForIssue,
  hasOpenSubIssues,
  isBlockedByRecentlyClosedPR,
  type OpenPR,
  parseSubIssuesSummary,
} from "./issue_query.ts";
import {
  DEFAULT_STREAM_SHARING_TIERS,
  type FilterableIssue,
  isMilestoneOccupied,
  isMilestoneTrackingIssue,
  isStreamSharingTier,
  refusedLabelNames,
} from "./issue_filter.ts";
import { LABEL_DEFAULTS } from "./config_defaults.ts";
import { IDLE_TASK_LABEL } from "./idle_task_issue.ts";
// Issue #4037: the audit's per-repo probe also feeds the access store.
import { recordRepoProbeBestEffort } from "./monitored_repo_access.ts";
import { extractDeploymentPrerequisites } from "./deployment_prerequisites.ts";
import { collectDeployedPrerequisites } from "./dependency_landed.ts";
import { collectMilestoneReleasedIssues } from "./milestone_released_issues.ts";
import type { IssueCache } from "./issue_cache.ts";
import { extractDependencyReferencesDetailed } from "./issue_dependencies.ts";
import { isTimeDeferred } from "./time_deferral.ts";

// ---------------------------------------------------------------------------
// Label sets
// ---------------------------------------------------------------------------

/**
 * Labels that mark an issue as "approved work the scan loop can claim".
 * Mirrors `APPROVED_WORK_LABELS` in `repo_busy_for_idle_task.ts` so the
 * two checks stay in lockstep — the busy gate skips repos with any of
 * these, the audit counts them.
 */
export const CLAIMABLE_LABELS: readonly string[] = [
  LABEL_DEFAULTS.topPriorityLabel,
  LABEL_DEFAULTS.workOnLabel,
  LABEL_DEFAULTS.lowPriorityLabel,
  IDLE_TASK_LABEL,
] as const;

/**
 * Discovery labels the week-pace guard leaves in the ladder (Issues #1885,
 * #1915).
 *
 * `selectHighestPriority` drops tiers 3 and 4 while the guard is engaged, so
 * an issue carrying one of these is still claimable and everything else in
 * {@link CLAIMABLE_LABELS} is not. Expressed as the exemption rather than the
 * suppression so a discovery label added to the ladder above tier 3 has to be
 * named here deliberately, and an unrecognised one fails safe by
 * under-counting claimable work — the direction this module always prefers.
 */
const PACE_EXEMPT_LABELS: readonly string[] = [
  LABEL_DEFAULTS.topPriorityLabel,
  LABEL_DEFAULTS.workOnLabel,
] as const;

/**
 * Labels that exclude an issue from the discovery scan regardless of
 * its discovery label. Is the blocking set `filterAndSort` uses, taken from
 * the same owner (`refusedLabelNames`) so the two cannot drift (Issue #5946).
 */
export const BLOCKING_LABELS: readonly string[] = refusedLabelNames(
  LABEL_DEFAULTS,
);

// ---------------------------------------------------------------------------
// Public data shape
// ---------------------------------------------------------------------------

/** Dominant reason `claimable=0` for a single repo. */
export type ClaimableSkipReason =
  | "has_claimable"
  | "no_open"
  | "label_filter"
  | "assignee_filter"
  /** Priority label added by an author the claim scan does not trust (#4212). */
  | "label_author_not_allowed"
  | "blocking_label"
  /** Every candidate is a milestone-tracking issue (Issue #1050). */
  | "milestone_tracker"
  | "stream_occupied"
  | "pr_blocked"
  /** Every candidate is named by a merged fleet PR (GRQ#4419). */
  | "merged_pr_blocked"
  /** Every candidate is held back by this run itself (Issue #655). */
  | "run_local_hold"
  /** Every candidate sits in a tier the week-pace guard skipped (#1915). */
  | "pace_suppressed"
  /** Every candidate is idle-task-only work the quota gate deferred (#3628). */
  | "quota_idle_deferred"
  /** Every candidate names an open dependency or has open sub-issues (Issue #3334). */
  | "dependency_blocked"
  /** Every candidate carries a future `Deferred until` line (Issue #3334). */
  | "time_deferred"
  | "probe_error";

/**
 * Audit verdict for a single repo. `total_open` counts every open issue
 * gh reports (capped at the probe's `--limit`); `claimable` is the
 * subset that passes every gate. `reason` is `"has_claimable"` when
 * `claimable > 0`.
 */
export interface RepoClaimableSnapshot {
  repo: string;
  totalOpen: number;
  claimable: number;
  reason: ClaimableSkipReason;
  /** When `reason === "probe_error"`, the gh / parse error message. */
  errorMessage?: string;
  /**
   * When `reason === "probe_error"`, the classification of
   * {@link RepoClaimableSnapshot.errorMessage} — see
   * {@link classifyProbeFailure}. Absent for every other reason.
   */
  failureKind?: ProbeFailureKind;
}

/** Output of {@link auditClaimableState}. */
export interface ClaimableAuditResult {
  /** Monotonic tick counter supplied by the caller. */
  tick: number;
  /** `hostname:pid` so multi-host idle declarations are visible. */
  host: string;
  /** One entry per repo, in input order. */
  perRepo: RepoClaimableSnapshot[];
  /** Sum of `claimable` across every repo. */
  claimableTotal: number;
  /**
   * `true` when `claimableTotal > 0` but the caller asked us to record a
   * `foundClaimableIssue=false` cycle. Operators grep for the literal
   * `mis_classification` token in the emitted alert line.
   */
  misClassification: boolean;
  /** Repos that contributed to `misClassification` (claimable > 0). */
  misClassificationRepos: string[];
}

// ---------------------------------------------------------------------------
// gh schema
// ---------------------------------------------------------------------------

interface GhIssueLabel {
  name?: string;
}
interface GhIssueAssignee {
  login?: string;
}
interface GhIssueMilestone {
  title?: string;
}
interface GhIssue {
  number?: number;
  title?: string;
  labels?: GhIssueLabel[];
  assignees?: GhIssueAssignee[];
  milestone?: GhIssueMilestone | null;
  /** Raw GitHub native sub-issue counts, validated by `parseSubIssuesSummary`. */
  subIssuesSummary?: unknown;
}

export function normaliseIssue(raw: unknown): {
  number: number;
  title: string;
  labels: string[];
  assignees: string[];
  milestone: string;
  /** Issue #857: carries the dependency references the scan's gate reads. */
  body?: string;
  /** GitHub native sub-issue counts (Issue #3314); absent when invalid/missing. */
  subIssuesSummary?: { total: number; completed: number };
} | null {
  if (typeof raw !== "object" || raw === null) return null;
  const v = raw as GhIssue;
  if (typeof v.number !== "number" || !Number.isFinite(v.number)) return null;
  const title = typeof v.title === "string" ? v.title : "";
  // Two shapes arrive here: raw `gh issue list --json` objects (`labels:
  // [{name}]`, `assignees: [{login}]`, `milestone: {title}`) and the
  // already-flattened `FilterableIssue` the shared `issues_all` cache holds
  // (`labels: string[]`, `assignees: string[]`, `milestone: string`).
  const labels = Array.isArray(v.labels)
    ? (v.labels as unknown[])
      .map((l) =>
        typeof l === "string"
          ? l
          : (typeof (l as { name?: unknown })?.name === "string"
            ? (l as { name: string }).name
            : null)
      )
      .filter((s): s is string => s !== null)
    : [];
  const assignees = Array.isArray(v.assignees)
    ? (v.assignees as unknown[])
      .map((a) =>
        typeof a === "string"
          ? a
          : (typeof (a as { login?: unknown })?.login === "string"
            ? (a as { login: string }).login
            : null)
      )
      .filter((s): s is string => s !== null)
    : [];
  const rawMilestone = v.milestone as unknown;
  const milestone = typeof rawMilestone === "string"
    ? rawMilestone
    : (typeof (rawMilestone as { title?: unknown })?.title === "string"
      ? (rawMilestone as { title: string }).title
      : "");
  const body = typeof (v as { body?: unknown }).body === "string"
    ? (v as { body: string }).body
    : undefined;
  // Issue #3314: native sub-issue counts, kept only when valid.
  const subIssuesSummary = parseSubIssuesSummary(v.subIssuesSummary);
  return {
    number: v.number,
    title,
    labels,
    assignees,
    milestone,
    ...(body === undefined ? {} : { body }),
    ...(subIssuesSummary === undefined ? {} : { subIssuesSummary }),
  };
}

// ---------------------------------------------------------------------------
// Pure classifier (extracted so unit tests can exercise it without gh)
// ---------------------------------------------------------------------------

/**
 * Bypass label: the operator has declared that open PRs must not hold this
 * issue back. Mirrors the census (Issue #3526) — raw label presence only, no
 * timeline lookup, because the audit must stay a cheap probe.
 */
const IGNORE_OPEN_PRS_LABEL = "ignore-open-prs";

/**
 * True when an open PR blocks `issue` under the same milestone-aware rule the
 * Priority 2 scan applies (Issue #4223).
 *
 * `pushCapableAuthors` is the fleet identity, so a human's open PR never
 * defers an issue (Issue #4133) — the same rule the scan applies. Passing an
 * empty set, or PRs whose author was never stamped (the shared
 * `prs_open_all` cache does not carry one), classifies nothing as human and
 * leaves every open PR blocking: the fail-safe `isHumanAuthoredPr` documents,
 * and what the audit did before Issue #1050 gave callers a set to pass.
 */
function isPrBlocked(
  issue: { number: number; labels: string[]; milestone: string },
  openPRs: readonly OpenPR[],
  pushCapableAuthors: readonly string[],
  fleetPrSlots: number | undefined,
): boolean {
  if (issue.labels.includes(IGNORE_OPEN_PRS_LABEL)) return false;
  // Issue #2663: the same per-repo slot cap the scan applies to the
  // default-branch stream; `fetchAllOpenPRs` rows carry `authorLogin`, which
  // the gate classifies on, so a human's PR never counts here either.
  return getBlockingPRForIssue(
    [...openPRs],
    issue.milestone,
    pushCapableAuthors,
    fleetPrSlots,
    // Issue #6014: the rules about the issue's own PR, as the scan applies them.
    issue.number,
  ) !== null;
}

/**
 * True when a **merged** fleet PR names `issue` (GRQ#4419).
 *
 * Since Issue #3151 that block is permanent — the Priority 2 scan refuses the
 * issue as `merged-pr-permanent` on every cycle until a trusted author
 * re-applies the pickup label with a date after the merge. The audit did not
 * model it, so a permanently stranded issue kept the `mis_classification`
 * ALERT firing for ever against a scan that was right.
 *
 * Closed-unmerged entries are filtered out: their block is cooldown-windowed
 * and self-clearing. The re-label escape hatch is not modelled either — it
 * needs a per-issue timeline call this cheap probe must not make — so the
 * gate under-counts rather than inventing claimable work.
 */
function isMergedPrBlocked(
  issue: { number: number },
  mergedPRs: readonly ClosedPR[],
): boolean {
  const merged = mergedPRs.filter((pr) => pr.merged === true);
  return isBlockedByRecentlyClosedPR(merged, issue.number) !== null;
}

/**
 * Probe verdict for a single issue. `claimable=true` means every gate
 * in {@link auditClaimableState}'s docstring passes. `excludedBy` is
 * populated only when `claimable=false`.
 */
export type IssueExclusionReason =
  | "label_filter"
  | "assignee_filter"
  /** Priority label added by an author the claim scan does not trust (#4212). */
  | "label_author_not_allowed"
  | "blocking_label"
  /** A milestone-tracking issue `filterAndSort` drops (Issue #1050). */
  | "milestone_tracker"
  | "stream_occupied"
  | "pr_blocked"
  /** Named by a merged fleet PR — a permanent skip (GRQ#4419). */
  | "merged_pr_blocked"
  /** Names an open dependency the scan refuses it for (#460, GRQ#4465). */
  | "dependency_blocked"
  /** A future `Deferred until` line in the worker record block (#2873). */
  | "time_deferred"
  /** Held back by this run's own cooldown / processed-issue registry (#655). */
  | "run_local_hold"
  /**
   * In a tier the week-pace guard dropped from the ladder (Issues #1885,
   * #1915) — `low-priority` or `idle-task`, for the rest of the week.
   */
  | "pace_suppressed"
  /**
   * Idle-task-only work the quota polling gate deferred for the cycle
   * (Issue #3628) — the idle collector never ran while the GraphQL quota
   * was below the idle floor.
   */
  | "quota_idle_deferred";

export interface IssueVerdict {
  number: number;
  claimable: boolean;
  excludedBy?: IssueExclusionReason;
  milestone: string;
}

export interface ClassifyOptions {
  workerUser: string;
  /**
   * The accounts the fleet operates beside `workerUser`, as
   * `resolveFleetMaintenanceAuthorSet` resolves them — the host login,
   * `fleet_pr_authors` and `service_accounts` (Issue #1050).
   *
   * `isMilestoneOccupied` treats a work stream as occupied when an issue in
   * it is assigned to ANY of those accounts, not just this worker's own
   * login, and the audit now calls that very function. Without the same set
   * here, an issue a *sibling* worker holds read as claimable to the audit
   * and as `milestone-occupied` to the scan — the divergence that suppressed
   * idle-task filing fleet-wide for ten days.
   *
   * NEVER `config.allowedAuthors` (Issue #1064): that is a permission list
   * and legitimately holds humans, and there is no scheduling between humans
   * and Vibe Coders — a human's assignment must never park a work stream.
   *
   * Omitted → this worker alone, which is what the audit counted before and
   * what made a sibling's assignment look like claimable work.
   */
  pushCapableAuthors?: readonly string[];
  /**
   * The discovery labels that make an issue a candidate. Defaults to
   * {@link CLAIMABLE_LABELS}.
   *
   * The fleet-global existence gate asks the narrower
   * `REAL_WORK_LABELS` question — "is there genuine work anywhere?", with
   * `idle-task` excluded because an open wrapper is already caught by the
   * cross-repo dedup — and reads its answer from this same classifier so
   * the two cannot drift (Issue #1050).
   */
  claimableLabels?: readonly string[];
  /**
   * The repo's open PRs, so the classifier can apply the scan's
   * milestone-aware blocking rule (Issue #4223).
   *
   * Omitted or empty means "no PR data" and no issue is excluded by this
   * gate — the same fail-safe the census takes (Issue #3526): under-counting
   * blockers merely alerts on work that will not be claimed, whereas
   * inventing blockers would hide the mis-classification this audit exists
   * to catch.
   */
  openPRs?: readonly OpenPR[];
  /**
   * The repo's fleet PR cap on the default-branch stream (Issue #2663,
   * `resolveFleetPrSlots`) — the value the scan passes to
   * `getBlockingPRForIssue`. Omitted → `DEFAULT_FLEET_PR_SLOTS`.
   */
  fleetPrSlots?: number;
  /**
   * The repo's closed/merged fleet PRs, so the classifier can apply the
   * scan's permanent `merged-pr-permanent` gate (GRQ#4419). Only entries
   * with `merged: true` are honoured. Omitted or empty means "no data" and
   * no issue is excluded by this gate — the same fail-safe as `openPRs`.
   */
  mergedPRs?: readonly ClosedPR[];
  /**
   * Issue numbers this run is holding back whatever GitHub says (Issue
   * #655) — the set `find_oldest_issue.ts` filters every tier's candidates
   * against once the collectors have passed them.
   *
   * Omitted or empty means "no data" and no issue is excluded by this gate,
   * the same fail-safe as `openPRs`: under-counting blockers merely alerts
   * on work that will not be claimed, whereas inventing them would hide the
   * mis-classification this audit exists to catch.
   */
  runLocalHolds?: ReadonlySet<number>;
  /**
   * Issue #857: the repo's own open-issue numbers, so the classifier can
   * model the scan's `dependency-blocked` gate (Issue #460, GRQ#4465) the
   * way `idle_decision_census.ts` already does — resolved from data the
   * caller holds, so it costs no extra `gh` call.
   *
   * Requires `repo` and the issues' `body`. Omitted or empty means "no data"
   * and no issue is excluded by this gate, the same fail-safe as `openPRs`.
   */
  openIssueNumbers?: ReadonlySet<number>;
  /** Repo the issues belong to, for resolving same-repo dependency refs. */
  repo?: string;
  /**
   * The repositories this fleet monitors, lower-cased (Issue #1249,
   * finding 11). A cross-repo `Depends on owner/repo#N` blocks only when it
   * names one of them; omitted or empty keeps the previous behaviour, where
   * every cross-repo reference blocks.
   */
  knownRepos?: readonly string[];
  /**
   * Whether the weekly-quota pace guard is engaged for this scan (Issues
   * #1885, #1915).
   *
   * Engaged, `selectHighestPriority` drops tiers 3 and 4 — `low-priority`
   * and `idle-task` — from the ladder entirely, so an issue whose only
   * discovery label is one of those cannot be claimed until the window
   * resets. The audit did not model that gate: on GRQ-25 it counted 87
   * pace-suppressed `low-priority` issues as claimable, so `mis_classification`
   * fired against a scan that was right and the claimable total drove the
   * idle-hooks disagreement bound.
   *
   * Omitted → off, which is the behaviour every caller had before this
   * option existed.
   */
  weekPaceEngaged?: boolean;
  /**
   * Whether the scan deferred the idle-task tier for GraphQL quota (Issue
   * #3628).
   *
   * Deferred, the scan's idle-task collector never ran, so an issue whose
   * only discovery label is `idle-task` is refused by a rule the fleet
   * applied deliberately — exactly the pace-gate shape above. An issue that
   * also carries a higher discovery label stays claimable, because its
   * collector still ran.
   *
   * Omitted → off, which is the behaviour every caller had before this
   * option existed.
   */
  quotaIdleDeferred?: boolean;
  /**
   * Issue #2533: the repo's own **open** milestone titles, so the classifier   * can model the cross-milestone dependency hold (`isDependencyBlocked`,
   * Issue #2173) the way `idle_decision_census.ts` already does (Issue #2455).
   *
   * A dependency that is closed but sits in another still-open milestone of
   * the same repo is held until that milestone merges. The audit did not model
   * that hold: GRQ-AutoTrader #738/#739 (dependencies #726/#723, closed inside
   * open milestone 32) were counted claimable, so `mis_classification` fired
   * against a scan that was right.
   *
   * These titles say whether the hold can fire;
   * {@link ClassifyOptions.milestoneReleasedIssues} carries the claim gate's
   * verdict for the closed dependencies (Issue #5763).
   *
   * Omitted or empty means "no data" and no issue is excluded by this hold —
   * the same fail-safe as `openPRs`.
   */
  openMilestones?: ReadonlySet<string>;
  /**
   * Issues whose closed same-repo dependencies the claim gate releases, from
   * `collectMilestoneReleasedIssues` (Issue #5763). Omitted, or an issue not
   * in it → the hold stays while another milestone is open.
   */
  milestoneReleasedIssues?: ReadonlySet<number>;
  /** Closed prerequisites with successful deployment evidence this scan. */
  deployedPrerequisites?: ReadonlySet<number>;
  /**
   * Issue numbers whose priority label an untrusted author added (Issue
   * #4212). The claim scan refuses those as `label-author-not-allowed`.
   *
   * Omitted or empty means "no data" and no issue is excluded by this gate,
   * the same fail-safe as `openPRs`: under-counting the refusal merely
   * alerts on work that will not be claimed, whereas inventing it would
   * hide the mis-classification this audit exists to catch.
   */
  untrustedLabelIssues?: ReadonlySet<number>;
}

/**
 * True when `issue` names an open dependency the Priority 2 scan refuses it
 * for (Issue #460, GRQ#4465).
 *
 * Mirrors `isDependencyBlockedByOpenIssue` in `idle_decision_census.ts`: a
 * same-repo `#N` absent from the open set is closed and does not block, and a
 * cross-repo reference cannot be resolved from this repo's issues, so it
 * counts as blocking — the scan fails safe the same way. Parent/child
 * blocking's native sub-issue half is handled separately, by
 * `hasOpenSubIssues` on `subIssuesSummary` from the same `gh issue list` call
 * (Issue #3314). Its body task-list half is still not modelled here: it
 * would need a per-issue API call, and omitting it under-counts, which merely
 * alerts on work that will not be claimed rather than inventing a blocker.
 *
 * `knownRepos` bounds that unresolvable case (Issue #1249, finding 11). An
 * issue body is text anybody who can open an issue writes, so
 * `Depends on attacker/repo#1` was an unconditional, unfalsifiable claim that
 * this issue is blocked — one line that removed it from the audit's
 * `claimable` count and, with it, the idle-inversion alert the count exists
 * to raise. Only a reference into a **monitored** repository is honoured now:
 * that is the form the blocked-run deferral writes, so the legitimate case is
 * unchanged, while a reference to a repository the fleet does not work in
 * cannot silence the audit. When `knownRepos` is empty the caller has no
 * repository list to check against and every cross-repo reference blocks, as
 * before.
 *
 * `openMilestones` models the cross-milestone hold (Issue #2533, mirroring the
 * census's Issue #2455 parameter): a same-repo dependency that is *closed*
 * may still hold this issue while any **other** milestone of the repo is open
 * (Issue #2173). `milestoneReleased` is the claim gate's own verdict that it
 * releases every closed dependency of this issue (Issue #5763); without it the
 * hold stays. Empty `openMilestones` means "no data" and no hold is applied.
 *
 * Deployment prerequisites remain held until positive deployment evidence,
 * independently of milestone state (Issue #5725). Missing evidence holds.
 */
function isDependencyBlockedByOpenIssue(
  body: string | undefined,
  repo: string,
  openIssueNumbers: ReadonlySet<number>,
  knownRepos: ReadonlySet<string>,
  candidateMilestone: string,
  openMilestones: ReadonlySet<string> = new Set<string>(),
  deployedPrerequisites: ReadonlySet<number> = new Set<number>(),
  milestoneReleased = false,
): boolean {
  if (body === undefined) return false;
  const deploymentHeld = extractDeploymentPrerequisites(body).some(
    (num) => openIssueNumbers.has(num) || !deployedPrerequisites.has(num),
  );
  if (deploymentHeld) return true;
  const refs = extractDependencyReferencesDetailed(body);
  const lowerRepo = repo.trim().toLowerCase();
  // The candidate's own milestone is never a cross-milestone blocker: an
  // issue is not held by the milestone it already sits in.
  const otherMilestoneOpen = [...openMilestones].some(
    (title) => title !== candidateMilestone,
  );
  return refs.some((ref) => {
    const refRepo = ref.repo?.trim().toLowerCase();
    const sameRepo = refRepo === undefined || refRepo === lowerRepo;
    if (!sameRepo) {
      return knownRepos.size === 0 || knownRepos.has(refRepo);
    }
    if (openIssueNumbers.has(ref.number)) return true;
    return otherMilestoneOpen && !milestoneReleased;
  });
}

/**
 * Classify each issue in `issues` against the same gates the
 * Priority 2 scan applies. The classifier is pure so unit tests can
 * drive every branch without stubbing gh.
 */
export function classifyIssues(
  issues: ReadonlyArray<{
    number: number;
    title?: string;
    labels: string[];
    assignees: string[];
    milestone: string;
    /** Issue #857: body, for the dependency gate. Absent → not blocked. */
    body?: string;
    /** GitHub native sub-issue counts (Issue #3314); absent → not blocked. */
    subIssuesSummary?: { total: number; completed: number };
  }>,
  opts: ClassifyOptions,
): IssueVerdict[] {
  const claimableSet = new Set(opts.claimableLabels ?? CLAIMABLE_LABELS);
  const blockingSet = new Set(BLOCKING_LABELS);
  const paceExemptSet = new Set(PACE_EXEMPT_LABELS);
  const weekPaceEngaged = opts.weekPaceEngaged === true;
  const quotaIdleDeferred = opts.quotaIdleDeferred === true;
  const untrustedLabelIssues = opts.untrustedLabelIssues ?? new Set<number>();
  const openPRs = opts.openPRs ?? [];
  const mergedPRs = opts.mergedPRs ?? [];
  const runLocalHolds = opts.runLocalHolds ?? new Set<number>();
  const openIssueNumbers = opts.openIssueNumbers ?? new Set<number>();
  const openMilestones = opts.openMilestones ?? new Set<string>();
  const knownRepos = new Set(
    (opts.knownRepos ?? [])
      .filter((r) => typeof r === "string" && r.trim().length > 0)
      .map((r) => r.trim().toLowerCase()),
  );
  const repo = opts.repo ?? "";
  const pushCapableAuthors = opts.pushCapableAuthors ?? [];
  // Issue #2873: one clock reading per audit, not per issue.
  const nowMs = Date.now();

  // Issue #1050: the scan's own view of the issue set, so the two gates
  // below are answered by the scan's own functions rather than by a second
  // implementation of the same rule. Every field `isMilestoneOccupied` and
  // `isMilestoneTrackingIssue` read comes off the probe's single
  // `gh issue list`; the rest are placeholders those two never touch.
  const asFilterable: FilterableIssue[] = issues.map((issue) => ({
    number: issue.number,
    title: issue.title ?? "",
    url: "",
    author: "",
    assignees: issue.assignees,
    labels: issue.labels,
    createdAt: "",
    milestone: issue.milestone,
    ...(issue.body === undefined ? {} : { body: issue.body }),
  }));

  // Streams the scan considers occupied — milestones (or "" for the
  // default-branch stream) that already host an issue assigned to an account
  // the fleet operates. Issue #1050: resolved through the scan's own
  // `isMilestoneOccupied`, over the scan's own account set, once per
  // distinct stream. The hand-rolled version here matched `workerUser`
  // alone, so an issue a sibling worker held left the stream reading as free
  // to the audit while the scan refused every issue in it as
  // `milestone-occupied`.
  const occupiedStreams = new Set<string>();
  for (const stream of new Set(issues.map((i) => i.milestone))) {
    if (
      isMilestoneOccupied(
        asFilterable,
        stream,
        opts.workerUser,
        [...pushCapableAuthors],
      )
    ) {
      occupiedStreams.add(stream);
    }
  }
  const trackers = new Set(
    asFilterable.filter((i) => isMilestoneTrackingIssue(i)).map((i) =>
      i.number
    ),
  );

  const result: IssueVerdict[] = [];
  for (const issue of issues) {
    const hasClaimable = issue.labels.some((l) => claimableSet.has(l));
    if (!hasClaimable) {
      result.push({
        number: issue.number,
        claimable: false,
        excludedBy: "label_filter",
        milestone: issue.milestone,
      });
      continue;
    }
    if (issue.labels.some((l) => blockingSet.has(l))) {
      result.push({
        number: issue.number,
        claimable: false,
        excludedBy: "blocking_label",
        milestone: issue.milestone,
      });
      continue;
    }
    if (issue.assignees.length > 0) {
      result.push({
        number: issue.number,
        claimable: false,
        excludedBy: "assignee_filter",
        milestone: issue.milestone,
      });
      continue;
    }
    // Issue #4212: the scan's `label-author-not-allowed` skip, applied
    // straight after the assignee gate and before the tracker drop. Absent
    // `untrustedLabelIssues`, nothing is excluded here.
    if (untrustedLabelIssues.has(issue.number)) {
      result.push({
        number: issue.number,
        claimable: false,
        excludedBy: "label_author_not_allowed",
        milestone: issue.milestone,
      });
      continue;
    }
    // Issue #1050: `filterAndSort` drops milestone-tracking issues in the
    // same pass as assignees and blocking labels (Issue #1134), so a tracker
    // carrying a discovery label is work the scan can never action. The
    // audit counted it, and #2751 has already shown what counting work the
    // scan permanently skips does to a backlog.
    if (trackers.has(issue.number)) {
      result.push({
        number: issue.number,
        claimable: false,
        excludedBy: "milestone_tracker",
        milestone: issue.milestone,
      });
      continue;
    }
    // Issue #2532: occupancy serialises `low-priority` and `idle-task` only.
    // A `top-priority` or `work-on` claim joins a busy stream in its own
    // fresh conversation (Issue #2530) and the collectors no longer refuse
    // it, so excluding it here would put the audit back in disagreement with
    // the scan — the divergence the 2026-08-26 idle-task drought was.
    if (
      occupiedStreams.has(issue.milestone) &&
      !isStreamSharingTier(issue.labels, DEFAULT_STREAM_SHARING_TIERS)
    ) {
      result.push({
        number: issue.number,
        claimable: false,
        excludedBy: "stream_occupied",
        milestone: issue.milestone,
      });
      continue;
    }
    // Issue #4223: an open PR in the issue's work stream means the Priority 2
    // scan will not claim it, so counting it as claimable made the audit
    // permanently disagree with a scan that was right. Work waiting on human
    // review is this fleet's normal steady state, so the `mis_classification`
    // ALERT fired on essentially every tick — 1512 times in one log — and the
    // genuine #2106 symptom became indistinguishable from the noise.
    //
    // Applied last, so an issue excluded for a more fundamental reason keeps
    // that reason: `pr_blocked` marks only issues that would otherwise be
    // claimable right now.
    if (
      openPRs.length > 0 &&
      isPrBlocked(issue, openPRs, pushCapableAuthors, opts.fleetPrSlots)
    ) {
      result.push({
        number: issue.number,
        claimable: false,
        excludedBy: "pr_blocked",
        milestone: issue.milestone,
      });
      continue;
    }
    // GRQ#4419: a merged fleet PR naming this issue is a *permanent* skip
    // (Issue #3151), so counting it as claimable made the audit disagree with
    // a scan that was right on every tick, for ever. Applied last for the
    // same reason as `pr_blocked` — a more fundamental exclusion wins.
    if (mergedPRs.length > 0 && isMergedPrBlocked(issue, mergedPRs)) {
      result.push({
        number: issue.number,
        claimable: false,
        excludedBy: "merged_pr_blocked",
        milestone: issue.milestone,
      });
      continue;
    }
    // Issue #2873: mirrors the scan's own `isTimeDeferred` gate, applied
    // immediately before the dependency-blocked gate below — the scan's own
    // order — so an issue that is both time-deferred and dependency-blocked
    // keeps `time_deferred`, not `dependency_blocked`. Absent body → not
    // deferred, same fail-safe direction as the dependency gate below.
    if (isTimeDeferred(issue.body ?? "", nowMs)) {
      result.push({
        number: issue.number,
        claimable: false,
        excludedBy: "time_deferred",
        milestone: issue.milestone,
      });
      continue;
    }
    // Issue #3314: native sub-issue blocking, read from `subIssuesSummary` on
    // the same `gh issue list` call — independent of `openIssueNumbers` /
    // `openMilestones`, since it needs neither to be known.
    if (hasOpenSubIssues(issue)) {
      result.push({
        number: issue.number,
        claimable: false,
        excludedBy: "dependency_blocked",
        milestone: issue.milestone,
      });
      continue;
    }
    // Issue #857: the scan's eighth gate, absent here until now — the audit
    // counted dependency-blocked issues as claimable and disagreed with a
    // scan that was right, on every tick. Applied in the scan's own order,
    // so an issue refused for a more fundamental reason keeps that reason.
    //
    // Issue #2533: `openMilestones` alone is enough to fire this gate. A
    // cross-milestone hold applies precisely when every dependency is
    // *closed*, so gating it behind `openIssueNumbers.size > 0` would have
    // suppressed the case it exists to catch.
    if (
      repo !== "" &&
      (openIssueNumbers.size > 0 || openMilestones.size > 0 ||
        extractDeploymentPrerequisites(issue.body ?? "").length > 0) &&
      isDependencyBlockedByOpenIssue(
        issue.body,
        repo,
        openIssueNumbers,
        knownRepos,
        issue.milestone,
        openMilestones,
        opts.deployedPrerequisites,
        opts.milestoneReleasedIssues?.has(issue.number),
      )
    ) {
      result.push({
        number: issue.number,
        claimable: false,
        excludedBy: "dependency_blocked",
        milestone: issue.milestone,
      });
      continue;
    }
    // Issue #655: last of the gates, mirroring the scan — `isIssueInCooldown`
    // runs on the candidates every collector has already passed, so an issue
    // refused for a more fundamental reason keeps that reason and
    // `run_local_hold` marks only work this run is itself withholding.
    if (runLocalHolds.has(issue.number)) {
      result.push({
        number: issue.number,
        claimable: false,
        excludedBy: "run_local_hold",
        milestone: issue.milestone,
      });
      continue;
    }
    // Issues #1885, #1915: the pace gate is the scan's own last word — it
    // drops whole tiers at selection time, after every per-issue filter has
    // run — so it is applied last here too, and an issue refused for a more
    // fundamental reason keeps that reason. `pace_suppressed` marks only work
    // that would otherwise be claimable right now.
    if (
      weekPaceEngaged && !issue.labels.some((l) => paceExemptSet.has(l))
    ) {
      result.push({
        number: issue.number,
        claimable: false,
        excludedBy: "pace_suppressed",
        milestone: issue.milestone,
      });
      continue;
    }
    // Issue #3628: the quota polling gate deferred the idle-task collector,
    // so an issue whose only discovery label is `idle-task` was never
    // collected — the same "the scan's own last word" treatment as the pace
    // gate above, and applied after it so a pace-refused issue keeps its
    // more fundamental reason. An issue that also carries a higher discovery
    // label stays claimable: its collector still ran.
    if (
      quotaIdleDeferred &&
      issue.labels.includes(IDLE_TASK_LABEL) &&
      !issue.labels.some((l) => claimableSet.has(l) && l !== IDLE_TASK_LABEL)
    ) {
      result.push({
        number: issue.number,
        claimable: false,
        excludedBy: "quota_idle_deferred",
        milestone: issue.milestone,
      });
      continue;
    }
    // No wrapper-title gate: `idle-task` is just the lowest work-trigger
    // priority, so any unblocked, unassigned idle-task issue is
    // claimable here — matching the collector
    // (`collect_idle_task_candidates.ts`). Whether a claimed wrapper
    // runs a scan template or flows through the standard pipeline is a
    // dispatch-time decision, not a claimability one.
    result.push({
      number: issue.number,
      claimable: true,
      milestone: issue.milestone,
    });
  }
  return result;
}

/**
 * Pick the dominant skip reason for a repo when `claimable === 0`.
 * Specificity order (most → least specific):
 *   merged_pr_blocked > pr_blocked > pace_suppressed > run_local_hold >
 *   dependency_blocked > time_deferred > stream_occupied >
 *   milestone_tracker > label_author_not_allowed > assignee_filter >
 *   blocking_label > label_filter.
 * The two PR gates rank first because they describe fleet state that may
 * need a human to resolve. Below them, each later gate in `classifyIssues`
 * ranks above the ones it follows, because a later gate only ever refuses
 * an issue every earlier gate already passed — making it the more specific
 * answer.
 */
export function pickDominantReason(
  verdicts: IssueVerdict[],
): ClaimableSkipReason {
  if (verdicts.length === 0) return "no_open";
  const seen = new Set<IssueExclusionReason>();
  for (const v of verdicts) {
    if (!v.claimable && v.excludedBy !== undefined) seen.add(v.excludedBy);
  }
  // Issue #4223: `pr_blocked` outranks the rest. It is only ever set on an
  // issue that passed every other gate, so "the work is waiting on an open
  // PR" is the most actionable answer to "why was nothing picked up".
  // GRQ#4419: a permanent strand outranks even `pr_blocked` — an open PR
  // clears itself when it merges, a merged one never does without a human
  // re-labelling the issue, so it is the more actionable answer.
  if (seen.has("merged_pr_blocked")) return "merged_pr_blocked";
  if (seen.has("pr_blocked")) return "pr_blocked";
  // Issue #1915: below the two PR gates and above the run-local hold. It is
  // only ever set on an issue nothing else refused, and "the week-pace guard
  // is spending what is left of the quota on urgency signals" is the answer an
  // operator asking why the fleet is idle actually needs — a hold clears when
  // the run ends, the guard stands until the weekly window resets.
  // Issue #655: below the two PR gates, above everything applied before it.
  // Both PR gates describe fleet state that outlives this process and may
  // need a human; a run-local hold clears itself when the run ends or the
  // cooldown expires, so it is the less urgent answer of the three — but it
  // is only ever set on an issue nothing else refused, which makes it more
  // specific than stream occupancy and the filters above that.
  if (seen.has("pace_suppressed")) return "pace_suppressed";
  // Issue #3628: the quota polling gate defers the idle tier until the
  // hourly GraphQL window resets — same temporal shape as the pace guard
  // (the fleet's own deliberate refusal, standing until a window opens),
  // and it is applied right after it in classifyIssues, so it outranks a
  // run-local hold for the same reason pace_suppressed does.
  if (seen.has("quota_idle_deferred")) return "quota_idle_deferred";
  if (seen.has("run_local_hold")) return "run_local_hold";
  // Issue #3334: classifyIssues applies time_deferred, then dependency_blocked,
  // after the PR gates and before the hold and pace gates — the later gate is
  // the more specific, so dependency_blocked outranks time_deferred.
  if (seen.has("dependency_blocked")) return "dependency_blocked";
  if (seen.has("time_deferred")) return "time_deferred";
  if (seen.has("stream_occupied")) return "stream_occupied";
  // Issue #1050: below stream occupancy — a tracker is only ever refused
  // after the label, blocking-label and assignee gates have passed it, but
  // "the stream is busy" is the more actionable answer when both apply.
  if (seen.has("milestone_tracker")) return "milestone_tracker";
  // Issue #4212: below the tracker drop and above the assignee filter. The
  // scan applies the label-author skip after assignees have passed and
  // before the tracker, so an untrusted label is the more specific answer
  // when the only other exclusion is an assignment.
  if (seen.has("label_author_not_allowed")) return "label_author_not_allowed";
  if (seen.has("assignee_filter")) return "assignee_filter";
  if (seen.has("blocking_label")) return "blocking_label";
  if (seen.has("label_filter")) return "label_filter";
  return "label_filter"; // defensive — only reached on an empty `seen`
}

// ---------------------------------------------------------------------------
// Probe-failure classification (Issue #4035)
// ---------------------------------------------------------------------------

/**
 * What a `reason=probe_error` snapshot actually means.
 *
 * - `access_denied` — the repo is genuinely unreachable for this
 *   identity (the host-3 incident #4028: both `TitlePage/*` repos 404'd
 *   for days while the worker stayed green).
 * - `transient` — a blip that must never affect health: network fault,
 *   5xx, or a rate-limit window.
 * - `parse_failed` — gh succeeded but its JSON did not parse. Not an
 *   access signal.
 */
export type ProbeFailureKind = "access_denied" | "transient" | "parse_failed";

/** Our own marker for the "gh succeeded, JSON did not parse" path. */
const PARSE_FAILED_RE = /^\s*parse_failed\b/i;

/**
 * Rate-limit shapes. GitHub returns **403** for both permission denial
 * and secondary rate limits, so throttling must be matched *before* the
 * permission shapes below — a naive "403 ⇒ no access" rule would flag
 * the whole fleet unhealthy during a rate-limit window.
 */
const RATE_LIMIT_RE =
  /(rate limit exceeded|secondary rate limit|retry-after|x-ratelimit-remaining:\s*0|\b429\b|too many requests)/i;

/** 404 shapes — the repo is invisible to this identity. */
const NOT_FOUND_RE =
  /(\b404\b|could not resolve to a (repository|user|organization)|not found)/i;

/** 403 bodies that indicate a permission decision rather than throttling. */
const PERMISSION_RE =
  /(resource not accessible|must have (push|admin|write|pull) access|\bsaml\b|single sign-on|\bsso\b|not authorized|permission)/i;

/**
 * Classify a probe failure message into an actionable kind.
 *
 * Pure and fail-safe: anything unrecognised is `transient`, so an error
 * shape we have never seen can never mark a host unhealthy. Classification
 * only — this function changes no health behaviour on its own.
 */
export function classifyProbeFailure(message: string): ProbeFailureKind {
  if (PARSE_FAILED_RE.test(message)) return "parse_failed";
  // Throttling first: it is the 403 shape that must NOT read as denial.
  if (RATE_LIMIT_RE.test(message)) return "transient";
  if (NOT_FOUND_RE.test(message) || PERMISSION_RE.test(message)) {
    return "access_denied";
  }
  return "transient";
}

// ---------------------------------------------------------------------------
// Audit entry point
// ---------------------------------------------------------------------------

export interface AuditClaimableStateOptions {
  /** Monitored repo list in `owner/repo` form. */
  repos: readonly string[];
  /** GitHub username of the worker — drives the stream-occupancy check. */
  workerUser: string;
  /**
   * The accounts the fleet operates beside `workerUser`, from
   * `resolveFleetMaintenanceAuthorSet`, so the stream-occupancy gate models
   * the scan's `milestone-occupied` refusal over the same set (Issues #1050,
   * #1064). NEVER `config.allowedAuthors` — see
   * {@link ClassifyOptions.pushCapableAuthors}.
   *
   * Omitted → this worker alone, the pre-#1050 behaviour: an issue a sibling
   * worker holds then leaves a stream reading as free here while the scan
   * refuses every issue in it, and the audit's `claimableTotal` suppresses
   * the idle-task filer on work nothing can claim.
   */
  pushCapableAuthors?: readonly string[];
  /** Monotonic tick counter (caller-supplied; the lib never persists it). */
  tick: number;
  /**
   * `foundClaimableIssue` value the caller observed for this cycle.
   * Required so the audit can raise `mis_classification` when its own
   * verdict disagrees with the scan loop. Pass `true` to suppress the
   * alert path entirely (e.g. when calling from a periodic probe
   * outside the idle gate).
   */
  scanFoundClaimable: boolean;
  /**
   * Whether a host-level gate stopped the claim scan this cycle (Issue
   * #479) — the disk floor (#226) or a work-volume fault (#229).
   *
   * When true the `mis_classification` ALERT is suppressed: the alert exists
   * to catch the audit disagreeing with a scan that *ran* (#2106), and while
   * a gate is active the disagreement is guaranteed and carries no
   * information. On GRQ-23 the alert count tracked the gate one-for-one for
   * three days, and that noise is what taught operators to read it as a
   * known false positive while the real condition hid behind it.
   *
   * The per-repo lines and the claimable total are unaffected: they are the
   * evidence that work was waiting. Omitted → historical behaviour.
   */
  claimGateActive?: boolean;
  /**
   * Repositories the claim scan was never shown this cycle (Issue #898) —
   * since Issue #1091 the repos the maintenance lane leased wholesale
   * (Issue #213), which `findOldestIssue` skips before any eligibility check
   * runs. A sibling slot's hold is not one of them: it occupies one work
   * stream, and the scan evaluates the repository around it.
   *
   * The scan cannot disagree with the audit about a repository it was not
   * allowed to see, so such a repo raises no ALERT. Its per-repo line and its
   * contribution to {@link ClaimableAuditResult.claimableTotal} are
   * unaffected: the work is real, and the idle-task filer must stay
   * suppressed while it waits (Issue #2813). Omitted → historical behaviour.
   */
  heldRepos?: readonly string[];
  /** Per-repo issue cap passed to `gh issue list --limit`. Default 200. */
  perRepoLimit?: number;
  /** Injectable gh runner — defaults to the production retry wrapper. */
  ghCommandFn?: (args: string[]) => Promise<string>;
  /**
   * Read a repo's open issues (already parsed) instead of running
   * `gh issue list` through `ghCommandFn` (Issue #1456). Production hands in
   * the iteration's shared `IssueCache`-backed `fetchAllIssues`, so the audit
   * reads the same `issues_all` payload the census and the scan read — one
   * GraphQL call per repo per ten minutes instead of an uncached
   * `--limit 200` listing on every idle tick. Optional; absent, the audit
   * lists live as before.
   */
  openIssuesFn?: (repo: string, limit: number) => Promise<unknown>;
  /**
   * Supplies a repo's open PRs so the audit can exclude work the Priority 2
   * scan would refuse under `getBlockingPRForIssue` (Issue #4223).
   *
   * Production wires this to the iteration-scoped `prs_open_all` cache the
   * census already reads, so the gate costs no extra API call. Omit it — or
   * let it reject — and the audit falls back to no PR blocking, exactly as
   * before this option existed.
   */
  openPRsFn?: (repo: string) => Promise<readonly OpenPR[]>;
  /**
   * Resolves a repo's fleet PR cap on the default-branch stream
   * (Issue #2663, `resolveFleetPrSlots`), so the audit applies the scan's
   * per-slot rule. Omitted → `DEFAULT_FLEET_PR_SLOTS`.
   */
  fleetPrSlotsFor?: (repo: string) => number;
  /**
   * Supplies a repo's closed/merged fleet PRs so the audit can exclude work
   * the Priority 2 scan refuses permanently as `merged-pr-permanent`
   * (GRQ#4419).
   *
   * Production wires this to the iteration-scoped `prs_closed_*` cache the
   * scan already populates, so the gate costs no extra API call. Omit it —
   * or let it reject — and the audit falls back to no merged-PR blocking,
   * exactly as before this option existed.
   */
  mergedPRsFn?: (repo: string) => Promise<readonly ClosedPR[]>;
  /**
   * Supplies a repo's **open** milestone titles so the audit can model the
   * cross-milestone dependency hold (`isDependencyBlocked`, Issue #2173) that
   * the Priority 2 scan already applies — see
   * {@link ClassifyOptions.openMilestones} (Issue #2533).
   *
   * Production wires this to the cached `fetchOpenMilestoneClosedCounts`
   * listing, so the milestone read itself costs one cached read per repo and
   * no extra API call per tick. Omit it — or let it reject — and the audit
   * falls back to no cross-milestone hold, exactly as before this option
   * existed, which is the same fail-open contract as `openPRsFn`.
   */
  openMilestonesFn?: (repo: string) => Promise<ReadonlySet<string>>;
  /**
   * Iteration cache for the dependency-release lookup (Issue #5763). It only
   * saves repeat reads of dependency states; omitted → each is read through
   * `ghCommandFn`.
   */
  issueCache?: IssueCache;
  /**
   * True when this run is holding `issueNumber` in `repo` back regardless of
   * what GitHub says (Issue #655) — the same `isIssueInCooldown` predicate
   * the claim scan filters its candidates against.
   *
   * Production wires this to the one hold set the scan and the census also
   * read, so all three instruments agree. The predicate is called per issue
   * and must be cheap; a throw is caught and falls back to no hold, exactly
   * as the PR fetches do — omitting the gate restores the old over-count
   * rather than silently reporting a repo as having nothing to do.
   *
   * It also receives the issue's milestone title (`""` when none), so
   * production can hold every issue of a milestone the persisted pacing
   * ledger paces (Issue #3587) — the claim scan's `milestone-behind` skip.
   */
  runLocalHoldFn?: (
    repo: string,
    issueNumber: number,
    milestone: string,
  ) => boolean;
  /**
   * Whether the weekly-quota pace guard is engaged for this cycle (Issues
   * #1885, #1915) — forwarded verbatim to
   * {@link ClassifyOptions.weekPaceEngaged}, so the audit counts only work
   * the scan could actually claim. Omitted → off.
   */
  weekPaceEngaged?: boolean;
  /**
   * Whether the quota polling gate deferred the idle-task tier this scan
   * (Issue #3628) — forwarded verbatim to
   * {@link ClassifyOptions.quotaIdleDeferred}, so the audit counts only
   * work the scan could actually claim. Omitted → off.
   */
  quotaIdleDeferred?: boolean;
  /**
   * Issues in `repo` whose priority label an untrusted author added (Issue
   * #4212). The result is passed to {@link ClassifyOptions.untrustedLabelIssues}.
   *
   * Best-effort: a rejection is logged as
   * `action=warn reason=untrusted_label_lookup_failed`, naming the repo and
   * the error, and the audit falls back to an empty set. That restores the
   * old over-count rather than reporting a lookup fault as zero claimable
   * work. Omitted → the gate is skipped.
   */
  untrustedLabelIssuesFn?: (
    repo: string,
    issues: readonly { number: number; labels: readonly string[] }[],
  ) => Promise<ReadonlySet<number>>;
  /** Progress log sink. Defaults to `console.log`. */
  log?: (line: string) => void;
  /** Hostname source — exposed for tests. Defaults to `Deno.hostname()`. */
  hostnameFn?: () => string;
  /** Process id source — exposed for tests. Defaults to `Deno.pid`. */
  pidFn?: () => number;
}

const DEFAULT_PER_REPO_LIMIT = 200;

/**
 * Audit every repo in `opts.repos` and emit one `[idle-detect]` line per
 * repo, a per-tick summary line, and (when the verdict disagrees with
 * the scan) a `mis_classification` ALERT line. Returns the structured
 * verdict so callers can assert on it in tests.
 */
export async function auditClaimableState(
  opts: AuditClaimableStateOptions,
): Promise<ClaimableAuditResult> {
  const ghFn = opts.ghCommandFn ?? runGhCommand;
  const log = opts.log ?? ((line: string) => console.log(line));
  const limit = opts.perRepoLimit ?? DEFAULT_PER_REPO_LIMIT;

  const hostnameFn = opts.hostnameFn ?? (() => {
    try {
      return Deno.hostname();
    } catch {
      return "unknown-host";
    }
  });
  const pidFn = opts.pidFn ?? (() => Deno.pid);
  const host = `${hostnameFn()}:${pidFn()}`;

  const perRepo: RepoClaimableSnapshot[] = [];
  for (const repo of opts.repos) {
    const recordProbeError = (
      errorMessage: string,
      logMessage: string,
    ): void => {
      const failureKind = classifyProbeFailure(errorMessage);
      const snap: RepoClaimableSnapshot = {
        repo,
        totalOpen: 0,
        claimable: 0,
        reason: "probe_error",
        errorMessage,
        failureKind,
      };
      perRepo.push(snap);
      recordRepoProbeBestEffort(repo, failureKind);
      // `reason=probe_error` is deliberately unchanged — downstream log
      // consumers parse it; `failure_kind` is additive.
      log(
        `[idle-detect] tick=${opts.tick} host=${host} repo=${repo} total_open=0 claimable=0 reason=probe_error failure_kind=${failureKind} message=${logMessage}`,
      );
    };

    let parsed: unknown;
    if (opts.openIssuesFn) {
      // The shared, cached read — no `gh` call of the audit's own.
      try {
        parsed = await opts.openIssuesFn(repo, limit);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        recordProbeError(message, message);
        continue;
      }
    } else {
      let raw: string;
      try {
        raw = await ghFn([
          "issue",
          "list",
          "--repo",
          repo,
          "--state",
          "open",
          "--json",
          // Issue #857: `body` carries the dependency references the scan's
          // eighth gate reads. One extra field on a call already being made —
          // no extra request, matching how the census gets it free.
          // Issue #1050: `title` for the same reason — it is the fallback
          // `isMilestoneTrackingIssue` falls back to for trackers filed before
          // the body marker existed.
          // Issue #3314: `subIssuesSummary` for native sub-issue blocking,
          // same free field as the census's own call.
          "number,title,labels,assignees,milestone,body,subIssuesSummary",
          "--limit",
          String(limit),
        ]);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        recordProbeError(message, message);
        continue;
      }

      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        recordProbeError(`parse_failed: ${message}`, "parse_failed");
        continue;
      }
    }

    const issues = Array.isArray(parsed)
      ? parsed.map(normaliseIssue).filter((i): i is NonNullable<typeof i> =>
        i !== null
      )
      : [];

    // Issue #4223: read the repo's open PRs so PR-blocked work is not counted
    // as claimable. Best-effort by design — a failed fetch falls back to no PR
    // blocking, which at worst restores the old over-count rather than
    // silently reporting a repo as having nothing to do.
    let openPRs: readonly OpenPR[] = [];
    if (opts.openPRsFn) {
      try {
        openPRs = await opts.openPRsFn(repo);
      } catch {
        openPRs = [];
      }
    }

    // GRQ#4419: read the repo's merged fleet PRs so a permanently stranded
    // issue is not counted as claimable. Best-effort by the same rule as the
    // open-PR fetch above — a failure restores the old over-count rather than
    // silently reporting a repo as having nothing to do.
    let mergedPRs: readonly ClosedPR[] = [];
    if (opts.mergedPRsFn) {
      try {
        mergedPRs = await opts.mergedPRsFn(repo);
      } catch {
        mergedPRs = [];
      }
    }

    // Issue #2533: the repo's open milestone titles, so a dependency that is
    // closed inside another still-open milestone reads as held rather than
    // claimable. Best-effort by the same rule as the two fetches above — a
    // rejection applies no hold and never throws.
    let openMilestones: ReadonlySet<string> = new Set<string>();
    if (opts.openMilestonesFn) {
      try {
        openMilestones = await opts.openMilestonesFn(repo);
      } catch {
        openMilestones = new Set<string>();
      }
    }

    // Issue #655: resolve this run's own holds for the repo, so work the
    // claim scan is silently and correctly refusing is not counted as
    // claimable for the life of the process. Best-effort by the same rule as
    // the two fetches above.
    let runLocalHolds = new Set<number>();
    if (opts.runLocalHoldFn) {
      try {
        runLocalHolds = new Set(
          issues
            .filter((i) => opts.runLocalHoldFn!(repo, i.number, i.milestone))
            .map((i) => i.number),
        );
      } catch {
        runLocalHolds = new Set<number>();
      }
    }

    // Issue #857: the repo's own open issues, resolved from the response
    // already in hand. Capped by `perRepoLimit` like everything else here, so
    // a dependency beyond the cap reads as closed — an under-count, the same
    // fail-safe direction every other gate takes.
    const openIssueNumbers = new Set(issues.map((i) => i.number));

    // Issue #4212: the claim scan's label-author gate. A rejected lookup
    // falls back to an empty set — the old over-count — and the warning
    // names the fault. Treating the failure as nothing claimable would
    // hide it.
    let untrustedLabelIssues: ReadonlySet<number> = new Set<number>();
    if (opts.untrustedLabelIssuesFn) {
      try {
        untrustedLabelIssues = await opts.untrustedLabelIssuesFn(repo, issues);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log(
          `[idle-detect] tick=${opts.tick} host=${host} repo=${repo} action=warn reason=untrusted_label_lookup_failed message=${message}`,
        );
        untrustedLabelIssues = new Set<number>();
      }
    }

    const deployedPrerequisites = await collectDeployedPrerequisites(
      repo,
      issues,
      ghFn,
    );
    // Issue #5763: which closed dependencies the claim gate releases.
    const milestoneReleasedIssues = await collectMilestoneReleasedIssues(
      repo,
      issues,
      openMilestones,
      ghFn,
      { cache: opts.issueCache, log },
    );
    const verdicts = classifyIssues(issues, {
      workerUser: opts.workerUser,
      pushCapableAuthors: opts.pushCapableAuthors,
      openPRs,
      fleetPrSlots: opts.fleetPrSlotsFor?.(repo),
      mergedPRs,
      runLocalHolds,
      repo,
      openIssueNumbers,
      // Issue #2533: a dependency closed inside another open milestone is
      // held by the scan until that milestone merges.
      openMilestones,
      milestoneReleasedIssues,
      deployedPrerequisites,
      // Issue #1249: the audit already knows which repositories the fleet
      // monitors, so a dependency on anything else is not a blocker it can
      // be silenced by.
      knownRepos: opts.repos,
      // Issues #1885, #1915: a tier the pace gate dropped is a modelled
      // refusal, not claimable work the scan mysteriously passed over.
      weekPaceEngaged: opts.weekPaceEngaged,
      // Issue #3628: the quota gate's idle-tier deferral is the same shape —
      // a modelled refusal, not a misclassification.
      quotaIdleDeferred: opts.quotaIdleDeferred,
      untrustedLabelIssues,
    });
    const claimableCount = verdicts.filter((v) => v.claimable).length;
    const reason: ClaimableSkipReason = claimableCount > 0
      ? "has_claimable"
      : pickDominantReason(verdicts);

    perRepo.push({
      repo,
      totalOpen: issues.length,
      claimable: claimableCount,
      reason,
    });
    // Issue #4037: gh answered for this repo, so the identity can still
    // see it — the one outcome that clears a prior denial count.
    recordRepoProbeBestEffort(repo, "ok");

    log(
      `[idle-detect] tick=${opts.tick} host=${host} repo=${repo} total_open=${issues.length} claimable=${claimableCount} reason=${reason}`,
    );
  }

  const claimableTotal = perRepo.reduce((sum, r) => sum + r.claimable, 0);
  // Issue #898: a repo held wholesale was skipped before any eligibility
  // check ran, so the scan claiming nothing from it is not a disagreement.
  const heldRepos = new Set(opts.heldRepos ?? []);
  const misClassificationRepos = perRepo
    .filter((r) => r.claimable > 0 && !heldRepos.has(r.repo))
    .map((r) => r.repo);
  // Issue #479: a gated cycle never ran the scan, so a disagreement with it
  // is not evidence of anything.
  const misClassification = !opts.scanFoundClaimable &&
    misClassificationRepos.length > 0 &&
    opts.claimGateActive !== true;

  log(
    `[idle-detect] tick=${opts.tick} host=${host} repos=${opts.repos.length} claimable_total=${claimableTotal}`,
  );

  if (misClassification) {
    // Operators grep the literal `mis_classification` token to surface
    // the regression #2106 set out to catch.
    log(
      `[idle-detect] tick=${opts.tick} host=${host} ALERT mis_classification claimable_total=${claimableTotal} repos=${
        misClassificationRepos.join(",")
      }`,
    );
  }

  return {
    tick: opts.tick,
    host,
    perRepo,
    claimableTotal,
    misClassification,
    misClassificationRepos,
  };
}
