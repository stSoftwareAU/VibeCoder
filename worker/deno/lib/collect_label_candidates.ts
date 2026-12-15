/**
 * Collect configured-label issue candidates from a single repository.
 *
 * Iterates the worker's configured issue labels in priority order,
 * fetches matching issues, strips untrusted operational labels,
 * applies filterAndSort, and then enforces label-author authorisation,
 * content-integrity verification (Issue #2967 — parity with the work-on
 * and low-priority collectors), recently-closed PR cooldowns,
 * milestone-aware PR blocking, and dependency blocking. Used by
 * `findOldestIssue`.
 *
 * Issue #2532: work-stream occupancy is deliberately *not* one of those
 * gates. This tier shares a busy stream (Issue #2530); occupancy still
 * serialises the lower tiers.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import type { WorkerConfig } from "../types.ts";
import { trustedAuthorsFor } from "./trust_snapshot.ts";
import { runGhCommand } from "./github.ts";
import type { FilterableIssue } from "./issue_filter.ts";
import {
  cleanStaleLabels,
  filterAndSort,
  isBacktestingRouted,
  isIssueFleetAssigned,
} from "./issue_filter.ts";
import {
  describeBlockingPr,
  fetchIssuesByLabel,
  getBlockingPRForIssue,
  hasIgnoreOpenPRsLabel,
  isBlockedByRecentlyClosedPR,
  resolveFleetPrSlots,
  SCAN_LABELLED_ISSUE_LIMIT,
  wasLabelAddedByAllowedAuthor,
  wasLabelReappliedAfterClosedPR,
} from "./issue_query.ts";
import type { ClosedPR, OpenPR } from "./issue_query.ts";
import type { IssueCandidate } from "./issue_priority.ts";
import { classifyConflictRedo } from "./conflict_redo_candidate.ts";
import { extractMilestonePriority } from "./milestone_priority.ts";
import type { DependencyBlocker, IssueFetcher } from "./issue_dependencies.ts";
import {
  filterTrustedLabels,
  verifyOperationalLabels,
} from "./label_security.ts";
import { customLabelPromptLabels } from "./custom_label_prompts_config.ts";
import {
  resolveFleetAuthors,
  resolveFleetMaintenanceAuthorSet,
} from "./fleet_authors.ts";
import {
  buildOpenIssueStateMap,
  createOpenMilestoneLookup,
  type FindIssuesOptions,
  isDependencyBlocked,
} from "./issue_finder_common.ts";
import { isIssueTimeDeferred } from "./time_deferral.ts";
import { verifyWorkOnContentIntegrity } from "./work_on_content_integrity.ts";
import { buildBatchedGh } from "./timeline_batch.ts";
import type { BlockedCandidateInfo } from "./issue_finder_logger.ts";

/**
 * Collect configured-label candidates from a single repository.
 */
