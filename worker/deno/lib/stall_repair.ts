import { DeliveredFixRefreshHeld } from "./delivered_fix_refresh.ts";
import { BABYSITTER_HANDOFF_MARKER } from "./babysitter_retry_state.ts";
/**
 * Stall repair for blocking PRs (Issue #2802, part of #2788).
 *
 * The blocking-PR stall watchdog (`blocking_pr_stall_detector.ts`) used to
 * answer red CI or an unanswered authorised comment by filing a
 * `PR #N cannot land: …` issue and labelling the PR `escalated`. That handed
 * mechanical work back to a queue as more work. This pass repairs instead, on
 * a two-trip ladder:
 *
 * - **First trip** — record a hidden trip marker on the PR, sync the branch
 *   with its target, and rerun the owning lane once (CI fix for red CI, PR
 *   feedback for an unanswered comment). The marker is posted first: it is the
 *   claim, so a crash or a second host cannot rerun the lane twice.
 * - **Second trip** — the PR is still stalled once the marker is older than
 *   the stall threshold, so it is abandoned and its originating issue redone
 *   through `abandonAndRestart`, which keeps the issue's own pickup label or
 *   applies `idle-task` (never `work-on`). A PR carrying the auto-fix cap
 *   marker goes straight here: its lane has already given up.
 *
 * A marker counts only for the stall it was taken on
 * ({@link markerBelongsToStall}). One left by an earlier stall the PR has
 * since recovered from is ignored, and the new stall gets its own first trip.
 *
 * Only a worker-authored PR is touched; a human-authored one is logged and
 * left alone. A PR carrying a `needs-human` the fleet's own escalation
 * applied has the label removed and is repaired like any other (Issue
 * #4304) — nothing is parked for a person — except one held for a credential
 * rotation (a secret already in the base branch's history), the single
 * hand-off kept. A label a person applied, with no fleet escalation behind
 * it, is theirs and still left alone. A PR the merge-conflict
 * ladder owns is left to the ladder. Every repair runs under the maintenance-lane lease on
 * the PR's repository and is skipped when the lease is held elsewhere.
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import type { Logger, Result } from "../types.ts";
import {
  AUTO_FIX_CAP_MARKER_PREFIX,
  type BlockingPrStall,
  type BlockingPrStallReason,
  buildBlockingPrStallReason,
  HISTORY_REWRITE_ESCALATION_MARKER_PREFIX,
  resolveBlockingPrStallThresholdSeconds,
  scanBlockingPrStalls,
  type ScanBlockingPrStallsOptions,
  STALL_REPAIR_MARKER_PREFIX,
} from "./blocking_pr_stall_detector.ts";
import {
  abandonAndRestart,
  type AbandonRestartDeps,
  type AbandonRestartOutcome,
  type AbandonRestartRequest,
} from "./conflict_abandon_restart.ts";
import { neutraliseAgentMarkers } from "./agent_marker_neutralisation.ts";
import {
  CI_HUMAN_GATE_MARKER_NAME,
  parseCiFixAttemptMarkers,
} from "./ci_fix_attempt_markers.ts";
import { buildDedupMarker } from "./needs_human_escalation.ts";
import { sweepEscalatedLeftovers } from "./escalated_cleanup.ts";
import { isFleetAuthor } from "./fleet_authors.ts";
import { fetchIssueCommentPages } from "./issue_comment_pages.ts";
import {
  acquireMaintenanceRepoLease,
  type RepoLease,
} from "./maintenance_lane.ts";

export { STALL_REPAIR_MARKER_PREFIX };

/**
 * Every fleet escalation's dedup marker opens with this (Issue #4304) —
 * derived from the builder so the two cannot drift.
 */
const NEEDS_HUMAN_ESCALATION_MARKER_PREFIX = buildDedupMarker("x").slice(
  0,
  -"x -->".length,
);

/** The lane that owns a stall signal and is rerun on the first trip. */
export type StallLane = "ci-fix" | "pr-feedback";

/** The PR a repair acts on. */
export interface StallRepairTarget {
  repo: string;
  prNumber: number;
  headRefName: string;
  baseRefName: string;
}

/** What the pass did with one stalled PR. */
export type StallRepairAction =
  | "skipped-human-authored"
  | "skipped-needs-human"
  | "skipped-merge-conflict-lane"
  | "skipped-lease-held"
  | "first-trip"
  | "awaiting-second-check"
  | "abandoned"
  | "abandon-declined"
  | "failed";

