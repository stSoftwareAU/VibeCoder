/**
 * Idle-decision claimable-work census (Issue #2811).
 *
 * Diagnostic observability for the idle-vs-work-on inversion: at every
 * idle-task decision point (about to **file** an idle-task, or about to
 * **select/claim** an idle-task candidate) the worker logs a per-repo
 * "claimable-work census" so an operator can pin, from the log alone, the
 * exact reason unblocked `work-on` issues are being skipped while
 * idle-task scans run elsewhere.
 *
 * Background — the lead hypothesis (a `degraded-model` / `lang:rust`
 * filter) is almost certainly wrong: no filter excludes those labels from
 * the claimable backlog, the busy check, or selection. The real cause
 * lies in repo scanning/availability, the `nice`-tier ordering (#2771),
 * fair-rotation, or cross-worker cooldown — and the logs currently cannot
 * show which. This census makes it observable.
 *
 * # What the census records, per monitored repo
 *
 *   - availability verdict (`available` / `busy` / `empty`) computed from
 *     the per-iteration issue cache via {@link checkRepoAvailability},
 *   - resolved `nice` tier (Unix-`nice` semantics — lower is worked
 *     sooner, #2771),
 *   - counts of **open, unblocked** `top-priority` / `work-on` /
 *     `low-priority` / `idle-task` issues,
 *   - whether the repo was scanned this cycle, and if skipped, the
 *     reason.
 *
 * # Inversion signal
 *
 * Any monitored repo holding ≥1 unblocked `top-priority` / `work-on` /
 * `low-priority` issue **at the moment an idle-task is about to be filed
 * or selected** is the inversion symptom. `inversionSignal` is set on
 * that repo's entry, the repos are gathered into `inversionRepos`, and
 * {@link formatIdleDecisionCensus} emits a greppable
 * `[idle-census] ... ALERT inversion ...` line so log scrapers can surface
 * it. `idle-task` is deliberately **not** part of the inversion signal —
 * it is the idle work itself, not priority work being skipped.
 *
 * # "Unblocked" here
 *
 * An issue contributes to a priority's unblocked count when it carries
 * that priority label, carries **no** blocking label
 * ({@link BLOCKING_LABELS} — `failed`, `needs-revision`, `refine-issue`,
 * `planning`, `question`, `needs-human`, `backtesting`), has **no
 * assignees**, and is not blocked by an open PR under the same
 * milestone-aware rule the Priority 2 scan applies
 * ({@link getBlockingPRForIssue}, Issue #3526 — honouring the
 * `ignore-open-prs` bypass label), and sits in a work stream the worker has
 * not already occupied (Issue #3852). That matches "an issue the scan could
 * hand to a worker right now", mirroring the claimable definition in
 * `idle_detect_diagnostics.ts`. Note that neither `degraded-model` nor
 * `lang:*` is a blocking label, so an issue carrying them still counts —
 * exactly the point the diagnosis must make.
 *
 * Stream occupancy matters for the same reason PR blocking does. The
 * Priority 2 scan refuses an issue whose milestone (or default-branch)
 * stream already hosts a worker-assigned open issue (`isMilestoneOccupied`
 * → the `milestone-occupied` skip), and the audit mirrors that gate as
 * `stream_occupied`. The census did not, so every sibling of an in-flight
 * claim kept counting as claimable: on 2026-08-23 `stSoftwareAU/NEAT-AI`
 * logged `work_on=4 inversion_signal=true` cycle after cycle while the scan
 * logged `milestone-occupied=4` and the audit logged
 * `claimable=0 reason=stream_occupied`. The scan was right; the census
 * filed Issue #3852 against a repo whose work was simply already being
 * done, and suppressed the idle-task filer while it did. Issues excluded
 * solely by occupancy are surfaced per repo as `stream_occupied=<n>`.
 *
 * A **merged** fleet PR that names the issue matters for exactly the same
 * reason (GRQ#4419). Since Issue #3151 that block is *permanent* — the scan
 * skips the issue as `merged-pr-permanent` on every cycle until a trusted
 * author re-applies the pickup label with a date after the merge. The census
 * did not model it, so a single such issue held `inversion_signal=true` for
 * ever: on 2026-08-26 `stSoftwareAU/GRQ` logged `work_on=10 low_priority=1
 * inversion_signal=true` on cycle after cycle because GRQ#4326 — `work-on`
 * since 23 August, unassigned, unlabelled by any blocker — is named by merged
 * PR #4336. The scan was right; the census escalated it under Issue #321 as
 * "the claim scan keeps refusing", which cost a human a `work-on` label and a
 * whole worker run. Issues excluded solely by a merged PR are surfaced per
 * repo as `merged_pr_blocked=<n>`.
 *
 * The re-label escape hatch (`wasLabelReappliedAfterClosedPR`) is
 * deliberately **not** modelled: it needs a per-issue timeline call the
 * census must not pay for. Omitting it makes the census *under*-count, which
 * at worst files an idle-task while work exists — the bounded-harm direction
 * this module already prefers. Only *merged* PRs are counted; a
 * closed-unmerged PR blocks for a cooldown window that clears itself, so
 * counting it would hide genuinely returning work.
 *
 * **Tier-3 suppression** is the same hole one level up (Issue #499). The gates
 * above are per-issue; this one is per-repo. `selectHighestPriority` drops
 * every `low-priority` candidate from a repo that holds a *suppressing* open
 * `work-on` issue (`reposWithOpenWorkOn`, Issue #2164), so such a backlog is
 * work the scan will not claim this cycle however claimable each issue looks
 * on its own. The census counted it anyway: on 2026-08-28
 * `stSoftwareAU/NEAT-AI-Rebase` logged `work_on=0 low_priority=28
 * merged_pr_blocked=1 inversion_signal=true` on cycle after cycle. Issues
 * excluded solely by tier-3 suppression are surfaced per repo as
 * `low_priority_suppressed=<n>`.
 *
 * **Work-on suppression by a PR-blocked top-priority issue** is a sibling
 * per-repo rule the census also has to apply, not just model per-issue
 * (Issue #2922). `selectHighestPriority`'s Priority 2 rule drops every
 * `work-on` candidate whose repo+milestone stream matches a PR-blocked
 * configured-label (`top-priority`) issue — the `blocked` entries
 * `collect_label_candidates.ts` pushes. The census modelled `pr_blocked`
 * per-issue but never applied it to the other tier's candidates, so
 * `stSoftwareAU/GRQ-AutoTrader` logged `work_on=14 top_priority=0
 * pr_blocked=2 inversion_signal=true` cycle after cycle for a backlog the
 * scan was already correctly refusing. Issues excluded solely by this rule
 * are surfaced per repo as `work_on_suppressed=<n>`.
 *
 * **Run-local holds** are the same hole one step later in the pipeline
 * (Issue #655). Every gate above lives in a `collect_*_candidates.ts`;
 * `find_oldest_issue.ts` then drops each surviving candidate that
 * `isIssueInCooldown` names — the persisted retry cooldown and this run's
 * processed-issue registry. The registry's entries live as long as the
 * process does, so an issue a run bounced off once was refused silently on
 * every later cycle of that run. On 2026-08-30 `stSoftwareAU/VibeCoder`
 * logged `work_on=2 inversion_signal=true` cycle after cycle for #622 and
 * #623 — both handed back earlier that day, neither carrying a single
 * GitHub-visible blocker — and filed VibeCoder#655. The escalation body's
 * "what the claim scan did with them" section was empty, because that filter
 * logged its skip and recorded no reason at all. Issues excluded solely by a
 * run-local hold are surfaced per repo as `run_local_hold=<n>`. Issue #3464
 * adds the issues whose milestone the persisted pacing ledger holds
 * (`milestone-behind`) to that set.
 *
 * NEAT-AI-Rebase also exposed the other half of the same fault, fixed in
 * `collect_work_on_candidates.ts`: the suppressing issue was NEAT-AI-Rebase#48,
 * refused permanently as `merged-pr-permanent`, so the 28 were stranded behind
 * work no cycle could ever claim. The census's carve-outs mirror the scan's —
 * a `work-on` issue blocked only by an open dependency (#2610) or permanently
 * by a merged PR (#499) does not suppress.
 *
 * PR-blocking matters because the inversion verdict suppresses the
 * idle-task filer (Issue #2813): counting PR-blocked issues as available
 * starved the filer for hours in the host-23 incident (one open PR in one
 * repo parked the whole fleet). Issues excluded solely by PR blocking are
 * surfaced per repo as `pr_blocked=<n>` so the deferral stays observable.
 * The `idle-task` count deliberately ignores PR blocking — idle-task
 * claiming is gated by repo busyness, not by `getBlockingPRForIssue`.
 *
 * **The host-local blank-stream lock** (Issue #2800) sits after the scan
 * entirely. While one slot runs a repository's no-milestone issue, the slot
 * pool's `BlankStreamLockRegistry` (Issue #2335) refuses every sibling slot
 * any other no-milestone issue in that repository — whatever its tier, so
 * the #2532 stream-sharing exemption does not apply. An idle sibling's
 * census read those `work-on` issues as claimable: on 2026-09-28
 * vibe-coder-665:84 logged `work_on=2 stream_occupied=0
 * inversion_signal=true` for `stSoftwareAU/GRQ-AutoTrader` on three cycles
 * while every claim logged `stream busy ... (blank) held by slot s2`. The
 * caller passes the held repositories in as
 * {@link RepoCensusInput.blankStreamHeld}, and those issues are counted as
 * `stream_occupied`.
 *
 * # Escalation needs a scan that actually refused the work (Issue #437)
 *
 * The inversion signal answers "is there claimable work while an idle-task
 * is about to be filed?". Issue #321 then escalates a *sustained* signal as
 * "the claim scan keeps refusing this work" — which is only true when the
 * claim scan reached the end of its eligibility pass and came up empty. It
 * frequently does not: the pool stops before its next claim when the cycle
 * deadline / claim-runway floor is reached, on shutdown, or while draining,
 * and the census then runs at the filing gate having never been contradicted
 * by anything. On 2026-08-26 every VibeCoder inversion alert followed a
 * `stop reason=deadline` (or `drain`) line by about a minute — the backlog
 * was real, the scan simply never looked at it — and three such cycles filed
 * VibeCoder#437 against a human under a headline that named a bug nobody had.
 *
 * So the census separates the two verdicts:
 *
 *   - {@link IdleDecisionCensus.inversionRepos} / `inversionDetected` — work
 *     exists somewhere in the monitored set. Unchanged, and still what
 *     suppresses the idle-task filer (Issue #2813): work the scan merely did
 *     not reach this cycle is still work, and filing an idle-task beside it
 *     inverts priority just the same.
 *   - {@link IdleDecisionCensus.escalationRepos} — the subset the claim scan
 *     actually evaluated this cycle (`scannedThisCycle`). Only these are
 *     evidence of a refusal, so only these feed the Issue #321 streak.
 *
 * Inverted repos the scan never reached are reported as
 * {@link IdleDecisionCensus.deferredInversionRepos} and surfaced by
 * {@link formatIdleDecisionCensus} as a `NOTE inversion_not_escalated` line,
 * so a deferral stays visible in the log instead of being silently dropped.
 *
 * # A repo the scan was never shown (Issue #898)
 *
 * "Completed an eligibility pass" is one cycle-wide boolean, and the census
 * applied it to every repo. The claim scan does not: `findOldestIssue` skips
 * a repository outright when it appears in `excludeRepos` — since Issue
 * #1091 the repositories the **maintenance lane** has leased wholesale
 * (`InFlightRepoRegistry.leasedRepos()`, Issue #213) — so no collector runs
 * for it and it records no per-issue skip reason at all.
 *
 * A sibling *slot*'s hold is no longer such a case (Issue #1091). It
 * occupies one work stream, the scan evaluates that stream and refuses it as
 * `milestone-occupied`, and the refusal lands in `streamOccupied` where it
 * belongs. The held stream is recorded; the repository is not.
 *
 * On stSoftwareAU/VibeCoder that filed an escalation naming nine `work-on`
 * issues under an empty "what the claim scan did with them" section, on three
 * consecutive cycles: the maintenance lane was servicing one of the repo's
 * PRs, so the pool's scan could not see the repository, found nothing
 * anywhere else, and set `eligibilityScanCompleted` — which the census read
 * as "the scan looked at VibeCoder and refused it".
 *
 * Such a repo is recorded as `repo_held_in_flight` and reported as
 * {@link IdleDecisionCensus.heldInversionRepos} — Issue #437's rule applied
 * per repo rather than per cycle. It is kept out of
 * {@link IdleDecisionCensus.deferredInversionRepos} so the note can name the
 * hold rather than repeating "nothing refused this work", which is true but
 * sends a reader looking at cycle duration (Issue #479).
 *
 * # A repo this host has backed off (Issue #2085)
 *
 * The scan drops a repository for a second reason the census could not see.
 * `findNextIssue` unions `backedOffRepos()` — the durable fast-failure
 * tracker's verdict (Issue #1950) — into `findOldestIssue`'s `excludeRepos`,
 * so a repository whose runs keep dying at setup is skipped before any
 * collector runs and records no per-issue skip reason at all. Unlike a
 * maintenance-lane lease, that exclusion is computed inside the scan and was
 * never reported back, so `scanExcludedRepos` did not carry it and the census
 * read `scanned=true`.
 *
 * On 2026-09-15 `stSoftwareAU/GRQ-FX-validation` logged `low_priority=8
 * run_local_hold=10 inversion_signal=true` on cycle after cycle and filed
 * VibeCoder#2085 — with no "what the claim scan did with them" section at
 * all, because the scan had looked at none of the eight. Three of that
 * repository's runs had died at setup inside a minute, and VibeCoder#2079
 * already named the fault and recorded the back-off. Such a repo is recorded
 * as `repo_backed_off` and reported as
 * {@link IdleDecisionCensus.backedOffInversionRepos}: kept out of
 * {@link IdleDecisionCensus.escalationRepos}, because the scan refused
 * nothing, and out of {@link IdleDecisionCensus.heldInversionRepos}, whose
 * note names a lease that clears itself in minutes.
 *
 * # A repo the host cannot build yet (Issue #4751)
 *
 * `findNextIssue` unions `cargoClaimDeferredRepos()` (Issue #4540) into the
 * scan's `excludeRepos` as well. A Rust repository is dropped there when the
 * host has the disk floor but not the cargo build headroom, so no collector
 * runs for it and it records no per-issue skip reason — the same invisibility
 * as a back-off, from a cause that clears by itself when disk space is freed.
 * `stSoftwareAU/GRQ-AutoTrader`, `stSoftwareAU/GRQ` and
 * `stSoftwareAU/NEAT-AI-Discovery` — all cargo repositories — alerted together
 * with no "what the claim scan did with them" section at all, because the scan
 * had looked at none of them.
 *
 * Such a repo is recorded as `repo_cargo_deferred` and reported as
 * {@link IdleDecisionCensus.cargoDeferredInversionRepos}: kept out of
 * {@link IdleDecisionCensus.escalationRepos} (the scan refused nothing) and out
 * of {@link IdleDecisionCensus.deferredInversionRepos}, whose note says the
 * cycle stopped early, which did not happen.
 *
 * The builder is **pure** — it takes already-fetched issues (read through
 * the existing per-iteration `IssueCache` so a quiet cycle costs no extra
 * `gh issue list` call) and returns a structured census. The caller wraps
 * it in try/catch and never aborts the loop, mirroring the existing
 * `Idle-task filer failed (continuing): <msg>` pattern.
 *
 * Australian English spelling used throughout (behaviour, organisation).
 */

