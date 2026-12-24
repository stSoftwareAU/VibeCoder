/**
 * Priority 1.65 auto-merge sweep (Issue #1082).
 *
 * Extracted from `run_core_production_deps.ts` so the two invariants the
 * fleet's throughput depends on are testable rather than asserted in prose:
 *
 * 1. **Every fleet author's PRs are swept** — not just this host's own login.
 *    This is the defect the extraction was made for.
 *    `getBlockingPRForIssue()` defers a `work-on` issue to a PR from *any*
 *    push-capable fleet account, so a sweep that only listed
 *    `prs_${githubUser}` left a sibling account's PR unattended forever.
 *    `GRQ-GTC#305` sat open for five days with no auto-merge attempt logged
 *    against it at all: it was authored by `stservice` while the scanning
 *    host was `VibeCoderST`.
 * 2. **Every monitored repo is swept, every cycle** — the sweep is driven by
 *    the repo list, never by which repo has claimable work. A repo whose only
 *    PR blocks all of its own issues has no claimable work by construction,
 *    so a work-driven sweep would never revisit it and the block would be
 *    permanent. This property was already true of the code this module
 *    replaces; it is now covered by a test, so it cannot quietly stop being
 *    true.
 * 3. **Auto-merge follows the base** (Issue #3433) — every swept PR
 *    passes the base check before any arming or branch update (a
 *    `needs-human` PR is skipped before it, see item 4; the GraphQL read is
 *    skipped only for an unarmed, non-fix PR on a milestone base); a
 *    milestone-fix PR off its milestone branch, or a PR moved onto the default branch, is disarmed,
 *    so a retarget cannot land a milestone's work unreviewed. It is moved back
 *    onto the base it was opened against, or closed and its issue redone —
 *    never held for a human (Issue #4304).
 * 4. **Every PR is armed for auto-merge** (Issue #4291) — PRs do not merge
 *    until they have a review approval and CI is green, and GitHub enforces
 *    both. The sweep never withholds arming, or disarms, for a review or a
 *    finding, nor for any label but `needs-human`; only the routing holds in
 *    item 3 disarm, plus a fleet arming on a base that takes the gated direct
 *    merge, which lands such a PR instead (Issue #5693). A PR labelled
 *    `needs-human` waits on a person (owner rule 2026-11-01), so the sweep
 *    leaves it alone entirely — no base check, arming, branch update or merge,
 *    and it does not disarm it either, even on a gated base. The other
 *    exception to arming is a draft, which GitHub will not arm: it is armed
 *    only once item 5 has marked it ready.
 * 5. **An orphaned fleet draft is readied, then armed** (Issue #4952) — a
 *    draft whose issue has no live claim and whose body does not open with a
 *    draft-continuation marker is marked ready by the
 *    `readyOrphanedDraft` hook, and armed in the same pass once its
 *    ready-for-review CI has started. Every other draft is skipped (Issue
 *    #1800), so a held or claimed draft is never published by the sweep.
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import { DeliveredFixRefreshHeld } from "./delivered_fix_refresh.ts";
import { RepoLoopQuotaStop } from "./repo_loop_quota_stop.ts";
import { isRetryableError } from "./retry.ts";
import { sanitiseLogField } from "./issue_finder_logger.ts";
import { logPrLiveSkip, type PrLiveStateReading } from "./pr_live_state.ts";
import type { Logger, Result } from "../types.ts";
import {
  AutoMergeResult,
  type EnableAutoMergeResult,
} from "./pr_auto_merge.ts";
import {
  BRANCH_REFRESH_REFUSAL_THRESHOLD,
  type BranchRefreshRefusalEvent,
  type BranchRefreshRefusalState,
  classifyTransientBranchRefreshRefusal,
  clearBranchRefreshRefusal,
  type DeferredRefusalNotice,
  recordBranchRefreshRefusal,
  updateRefusalsThenNotify,
} from "./branch_refresh_refusal_streak.ts";

/** One open PR the sweep may act on. */
export interface SweepablePr {
  /** PR number. */
  number: number;
  /** Head branch — passed on so the milestone gate needs no extra lookup. */
  headRefName?: string;
  /** Base branch — decides native auto-merge versus the gated direct merge. */
  baseRefName?: string;
  /**
   * True when the PR is a draft (Issue #1800): GitHub refuses to arm
   * auto-merge on one, so the sweep skips it unless `readyOrphanedDraft`
   * marks it ready (Issue #4952). Unset means unknown, and an unknown is
   * attempted as before.
   */
  isDraft?: boolean;
  /** Labels from the listing; `needs-human` means a person owns the PR. */
  labels?: Array<{ name?: string }>;
}