/** Seams for {@link repairStalledPr}. */
export interface StallRepairDeps {
  /** Runs `gh`, returning stdout; throws on failure. */
  ghCommandFn: (args: string[]) => Promise<string>;
  /**
   * The worker's own logins (the push-capable fleet set). Only a PR one of
   * these authored is repaired, and only their marker comments count. Empty
   * means no identity is known, so nothing is touched.
   */
  workerAuthors: readonly string[];
  /** Syncs the PR branch with its target — `git_pull.ts` in production. */
  syncBranch: (target: StallRepairTarget) => Promise<Result<string>>;
  /** Reruns the owning lane on this PR once. */
  dispatchLane: (
    target: StallRepairTarget,
    lane: StallLane,
  ) => Promise<Result<void>>;
  /** Stall threshold for the repo, in seconds. */
  thresholdSeconds: (repo: string) => number;
  /**
   * The hand-off label (`config.needsHumanLabel`). Since Issue #4304 it no
   * longer vetoes repair: it is removed and the PR repaired, unless the PR
   * is held for a credential rotation.
   */
  needsHumanLabel: string;
  /** Current time, epoch seconds. */
  nowSeconds: () => number;
  logger: Logger;
  /** Lease override (tests); defaults to the maintenance-lane lease. */
  acquireLease?: (repo: string, prNumber: number) => RepoLease | null;
  /** Abandon override (tests); defaults to {@link abandonAndRestart}. */
  abandon?: (
    request: AbandonRestartRequest,
    deps: AbandonRestartDeps,
  ) => Promise<AbandonRestartOutcome>;
  /** Extra seams passed through to the abandon (tests). */
  abandonDeps?: Partial<AbandonRestartDeps>;
}

/**
 * How many stall thresholds a red-CI trip marker stays current for. The first
 * trip's sync reruns CI, so the failure the second check sees is newer than
 * the marker by design; the marker's age, not the failure's, decides. Three
 * thresholds covers the rerun and one full threshold of waiting, while a
 * marker days or weeks old belongs to an earlier stall.
 */
export const RED_CI_TRIP_WINDOW_THRESHOLDS = 3;

/**
 * Whether a trip marker posted at `tripAt` was taken on this stall rather than
 * on an earlier one the PR has since recovered from (PR #2866 review).
 *
 * - `unanswered-comment` — only when the marker is no older than the comment
 *   that tripped: a newer authorised comment is a new request.
 * - `red-ci` — only while the marker is within
 *   {@link RED_CI_TRIP_WINDOW_THRESHOLDS} thresholds.
 *
 * Any one current signal is enough: that signal outlived its repair.
 */
export function markerBelongsToStall(
  stall: BlockingPrStall,
  tripAt: number,
  nowSeconds: number,
  thresholdSeconds: number,
): boolean {
  return stall.signals.some((signal) => {
    switch (signal.reason) {
      case "unanswered-comment":
        return tripAt >= signal.onsetAt;
      case "red-ci":
        return nowSeconds - tripAt <
          RED_CI_TRIP_WINDOW_THRESHOLDS * thresholdSeconds;
      case "unmerged-green":
        return false;
    }
  });
}

/** The lane that owns one stall reason. */
export function owningLane(reason: BlockingPrStallReason): StallLane | null {
  switch (reason) {
    case "red-ci":
      return "ci-fix";
    case "unanswered-comment":
      return "pr-feedback";
    case "unmerged-green":
      return null;
  }
}

/** The hidden trip marker for a first trip. */
export function buildStallRepairMarker(stall: BlockingPrStall): string {
  const reasons = stall.signals.map((s) => s.reason).join(",");
  return `${STALL_REPAIR_MARKER_PREFIX} pr="${stall.prNumber}" reasons="${reasons}" -->`;
}

/** The first-trip comment: the marker plus a one-line account. */
export function buildStallRepairComment(stall: BlockingPrStall): string {
  const lanes = lanesFor(stall).join(" and ");
  return [
    buildStallRepairMarker(stall),
    "🔧 **Stalled PR — syncing and rerunning its lane once**",
    "",
    // A detail can carry fork-chosen check names; defuse any comment
    // delimiter so it cannot forge a marker this worker later trusts.
    `${
      neutraliseAgentMarkers(stall.signals.map((s) => s.detail).join("; "))
        .text
    }. The worker is syncing ` +
    `this branch with its target and rerunning the ${lanes} lane once. If the ` +
    "PR is still stalled at the next check, it is closed and its originating " +
    "issue is redone.",
  ].join("\n");
}