import { LABEL_DEFAULTS } from "./config_defaults.ts";
import { IDLE_TASK_LABEL } from "./idle_task_issue.ts";
import { BLOCKING_LABELS } from "./idle_detect_diagnostics.ts";
import { extractDeploymentPrerequisites } from "./deployment_prerequisites.ts";
import { extractDependencyReferencesDetailed } from "./issue_dependencies.ts";
import type { SkipReason } from "./issue_finder_logger.ts";
import {
  type ClosedPR,
  getBlockingPRForIssue,
  hasOpenSubIssues,
  isBlockedByRecentlyClosedPR,
  type OpenPR,
} from "./issue_query.ts";
import {
  DEFAULT_STREAM_SHARING_TIERS,
  type FilterableIssue,
  isMilestoneOccupied,
  isStreamSharingTier,
} from "./issue_filter.ts";
import {
  checkRepoAvailability,
  type RepoIssueInfo,
} from "./repo_availability.ts";
import { suppressesLowerTiers } from "./skip_reason_clearing.ts";
import { isTimeDeferred } from "./time_deferral.ts";

// ---------------------------------------------------------------------------
// Public data shape
// ---------------------------------------------------------------------------

/**
 * How the census treats one of the claim scan's skip reasons (Issue #460).
 *
 * - `modelled` — the census applies the same gate, so the two agree.
 * - `upstream` — the issue is already excluded before the gate is reached
 *   (label / assignee / repo-level filtering the census applies first), so
 *   modelling it separately would change nothing.
 * - `run-local` — the gate depends on this worker's run state rather than
 *   anything readable from GitHub, and the census is not given that state.
 *   It thereby *over*-counts, which is why an escalation must never rest on
 *   a single cycle.
 * - `escalated-elsewhere` — the scan already raises this to a human on the
 *   issue itself, so the census has nothing to add.
 * - `unclassified` — nobody has decided. Always a bug; the guard test fails.
 */
export type CensusGateCoverage =
  | "modelled"
  | "upstream"
  | "run-local"
  | "escalated-elsewhere"
  | "unclassified";

/**
 * Every gate the claim scan applies, and what the census does about it.
 *
 * This map is **total** over the scan's `SkipReason` union, so a new skip
 * reason in any `collect_*_candidates.ts` fails the type check here until
 * somebody classifies it. Issues #3526, #3852 and GRQ#4419 were each a gate
 * added to the scan and forgotten here, and each one manufactured an
 * inversion alert against a scan that was right.
 */
export const CENSUS_SCAN_GATE_COVERAGE: Record<SkipReason, CensusGateCoverage> =
  {
    // Repo-level: the census reads only monitored repos and reports
    // `monitored` / `nice` separately.
    "repo-not-allowed": "upstream",
    "repo-deprioritised": "upstream",
    "repo-busy": "upstream",
    "fetch-error": "upstream",
    // Label and assignee filtering, applied by `isUnblockedFor` before any
    // gate below is reached. The label-author gate is the exception (Issue
    // #3571): it is modelled further down.
    "assigned": "upstream",
    "blocking-label": "upstream",
    // Issue #3571: modelled through the caller-precomputed
    // {@link RepoCensusInput.untrustedLabelIssues}, which counts a priority-
    // labelled issue whose priority label an untrusted author added as
    // `claim_refused`.
    "label-author-not-allowed": "modelled",
    "untrusted-operational-label": "upstream",
    "non-wrapper-title": "upstream",
    // Tracker detection needs a *live* marker (Issue #2673): a body that only
    // quotes it is work, to the scan and the census alike.
    "filtered-out": "upstream",
    "needs-human": "upstream",
    // The census drops it through BLOCKING_LABELS, the same refusedLabelNames
    // list selection uses (Issue #5946).
    "backtesting-routed": "upstream",
    // Modelled gates — the ones that have bitten.
    "milestone-occupied": "modelled",
    // Issue #2922: `pr-blocked` also feeds a second, cross-tier rule —
    // `selectHighestPriority`'s Priority 2 — where a PR-blocked
    // `top-priority` issue suppresses `work-on` candidates sharing its
    // repo+milestone stream. `countUnblocked` applies the same per-issue
    // `isPrBlocked` check to the other tier's candidates and reports the
    // result separately as `workOnSuppressed`, so this one `SkipReason`
    // covers both the direct and the derived refusal.
    "pr-blocked": "modelled",
    "merged-pr-permanent": "modelled",
    // Issue #460 modelled the open-dependency half; Issue #2455 added the
    // cross-milestone hold (Issue #2173) through
    // {@link RepoCensusInput.openMilestones}, which is what kept refusing
    // GRQ-AutoTrader#662 while this map already claimed the gate modelled.
    // Issue #5763: {@link RepoCensusInput.milestoneReleasedIssues} lifts that
    // hold where the claim gate itself releases it.
    "dependency-blocked": "modelled",
    // Issue #2873: modelled from the issue body's machine-owned
    // `Deferred until` line, exactly as `isTimeDeferred` reads it for
    // discovery — the census has the same `body` field.
    "time-deferred": "modelled",
    // Issue #655: the caller hands the census the same run-local hold set
    // `find_oldest_issue.ts` filters candidates against — the persisted retry
    // cooldown and this run's processed-issue registry — as
    // {@link RepoCensusInput.runLocalHolds}. The per-cycle adaptive-floor
    // deferral is the one source still unmodelled; it is rebuilt every cycle,
    // so it cannot hold a streak open the way the registry did.
    "cooldown": "modelled",
    // Run-local: these live in this worker's state, and nothing hands it to
    // the census. Omitting them over-counts.
    "closed-pr-cooldown": "run-local",
    "cross-worker-cooldown": "run-local",
    // Production carries the scan's shared-capacity refusals in runLocalHolds.
    "completion-mode": "modelled",
    // Issue #2532: a sibling slot's hold on this host, carried by the
    // `applyInFlightClaims` overlay. Nothing on GitHub shows it until the
    // claim's assignment lands, and the census is not handed the registry, so
    // it over-counts by at most the issues this host holds right now.
    "slot-in-flight": "run-local",
    // Issue #3464: the milestone branch's conflict ledger (Issue #1780) is
    // now modelled — the caller unions the issues whose milestone the
    // persisted pacing ledger paces into `RepoCensusInput.runLocalHolds`,
    // read through the same `milestonePacedUntil` the scan uses.
    "milestone-behind": "modelled",
    "content-modified-after-approval": "run-local",
    "content-check-error": "run-local",
    "content-editor-unresolved": "run-local",
    "content-edit-history-truncated": "run-local",
    "content-store-unconfigured": "run-local",
    "content-snapshot-persist-failed": "run-local",
    "no-approval-snapshot": "run-local",
    // Issue #505: the self-scheduling cap and its audit/announce steps are
    // this worker's state and this worker's writes — nothing the census reads.
    "self-schedule-refused": "run-local",
    // Issue #1475: a property of this host's token, not of the issue.
    "workflow-scope-missing": "run-local",
    // The scan already puts these in front of a human on the issue itself.
    // Issue #4298: the worker strips the dead label, so the tracker is no
    // longer a work-on issue at all.
    "dead-label-tracker-stripped": "upstream",
    "human-pr-blocked-escalated": "escalated-elsewhere",
    // Issue #2473: unclaimable blocking dependency escalated.
    // Issue #4298: a diagnostic a merged PR names is closed as resolved.
    "self-schedule-resolved": "upstream",
  };

