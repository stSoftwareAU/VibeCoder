/**
 * Collect idle-task issue candidates from a single repository (Issue #2006).
 *
 * Mirrors `collect_low_priority_candidates.ts` but fetches issues by the
 * `idle-task` label (see `IDLE_TASK_LABEL` in `idle_task_issue.ts`).
 * Applies the same `cleanStaleLabels`, `filterAndSort`, operational-label
 * verification, milestone-occupancy, recently-closed-PR cooldown,
 * milestone-aware PR blocking, and dependency-blocking checks as the
 * lower-tier collectors.
 *
 * `idle-task` is simply the lowest of the four work-trigger priorities
 * (`top-priority` > `work-on` > `low-priority` > `idle-task`): it means
 * "work on this issue, but only when nothing higher-priority is
 * available". It carries no other logic. The only thing special about
 * `idle-task` is *who may apply it* — the Vibe Coder may self-apply
 * `idle-task` (the other three are reserved for trusted humans; see
 * `RESERVED_LABELS`). So **every** `idle-task` issue is a claimable
 * candidate here, regardless of its title.
 *
 * Issue #3641: claimability still requires a trusted *origin* — either the
 * `idle-task` label was added by a trusted login (allowed authors ∪ fleet
 * logins) or the issue was filed by one. An untrusted actor applying
 * `idle-task` to their own issue no longer starts a billed issue→PR run.
 *
 * A claimed `idle-task` issue is routed at dispatch time: if its title or
 * body identifies it as a registered scan-wrapper it runs that template's
 * `runTask` (the scan *is* the work); otherwise it flows through the
 * standard issue→PR pipeline like any other work item. That routing lives
 * in `idle_task_claim_handler.ts` / `issue_worker.ts`, not here — this
 * collector only decides claimability.
 *
 * Emitted candidates carry `labelIndex: 299` and `source: "idle-task"`
 * so they sort strictly below low-priority's 199.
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
  isMilestoneOccupied,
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
import type { IssueFetcher } from "./issue_dependencies.ts";
import {
  filterTrustedLabels,
  verifyOperationalLabels,
} from "./label_security.ts";
import { customLabelPromptLabels } from "./custom_label_prompts_config.ts";
import {
  isFleetAuthor,
  resolveFleetAuthors,
  resolveFleetMaintenanceAuthorSet,
} from "./fleet_authors.ts";
import {
  buildOpenIssueStateMap,
  createOpenMilestoneLookup,
  type FindIssuesOptions,
  isDependencyBlocked,
} from "./issue_finder_common.ts";
import { verifyWorkOnContentIntegrity } from "./work_on_content_integrity.ts";
import { buildBatchedGh } from "./timeline_batch.ts";
import { IDLE_TASK_LABEL } from "./idle_task_issue.ts";
import { idleTaskIntegrityConfig } from "./idle_task_trust.ts";
import { isIssueTimeDeferred } from "./time_deferral.ts";

/**
 * `labelIndex` for idle-task candidates. Set above low-priority's 199 so
 * the priority sort places idle-task candidates strictly last within the
 * same priority tier (#1961).
 */
export const IDLE_TASK_LABEL_INDEX = 299;

/**
 * Collect idle-task candidates from a single repository.
 */