function lanesFor(stall: BlockingPrStall): StallLane[] {
  const lanes: StallLane[] = [];
  for (const signal of stall.signals) {
    const lane = owningLane(signal.reason);
    if (lane !== null && !lanes.includes(lane)) lanes.push(lane);
  }
  return lanes;
}

/** What the PR thread says about earlier repairs. */
interface RepairHistory {
  /** Epoch seconds of the newest worker-authored trip marker. */
  tripAt?: number;
  /** True when the auto-fix cap has already given up on this PR. */
  capped: boolean;
  /**
   * True when the CI-fix lane escalated a secret already in the base
   * branch's history — the one hand-off kept (Issue #4304).
   */
  credentialRotation: boolean;
  /** A fleet comment announced a declared human gate (owner rule 2026-11-01). */
  humanGate: boolean;
  /**
   * True when a fleet lane's own escalation is on the thread — a
   * `needs-human-escalation` marker or a CI-fix attempt marker — so the
   * label is the fleet's legacy hand-off rather than a person's call.
   */
  fleetEscalated: boolean;
}

function readRepairHistory(
  comments: readonly unknown[],
  workerAuthors: readonly string[],
): RepairHistory {
  const history: RepairHistory = {
    capped: false,
    credentialRotation: false,
    humanGate: false,
    fleetEscalated: false,
  };
  for (const raw of comments) {
    if (typeof raw !== "object" || raw === null) continue;
    const comment = raw as Record<string, unknown>;
    const user = comment.user as Record<string, unknown> | null | undefined;
    const login = typeof user?.login === "string" ? user.login : "";
    // A marker anyone can post must not trip the ladder (Issue #1247).
    if (!login || !isFleetAuthor(login, [...workerAuthors])) continue;
    const body = typeof comment.body === "string" ? comment.body : "";
    if (body.includes(AUTO_FIX_CAP_MARKER_PREFIX)) history.capped = true;
    if (body.includes(HISTORY_REWRITE_ESCALATION_MARKER_PREFIX)) {
      history.credentialRotation = true;
    }
    if (body.includes(`<!-- ${CI_HUMAN_GATE_MARKER_NAME} `)) {
      history.humanGate = true;
    }
    if (
      (body.includes(NEEDS_HUMAN_ESCALATION_MARKER_PREFIX) &&
        !body.includes(BABYSITTER_HANDOFF_MARKER)) ||
      parseCiFixAttemptMarkers(body).length > 0
    ) {
      history.fleetEscalated = true;
    }
    if (!body.includes(STALL_REPAIR_MARKER_PREFIX)) continue;
    const created = typeof comment.created_at === "string"
      ? Date.parse(comment.created_at)
      : NaN;
    if (!Number.isFinite(created)) continue;
    const at = Math.floor(created / 1000);
    if (history.tripAt === undefined || at > history.tripAt) {
      history.tripAt = at;
    }
  }
  return history;
}

/**
 * Repair one stalled PR: first trip, wait, or second trip.
 *
 * Never throws; a failure is logged loudly and returned as `failed`.
 */