/** Which idle-task decision point the census was taken at. */
export type DecisionPoint = "filing" | "selection";

/**
 * Why a repo was not fully scanned/claimable this cycle. `scanned` is the
 * non-skip sentinel; the rest mirror the documented skip paths in the
 * issue body. `unknown` covers a skip the caller could not attribute.
 */
export type RepoCensusSkipReason =
  | "scanned"
  | "not_monitored"
  | "busy"
  | "stream_occupied"
  | "dependency_blocked"
  | "cooldown_local"
  | "cooldown_cross_worker"
  | "fair_rotation_deferral"
  /**
   * The claim scan stopped for a lifecycle reason — the cycle deadline or
   * claim-runway floor, a shutdown request, or a pool drain — before it
   * completed an eligibility pass (Issue #437). The backlog was never
   * evaluated, so nothing refused it.
   */
  | "cycle_deadline"
  /**
   * A host-level gate refused every claim this cycle (Issue #479). Unlike
   * `cycle_deadline` these are refusals, not deferrals: the backlog was not
   * merely unreached, the host decided not to take it.
   *
   * `host_disk_low` is Issue #226's floor; `work_volume_fault` is Issue
   * #229's. Both stop the claim scan for the whole host, which is why they
   * are reported once against the host rather than escalated per repo.
   */
  | "host_disk_low"
  | "work_volume_fault"
  /**
   * The claim scan skipped the whole repository (Issue #898).
   * `findOldestIssue` drops every repo in its `excludeRepos` set before any
   * collector runs — since Issue #1091 the repositories the maintenance lane
   * has leased (Issue #213), whose pass may touch any branch of the clone —
   * which is why such a repo produces no per-issue skip reason at all.
   *
   * A sibling slot's hold does **not** produce this reason any more (Issue
   * #1091): it occupies one work stream, the scan looks at the repository,
   * and the held stream is refused per issue as `milestone-occupied`.
   *
   * Neither a refusal nor a host-level gate: the work was simply invisible
   * to this cycle's scan, and returns the moment the lease clears.
   */
  | "repo_held_in_flight"
  /**
   * The claim scan skipped the whole repository because this host has backed
   * it off for fast failures (Issue #2085).
   *
   * `findNextIssue` unions `backedOffRepos()` (Issue #1950) into
   * `findOldestIssue`'s `excludeRepos`, so a repository whose runs keep dying
   * at setup is dropped before any collector runs and records no per-issue
   * skip reason at all — the same invisibility as
   * {@link RepoCensusSkipReason `repo_held_in_flight`}, from a different
   * cause and on a much longer clock. Named separately because the two send a
   * reader to different places: a lease clears in minutes on its own, while a
   * back-off holds until its 24 h window lapses or its diagnostic issue is
   * closed, and it is the one an operator must act on.
   */
  | "repo_backed_off"
  /**
   * The claim scan skipped the whole repository because the host has the disk
   * floor but not the cargo build headroom (Issue #4751, building on #4540).
   *
   * `findNextIssue` unions `cargoClaimDeferredRepos()` (Issue #4540) into
   * `findOldestIssue`'s `excludeRepos`, so a Rust repository the host cannot
   * build yet is dropped before any collector runs and records no per-issue
   * skip reason at all — the same invisibility as
   * {@link RepoCensusSkipReason `repo_held_in_flight`} and
   * {@link RepoCensusSkipReason `repo_backed_off`}, from a third cause. Unlike
   * a fast-failure back-off it clears on its own when disk space is freed, so
   * it is named apart from both: the work returns without anyone fixing the
   * repository.
   */
  | "repo_cargo_deferred"
  | "unknown";

/**
 * Skip reasons that mean a host-level gate refused the work (Issue #479).
 *
 * Recording these as `cycle_deadline` is what let GRQ-23 sit below its disk
 * floor for three days: #437's carve-out declined to escalate because
 * "nothing refused the work", which was true of a deadline and false of the
 * gate, and the real cause was never named.
 */
export const CLAIM_GATE_SKIP_REASONS: readonly RepoCensusSkipReason[] = [
  "host_disk_low",
  "work_volume_fault",
] as const;

/** Whether a skip reason names a host-level claim gate (Issue #479). */
export function isClaimGateSkipReason(
  reason: RepoCensusSkipReason | undefined,
): boolean {
  return reason !== undefined && CLAIM_GATE_SKIP_REASONS.includes(reason);
}

/**
 * Whether a skip reason means the whole repository was held on this host, so
 * the claim scan was never shown it (Issue #898; narrowed to the maintenance
 * lane's leases by Issue #1091).
 */
export function isRepoHeldSkipReason(
  reason: RepoCensusSkipReason | undefined,
): boolean {
  return reason === "repo_held_in_flight";
}

/**
 * Whether a skip reason means this host has backed the repository off for
 * fast failures, so the claim scan was never shown it (Issue #2085).
 */
export function isRepoBackedOffSkipReason(
  reason: RepoCensusSkipReason | undefined,
): boolean {
  return reason === "repo_backed_off";
}

/**
 * Whether a skip reason means the host has the disk floor but not the cargo
 * build headroom for the repository, so the claim scan was never shown it
 * (Issue #4751, building on #4540).
 */
export function isRepoCargoDeferredSkipReason(
  reason: RepoCensusSkipReason | undefined,
): boolean {
  return reason === "repo_cargo_deferred";
}

/**
 * The census input for one repo's scan state (Issue #898).
 *
 * Five facts decide it, in this order:
 *
 *   1. this host has backed the repo off for fast failures (Issue #2085) —
 *      the scan drops it before any collector runs, and the back-off outlives
 *      the cycle, so it is named ahead of a lease that clears in minutes;
 *   2. the host has the disk floor but not the cargo build headroom for the
 *      repo (Issue #4751) — the scan drops it before any collector runs, and
 *      it is named ahead of a lease for the same reason a back-off is, but
 *      behind a back-off because that one is the durable fault an operator
 *      must act on;
 *   3. the repo was excluded from the scan by an in-flight hold — it was
 *      never evaluated, whatever the rest of the fleet did;
 *   4. the scan completed an eligibility pass — the repo was evaluated;
 *   5. otherwise the host-level reason the scan stopped (Issue #479).
 *
 * Extracted so the loop's wiring is testable on its own: the census can only
 * be as honest as the scan state it is handed.
 */
export function resolveRepoScanState(opts: {
  repo: string;
  /** Whether the claim scan completed an eligibility pass (Issue #437). */
  claimScanCompleted: boolean;
  /**
   * Repos the completed pass never looked at, because they were leased
   * wholesale (Issue #1091: a slot's hold occupies a work stream, which the
   * scan does look at and refuses per issue).
   */
  scanExcludedRepos: ReadonlySet<string>;
  /**
   * Repos this host has backed off for fast failures (Issue #1950), which
   * `findNextIssue` unions into the scan's `excludeRepos` (Issue #2085).
   * Omitted → no repo is treated as backed off, preserving the pre-#2085
   * behaviour.
   */
  scanBackedOffRepos?: ReadonlySet<string>;
  /**
   * Repos the host has the disk floor but not the cargo build headroom for,
   * which `findNextIssue` unions into the scan's `excludeRepos` (Issue #4540)
   * and the census names as `repo_cargo_deferred` (Issue #4751). Omitted →
   * no repo is treated as cargo-deferred, preserving the pre-#4751 behaviour.
   */
  scanCargoDeferredRepos?: ReadonlySet<string>;
  /** The host-level reason the scan stopped, when it did not complete. */
  claimGateReason: () => RepoCensusSkipReason;
}): { scannedThisCycle: boolean; skipReason?: RepoCensusSkipReason } {
  if (opts.scanBackedOffRepos?.has(opts.repo)) {
    return { scannedThisCycle: false, skipReason: "repo_backed_off" };
  }
  if (opts.scanCargoDeferredRepos?.has(opts.repo)) {
    return { scannedThisCycle: false, skipReason: "repo_cargo_deferred" };
  }
  if (opts.scanExcludedRepos.has(opts.repo)) {
    return { scannedThisCycle: false, skipReason: "repo_held_in_flight" };
  }
  if (opts.claimScanCompleted) return { scannedThisCycle: true };
  return { scannedThisCycle: false, skipReason: opts.claimGateReason() };
}