export async function collectLabelCandidates(
  repo: string,
  config: WorkerConfig,
  options: FindIssuesOptions,
  repoPRs: OpenPR[],
  repoAllIssues: FilterableIssue[],
  fetcher: IssueFetcher,
  repoClosedPRs: ClosedPR[] = [],
): Promise<{
  candidates: IssueCandidate[];
  blocked: Array<{ repo: string; milestone: string }>;
  /**
   * Per-blocked-issue diagnostics with skip reason (Issue #1718).
   * Parallel structure to `blocked` — `blocked` retains its original
   * `{ repo, milestone }` shape so existing work-on suppression logic in
   * `selectHighestPriority` is unchanged. `blockedDetails` carries the
   * issue number and skip reason for the selection-reasoning log line.
   * Includes every configured-label issue that survived `filterAndSort`
   * but was rejected by a per-issue eligibility check.
   */
  blockedDetails: BlockedCandidateInfo[];
  /**
   * Number of configured-label issues that reached the per-issue
   * eligibility checks (Issue #1718). Equals `candidates.length +
   * blockedDetails.length` and feeds the `configured-label-considered`
   * field of the selection-reasoning line.
   */
  considered: number;
}> {
  const ghFn = options.ghCommandFn ?? runGhCommand;
  // Issue #2734: every trust decision here is about this one repository, so
  // it reads this repository's own writers — never the fleet-wide
  // intersection, which two organisations with disjoint writers fold to
  // nothing.
  const repoAllowedAuthors = trustedAuthorsFor(config, repo);
  const diag = options.diagnostics;
  const candidates: IssueCandidate[] = [];
  const blocked: Array<{ repo: string; milestone: string }> = [];
  const blockedDetails: BlockedCandidateInfo[] = [];
  let considered = 0;

  // Issue #2031: needs-clarification retired — needs-human is the only handoff label.
  const filterLabels = {
    refineIssueLabel: config.refineIssueLabel,
    planningLabel: config.planningLabel,
    questionLabel: config.questionLabel,
    needsRevisionLabel: config.needsRevisionLabel,
    needsHumanLabel: config.needsHumanLabel,
  };

  // Issue #1808: derive the open-state map once per repo so per-child
  // `getIssueState` calls inside `isDependencyBlocked` resolve from
  // the local map on the warm path.
  const openStateMap = buildOpenIssueStateMap(repoAllIssues);

  // Issue #2873: one clock reading per scan, not per issue — consistent with
  // the other once-per-repo state built above.
  const nowMs = Date.now();

  // Issue #2173: the lazy open-milestone lookup for the cross-milestone
  // dependency hold. Built once per repo and shared by every candidate; the
  // listing is only fetched if a closed dependency actually carries a
  // different milestone.
  const isMilestoneOpen = createOpenMilestoneLookup(repo, options.cache, ghFn);

  for (let labelIdx = 0; labelIdx < config.issueLabels.length; labelIdx++) {
    const label = config.issueLabels[labelIdx]!;

    let issues: FilterableIssue[] = await fetchIssuesByLabel(
      repo,
      label,
      options.cache,
      SCAN_LABELLED_ISSUE_LIMIT,
      ghFn,
    );

    issues = await cleanStaleLabels(
      issues,
      repo,
      config.failedLabel,
      config.failedOnceLabel,
      ghFn,
      options.timelineCache,
    );

    // Issue #1674: Pre-fetch label-event timelines for all candidate
    // issues in a single GraphQL call so the per-issue
    // verifyOperationalLabels checks below resolve from cached data
    // instead of making one REST call each. Falls back to the
    // existing per-issue REST path if the batch call fails.
    //
    // Issue #1783: When an iteration-scoped registry is supplied,
    // route the batch through it so overlapping issue numbers across
    // the four candidate collectors are fetched at most once per
    // iteration.
    const issueNumbers = issues.map((i) => i.number);
    const batchedGh = options.timelineBatchRegistry
      ? await options.timelineBatchRegistry.getBatchedGh(
        repo,
        issueNumbers,
        ghFn,
      )
      : await buildBatchedGh(repo, issueNumbers, ghFn);

    // Issue #1344: Verify operational labels were added by trusted users.
    // Strip untrusted operational labels before filterAndSort so that
    // malicious label additions (e.g. planning, question) are ignored.
    // Issue #3225: exclude fleet worker logins (own host + siblings) from the
    // operational-label trust set — required in allowedAuthors for PR-dedup,
    // but never trusted to apply operational labels themselves.
    // Issue #3426: the exclusion set is deliberately `github_user ∪
    // fleet_pr_authors`, NOT `allowed_authors` — the latter also lists the human
    // authors who legitimately apply these labels, so passing it here would
    // strip humans' labels too. Sibling workers must be configured in
    // fleet_pr_authors (the canonical sibling-login list) to be excluded.
    const fleetWorkerLogins = resolveFleetAuthors(
      options.githubUser,
      [],
      config.fleetPrAuthors,
    );

    // Issue #4133: only the fleet's own open PRs defer an issue — a
    // human's open PR is theirs to manage and never blocks issue pickup.
    const pushCapableAuthors = resolveFleetMaintenanceAuthorSet({
      githubUser: options.githubUser,
      fleetPrAuthors: config.fleetPrAuthors,
    });
    for (const issue of issues) {
      const verification = await verifyOperationalLabels(
        repo,
        issue.number,
        issue.labels,
        repoAllowedAuthors,
        batchedGh,
        options.githubUser,
        fleetWorkerLogins,
        // Issue #847: a `custom_label_prompts` label dispatches a privileged
        // phase, so an untrusted actor's add is stripped here rather than
        // falling through as a plain descriptive label.
        customLabelPromptLabels(config),
      );
      if (verification.untrustedLabels.length > 0) {
        diag?.logIssueSkipped(
          repo,
          issue.number,
          "untrusted-operational-label",
          verification.untrustedLabels.map((u) => `${u.label}(${u.addedBy})`)
            .join(", "),
        );
        issue.labels = filterTrustedLabels(issue.labels, verification);
      }
    }

    // Filter and sort. Per-issue label-author authorisation and
    // content-integrity (TOCTOU) re-checks run inside the loop below
    // (Issue #2967) so the highest-priority tier has the same trust
    // posture as the work-on and low-priority collectors.
    const filtered = filterAndSort(issues, filterLabels);

    // Log issues removed by filterAndSort
    if (diag) {
      const filteredNumbers = new Set(filtered.map((i) => i.number));
      for (const issue of issues) {
        if (!filteredNumbers.has(issue.number)) {
          diag.logIssueConsidered(repo, issue.number, issue.title);
          // Issue #1470: surface the needs-human skip specifically so
          // audits show the issue was bypassed because a human is required.
          if (issue.labels.includes(config.needsHumanLabel)) {
            diag.logIssueSkipped(
              repo,
              issue.number,
              "needs-human",
              config.needsHumanLabel,
            );
          } else if (isBacktestingRouted(issue.labels)) {
            // Issue #5946: routed to the backtesting fleet, never discovered
            // here even with a discovery label such as `top-priority`.
            diag.logIssueSkipped(
              repo,
              issue.number,
              "backtesting-routed",
              "carries backtesting with a discovery label such as top-priority; routed to the backtesting fleet",
            );
          } else {
            diag.logIssueSkipped(
              repo,
              issue.number,
              "filtered-out",
              "filterAndSort",
            );
          }
        }
      }
    }

    for (const issue of filtered) {
      const milestoneTitle = issue.milestone;
      diag?.logIssueConsidered(repo, issue.number, issue.title);
      considered++;

      // Issue #2967: verify the priority label was added by an allowed
      // author. The configured-label tier (`top-priority`) is selected
      // first, so an untrusted triager applying the label must not steer
      // the worker — bring it to parity with the work-on and low-priority
      // collectors (Issue #1344).
      // Issue #3416: exclude fleet worker logins (own host + siblings) — they
      // sit in allowedAuthors for PR-dedup but must not be trusted to
      // self-apply a reserved discovery label such as `top-priority`.
      let labelAdded: boolean;
      try {
        labelAdded = await wasLabelAddedByAllowedAuthor(
          repo,
          issue.number,
          label,
          repoAllowedAuthors,
          batchedGh,
          options.timelineCache,
          fleetWorkerLogins,
        );
      } catch (err) {
        console.warn(
          `timeline trust read failed for ${repo}#${issue.number}: ${
            (err as Error).message
          }`,
        );
        labelAdded = false;
      }
      if (!labelAdded) {
        diag?.logIssueSkipped(repo, issue.number, "label-author-not-allowed");
        blockedDetails.push({
          repo,
          issueNumber: issue.number,
          milestone: milestoneTitle,
          reason: "label-author-not-allowed",
        });
        continue;
      }

      // Issue #2967 / #1341: TOCTOU protection — verify content has not
      // been modified after the priority label was approved by a trusted
      // author. Reuses the same TOCTOU machinery as the sibling
      // collectors, parameterised by the priority label name.
      const contentCheckResult = await verifyWorkOnContentIntegrity(
        repo,
        issue,
        config,
        ghFn,
        diag,
        options.contentApprovalDeps,
        options.timelineCache,
        label,
      );
      if (contentCheckResult === "blocked") {
        blockedDetails.push({
          repo,
          issueNumber: issue.number,
          milestone: milestoneTitle,
          reason: "content-modified-after-approval",
        });
        continue;
      }

      // Issue #2532: no work-*stream* occupancy check here. This tier is work
      // a human has asked for now, and Issue #2530 already lets its claim
      // join a busy stream in its own fresh conversation, so refusing the
      // candidate one gate earlier only inverted the ladder — the blank
      // stream has no claim-time lock, so a fleet-assigned `low-priority`
      // issue in flight held every `top-priority` issue of the repo behind
      // it. Occupancy still serialises `low-priority`, `idle-task`, the
      // self-diagnostic tier and the custom PR-producing labels.
      //
      // The issue-level hold survives (Issue #1091): a sibling slot on this
      // host has its claim overlaid onto `repoAllIssues` by
      // `applyInFlightClaims` before the GitHub assignment lands, so the
      // issue it holds must not be re-offered to this scan.
      if (
        isIssueFleetAssigned(
          repoAllIssues,
          issue.number,
          options.githubUser,
          pushCapableAuthors,
        )
      ) {
        diag?.logIssueSkipped(
          repo,
          issue.number,
          "slot-in-flight",
          milestoneTitle,
        );
        // Deliberately NOT pushed to `blocked`: that array parks the whole
        // work stream in `selectHighestPriority`, and the stream is precisely
        // what this tier now shares (Issue #2532). Only this one issue is
        // held, so only this one issue is recorded.
        blockedDetails.push({
          repo,
          issueNumber: issue.number,
          milestone: milestoneTitle,
          reason: "slot-in-flight",
        });
        continue;
      }

      // Issue #1427: Check recently-closed PR blocking — prevent duplicate PRs
      if (repoClosedPRs.length > 0) {
        const closedPR = isBlockedByRecentlyClosedPR(
          repoClosedPRs,
          issue.number,
        );
        // VibeCoder#42: a trusted re-label dated after the PR closed/merged
        // reopens the issue for the fleet — the gate's documented escape hatch.
        const reopened = closedPR !== null &&
          await wasLabelReappliedAfterClosedPR(
            repo,
            issue.number,
            label,
            repoAllowedAuthors,
            closedPR,
            batchedGh,
            options.timelineCache,
            fleetWorkerLogins,
          );
        if (closedPR && !reopened) {
          diag?.logIssueSkipped(
            repo,
            issue.number,
            "closed-pr-cooldown",
            `PR #${closedPR.number} closed at ${closedPR.closedAt}`,
          );
          // Issue #1718: surface the blocked issue in the
          // selection-reasoning line. We deliberately do NOT push to
          // `blocked` here — that array drives work-on suppression in
          // `selectHighestPriority`, and closed-pr-cooldown has never
          // suppressed work-on. Diagnostic-only.
          blockedDetails.push({
            repo,
            issueNumber: issue.number,
            milestone: milestoneTitle,
            reason: "closed-pr-cooldown",
          });
          continue;
        }
      }

      // Check PR blocking (per-issue, milestone-aware)
      if (repoPRs.length > 0) {
        const blockingPR = getBlockingPRForIssue(
          repoPRs,
          milestoneTitle,
          pushCapableAuthors,
          options.completionAdmissionGate &&
            config.repoConfig?.[repo]?.completionAdmission
            ? Number.MAX_SAFE_INTEGER
            : resolveFleetPrSlots(config, repo),
          issue.number,
        );
        if (blockingPR) {
          const hasIgnore = await hasIgnoreOpenPRsLabel(
            repo,
            issue.number,
            config.workOnLabel === "work-on"
              ? "ignore-open-prs"
              : "ignore-open-prs",
            repoAllowedAuthors,
            batchedGh,
            options.timelineCache,
            options.cache,
            // Issue #2662: the listing already holds the labels.
            issue.labels,
          );
          if (!hasIgnore) {
            diag?.logIssueSkipped(
              repo,
              issue.number,
              "pr-blocked",
              describeBlockingPr(blockingPR),
            );
            blocked.push({ repo, milestone: milestoneTitle });
            blockedDetails.push({
              repo,
              issueNumber: issue.number,
              milestone: milestoneTitle,
              reason: "pr-blocked",
              // Issue #2534: the concrete gate, so a comment can name it.
              blockingPr: blockingPR.number,
              // Issue #2663: a default-branch slot hold names the count.
              ...(blockingPR.fleetPrCap
                ? { fleetPrCap: blockingPR.fleetPrCap }
                : {}),
            });
            continue;
          }
        }
      }

      // Issue #2873: skip while the issue's own `Deferred until` clock has
      // not yet passed — getIssueBody is memoised, so this read is free.
      // Mirrors `isDependencyBlocked`'s own fail-safe: an unreadable body
      // fails toward NOT deferring rather than stalling the issue forever.
      if (
        await isIssueTimeDeferred(
          fetcher,
          repo,
          issue.number,
          nowMs,
          console.error,
        )
      ) {
        diag?.logIssueSkipped(repo, issue.number, "time-deferred");
        blockedDetails.push({
          repo,
          issueNumber: issue.number,
          milestone: milestoneTitle,
          reason: "time-deferred",
        });
        continue;
      }

      // Check dependency blocking. Issue #2494: the blocker list is collected
      // rather than discarded, so the blocked entry names the chain that holds
      // this candidate. The verdict is unchanged — `isDependencyBlocked`
      // returns `blockers.length > 0` when an out-param is supplied.
      const blockers: DependencyBlocker[] = [];
      if (
        await isDependencyBlocked(
          repo,
          issue.number,
          fetcher,
          openStateMap,
          { candidateMilestone: milestoneTitle, isMilestoneOpen },
          blockers,
        )
      ) {
        diag?.logIssueSkipped(repo, issue.number, "dependency-blocked");
        // Issue #2563: deliberately NOT pushed to `blocked`. That array parks
        // every `work-on` candidate in this issue's stream, and a dependency
        // wait belongs to this one issue (Issue #2545) — it says nothing
        // about its stream. It used to be pushed whenever the repo had any
        // open fleet PR, even one that blocks nothing here: on
        // stSoftwareAU/GRQ-AutoTrader a milestone rollup PR plus #846 waiting
        // on its dependency silently parked four claimable `work-on` issues
        // for hours, with no skip reason recorded and the census rightly
        // calling them claimable. Top-priority starves nothing.
        blockedDetails.push({
          repo,
          issueNumber: issue.number,
          milestone: milestoneTitle,
          reason: "dependency-blocked",
          blockers,
        });
        continue;
      }

      diag?.logIssueEligible(repo, issue.number);
      // Issue #3034: a merge-conflict redo is the next pickup in its repo.
      const conflictRedo = await classifyConflictRedo({
        repo,
        issue,
        openPRs: repoPRs,
        closedPRs: repoClosedPRs,
        trustedAuthors: pushCapableAuthors,
        ghFn,
        cache: options.cache,
      });
      candidates.push({
        repo,
        number: issue.number,
        url: issue.url,
        title: issue.title,
        milestone: milestoneTitle,
        createdAt: issue.createdAt,
        labelIndex: labelIdx,
        source: "configured-label",
        milestonePriority: extractMilestonePriority(issue.labels),
        ...(conflictRedo ? { conflictRedo } : {}),
      });
    }
  }

  return { candidates, blocked, blockedDetails, considered };
}