/**
 * Draft PRs already announced by this process, keyed `repo#pr` (Issue #1800).
 *
 * A draft the sweep leaves alone stays a draft for as long as its author
 * wants eyes on it — hours, sometimes days — and the sweep runs every cycle.
 * A draft the self-heal readies (Issue #4952) is armed rather than skipped,
 * so it is never announced. One line when a skipped draft is first seen says
 * everything the next hundred would; the outcome is recorded every sweep
 * regardless.
 */
const announcedDrafts = new Set<string>();

/** Reset the announced-draft registry. Tests only. */
export function resetAnnouncedDraftsForTest(): void {
  announcedDrafts.clear();
}

/** Dependencies for {@link sweepAutoMerge}. */
export interface SweepAutoMergeOptions {
  /** Monitored repositories in `owner/repo` format. */
  repos: readonly string[];
  /** Repo allowlist gate. */
  isRepoAllowed: (repo: string) => boolean;
  /**
   * Fleet logins whose open PRs the sweep covers — the same push-capable set
   * the blocking guard defers `work-on` issues to.
   */
  fleetAuthors: readonly string[];
  /** List a repo's open PRs across the supplied authors. */
  listOpenPrs: (
    repo: string,
    authors: readonly string[],
  ) => Promise<readonly SweepablePr[]>;
  /**
   * Re-read the PR's live state at the claim point (Issue #1774).
   *
   * The listing this sweep walks is cached for up to ten minutes, and
   * `attemptMerge` writes to the PR. A PR closed since the listing is skipped;
   * so is one whose state cannot be read, which is never assumed open.
   */
  prLiveState: (
    repo: string,
    pr: SweepablePr,
  ) => Promise<PrLiveStateReading>;
  /**
   * Apply the shared refresh policy to an armed, behind PR. On a strict base
   * without a queue, readiness and shared per-base ownership decide whether
   * the `update-branch` request is issued (Issue #4613); every refusal is
   * recorded and the sweep moves on. Repeated mergeability-unknown or stale
   * test-merge refusals are tracked across passes when tracking is configured.
   */
  updateBranchFn: (
    repo: string,
    prNumber: number,
    baseRefName?: string,
  ) => Promise<Result<void>>;
  /** Durable streak and one-comment escalation for repeated transient refusals. */
  branchRefreshRefusals?: {
    update: (
      change: (state: BranchRefreshRefusalState) => Promise<void>,
    ) => Promise<void>;
    notify: (event: BranchRefreshRefusalEvent) => Promise<void>;
  };
  /**
   * Whether a base branch is behind a GitHub merge queue (Issue #4424). An
   * armed, behind PR on a queued base is not sent to `updateBranchFn`: the
   * queue tests it against its future head, and auto-merge is already armed.
   */
  isMergeQueueBase: (repo: string, baseRefName: string) => Promise<boolean>;
  /**
   * Re-check the PR's base before any arming or branch update (Issue #3433).
   * `hold` records the outcome and skips the PR; `proceed` with `disarmed`
   * means auto-merge was just disarmed, so the PR is treated as unarmed.
   */
  checkBaseIntegrity: (
    repo: string,
    pr: SweepablePr,
    armed: boolean,
  ) => Promise<
    | { action: "hold"; outcome: EnableAutoMergeResult }
    | { action: "proceed"; disarmed: boolean }
  >;
  /**
   * Ready an orphaned fleet draft so it can be armed in this pass (Issue
   * #4952). Resolves `true` only when the PR was marked ready and its
   * ready-for-review CI started; `false` leaves the draft skipped as before.
   * A throw is logged and treated as `false`. Omitted, drafts are skipped
   * exactly as before.
   */
  readyOrphanedDraft?: (repo: string, pr: SweepablePr) => Promise<boolean>;
  /** Attempt the merge for one PR. */
  attemptMerge: (
    repo: string,
    pr: SweepablePr,
  ) => Promise<EnableAutoMergeResult>;
  /** Record the outcome (Issue #470 — a gate may refuse, not refuse silently). */
  recordOutcome: (
    repo: string,
    prNumber: number,
    outcome: EnableAutoMergeResult,
  ) => void;
  /** Drop the repo's cached open-PR list after a merge attempt mutated it. */
  invalidateOpenPrCache: (repo: string) => Promise<void>;
  /** Logger. */
  logger: Pick<Logger, "info" | "warn" | "error">;
}