/** Availability verdict for a repo, derived from its open issues. */
export type AvailabilityVerdict = "available" | "busy" | "empty";

/** Minimal issue shape the census reads (from the per-iteration cache). */
export interface CensusIssue {
  number: number;
  labels: string[];
  assignees: string[];
  /** Milestone title, or "" for the default-branch (non-milestone) stream. */
  milestone: string;
  /**
   * Issue body, so the census can model the scan's dependency gate
   * (Issue #460). `fetchAllIssues` already requests `body`, so supplying it
   * costs no extra call. Omitted → no dependency blocking is applied,
   * preserving the pre-#460 behaviour exactly as `openPRs` does.
   */
  body?: string;
  /** GitHub native sub-issue counts (Issue #3314); absent on old cache entries. */
  subIssuesSummary?: { total: number; completed: number };
}

/** Per-repo input to {@link buildIdleDecisionCensus}. */
export interface RepoCensusInput {
  /** Repository in `owner/repo` form. */
  repo: string;
  /** Whether the repo is in the operator monitored list. */
  monitored: boolean;
  /** Whether the Priority 2 scan reached this repo this cycle. */
  scannedThisCycle: boolean;
  /** Resolved `nice` tier (#2771). Lower is worked sooner. */
  nice: number;
  /** Skip reason when `scannedThisCycle === false`. Defaults to `scanned`. */
  skipReason?: RepoCensusSkipReason;
  /** Open issues for the repo, read through the per-iteration cache. */
  issues: CensusIssue[];
  /**
   * Open PRs for the repo, read through the per-iteration cache
   * (Issue #3526). When supplied, issues the Priority 2 scan would refuse
   * under {@link getBlockingPRForIssue} are excluded from the unblocked
   * counts. Omitted (e.g. the PR fetch failed) → no PR blocking is
   * applied, preserving the pre-#3526 behaviour.
   */
  openPRs?: OpenPR[];
  /**
   * Closed/merged fleet PRs for the repo, read through the per-iteration
   * cache (GRQ#4419). Only entries with `merged: true` are honoured — they
   * are the ones the scan refuses *permanently* under `merged-pr-permanent`.
   * Omitted (e.g. the fetch failed) → no merged-PR blocking is applied,
   * preserving the pre-GRQ#4419 behaviour.
   */
  mergedPRs?: ClosedPR[];
  /**
   * Issue numbers this run is holding back regardless of what GitHub says
   * (Issue #655) — the `isIssueInCooldown` predicate `find_oldest_issue.ts`
   * filters every tier's candidates against, after the collectors have
   * passed them.
   *
   * Three sources sustain a streak: the persisted retry cooldown
   * (`.cooldown_state.json`), the per-run processed-issue registry, whose
   * entries live as long as the process does, and (Issue #3464) the issues
   * whose milestone the persisted pacing ledger holds (`milestone-behind`).
   * Omitted → no run-local
   * blocking is applied, preserving the pre-#655 behaviour exactly as
   * `openPRs` does.
   */
  runLocalHolds?: ReadonlySet<number>;
  /**
   * The subset of {@link runLocalHolds} that is on hold because the **claim
   * path deferred it** — refused an eligible issue that nobody is working
   * (today: stream affinity) — rather than because a run finished on it
   * (Issue #2405).
   *
   * The two need opposite treatment. A finished run is a legitimate hold and
   * stays `run_local_hold`. A deferral is work the scan refused, so it is
   * counted as `claim_refused` and is **not** swallowed: it goes on to the
   * priority tallies, and so to the inversion signal and its streak. For 23
   * hours on 2026-09-18/19 every ready issue of two repositories was deferred
   * each scan and the census read `work_on=0 … run_local_hold=3
   * inversion_signal=false`; the escalation built for this filed nothing.
   *
   * A refusal that means *someone else is working it* (`already_assigned`,
   * `stream_busy`, a claim lost to a winner) is healthy and must not be listed
   * here. Omitted → no hold is a deferral, exactly the pre-#2405 behaviour.
   */
  deferredHolds?: ReadonlySet<number>;
  /**
   * Issue numbers whose every priority label (`top-priority` / `work-on` /
   * `low-priority`) was added by an author the claim scan's label-author gate
   * (`wasLabelAddedByAllowedAuthor`) does not trust. The caller precomputes
   * the set because the census is synchronous. The census counts these issues
   * as `claim_refused`, never as claimable (Issue #3571). Omitted → there is
   * no label-author gate.
   */
  readonly untrustedLabelIssues?: ReadonlySet<number>;
  /**
   * Titles of the repo's currently **open** milestones, as
   * `createOpenMilestoneLookup` reads them for the scan (Issue #2455).
   *
   * They carry the cross-milestone hold (Issue #2173) across to the census: a
   * *closed* same-repo dependency that belongs to another still-open milestone
   * has not reached the default branch yet, so the scan keeps refusing the
   * dependant with a permanent `dependency-blocked`. These titles say whether
   * that hold *can* fire (some milestone other than the candidate's own is
   * open); {@link RepoCensusInput.milestoneReleasedIssues} carries the claim
   * gate's own verdict for the closed dependencies (Issue #5763).
   *
   * Omitted → no cross-milestone hold is applied, preserving the pre-#2455
   * behaviour exactly as `openPRs` does.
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
   * The repo's fleet PR cap on the default-branch stream (Issue #2663) —
   * `resolveFleetPrSlots(config, repo)`, the value the scan passes to
   * {@link getBlockingPRForIssue}. Omitted → `DEFAULT_FLEET_PR_SLOTS`, the
   * scan's own default.
   */
  fleetPrSlots?: number;
  /**
   * True when a slot on this host holds the repo's blank stream in the
   * pool's host-local `BlankStreamLockRegistry` (Issue #2335). The pool then
   * refuses every other no-milestone issue in the repo — every tier,
   * `work-on` and `top-priority` included — so the census counts them as
   * `stream_occupied` (Issue #2800).
   *
   * Omitted → no host-local hold is modelled, preserving the pre-#2800
   * behaviour.
   */
  blankStreamHeld?: boolean;
}

/** Per-priority unblocked counts for a repo. */
export interface UnblockedCounts {
  topPriority: number;
  workOn: number;
  lowPriority: number;
  idleTask: number;
}

/** Census verdict for a single repo. */
export interface RepoCensusEntry {
  repo: string;
  monitored: boolean;
  scannedThisCycle: boolean;
  nice: number;
  skipReason: RepoCensusSkipReason;
  availability: AvailabilityVerdict;
  availableStreams: string[];
  occupiedStreams: string[];
  unblocked: UnblockedCounts;
  /**
   * Count of priority (`top-priority` / `work-on` / `low-priority`) issues
   * that passed the label/assignee checks but were excluded solely because
   * an open PR blocks them under the scan's milestone-aware rule
   * (Issue #3526). Kept separate from `unblocked` so the deferral stays
   * observable in the `[idle-census]` line.
   */
  prBlocked: number;
  /**
   * Count of priority (`top-priority` / `work-on` / `low-priority`) issues
   * that passed the label/assignee checks but were excluded solely because
   * their work stream already hosts a worker-assigned open issue — the
   * scan's `milestone-occupied` skip (Issue #3852), or because a slot on
   * this host holds the repo's blank stream (Issues #2335, #2800). Kept
   * separate from `unblocked` so the deferral stays observable in the
   * `[idle-census]` line.
   */
  streamOccupied: number;
  /**
   * Count of priority (`top-priority` / `work-on` / `low-priority`) issues
   * that passed every other check but are named by a **merged** fleet PR,
   * which the scan refuses permanently as `merged-pr-permanent`
   * (Issue #3151, GRQ#4419). Kept separate from `unblocked` so the
   * permanent strand stays observable in the `[idle-census]` line rather
   * than being silently dropped.
   */
  mergedPrBlocked: number;
  /**
   * Count of priority (`top-priority` / `work-on` / `low-priority`) issues
   * that passed every other check but name an open dependency, which the
   * scan refuses as `dependency-blocked` (Issue #460, GRQ#4465). Kept
   * separate from `unblocked` so the deferral stays observable in the
   * `[idle-census]` line.
   */
  dependencyBlocked: number;
  /**
   * Count of priority (`top-priority` / `work-on` / `low-priority`) issues
   * that passed every other check but carry a future `Deferred until` line in
   * their machine-owned record block, which the scan refuses as
   * `time-deferred` (Issue #2873). Kept separate from `unblocked` so the
   * deferral stays observable in the `[idle-census]` line.
   */
  timeDeferred: number;
  /**
   * Count of priority (`top-priority` / `work-on` / `low-priority`) issues
   * that GitHub says are claimable but this run is holding back — the
   * `cooldown` skip `find_oldest_issue.ts` applies to every tier's
   * candidates (Issue #655). Kept separate from `unblocked` so the hold
   * stays observable in the `[idle-census]` line.
   */
  runLocalHold: number;
  /**
   * Count of issues on the run-local hold because the claim path **deferred**
   * them (Issue #2405) — see {@link RepoCensusInput.deferredHolds}. Not part
   * of {@link runLocalHold}: these also appear in `unblocked`, because they
   * are ready work nobody is doing.
   */
  claimRefused: number;
  /**
   * Count of `low-priority` issues that passed every per-issue gate but are
   * not claimable this cycle because tier 3 itself is suppressed — either the
   * repo holds a *suppressing* open `work-on` issue (the `reposWithOpenWorkOn`
   * rule, Issues #2164, #2610, #499) or the weekly Claude quota pace gate is
   * engaged (Issue #1885). Both are refusals `selectHighestPriority` applies
   * to the whole tier, and both must be modelled here: an unmodelled one
   * reads as claimable work the scan keeps refusing and files a false
   * idle-inversion issue. Kept separate from `unblocked` so the deferral
   * stays observable in the `[idle-census]` line.
   */
  lowPrioritySuppressed: number;
  /**
   * Count of `work-on` issues that passed every per-issue gate but are not
   * claimable this cycle because a PR-blocked `top-priority` issue occupies
   * the same repo+milestone stream — `selectHighestPriority`'s Priority 2
   * rule (`lib/issue_priority.ts`), fed by `collect_label_candidates.ts`'s
   * `blocked` entries. Unmodelled, this read as claimable work on
   * stSoftwareAU/GRQ-AutoTrader (`work_on=14 top_priority=0 pr_blocked=2`)
   * cycle after cycle, filing a false idle-inversion issue for a backlog the
   * scan was already correctly refusing (Issue #2922). Kept separate from
   * {@link unblocked} so the deferral stays observable in the
   * `[idle-census]` line.
   */
  workOnSuppressed: number;
  /**
   * The issue numbers behind {@link RepoCensusEntry.unblocked}'s priority
   * counts, in issue order (Issue #460). The escalation body names them, so
   * a reader can see *which* issues the census and the scan disagree about
   * instead of being handed a bare count as GRQ#4465 was.
   */
  claimableIssues: number[];
  /**
   * `true` when the repo holds ≥1 unblocked `top-priority` / `work-on` /
   * `low-priority` issue — the idle-vs-work-on inversion symptom.
   * `idle-task` is excluded by design.
   */
  inversionSignal: boolean;
}