export async function repairStalledPr(
  stall: BlockingPrStall,
  deps: StallRepairDeps,
): Promise<StallRepairAction> {
  const { repo, prNumber } = stall;
  const { logger } = deps;
  const where = { repo, pr: prNumber };

  const author = stall.author ?? "";
  if (!author || !isFleetAuthor(author, [...deps.workerAuthors])) {
    logger.info(
      "Stall repair: human-authored PR — logged and left alone",
      { ...where, author: author || "(unknown)" },
    );
    return "skipped-human-authored";
  }
  if (stall.mergeConflictLaneOwned === true) {
    logger.info(
      "Stall repair: the merge-conflict ladder owns this PR — left to it",
      where,
    );
    return "skipped-merge-conflict-lane";
  }
  const needsHumanLabel = deps.needsHumanLabel.trim().toLowerCase();
  const labelledNeedsHuman = needsHumanLabel !== "" &&
    (stall.labels ?? []).some(
      (label) =>
        typeof label === "string" &&
        label.trim().toLowerCase() === needsHumanLabel,
    );
  if (!stall.headRefName || !stall.baseRefName) {
    logger.error("Stall repair: PR branches were not observed", where);
    return "failed";
  }
  const target: StallRepairTarget = {
    repo,
    prNumber,
    headRefName: stall.headRefName,
    baseRefName: stall.baseRefName,
  };

  const acquire = deps.acquireLease ??
    ((r: string, n: number) =>
      acquireMaintenanceRepoLease(r, n, { reserve: true }));
  const lease = acquire(repo, prNumber);
  if (lease === null) {
    logger.warn(
      "Stall repair deferred: the repository is leased elsewhere",
      where,
    );
    return "skipped-lease-held";
  }

  let lanesToRun: StallLane[] = [];
  let action: StallRepairAction;
  try {
    let comments: unknown[];
    try {
      comments = await fetchIssueCommentPages(repo, prNumber, deps.ghCommandFn);
    } catch (err) {
      logger.error("Stall repair: could not read the PR thread", {
        ...where,
        error: errorMessage(err),
      });
      return "failed";
    }
    const history = readRepairHistory(comments, deps.workerAuthors);
    if (labelledNeedsHuman) {
      // Issue #4304: nothing is parked for a person. The one exception is a
      // secret already in the base branch's history — a credential must be
      // rotated, which no repair performs. Every other `needs-human`, legacy
      // or hand-applied, is lifted and the PR repaired like any other.
      // Owner rule 2026-11-01: a check that declared a human gate waits on a
      // person, so its needs-human is never lifted either.
      if (history.humanGate) {
        logger.info(
          "Stall repair: PR is held for a declared human gate — left alone",
          where,
        );
        return "skipped-needs-human";
      }
      if (history.credentialRotation) {
        logger.info(
          "Stall repair: PR is held for a credential rotation (secret in " +
            "the base branch's history) — left alone",
          where,
        );
        return "skipped-needs-human";
      }
      if (!history.fleetEscalated) {
        // No fleet escalation behind the label: a person applied it and
        // owns the PR, so it is theirs, not a hand-back to lift.
        logger.info(
          "Stall repair: needs-human was applied by a person — left alone",
          where,
        );
        return "skipped-needs-human";
      }
      try {
        await deps.ghCommandFn([
          "pr",
          "edit",
          String(prNumber),
          "--repo",
          repo,
          "--remove-label",
          deps.needsHumanLabel,
        ]);
        logger.warn(
          "Stall repair: removed needs-human — the PR is repaired, not " +
            "parked (Issue #4304)",
          where,
        );
      } catch (err) {
        logger.error("Stall repair: could not remove needs-human", {
          ...where,
          error: errorMessage(err),
        });
        return "failed";
      }
    }
    const now = deps.nowSeconds();
    const threshold = deps.thresholdSeconds(repo);
    // A marker from an earlier, since-resolved stall is not this stall's
    // first trip: ignore it, and this stall takes a first trip of its own.
    const tripAt = history.tripAt !== undefined &&
        markerBelongsToStall(stall, history.tripAt, now, threshold)
      ? history.tripAt
      : undefined;
    if (history.tripAt !== undefined && tripAt === undefined) {
      logger.info(
        "Stall repair: the newest trip marker belongs to an earlier stall — " +
          "taking a fresh first trip",
        { ...where, markerAgeSeconds: now - history.tripAt },
      );
    }
    const secondTrip = history.capped ||
      (tripAt !== undefined && now - tripAt >= threshold);

    if (secondTrip) {
      action = await abandonStalledPr(stall, target, comments, deps);
    } else if (tripAt !== undefined) {
      logger.info(
        "Stall repair: first trip already taken — waiting for the next check",
        where,
      );
      action = "awaiting-second-check";
    } else {
      try {
        await deps.ghCommandFn([
          "pr",
          "comment",
          String(prNumber),
          "--repo",
          repo,
          "--body",
          buildStallRepairComment(stall),
        ]);
      } catch (err) {
        logger.error("Stall repair: could not record the first trip", {
          ...where,
          error: errorMessage(err),
        });
        return "failed";
      }
      const synced = await deps.syncBranch(target);
      if (!synced.ok) {
        // Loud, not fatal: the lane still gets its rerun, and a PR that
        // cannot be synced stays stalled for the second trip to settle.
        logger.warn(
          synced.error instanceof DeliveredFixRefreshHeld
            ? "Stall repair: branch sync held for the delivered-fix check"
            : "Stall repair: branch sync failed",
          {
            ...where,
            error: synced.error.message,
          },
        );
      }
      lanesToRun = lanesFor(stall);
      action = "first-trip";
    }
  } finally {
    lease.release();
  }

  // The lanes take their own lease on this repository, so they run after
  // this pass has given its lease back.
  for (const lane of lanesToRun) {
    const ran = await deps.dispatchLane(target, lane);
    if (!ran.ok) {
      logger.warn("Stall repair: lane rerun failed", {
        ...where,
        lane,
        error: ran.error.message,
      });
    }
  }
  return action;
}