/** What one sweep did. */
export interface SweepAutoMergeSummary {
  /** Repositories the sweep visited (allowlisted, listing succeeded or not). */
  reposVisited: string[];
  /** PRs a merge was attempted for. */
  prsAttempted: number;
  /**
   * Repositories whose listing succeeded and returned no open fleet PR
   * (Issue #1136). Named, not counted away: "the sweep found nothing" and
   * "the sweep refused everything" must never read the same in the log.
   */
  reposWithNoCandidates: string[];
  /**
   * PRs the live-state re-read stood the sweep down on (Issue #1774) —
   * closed, merged, or unreadable. Counted apart from `prsAttempted` so a
   * sweep that attempted nothing because everything had already landed does
   * not read like a sweep that found nothing at all.
   */
  prsSkippedNotOpen: number;
}

/**
 * Sweep every monitored repository's open fleet PRs for auto-merge.
 *
 * Best-effort at both levels and loud about it: a repo whose PR listing fails
 * is logged and skipped, and a PR whose attempt throws is logged and skipped,
 * so one unreachable repo can never stop the fleet from landing the rest.
 */
export async function sweepAutoMerge(
  options: SweepAutoMergeOptions,
): Promise<Result<SweepAutoMergeSummary>> {
  const {
    repos,
    isRepoAllowed,
    fleetAuthors,
    listOpenPrs,
    prLiveState,
    updateBranchFn,
    isMergeQueueBase,
    checkBaseIntegrity,
    attemptMerge,
    readyOrphanedDraft,
    recordOutcome,
    invalidateOpenPrCache,
    branchRefreshRefusals,
    logger,
  } = options;

  // Refusal tracking is best effort: a lock or filesystem failure is logged and
  // the pass carries on, so it can never abort the sweep or relabel an update
  // that succeeded. Comments are posted after the lock is released.
  const updateRefusals = async (
    change: (
      state: BranchRefreshRefusalState,
      defer: (notice: DeferredRefusalNotice) => void,
    ) => Promise<void>,
  ) => {
    if (!branchRefreshRefusals) return;
    try {
      await updateRefusalsThenNotify(
        (inner) => branchRefreshRefusals.update(inner),
        (event) => branchRefreshRefusals.notify(event),
        change,
      );
    } catch (err) {
      logger.warn(
        "Auto-merge sweep could not update the branch-refresh refusal state — continuing without it",
        { error: errorMessage(err) },
      );
    }
  };
  const listedRepos = new Set<string>();
  const listedPrs = new Set<string>();
  const clearInState = (
    refusalState: BranchRefreshRefusalState,
    defer: (notice: DeferredRefusalNotice) => void,
    repo: string,
    prNumber: number,
    { heldForPerson = false }: { heldForPerson?: boolean } = {},
  ) => {
    const previous = clearBranchRefreshRefusal(refusalState, repo, prNumber);
    if (previous?.notified) {
      defer({
        event: {
          repo,
          prNumber,
          entry: previous,
          active: false,
          ...(heldForPerson ? { heldForPerson: true as const } : {}),
        },
        onPosted: () =>
          logger.info(
            heldForPerson
              ? "Auto-merge branch-refresh on hold for a needs-human PR"
              : "Auto-merge branch-refresh refusal recovered",
            { repo, prNumber, reason: previous.reason },
          ),
        onFailed: (err) =>
          logger.warn("Could not update branch-refresh diagnostic comment", {
            repo,
            prNumber,
            error: errorMessage(err),
          }),
      });
    }
  };

  /**
   * End a PR's refusal streak (and mark a notified comment recovered, or on
   * hold when `heldForPerson` is set for a `needs-human` PR, Issue #6122). Every
   * skip, a permanent refusal and a successful refresh end it, as consecutive
   * transient refusals are what the streak counts. Only a pass whose evidence
   * is a mergeability reading sets `mergeabilityOnly`: that reading cannot
   * prove stale test-merge parents caught up, so a stale-parent entry is kept
   * (PR #5059 review).
   */
  const clearRefusal = (
    repo: string,
    prNumber: number,
    { mergeabilityOnly = false, heldForPerson = false }: {
      mergeabilityOnly?: boolean;
      heldForPerson?: boolean;
    } = {},
  ) =>
    updateRefusals((state, defer) => {
      if (
        mergeabilityOnly &&
        state.get(`${repo}#${prNumber}`)?.reason === "test-merge-parents-stale"
      ) return Promise.resolve();
      clearInState(state, defer, repo, prNumber, { heldForPerson });
      return Promise.resolve();
    });

  const summary: SweepAutoMergeSummary = {
    reposVisited: [],
    prsAttempted: 0,
    reposWithNoCandidates: [],
    prsSkippedNotOpen: 0,
  };
  const authors = fleetAuthors.join(", ");
  // Issue #4424: a PR with no base ref is "not queued". A base whose queue
  // lookup throws is also "not queued" — today's behaviour — but never
  // silently: it is logged at WARNING naming the repo, the base and the cause.
  const isBaseQueued = async (
    repo: string,
    pr: SweepablePr,
  ): Promise<boolean> => {
    if (!pr.baseRefName) return false;
    try {
      return await isMergeQueueBase(repo, pr.baseRefName);
    } catch (err) {
      logger.warn(
        `Auto-merge sweep: merge-queue lookup for ${repo} base ${pr.baseRefName} threw — treating the base as not queued (Issue #4424): ${
          sanitiseLogField(errorMessage(err))
        }`,
        { repo, baseRefName: pr.baseRefName },
      );
      return false;
    }
  };
  // Issue #1515: one quota exhaustion is one line, not one per repository.
  const quota = new RepoLoopQuotaStop(
    "Auto-merge sweep",
    repos.length,
    (message) => logger.warn(message),
  );

  try {
    for (const repo of repos) {
      if (quota.latchedBeforeRepo()) break;
      if (!isRepoAllowed(repo)) {
        quota.repoDone();
        continue;
      }
      summary.reposVisited.push(repo);

      let prs: readonly SweepablePr[];
      try {
        prs = await listOpenPrs(repo, fleetAuthors);
      } catch (err) {
        if (quota.isQuotaFailure(err)) break;
        logger.warn("Auto-merge sweep could not list open PRs", {
          repo,
          error: errorMessage(err),
        });
        quota.repoDone();
        continue;
      }
      listedRepos.add(repo);
      for (const listedPr of prs) {
        listedPrs.add(`${repo}#${listedPr.number}`);
      }

      // Issue #1136: say what this repo contributed. Without these lines the
      // whole pass produced one log entry — the priority's name — so an
      // unswept PR was indistinguishable from an empty backlog.
      if (prs.length === 0) {
        summary.reposWithNoCandidates.push(repo);
        logger.info("Auto-merge sweep: no candidates", { repo, authors });
        quota.repoDone();
        continue;
      }
      logger.info(
        `Auto-merge sweep: candidates: ${prs.length}`,
        { repo, authors, prNumbers: prs.map((pr) => pr.number).join(", ") },
      );

      let mutated = false;
      for (const pr of prs) {
        // Owner rule 2026-11-01: a needs-human PR waits on a person. Updating
        // its branch only reruns CI, so the sweep leaves it alone.
        if (
          pr.labels?.some((l) => l.name?.toLowerCase() === "needs-human")
        ) {
          await clearRefusal(repo, pr.number, { heldForPerson: true });
          logger.info(
            "Auto-merge sweep: skipping needs-human PR — it waits on a person",
            { repo, prNumber: pr.number },
          );
          continue;
        }
        // Issue #1800: `gh pr merge --auto` on a draft is refused with
        // "Pull Request is still a draft", and every cycle used to log that
        // refusal as a failure. A draft is the author asking for eyes, not
        // a merge candidate — skip it, and say so once per process.
        //
        // Issue #4952: the one exception is an orphaned fleet draft, which
        // the hook readies. A readied PR falls through to the normal path
        // below, so it is armed in this same pass.
        if (pr.isDraft === true) {
          let readied = false;
          if (readyOrphanedDraft) {
            try {
              readied = await readyOrphanedDraft(repo, pr);
            } catch (err) {
              logger.warn(
                "Auto-merge sweep: orphaned draft self-heal threw — the " +
                  "draft stays skipped (Issue #4952)",
                {
                  repo,
                  prNumber: pr.number,
                  error: errorMessage(err),
                },
              );
            }
          }
          if (!readied) {
            await clearRefusal(repo, pr.number);
            const key = `${repo}#${pr.number}`;
            if (!announcedDrafts.has(key)) {
              announcedDrafts.add(key);
              logger.info(
                "Auto-merge sweep: skipping draft PR — auto-merge is not " +
                  "armed while it is a draft, or until its ready-for-review " +
                  "CI has started (Issue #1800)",
                { repo, prNumber: pr.number },
              );
            }
            continue;
          }
        }

        // Issue #1774: one live `pr view` before the merge attempt. A PR
        // closed or merged since the cached listing gets no further write,
        // and an unreadable state is skipped this cycle rather than assumed
        // open — the next sweep asks again. Deliberately outside the try
        // below: a state read that failed is not "the merge attempt threw",
        // and reporting it as one would name the wrong cause.
        let reading: PrLiveStateReading;
        try {
          reading = await prLiveState(repo, pr);
        } catch (err) {
          reading = { unknown: true, error: errorMessage(err) };
        }
        if (!reading.open) {
          if (reading.open === false) await clearRefusal(repo, pr.number);
          summary.prsSkippedNotOpen++;
          logPrLiveSkip(logger, "Auto-merge sweep", repo, pr.number, reading);
          continue;
        }

        // Issue #3433: auto-merge follows the base. This runs before the
        // armed+behind path below, which skips `attemptMerge` entirely.
        let armedNow = reading.armed === true;
        try {
          const check = await checkBaseIntegrity(repo, pr, armedNow);
          if (check.action === "hold") {
            await clearRefusal(repo, pr.number);
            recordOutcome(repo, pr.number, check.outcome);
            continue;
          }
          if (check.disarmed) {
            await clearRefusal(repo, pr.number);
            armedNow = false;
          }
        } catch (err) {
          logger.warn("Auto-merge sweep base check threw — not arming", {
            repo,
            prNumber: pr.number,
            error: errorMessage(err),
          });
          continue;
        }

        // Issue #2462: an armed PR whose head falls behind its base stays
        // open forever under the strict up-to-date policy — GitHub never
        // updates the branch itself, and re-arming does not either. Ask
        // once per pass, then leave the merge attempt to the next pass (no
        // retry loop here — `handleMergeAttempt`'s ladder owns the rest).
        // This deliberately overlaps the git-based `decidePrUpdateAction`
        // in pr_branch_update.ts: that pass owns unarmed branch upkeep for
        // its own candidates, while this one only unblocks an already-armed
        // merge. A conflicting PR is never updated — GitHub would refuse it.
        //
        // Issue #2702: nor is one a reviewer has blocked. It cannot merge
        // until the review is answered, so the update unblocks nothing — and
        // on GRQ#5032 it moved the head underneath the owner's review. The
        // merge attempt is skipped too: auto-merge is already armed.
        //
        // Issue #4424: nor is one on a base behind a merge queue. The queue
        // tests the PR against its future head, so an update only moves that
        // head; the queue lands the PR once it is green. The merge attempt is
        // skipped too: auto-merge is already armed.
        if (
          armedNow && reading.changesRequested === true
        ) {
          await clearRefusal(repo, pr.number);
          logger.info(
            "Auto-merge sweep: armed PR has a reviewer who " +
              "requested changes (CHANGES_REQUESTED) — no branch update " +
              "until the review is answered (Issue #2702)",
            { repo, prNumber: pr.number },
          );
          continue;
        }
        if (armedNow && reading.behind === true && reading.reviewRequired) {
          await clearRefusal(repo, pr.number);
          logger.info(
            "Auto-merge sweep: armed PR is behind and awaiting approval " +
              "(REVIEW_REQUIRED) — review the current head before updating it",
            { repo, prNumber: pr.number },
          );
          continue;
        }
        if (
          armedNow && reading.behind === true &&
          reading.mergeable !== "CONFLICTING" &&
          await isBaseQueued(repo, pr)
        ) {
          await clearRefusal(repo, pr.number);
          logger.info(
            "Auto-merge sweep: armed PR is behind its base, which is behind a " +
              "GitHub merge queue — no branch update; the queue tests the PR " +
              "against its future head and lands it (Issue #4424)",
            { repo, prNumber: pr.number },
          );
          continue;
        }
        if (
          armedNow && reading.behind === true &&
          reading.mergeable !== "CONFLICTING"
        ) {
          try {
            const update = await updateBranchFn(
              repo,
              pr.number,
              pr.baseRefName,
            );
            recordOutcome(
              repo,
              pr.number,
              update.ok
                ? {
                  result: AutoMergeResult.BranchUpdateRequested,
                  message: "armed PR behind its base — branch update requested",
                }
                : {
                  result: AutoMergeResult.Failed,
                  message: update.error instanceof DeliveredFixRefreshHeld
                    ? update.error.message
                    : `branch update failed: ${update.error.message}`,
                },
            );
            if (update.ok) {
              await clearRefusal(repo, pr.number);
            } else {
              const reason = classifyTransientBranchRefreshRefusal(
                update.error.message,
              );
              if (
                !reason && (isRetryableError(update.error.message) ||
                  /rate limit/i.test(update.error.message))
              ) {
                // An inconclusive read does not establish recovery.
              } else if (!reason || !branchRefreshRefusals) {
                await clearRefusal(repo, pr.number);
              } else {
                await updateRefusals((refusalState, defer) => {
                  const prior = refusalState.get(`${repo}#${pr.number}`);
                  if (
                    prior?.notified && prior.reason !== reason &&
                    prior.reason !== "test-merge-parents-stale"
                  ) {
                    clearInState(refusalState, defer, repo, pr.number);
                  }
                  const entry = recordBranchRefreshRefusal(
                    refusalState,
                    repo,
                    pr.number,
                    reason,
                  );
                  if (
                    entry.streak >= BRANCH_REFRESH_REFUSAL_THRESHOLD &&
                    !entry.notified
                  ) {
                    defer({
                      event: {
                        repo,
                        prNumber: pr.number,
                        entry,
                        active: true,
                      },
                      onFailed: (err) =>
                        logger.warn(
                          "Could not post branch-refresh diagnostic comment",
                          {
                            repo,
                            prNumber: pr.number,
                            error: errorMessage(err),
                          },
                        ),
                    });
                    logger.error(
                      "Fleet health: repeated transient branch-refresh refusal",
                      {
                        repo,
                        prNumber: pr.number,
                        reason,
                        streak: entry.streak,
                      },
                    );
                  }
                  return Promise.resolve();
                });
              }
            }
          } catch (err) {
            recordOutcome(repo, pr.number, {
              result: AutoMergeResult.Failed,
              message: `branch update failed: ${errorMessage(err)}`,
            });
          }
          continue;
        }

        if (!armedNow || reading.mergeable !== "UNKNOWN") {
          await clearRefusal(repo, pr.number, { mergeabilityOnly: true });
        }

        try {
          const outcome = await attemptMerge(repo, pr);
          recordOutcome(repo, pr.number, outcome);
          summary.prsAttempted++;
          mutated = true;
        } catch (err) {
          logger.warn("Auto-merge attempt threw", {
            repo,
            prNumber: pr.number,
            error: errorMessage(err),
          });
        }
      }

      // Enabling auto-merge can close a PR immediately when the checks
      // already pass, so the cached open-PR list is stale from here on.
      if (mutated) {
        try {
          await invalidateOpenPrCache(repo);
        } catch (err) {
          logger.warn("Auto-merge sweep could not invalidate the PR cache", {
            repo,
            error: errorMessage(err),
          });
        }
      }
      quota.repoDone();
    }
    await updateRefusals((refusalState, defer) => {
      for (const [key] of [...refusalState]) {
        const separator = key.lastIndexOf("#");
        const repo = key.slice(0, separator);
        const prNumber = Number(key.slice(separator + 1));
        if (listedRepos.has(repo) && !listedPrs.has(key)) {
          clearInState(refusalState, defer, repo, prNumber);
        }
      }
      return Promise.resolve();
    });
    return { ok: true, value: summary };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err : new Error(String(err)),
    };
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