/** Output of {@link buildIdleDecisionCensus}. */
export interface IdleDecisionCensus {
  /** Decision point the census was taken at. */
  decisionPoint: DecisionPoint;
  /** GitHub username the availability check resolved assignments against. */
  workerUser: string;
  /** One entry per input repo, in input order. */
  perRepo: RepoCensusEntry[];
  /** Monitored repos whose `inversionSignal` is set, in input order. */
  inversionRepos: string[];
  /** `true` when at least one monitored repo carries the inversion signal. */
  inversionDetected: boolean;
  /**
   * The subset of {@link inversionRepos} the claim scan actually evaluated
   * this cycle (`scannedThisCycle`), in input order — the only repos whose
   * signal is evidence that the scan *refused* the work (Issue #437). The
   * Issue #321 streak counts these and no others.
   */
  escalationRepos: string[];
  /**
   * The inverted repos the claim scan never reached this cycle (Issue #437)
   * and that no other skip bucket names — the cycle deadline, a shutdown, a
   * drain. Reported so the deferral is visible in the log, never escalated.
   * The held, backed-off, cargo-deferred and claim-gated repos are reported in
   * their own buckets instead, so they are excluded here.
   */
  deferredInversionRepos: string[];
  /**
   * Repos with claimable work that a slot on this host held, so the claim
   * scan skipped them before any collector ran (Issue #898).
   *
   * Kept apart from {@link deferredInversionRepos} — whose note explains a
   * cycle that stopped early, which is not what happened — and out of
   * {@link escalationRepos}: a repository the scan was never shown cannot
   * have refused anything, which is exactly why the escalation it filed
   * carried an empty "what the claim scan did with them" section.
   */
  heldInversionRepos: string[];
  /**
   * Repos with claimable work this host has backed off for fast failures,
   * so the claim scan skipped them before any collector ran (Issue #2085).
   *
   * Kept apart from {@link heldInversionRepos}, whose note names a
   * maintenance-lane lease that is not what happened, and out of
   * {@link escalationRepos}: a repository the scan was never shown cannot
   * have refused anything, which is exactly why the escalation it filed
   * carried no "what the claim scan did with them" section at all. The
   * back-off already has its own diagnostic issue (Issue #1950), so a second
   * issue about the same repository says nothing new.
   */
  backedOffInversionRepos: string[];
  /**
   * Repos with claimable work that the host cannot build yet, because it has
   * the disk floor but not the cargo build headroom, so the claim scan skipped
   * them before any collector ran (Issue #4751, building on #4540).
   *
   * Kept out of {@link escalationRepos}, because the scan refused nothing, and
   * out of {@link deferredInversionRepos}, whose note says nothing refused the
   * work and that the cycle stopped early — neither is what happened. The work
   * returns when disk space is freed, not when a cycle is longer, and the
   * repositories have no diagnostic issue of their own to file against.
   */
  cargoDeferredInversionRepos: string[];
  /**
   * Repos with claimable work that a host-level claim gate refused this
   * cycle (Issue #479).
   *
   * Kept apart from {@link deferredInversionRepos}, whose note says nothing
   * refused the work — untrue here — and out of {@link escalationRepos},
   * which files one issue per repo. The gate is a single host-level fault,
   * so N repos on one gated host must not become N issues; the host's own
   * fleet-board report (Issue #477) already names it once, at the level it
   * actually occurs.
   */
  gatedInversionRepos: string[];
  /**
   * Inverted repos the claim scan **claimed from** this cycle (Issue #460).
   *
   * The scan served them, so their leftover work was not refused — it was
   * simply not reached before the cycle ended, which two concurrent slots
   * against an 80-issue backlog guarantee on every cycle. GRQ#4465 was filed
   * four minutes after the scan claimed GRQ#4463 from that very repo. These
   * repos keep raising {@link IdleDecisionCensus.inversionRepos} (the filer
   * suppression is still right) but never feed the Issue #321 streak.
   */
  servedInversionRepos: string[];
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

const BLOCKING_SET: ReadonlySet<string> = new Set(BLOCKING_LABELS);

/**
 * Bypass label the collectors honour when an open PR would otherwise block
 * an issue. The census checks only raw label presence: the bypass label's
 * author is not verified here, because the collectors' trusted-author
 * verification needs timeline lookups the census must not pay for. Priority
 * labels are different — their authors are gated through the caller-
 * precomputed {@link RepoCensusInput.untrustedLabelIssues} (Issue #3571).
 * Under-counting here merely files an idle-task while work exists (bounded
 * harm), whereas over-counting starves the filer.
 */
const IGNORE_OPEN_PRS_LABEL = "ignore-open-prs";

/**
 * True when `issue` carries `label`, has no blocking label, and has no
 * assignees — i.e. the worker could pick it up right now.
 */
export function isUnblockedFor(issue: CensusIssue, label: string): boolean {
  if (!issue.labels.includes(label)) return false;
  if (issue.assignees.length > 0) return false;
  if (issue.labels.some((l) => BLOCKING_SET.has(l))) return false;
  return true;
}

/**
 * True when open fleet PRs block `issue` under the scan's gate
 * (Issues #3526, #2663) and the issue does not carry the bypass label.
 *
 * The same call the scan makes, over the same inputs: the fleet set
 * (`workerUser` ∪ `pushCapableAuthors`, so a human's PR never counts —
 * Issue #4133) and the repo's slot cap. The census reads the repo's PRs
 * through `fetchAllOpenPRs`, whose rows carry the listing author as
 * `authorLogin`; `getBlockingPRForIssue` classifies on it when no fetch login
 * was stamped, so the census and the scan cannot disagree about a PR's owner.
 */
function isPrBlocked(
  issue: CensusIssue,
  openPRs: OpenPR[],
  fleetAuthors: readonly string[],
  fleetPrSlots: number | undefined,
): boolean {
  if (openPRs.length === 0) return false;
  if (issue.labels.includes(IGNORE_OPEN_PRS_LABEL)) return false;
  return getBlockingPRForIssue(
    openPRs,
    issue.milestone,
    fleetAuthors,
    fleetPrSlots,
    issue.number,
  ) !== null;
}

/**
 * True when a **merged** fleet PR names `issue`, which the Priority 2 scan
 * refuses permanently under `merged-pr-permanent` (Issue #3151, GRQ#4419).
 *
 * Closed-unmerged entries are filtered out: their block is cooldown-windowed
 * and self-clearing, so counting them would hide work that is about to return.
 */
function isMergedPrBlocked(issue: CensusIssue, mergedPRs: ClosedPR[]): boolean {
  const merged = mergedPRs.filter((pr) => pr.merged === true);
  return isBlockedByRecentlyClosedPR(merged, issue.number) !== null;
}

/**
 * True when `issue` names a dependency the Priority 2 scan would refuse it
 * for, matching `isDependencyBlocked` in `issue_finder_common.ts`
 * (Issue #460, GRQ#4465).
 *
 * Resolved against the repo's own open-issue set, which the census already
 * holds — so this adds no `gh` call and the census stays pure. Two cases
 * follow the scan rather than the cheap answer:
 *
 * - A **same-repo** `#N` that is not in the open set is closed, so it does
 *   not block — the scan agrees.
 * - A **cross-repo** `owner/repo#N` cannot be resolved from this repo's
 *   issues. `isDependencyBlocked` treats an unresolvable dependency as
 *   blocking (fail safe), so this does too. The residual error is an
 *   under-count, which at worst files an idle-task beside real work — the
 *   bounded-harm direction this module already prefers — rather than
 *   manufacturing an inversion against a scan that was right.
 *
 * Parent/child blocking (`checkParentBlocked`)'s native sub-issue half is now
 * modelled via {@link hasOpenSubIssues}, read from `subIssuesSummary` on the
 * same `gh issue list` call this census already uses (Issue #3314) — no new
 * API call. Its body task-list half (back-referenced parent refs) is still
 * unmodelled, and still errs in the same under-counting direction.
 *
 * The cross-milestone hold (Issue #2173) is modelled through `openMilestones`
 * (Issue #2455). The scan keeps refusing a dependant whose *closed* same-repo
 * dependency belongs to another milestone of this repo that is still open —
 * that dependency's code has not reached the default branch yet.
 * `openMilestones` says whether the hold *can* fire (the repo has an open
 * milestone other than the candidate's own); `milestoneReleasedIssues` carries
 * the claim gate's own verdict for the closed dependencies (Issue #5763), and
 * an issue not in it stays held. Where no other milestone is open the hold
 * cannot fire and the issue stays claimable.
 *
 * Deployment prerequisites remain held until positive deployment evidence,
 * independently of milestone state (Issue #5725). Missing evidence holds.
 *
 * On stSoftwareAU/GRQ-AutoTrader #662 the unmodelled hold manufactured
 * `work_on=1 … inversion_signal=true` against a scan recording a permanent
 * `dependency-blocked`, for three consecutive cycles.
 */
function isDependencyBlockedByOpenIssue(
  issue: CensusIssue,
  repo: string,
  openIssueNumbers: ReadonlySet<number>,
  openMilestones: ReadonlySet<string> = new Set<string>(),
  deployedPrerequisites: ReadonlySet<number> = new Set<number>(),
  milestoneReleasedIssues: ReadonlySet<number> = new Set<number>(),
): boolean {
  if (issue.body === undefined) return false;
  const deploymentHeld = extractDeploymentPrerequisites(issue.body).some(
    (num) => openIssueNumbers.has(num) || !deployedPrerequisites.has(num),
  );
  if (deploymentHeld) return true;
  const refs = extractDependencyReferencesDetailed(issue.body);
  const lowerRepo = repo.trim().toLowerCase();
  // The scan compares each dependency's milestone with the candidate's, so a
  // milestone the candidate is itself in can never hold it.
  const otherMilestoneOpen = [...openMilestones].some(
    (title) => title !== issue.milestone,
  );
  return refs.some((ref) => {
    const sameRepo = ref.repo === undefined ||
      ref.repo.trim().toLowerCase() === lowerRepo;
    // Unresolvable (cross-repo) → blocked, as the scan fails safe.
    if (!sameRepo) return true;
    if (openIssueNumbers.has(ref.number)) return true;
    // Closed, but the cross-milestone hold (Issue #2173) may still apply.
    return otherMilestoneOpen && !milestoneReleasedIssues.has(issue.number);
  });
}

/**
 * Work streams already occupied — milestones (or `""` for the default-branch
 * stream) hosting an open issue assigned to an account the fleet operates.
 *
 * The verdict is the selector's own: this **calls** `isMilestoneOccupied`
 * rather than restating it (Issue #1071). The census had its own copy of the
 * rule and the copy drifted twice. First on the account set (Issue #753): it
 * matched only `workerUser`, so a milestone held by anyone else read as
 * claimable here and as `milestone-occupied` to the scan, and on
 * stSoftwareAU/VibeCoder that filed an inversion issue naming three issues a
 * human had taken, on three consecutive cycles — an alert whose "one of them
 * is wrong" is answered by "neither". Then in the other direction (Issue
 * #1064): the selector moved occupancy onto the fleet identity because there
 * is no scheduling between humans and Vibe Coders, and the copy here kept
 * treating a human's assignment as occupying. One implementation cannot drift
 * a third time.
 *
 * Delegation costs one adapter, because `isMilestoneOccupied` reads a
 * `FilterableIssue` and answers per stream while the census holds
 * `CensusIssue` and wants the whole occupied set. Only `milestone` and
 * `assignees` are read, so the remaining fields are placeholders; the set is
 * built by asking once per distinct stream.
 *
 * Why occupancy is reported at all: `milestone-occupied` is declared
 * **`self`**-clearing in `skip_reason_clearing.ts` — the stream frees when
 * the work lands — and the streak escalation is for gates that *never* clear.
 * Work in flight, whoever in the fleet holds it, is not a contradiction to
 * report.
 */
function occupiedStreamsFor(
  issues: CensusIssue[],
  workerUser: string,
  pushCapableAuthors: readonly string[] = [],
): ReadonlySet<string> {
  const asFilterable: FilterableIssue[] = issues.map((issue) => ({
    number: issue.number,
    title: "",
    url: "",
    author: "",
    assignees: issue.assignees,
    labels: issue.labels,
    createdAt: "",
    milestone: issue.milestone,
  }));
  const occupied = new Set<string>();
  for (const stream of new Set(issues.map((i) => i.milestone))) {
    if (
      isMilestoneOccupied(asFilterable, stream, workerUser, [
        ...pushCapableAuthors,
      ])
    ) {
      occupied.add(stream);
    }
  }
  return occupied;
}

/**
 * True when the repo holds at least one `work-on` issue that suppresses its
 * lower tiers, mirroring `hasSuppressingWorkOn` in
 * `collect_work_on_candidates.ts` (Issues #2164, #2610, #499).
 *
 * `selectHighestPriority` drops every `low-priority` candidate from a repo in
 * `reposWithOpenWorkOn`, so a suppressed backlog is work the scan will not
 * claim this cycle however claimable each issue looks on its own. The census
 * did not model that gate, so on `stSoftwareAU/NEAT-AI-Rebase` its 28
 * `low-priority` issues counted as claimable cycle after cycle while the scan
 * — correctly, given the rule as it then stood — claimed none of them.
 *
 * Issue #524: *which* gates suppress is not restated here. Each census-visible
 * refusal is mapped to its skip reason and put through
 * {@link suppressesLowerTiers}, the same declaration the scan derives its own
 * rule from — so the two instruments cannot disagree about a gate, and a 25th
 * gate cannot be classified on one side only. Gates the census cannot see
 * (content integrity) are still not modelled, which makes this *over*-count
 * suppressors and therefore *under*-count claimable work — the bounded-harm
 * direction this module already prefers. The label-author gate is modelled
 * (Issue #3571): the caller's `untrustedLabelIssues` are dropped before this
 * check, as the claim scan's collectors drop them.
 */
function hasSuppressingWorkOn(
  issues: CensusIssue[],
  mergedPRs: ClosedPR[],
  repo: string,
  openIssueNumbers: ReadonlySet<number>,
  openMilestones: ReadonlySet<string>,
  nowMs: number = Date.now(),
  deployedPrerequisites: ReadonlySet<number> = new Set<number>(),
  milestoneReleasedIssues: ReadonlySet<number> = new Set<number>(),
): boolean {
  return issues.some((issue) => {
    if (!isUnblockedFor(issue, LABEL_DEFAULTS.workOnLabel)) return false;
    return suppressesLowerTiers(
      censusVisibleRefusal(
        issue,
        mergedPRs,
        repo,
        openIssueNumbers,
        openMilestones,
        nowMs,
        deployedPrerequisites,
        milestoneReleasedIssues,
      ),
    );
  });
}

/**
 * The gate that refuses `issue`, as far as the census can see it
 * (Issue #524), or `undefined` when nothing the census models refuses it.
 *
 * Ordered to match the scan's own precedence, so an issue refused for a more
 * fundamental reason is attributed to that reason.
 */
function censusVisibleRefusal(
  issue: CensusIssue,
  mergedPRs: ClosedPR[],
  repo: string,
  openIssueNumbers: ReadonlySet<number>,
  openMilestones: ReadonlySet<string>,
  nowMs: number = Date.now(),
  deployedPrerequisites: ReadonlySet<number> = new Set<number>(),
  milestoneReleasedIssues: ReadonlySet<number> = new Set<number>(),
): SkipReason | undefined {
  if (isMergedPrBlocked(issue, mergedPRs)) return "merged-pr-permanent";
  if (isTimeDeferred(issue.body ?? "", nowMs)) return "time-deferred";
  // Issue #3314: native sub-issue blocking, checked before the body-ref gate
  // below so either signal alone is enough to mark the issue blocked.
  if (hasOpenSubIssues(issue)) return "dependency-blocked";
  if (
    isDependencyBlockedByOpenIssue(
      issue,
      repo,
      openIssueNumbers,
      openMilestones,
      deployedPrerequisites,
      milestoneReleasedIssues,
    )
  ) {
    return "dependency-blocked";
  }
  return undefined;
}

/** Count unblocked issues per priority label for one repo. */
function countUnblocked(
  issues: CensusIssue[],
  openPRs: OpenPR[],
  mergedPRs: ClosedPR[],
  workerUser: string,
  repo: string,
  runLocalHolds: ReadonlySet<number>,
  pushCapableAuthors: readonly string[] = [],
  weekPaceEngaged = false,
  deferredHolds: ReadonlySet<number> = new Set<number>(),
  openMilestones: ReadonlySet<string> = new Set<string>(),
  untrustedLabelIssues: ReadonlySet<number> = new Set<number>(),
  fleetPrSlots?: number,
  blankStreamHeld = false,
  nowMs: number = Date.now(),
  deployedPrerequisites: ReadonlySet<number> = new Set<number>(),
  milestoneReleasedIssues: ReadonlySet<number> = new Set<number>(),
): {
  counts: UnblockedCounts;
  prBlocked: number;
  streamOccupied: number;
  mergedPrBlocked: number;
  dependencyBlocked: number;
  timeDeferred: number;
  runLocalHold: number;
  claimRefused: number;
  lowPrioritySuppressed: number;
  workOnSuppressed: number;
  claimableIssues: number[];
} {
  const counts: UnblockedCounts = {
    topPriority: 0,
    workOn: 0,
    lowPriority: 0,
    idleTask: 0,
  };
  const occupiedStreams = occupiedStreamsFor(
    issues,
    workerUser,
    pushCapableAuthors,
  );
  // Every issue in this list is open — the census only ever reads open
  // issues — so membership is exactly "the dependency is still open".
  const openIssueNumbers = new Set(issues.map((i) => i.number));
  const claimableIssues: number[] = [];
  // Issue #499: tier-3 suppression is a repo-level property, so it is
  // resolved once before the per-issue pass.
  // Issue #1885: the weekly-quota pace gate suppresses the whole tier for
  // every repo at once, exactly as this repo-level rule does for one.
  // Issue #3571: an untrusted label does not suppress lower tiers either, so
  // the untrusted issues are dropped before the check, as the scan drops them.
  const tierThreeSuppressed = weekPaceEngaged || hasSuppressingWorkOn(
    issues.filter((issue) => !untrustedLabelIssues.has(issue.number)),
    mergedPRs,
    repo,
    openIssueNumbers,
    openMilestones,
    nowMs,
    deployedPrerequisites,
    milestoneReleasedIssues,
  );
  // Issue #2922: `selectHighestPriority`'s Priority 2 rule drops every
  // `work-on` candidate whose repo+milestone stream matches a PR-blocked
  // `top-priority` issue (the `blocked` entries `collect_label_candidates.ts`
  // pushes). Resolved once before the per-issue pass, mirroring the
  // pre-computed `occupiedStreams` / `tierThreeSuppressed` gates above and
  // applying the same stream-occupied and PR-blocked gates the loop itself
  // uses, so a `top-priority` issue this census would otherwise count as
  // `pr_blocked` suppresses the same streams here that it does in the scan.
  const workOnSuppressingStreams = new Set<string>();
  for (const issue of issues) {
    if (!isUnblockedFor(issue, LABEL_DEFAULTS.topPriorityLabel)) continue;
    // Issue #3571: the claim scan drops an untrusted-label issue before it
    // reaches PR blocking, so it must not suppress `work-on` candidates.
    if (untrustedLabelIssues.has(issue.number)) continue;
    if (
      (blankStreamHeld && issue.milestone.trim() === "") ||
      (occupiedStreams.has(issue.milestone) &&
        !isStreamSharingTier(issue.labels, DEFAULT_STREAM_SHARING_TIERS))
    ) {
      continue;
    }
    if (
      isPrBlocked(
        issue,
        openPRs,
        pushCapableAuthors.length > 0
          ? [workerUser, ...pushCapableAuthors]
          : [],
        fleetPrSlots,
      )
    ) {
      workOnSuppressingStreams.add(issue.milestone);
    }
  }
  let prBlocked = 0;
  let streamOccupied = 0;
  let mergedPrBlocked = 0;
  let dependencyBlocked = 0;
  let timeDeferred = 0;
  let runLocalHold = 0;
  let claimRefused = 0;
  let lowPrioritySuppressed = 0;
  let workOnSuppressed = 0;
  for (const issue of issues) {
    // Idle-task claiming is gated by repo busyness, not by
    // getBlockingPRForIssue, so its count ignores PR blocking. Issue #655:
    // the run-local hold is the exception — `find_oldest_issue.ts` filters
    // idle-task candidates against it exactly as it does every other tier.
    if (
      isUnblockedFor(issue, IDLE_TASK_LABEL) && !runLocalHolds.has(issue.number)
    ) {
      counts.idleTask += 1;
    }
    const carriesPriorityLabel =
      isUnblockedFor(issue, LABEL_DEFAULTS.topPriorityLabel) ||
      isUnblockedFor(issue, LABEL_DEFAULTS.workOnLabel) ||
      isUnblockedFor(issue, LABEL_DEFAULTS.lowPriorityLabel);
    if (!carriesPriorityLabel) continue;
    // Issue #3571: the claim scan's label-author gate refuses this issue.
    if (untrustedLabelIssues.has(issue.number)) {
      claimRefused += 1;
      continue;
    }
    // Attributed ahead of PR blocking, matching `classifyIssues`: an issue
    // the scan already refuses for occupancy keeps that reason, so
    // `pr_blocked` marks only issues that would otherwise be claimable now.
    //
    // Issue #2532: occupancy serialises `low-priority` and `idle-task` only.
    // A `top-priority` or `work-on` issue shares a busy stream in its own
    // fresh conversation (Issue #2530) and the collectors no longer refuse
    // it, so counting it here as `stream_occupied` would make the census
    // disagree with the scan — the divergence the idle-task drought was.
    //
    // Issue #2800: the host-local blank-stream lock (Issue #2335) has no
    // such exemption — while a sibling slot holds the repo's blank stream,
    // the pool refuses every no-milestone issue whatever its tier.
    if (
      (blankStreamHeld && issue.milestone.trim() === "") ||
      (occupiedStreams.has(issue.milestone) &&
        !isStreamSharingTier(issue.labels, DEFAULT_STREAM_SHARING_TIERS))
    ) {
      streamOccupied += 1;
      continue;
    }
    if (
      isPrBlocked(
        issue,
        openPRs,
        pushCapableAuthors.length > 0
          ? [workerUser, ...pushCapableAuthors]
          : [],
        fleetPrSlots,
      )
    ) {
      prBlocked += 1;
      continue;
    }
    // GRQ#4419: applied last, so an issue refused for a more fundamental
    // reason keeps that reason — `merged_pr_blocked` marks only issues that
    // would otherwise be claimable right now but are stranded permanently.
    if (isMergedPrBlocked(issue, mergedPRs)) {
      mergedPrBlocked += 1;
      continue;
    }
    // Issue #2873: mirrors the scan's own order — the scan checks
    // time-deferred before dependency-blocked, so an issue that is both
    // keeps `time_deferred`, not `dependency_blocked`.
    if (isTimeDeferred(issue.body ?? "", nowMs)) {
      timeDeferred += 1;
      continue;
    }
    // Issue #460: applied last, mirroring the scan's own order — an issue
    // refused for a more fundamental reason keeps that reason, so
    // `dependency_blocked` marks only issues that would otherwise be
    // claimable right now.
    // Issue #3314: native sub-issue blocking joins the body-ref check below —
    // either signal alone marks the issue `dependency_blocked`.
    if (
      hasOpenSubIssues(issue) ||
      isDependencyBlockedByOpenIssue(
        issue,
        repo,
        openIssueNumbers,
        openMilestones,
        deployedPrerequisites,
        milestoneReleasedIssues,
      )
    ) {
      dependencyBlocked += 1;
      continue;
    }
    // Issue #655: last of the per-issue gates, mirroring the scan — the
    // cooldown filter runs on the candidates the collectors already passed,
    // so an issue refused for a more fundamental reason keeps that reason.
    if (runLocalHolds.has(issue.number)) {
      // Issue #2405: a hold the claim path created by *deferring* the issue is
      // not a finished run. It is counted, and then falls through to the
      // priority tallies like any other ready issue — that is what lets the
      // inversion signal see it.
      if (!deferredHolds.has(issue.number)) {
        runLocalHold += 1;
        continue;
      }
      claimRefused += 1;
    }
    const isTopPriority = isUnblockedFor(
      issue,
      LABEL_DEFAULTS.topPriorityLabel,
    );
    const isWorkOn = isUnblockedFor(issue, LABEL_DEFAULTS.workOnLabel);
    const isLowPriority = isUnblockedFor(
      issue,
      LABEL_DEFAULTS.lowPriorityLabel,
    );
    // Issue #499: applied last, mirroring the scan — an issue refused for a
    // more fundamental reason keeps that reason. Only the tier-3 pool is
    // suppressed, so an issue also carrying a higher-tier label is unaffected.
    if (isLowPriority && !isTopPriority && !isWorkOn && tierThreeSuppressed) {
      lowPrioritySuppressed += 1;
      continue;
    }
    // Issue #2922: mirrors `selectHighestPriority`'s Priority 2 rule — a
    // PR-blocked `top-priority` issue suppresses `work-on` candidates in the
    // same stream. An issue also carrying `top-priority` is a tier-1
    // candidate in its own right and is unaffected.
    if (
      isWorkOn && !isTopPriority &&
      workOnSuppressingStreams.has(issue.milestone)
    ) {
      workOnSuppressed += 1;
      continue;
    }
    claimableIssues.push(issue.number);
    if (isTopPriority) counts.topPriority += 1;
    if (isWorkOn) counts.workOn += 1;
    if (isLowPriority) counts.lowPriority += 1;
  }
  return {
    counts,
    prBlocked,
    streamOccupied,
    mergedPrBlocked,
    dependencyBlocked,
    timeDeferred,
    runLocalHold,
    claimRefused,
    lowPrioritySuppressed,
    workOnSuppressed,
    claimableIssues,
  };
}

/** Derive the availability verdict from a repo's open issues. */
function availabilityFor(
  issues: CensusIssue[],
  workerUser: string,
): {
  verdict: AvailabilityVerdict;
  availableStreams: string[];
  occupiedStreams: string[];
} {
  const infos: RepoIssueInfo[] = issues.map((i) => ({
    number: i.number,
    milestone: i.milestone,
    assignees: i.assignees,
  }));
  const result = checkRepoAvailability(infos, workerUser);
  const verdict: AvailabilityVerdict = result.totalStreams === 0
    ? "empty"
    : result.hasAvailableWork
    ? "available"
    : "busy";
  return {
    verdict,
    availableStreams: result.availableStreams,
    occupiedStreams: result.occupiedStreams,
  };
}

/**
 * Build the per-repo idle-decision census. Pure — no I/O. The caller is
 * responsible for supplying issues read through the per-iteration cache
 * and for wrapping this in try/catch so a throw never aborts the loop.
 */
export function buildIdleDecisionCensus(opts: {
  decisionPoint: DecisionPoint;
  workerUser: string;
  repos: RepoCensusInput[];
  /**
   * Repos the Priority 2 scan claimed an issue from this cycle (Issue #460).
   * Omitted → no repo is treated as served, preserving the pre-#460
   * behaviour.
   */
  claimedRepos?: readonly string[];
  /**
   * True when the weekly Claude quota pace gate refused tiers 3 and 4 on the
   * scan this census describes (Issue #1885).
   *
   * The census must model every refusal the scan applied. Without this a
   * `low-priority` backlog the gate deliberately skipped reads as claimable
   * work the scan keeps refusing, and after
   * `IDLE_INVERSION_THRESHOLD` cycles the worker files an idle-inversion
   * issue about its own pace gate. Omitted → not gated, which is the
   * behaviour before the gate existed.
   */
  weekPaceEngaged?: boolean;
  /**
   * The accounts the fleet operates beside `workerUser`, from
   * `resolveFleetMaintenanceAuthorSet` — the host login, `fleet_pr_authors`
   * and `service_accounts` — so this census models the selector's
   * `milestone-occupied` gate over the same set (Issues #753, #1071).
   *
   * NEVER `config.allowedAuthors` (Issue #1064): that is a **permission**
   * list, it legitimately holds humans, and scheduling exists only between
   * Vibe Coders. Passing it made a colleague's assignment read as an
   * occupied stream here while the selector claimed the work.
   *
   * Omitted → this worker alone, which is what the census counted before
   * #753 and what made a sibling's assignment read as claimable work the
   * scan was refusing.
   */
  pushCapableAuthors?: readonly string[];
}): IdleDecisionCensus {
  const perRepo: RepoCensusEntry[] = [];
  for (const input of opts.repos) {
    const {
      counts: unblocked,
      prBlocked,
      streamOccupied,
      mergedPrBlocked,
      dependencyBlocked,
      timeDeferred,
      runLocalHold,
      claimRefused,
      lowPrioritySuppressed,
      workOnSuppressed,
      claimableIssues,
    } = countUnblocked(
      input.issues,
      input.openPRs ?? [],
      input.mergedPRs ?? [],
      opts.workerUser,
      input.repo,
      input.runLocalHolds ?? new Set<number>(),
      opts.pushCapableAuthors ?? [],
      opts.weekPaceEngaged ?? false,
      input.deferredHolds ?? new Set<number>(),
      input.openMilestones ?? new Set<string>(),
      input.untrustedLabelIssues ?? new Set<number>(),
      input.fleetPrSlots,
      input.blankStreamHeld ?? false,
      Date.now(),
      input.deployedPrerequisites,
      input.milestoneReleasedIssues,
    );
    const { verdict, availableStreams, occupiedStreams } = availabilityFor(
      input.issues,
      opts.workerUser,
    );
    const inversionSignal = unblocked.topPriority + unblocked.workOn +
        unblocked.lowPriority > 0;
    perRepo.push({
      repo: input.repo,
      monitored: input.monitored,
      scannedThisCycle: input.scannedThisCycle,
      nice: input.nice,
      skipReason: input.skipReason ??
        (input.scannedThisCycle ? "scanned" : "unknown"),
      availability: verdict,
      availableStreams,
      occupiedStreams,
      unblocked,
      prBlocked,
      streamOccupied,
      mergedPrBlocked,
      dependencyBlocked,
      timeDeferred,
      runLocalHold,
      claimRefused,
      lowPrioritySuppressed,
      workOnSuppressed,
      claimableIssues,
      inversionSignal,
    });
  }

  // The inversion signal only matters for repos the worker is supposed to
  // be serving. A non-monitored repo with work is expected to be skipped.
  const inverted = perRepo.filter((r) => r.monitored && r.inversionSignal);
  const inversionRepos = inverted.map((r) => r.repo);
  // Issue #437: only a repo the claim scan actually evaluated this cycle can
  // be said to have had its work *refused*. A repo the scan never reached —
  // the cycle deadline, a shutdown, a drain — is deferred, not refused.
  //
  // Issue #460: a repo the scan *claimed from* is likewise not one it
  // refused. Two concurrent slots working an 80-issue backlog leave
  // claimable work on every cycle by construction, so without this the
  // escalation is guaranteed to fire against any busy repo.
  const served = new Set(opts.claimedRepos ?? []);
  const escalationRepos = inverted
    .filter((r) => r.scannedThisCycle && !served.has(r.repo))
    .map((r) => r.repo);
  // Issue #479: a claim gate refused this work, so it is neither "deferred"
  // (nothing refused it) nor per-repo escalation material (one host fault).
  const gatedInversionRepos = inverted
    .filter((r) => !r.scannedThisCycle && isClaimGateSkipReason(r.skipReason))
    .map((r) => r.repo);
  // Issue #898: the whole repo was held, so the scan skipped it before any
  // collector ran. Neither refused nor merely unreached — invisible.
  const heldInversionRepos = inverted
    .filter((r) => !r.scannedThisCycle && isRepoHeldSkipReason(r.skipReason))
    .map((r) => r.repo);
  // Issue #2085: this host backed the repo off for fast failures, so the
  // scan skipped it before any collector ran — invisible, like a lease, but
  // for a cause that persists across cycles and already carries its own
  // diagnostic issue.
  const backedOffInversionRepos = inverted
    .filter((r) =>
      !r.scannedThisCycle && isRepoBackedOffSkipReason(r.skipReason)
    )
    .map((r) => r.repo);
  // Issue #4751: the host cannot build the repo yet, so the scan skipped it
  // before any collector ran — invisible, like a back-off, but it clears by
  // itself when disk space is freed.
  const cargoDeferredInversionRepos = inverted
    .filter((r) =>
      !r.scannedThisCycle && isRepoCargoDeferredSkipReason(r.skipReason)
    )
    .map((r) => r.repo);
  const deferredInversionRepos = inverted
    .filter((r) =>
      !r.scannedThisCycle && !isClaimGateSkipReason(r.skipReason) &&
      !isRepoHeldSkipReason(r.skipReason) &&
      !isRepoBackedOffSkipReason(r.skipReason) &&
      !isRepoCargoDeferredSkipReason(r.skipReason)
    )
    .map((r) => r.repo);
  const servedInversionRepos = inverted
    .filter((r) => r.scannedThisCycle && served.has(r.repo))
    .map((r) => r.repo);

  return {
    decisionPoint: opts.decisionPoint,
    workerUser: opts.workerUser,
    perRepo,
    inversionRepos,
    inversionDetected: inversionRepos.length > 0,
    escalationRepos,
    deferredInversionRepos,
    heldInversionRepos,
    backedOffInversionRepos,
    cargoDeferredInversionRepos,
    gatedInversionRepos,
    servedInversionRepos,
  };
}

// ---------------------------------------------------------------------------
// Formatter
// ---------------------------------------------------------------------------

/**
 * Render the census as greppable `[idle-census]` log lines: a header, one
 * line per repo, and — when the inversion signal fired — a single
 * `ALERT inversion` line listing the offending repos. Returned as an
 * array so the caller can route every line through the shared worker
 * Logger.
 *
 * @param census - The census to render.
 * @param host - Optional `hostname:pid` tag so multi-host idle
 *   declarations are distinguishable in aggregated logs.
 */
export function formatIdleDecisionCensus(
  census: IdleDecisionCensus,
  host?: string,
): string[] {
  const hostField = host !== undefined && host.length > 0
    ? ` host=${host}`
    : "";
  const lines: string[] = [];
  lines.push(
    `[idle-census]${hostField} decision_point=${census.decisionPoint} ` +
      `repos=${census.perRepo.length} inversion=${census.inversionDetected}`,
  );
  for (const r of census.perRepo) {
    lines.push(
      `[idle-census]${hostField} decision_point=${census.decisionPoint} ` +
        `repo=${r.repo} monitored=${r.monitored} scanned=${r.scannedThisCycle} ` +
        `skip_reason=${r.skipReason} availability=${r.availability} ` +
        `nice=${r.nice} top_priority=${r.unblocked.topPriority} ` +
        `work_on=${r.unblocked.workOn} low_priority=${r.unblocked.lowPriority} ` +
        `idle_task=${r.unblocked.idleTask} pr_blocked=${r.prBlocked} ` +
        `stream_occupied=${r.streamOccupied} ` +
        `merged_pr_blocked=${r.mergedPrBlocked} ` +
        `dependency_blocked=${r.dependencyBlocked} ` +
        `time_deferred=${r.timeDeferred} ` +
        `run_local_hold=${r.runLocalHold} ` +
        `claim_refused=${r.claimRefused} ` +
        `low_priority_suppressed=${r.lowPrioritySuppressed} ` +
        `work_on_suppressed=${r.workOnSuppressed} ` +
        `inversion_signal=${r.inversionSignal}`,
    );
  }
  if (census.inversionDetected) {
    lines.push(
      `[idle-census]${hostField} decision_point=${census.decisionPoint} ` +
        `ALERT inversion repos=${census.inversionRepos.join(",")}`,
    );
  }
  // Issue #437: a repo the claim scan never reached this cycle holds work
  // nobody refused, so it is reported and not escalated.
  if (census.deferredInversionRepos.length > 0) {
    lines.push(
      `[idle-census]${hostField} decision_point=${census.decisionPoint} ` +
        `NOTE inversion_not_escalated ` +
        `repos=${census.deferredInversionRepos.join(",")} — the claim scan ` +
        `did not complete an eligibility pass this cycle, so nothing ` +
        `refused this work`,
    );
  }
  // Issue #898: the whole repository was held on this host, so the scan
  // skipped it before any collector ran. Named, because the deferral note's
  // "nothing refused this work" is true here and still sends the reader to
  // the wrong place — the work returns when the hold clears, not when a cycle
  // is longer. Issue #1091: only a maintenance-lane lease reaches this now; a
  // slot's hold occupies one work stream and is reported as
  // `stream_occupied` on the repo's own line.
  if (census.heldInversionRepos.length > 0) {
    lines.push(
      `[idle-census]${hostField} decision_point=${census.decisionPoint} ` +
        `NOTE inversion_repo_held ` +
        `repos=${census.heldInversionRepos.join(",")} — the whole repository ` +
        `was held on this host, so the claim scan skipped it before any ` +
        `eligibility check ran; this work was never evaluated, and returns ` +
        `when the hold clears`,
    );
  }
  // Issue #2085: this host has backed the repository off for fast failures,
  // so the scan never looked at it. Named on its own line, because the hold
  // note's "held on this host" reads as a maintenance lease an operator will
  // wait out, while this clears only when the window lapses or the
  // repository's own diagnostic issue is closed.
  if (census.backedOffInversionRepos.length > 0) {
    lines.push(
      `[idle-census]${hostField} decision_point=${census.decisionPoint} ` +
        `NOTE inversion_repo_backed_off ` +
        `repos=${census.backedOffInversionRepos.join(",")} — this host has ` +
        `backed these repositories off for fast failures (Issue #1950), so ` +
        `the claim scan skipped them before any eligibility check ran; the ` +
        `fix is the repository's own fast-failure diagnostic, not this ` +
        `backlog`,
    );
  }
  // Issue #4751: the host has the disk floor but not the cargo build headroom
  // for these repositories, so the claim scan skipped them before any
  // eligibility check ran. Named on its own line, because it clears by itself
  // when disk space is freed — unlike a back-off, nothing needs fixing in the
  // repository.
  if (census.cargoDeferredInversionRepos.length > 0) {
    lines.push(
      `[idle-census]${hostField} decision_point=${census.decisionPoint} ` +
        `NOTE inversion_repo_cargo_deferred ` +
        `repos=${census.cargoDeferredInversionRepos.join(",")} — this host ` +
        `has the disk floor but not the cargo build headroom (Issue #4540), ` +
        `so the claim scan skipped these repositories before any eligibility ` +
        `check ran; the work returns when disk space is freed`,
    );
  }
  // Issue #479: a host-level gate refused this work. Said plainly, and with
  // the gate named, because the alternative wording ("nothing refused this
  // work") sent operators to look at cycle duration while GRQ-23 sat below
  // its disk floor for three days. Reported once for the host, not escalated
  // per repo: one gate is one fault, and the host's fleet-board report
  // (Issue #477) already carries it.
  if (census.gatedInversionRepos.length > 0) {
    const gates = [
      ...new Set(
        census.perRepo
          .filter((r) => census.gatedInversionRepos.includes(r.repo))
          .map((r) => r.skipReason),
      ),
    ].join(",");
    lines.push(
      `[idle-census]${hostField} decision_point=${census.decisionPoint} ` +
        `NOTE inversion_claim_gated ` +
        `repos=${census.gatedInversionRepos.join(",")} gate=${gates} — the ` +
        `claim scan was stopped for the whole host by this gate, so this ` +
        `work was refused rather than deferred; clear the gate, not the ` +
        `backlog`,
    );
  }
  // Issue #460: the scan claimed from this repo this cycle, so its leftover
  // work was served rather than refused. Reported, never escalated.
  if (census.servedInversionRepos.length > 0) {
    lines.push(
      `[idle-census]${hostField} decision_point=${census.decisionPoint} ` +
        `NOTE inversion_not_escalated_served ` +
        `repos=${census.servedInversionRepos.join(",")} — the claim scan ` +
        `claimed work from these repos this cycle, so nothing refused the ` +
        `remainder`,
    );
  }
  return lines;
}