async function abandonStalledPr(
  stall: BlockingPrStall,
  target: StallRepairTarget,
  comments: readonly unknown[],
  deps: StallRepairDeps,
): Promise<StallRepairAction> {
  const detail = stall.signals
    .map((signal) => buildBlockingPrStallReason(stall, signal))
    .join(" ");
  const abandon = deps.abandon ?? abandonAndRestart;
  const outcome = await abandon(
    {
      repo: target.repo,
      prNumber: target.prNumber,
      branchName: target.headRefName,
      baseBranch: target.baseRefName,
      prComments: comments,
      reason: {
        kind: "stalled",
        detail: `has stalled: ${detail}`,
        tried: "sync-and-lane-rerun",
      },
    },
    {
      gh: deps.ghCommandFn,
      trustedAuthors: deps.workerAuthors,
      logger: deps.logger,
      ...deps.abandonDeps,
    },
  );
  const where = { repo: target.repo, pr: target.prNumber };
  switch (outcome.outcome) {
    case "abandoned":
    case "closed-without-issue":
      deps.logger.warn("Stall repair: stalled PR abandoned", {
        ...where,
        outcome: outcome.outcome,
      });
      return "abandoned";
    case "declined":
      deps.logger.warn("Stall repair: abandon declined — PR left open", {
        ...where,
        reason: outcome.reason.kind,
      });
      return "abandon-declined";
    case "failed":
      deps.logger.error("Stall repair: abandon failed", {
        ...where,
        step: outcome.step,
        error: outcome.message,
      });
      return "failed";
  }
}

/** Options for {@link runStallRepairPass}. */
export interface StallRepairPassOptions extends ScanBlockingPrStallsOptions {
  /** Seams for each repair, minus what the scan options already carry. */
  repair: Omit<
    StallRepairDeps,
    "ghCommandFn" | "logger" | "thresholdSeconds" | "needsHumanLabel"
  >;
  /** The hand-off label that vetoes repair — `config.needsHumanLabel`. */
  needsHumanLabel: string;
}

/**
 * One pass: sweep the retired escalation's leftovers from each repository
 * (Issue #2805), scan blocking PRs for stalls, then repair each one. Green PRs
 * are handled by the scan itself (Issue #2801).
 */
export async function runStallRepairPass(
  opts: StallRepairPassOptions,
): Promise<
  Result<Array<{ stall: BlockingPrStall; action: StallRepairAction }>>
> {
  // First, so the sweep still runs when the stall scan fails.
  for (const repo of opts.repos) {
    const swept = await sweepEscalatedLeftovers(repo, {
      ghCommandFn: opts.ghCommandFn,
      logger: opts.logger,
      fleetAuthors: opts.fleetAuthors,
    });
    if (swept.failures > 0) {
      opts.logger.warn("Escalated cleanup finished with failures", {
        repo,
        failures: swept.failures,
      });
    }
  }
  const scan = await scanBlockingPrStalls(opts);
  if (!scan.ok) return scan;
  const results: Array<{ stall: BlockingPrStall; action: StallRepairAction }> =
    [];
  for (const stall of scan.value) {
    const action = await repairStalledPr(stall, {
      ...opts.repair,
      ghCommandFn: opts.ghCommandFn,
      logger: opts.logger,
      thresholdSeconds: (repo) =>
        resolveBlockingPrStallThresholdSeconds(opts.config, repo),
      needsHumanLabel: opts.needsHumanLabel,
    });
    results.push({ stall, action });
  }
  return { ok: true, value: results };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