export async function collectIdleTaskCandidates(
  repo: string,
  config: WorkerConfig,
  options: FindIssuesOptions,
  repoPRs: OpenPR[],
  repoAllIssues: FilterableIssue[],
  fetcher: IssueFetcher,
  repoClosedPRs: ClosedPR[] = [],
): Promise<IssueCandidate[]> {
  const ghFn = options.ghCommandFn ?? runGhCommand;
  // Issue #2734: every trust decision here is about this one repository, so
  // it reads this repository's own writers — never the fleet-wide
  // intersection, which two organisations with disjoint writers fold to
  // nothing.
  const repoAllowedAuthors = trustedAuthorsFor(config, repo);
  const diag = options.diagnostics;
  const candidates: IssueCandidate[] = [];

  // Issue #2031: needs-clarification retired — needs-human is the only handoff label.
  const filterLabels = {
    refineIssueLabel: config.refineIssueLabel,
    planningLabel: config.planningLabel,
    questionLabel: config.questionLabel,
    needsRevisionLabel: config.needsRevisionLabel,
    needsHumanLabel: config.needsHumanLabel,
  };

  let issues: FilterableIssue[] = await fetchIssuesByLabel(
    repo,
    IDLE_TASK_LABEL,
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

  // Pre-fetch label-event timelines for all candidate issues in a single
  // GraphQL call so subsequent per-issue checks resolve from cached
  // data. Falls back to per-issue REST if the batch call fails.
  const issueNumbers = issues.map((i) => i.number);
  const batchedGh = options.timelineBatchRegistry
    ? await options.timelineBatchRegistry.getBatchedGh(repo, issueNumbers, ghFn)
    : await buildBatchedGh(repo, issueNumbers, ghFn);

  // Derive an open-state map from the cached open-issues list once per
  // repo so the per-child `getIssueState` calls inside
  // `isDependencyBlocked` collapse to local map reads on the warm path.
  const openStateMap = buildOpenIssueStateMap(repoAllIssues);

  // Issue #2873: one clock reading per scan, not per issue.
  const nowMs = Date.now();

  // Issue #2173: the lazy open-milestone lookup for the cross-milestone
  // dependency hold. Built once per repo and shared by every candidate; the
  // listing is only fetched if a closed dependency actually carries a
  // different milestone.
  const isMilestoneOpen = createOpenMilestoneLookup(repo, options.cache, ghFn);

  // Verify operational labels (failed, needs-human, etc.) were
  // added by trusted users — strip any that weren't.
  // Issue #3225: exclude fleet worker logins (own host + siblings) from the
  // operational-label trust set — required in allowedAuthors for PR-dedup,
  // but never trusted to apply operational labels themselves.
  // Issue #3426: the exclusion set is deliberately `github_user ∪
  // fleet_pr_authors`, NOT `allowed_authors` — the latter also lists the human
  // authors who legitimately apply these labels, so passing it here would strip
  // humans' labels too. Sibling workers must be configured in fleet_pr_authors
  // (the canonical sibling-login list) to be excluded.
  const fleetWorkerLogins = resolveFleetAuthors(
    options.githubUser,
    [],
    config.fleetPrAuthors,
  );

  // Issue #3641: trust set for the `idle-task` work trigger. Unlike the
  // reserved discovery labels, `idle-task` is deliberately worker-appliable
  // (Issue #2022), so fleet logins are *included* here rather than excluded —
  // the worker must stay able to claim wrappers it (or a sibling host) filed.
  // Issue #2944: computed via the same helper pickup-time content integrity
  // uses, so the scan and the later re-verification trust identical logins.
  const idleTaskConfig = idleTaskIntegrityConfig(
    config,
    repo,
    options.githubUser,
  );
  const idleTaskTrustedAuthors = idleTaskConfig.allowedAuthors;

  // Issue #2882: adder-only widening of the `idle-task` origin trust set. A
  // known bot listed in `authorized_commenters` (e.g. the fleet PR-reviewer
  // App filing improvement issues) may *add* the `idle-task` label — that is
  // the only grant this set carries. The bot is never trusted as the issue
  // author, and this set is never used for any other label.
  const idleTaskTrustedAdders = resolveFleetAuthors(
    options.githubUser,
    [...idleTaskTrustedAuthors, ...config.authorisedCommenters],
    [],
  );

  // Issue #4133: only the fleet's own open PRs defer an issue — a human's
  // open PR is theirs to manage and never blocks issue pickup.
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
      // Issue #847: a configured custom label dispatches a privileged phase,
      // so an untrusted actor's add is stripped here rather than surviving as
      // a plain descriptive label.
      customLabelPromptLabels(config),
    );
    if (verification.untrustedLabels.length > 0) {
      diag?.logIssueSkipped(
        repo,
        issue.number,
        "untrusted-operational-label",
        verification.untrustedLabels
          .map((u) => `${u.label}(${u.addedBy})`)
          .join(", "),
      );
      issue.labels = filterTrustedLabels(issue.labels, verification);
    }
  }

  const filtered = filterAndSort(issues, filterLabels);

  if (diag) {
    const filteredNumbers = new Set(filtered.map((i) => i.number));
    for (const issue of issues) {
      if (!filteredNumbers.has(issue.number)) {
        diag.logIssueConsidered(repo, issue.number, issue.title);
        if (issue.labels.includes(config.needsHumanLabel)) {
          diag.logIssueSkipped(
            repo,
            issue.number,
            "needs-human",
            config.needsHumanLabel,
          );
        } else if (isBacktestingRouted(issue.labels)) {
          // Issue #5946: routed to the backtesting fleet.
          diag.logIssueSkipped(
            repo,
            issue.number,
            "backtesting-routed",
            "carries backtesting with idle-task; routed to the backtesting fleet (Issue #5946)",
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
    diag?.logIssueConsidered(repo, issue.number, issue.title);

    // No title gate: `idle-task` is just the lowest work-trigger
    // priority, so every idle-task issue is claimable here regardless of
    // its title. Whether a claimed issue runs a scan template or flows
    // through the standard issue→PR pipeline is a dispatch-time decision
    // (see `idle_task_claim_handler.ts` / `issue_worker.ts`), not a
    // claimability one.

    // Issue #3641: origin trust gate. Without it, `idle-task` was the only
    // work-discovery tier an untrusted actor could trigger — applying the
    // label to an issue whose body they authored was enough to start a full
    // billed issue→PR run on attacker-supplied content (CWE-862).
    //
    // The claim is honoured when *either* signal is trusted:
    //   - the most recent `idle-task` label add was by a trusted login, or
    //   - the issue itself was filed by a trusted login.
    // The second arm keeps the documented backfill case working (a wrapper
    // the worker filed, labelled later by an operator running the backfill
    // from their own gh auth), while the attacker case — untrusted body AND
    // untrusted label add — is rejected.
    //
    // Issue #2882: the label-add check alone is widened to
    // `idleTaskTrustedAdders`, so a bot in `authorized_commenters` may add
    // the label; the author check below still uses the narrower
    // `idleTaskTrustedAuthors` set.
    let labelAddedByTrusted: boolean;
    try {
      labelAddedByTrusted = await wasLabelAddedByAllowedAuthor(
        repo,
        issue.number,
        IDLE_TASK_LABEL,
        idleTaskTrustedAdders,
        batchedGh,
        options.timelineCache,
        // No fleet exclusion: `idle-task` is the one label the worker may
        // self-apply, so a fleet login here is a legitimate adder.
        [],
      );
    } catch (err) {
      console.warn(
        `timeline trust read failed for ${repo}#${issue.number}: ${
          (err as Error).message
        }`,
      );
      labelAddedByTrusted = false;
    }
    if (
      !labelAddedByTrusted &&
      !isFleetAuthor(issue.author, idleTaskTrustedAuthors)
    ) {
      diag?.logIssueSkipped(
        repo,
        issue.number,
        "label-author-not-allowed",
        `untrusted idle-task origin (author=${issue.author})`,
      );
      continue;
    }

    // Issue #3641: TOCTOU protection — reject content edited after the
    // `idle-task` label was applied. `allowedAuthors` is widened to the
    // idle-task trust set so worker- and sibling-filed wrappers are treated
    // as trusted content, matching the gate above.
    const contentCheckResult = await verifyWorkOnContentIntegrity(
      repo,
      issue,
      // Issue #2734: the per-repo map is dropped so the integrity check
      // reads this widened set, not the narrower per-repo one it holds.
      idleTaskConfig,
      ghFn,
      diag,
      options.contentApprovalDeps,
      options.timelineCache,
      IDLE_TASK_LABEL,
    );
    if (contentCheckResult === "blocked") {
      continue;
    }

    const milestoneTitle = issue.milestone;

    if (
      isMilestoneOccupied(
        repoAllIssues,
        milestoneTitle,
        options.githubUser,
        // Issue #1064: fleet-operated accounts only — a human assignee
        // never occupies a work stream.
        pushCapableAuthors,
      )
    ) {
      diag?.logIssueSkipped(
        repo,
        issue.number,
        "milestone-occupied",
        milestoneTitle,
      );
      continue;
    }

    if (repoClosedPRs.length > 0) {
      const closedPR = isBlockedByRecentlyClosedPR(repoClosedPRs, issue.number);
      // VibeCoder#42: a trusted re-label dated after the PR closed/merged
      // reopens the issue for the fleet — the gate's documented escape hatch.
      const reopened = closedPR !== null &&
        await wasLabelReappliedAfterClosedPR(
          repo,
          issue.number,
          IDLE_TASK_LABEL,
          idleTaskTrustedAuthors,
          closedPR,
          batchedGh,
          options.timelineCache,
          [],
        );
      if (closedPR && !reopened) {
        // Issue #319: a merged PR blocks permanently (Issue #3151) — calling
        // that a "cooldown" reads as self-healing and sent the diagnosis of
        // #187/#188 down the wrong path for a day. Name which it is, and say
        // what clears it.
        diag?.logIssueSkipped(
          repo,
          issue.number,
          closedPR.merged ? "merged-pr-permanent" : "closed-pr-cooldown",
          closedPR.merged
            ? `PR #${closedPR.number} merged at ${closedPR.closedAt} — ` +
              `permanent until a trusted re-label dated after the merge`
            : `PR #${closedPR.number} closed at ${closedPR.closedAt}`,
        );
        continue;
      }
    }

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
          "ignore-open-prs",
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
      continue;
    }

    if (
      await isDependencyBlocked(repo, issue.number, fetcher, openStateMap, {
        candidateMilestone: milestoneTitle,
        isMilestoneOpen,
      })
    ) {
      diag?.logIssueSkipped(repo, issue.number, "dependency-blocked");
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
      labelIndex: IDLE_TASK_LABEL_INDEX,
      source: "idle-task",
      milestonePriority: extractMilestonePriority(issue.labels),
      ...(conflictRedo ? { conflictRedo } : {}),
    });
  }

  return candidates;
}
