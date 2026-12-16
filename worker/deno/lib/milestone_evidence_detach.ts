/**
 * Milestone scan detachment of post-release evidence issues (Issue #5971).
 *
 * A milestone must not hold verification that waits on its own rollup. The
 * clarity phase removes such an issue only when the worker claims it, so an
 * unclaimed one (for example labelled `needs-human`) would keep the milestone
 * from completing. The milestone completion scan calls this to remove every
 * pure post-release evidence issue from the open milestones, claimed or not.
 *
 * Uses Australian English throughout (behaviour, recognised, organisation, etc.).
 */

import type { IssueCache } from "./issue_cache.ts";
import { fetchAllIssues } from "./issue_query.ts";
import { logAt, type LogLevelName } from "./log_sink.ts";
import { listOpenMilestoneIssueNumbers } from "./milestone_deadlock_recovery.ts";
import {
  isPureEvidence,
  renderEvidenceDetachComment,
} from "./mixed_verification_intake.ts";

/** Inputs for {@link detachMilestoneEvidenceIssues}. */
export interface DetachMilestoneEvidenceOptions {
  repo: string;
  /** Titles of the repository's open milestones. */
  openMilestones: readonly string[];
  ghCommandFn: (args: string[]) => Promise<string>;
  log: (message: string, level?: LogLevelName) => void;
  cache?: IssueCache;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Remove each pure post-release evidence issue from its open milestone.
 *
 * Candidates come from the shared cached listing and are confirmed against a
 * fresh per-milestone listing before any edit. A per-issue or per-milestone
 * failure is logged and never thrown; a failure of the shared listing itself
 * propagates.
 *
 * @returns The numbers of the issues that are now out of their milestone.
 */
export async function detachMilestoneEvidenceIssues(
  o: DetachMilestoneEvidenceOptions,
): Promise<number[]> {
  const open = new Set(o.openMilestones);
  const all = await fetchAllIssues(o.repo, o.cache, 200, o.ghCommandFn);
  const byMilestone = new Map<string, number[]>();
  for (const issue of all) {
    if (!open.has(issue.milestone) || !isPureEvidence(issue.body ?? "")) {
      continue;
    }
    const numbers = byMilestone.get(issue.milestone) ?? [];
    numbers.push(issue.number);
    byMilestone.set(issue.milestone, numbers);
  }

  const detached: number[] = [];
  for (const [milestone, candidates] of byMilestone) {
    let listed: number[];
    try {
      listed = await listOpenMilestoneIssueNumbers(
        o.repo,
        milestone,
        o.ghCommandFn,
      );
    } catch (err) {
      logAt(
        o.log,
        "warn",
        `could not list the open issues of milestone '${milestone}' in ${o.repo}, so no post-release evidence issue was detached from it: ${
          messageOf(err)
        } (Issue #5971)`,
      );
      continue;
    }
    for (const number of candidates) {
      if (!listed.includes(number)) {
        logAt(
          o.log,
          "info",
          `#${number} is no longer in milestone '${milestone}' in ${o.repo}; nothing to detach (Issue #5971)`,
        );
        continue;
      }
      try {
        await o.ghCommandFn([
          "issue",
          "edit",
          String(number),
          "--repo",
          o.repo,
          "--remove-milestone",
        ]);
      } catch (err) {
        logAt(
          o.log,
          "warn",
          `could not remove #${number} from milestone '${milestone}' in ${o.repo}: ${
            messageOf(err)
          } (Issue #5971)`,
        );
        continue;
      }
      detached.push(number);
      logAt(
        o.log,
        "info",
        `Detached #${number} from milestone '${milestone}' in ${o.repo}: every acceptance criterion verifies deployed code, so the milestone completes without it (Issue #5971)`,
      );
      try {
        await o.ghCommandFn([
          "issue",
          "comment",
          String(number),
          "--repo",
          o.repo,
          "--body",
          renderEvidenceDetachComment(milestone, "by the milestone scan"),
        ]);
      } catch (err) {
        logAt(
          o.log,
          "warn",
          `#${number} is already out of milestone '${milestone}' in ${o.repo} but the explanatory comment was not posted: ${
            messageOf(err)
          } (Issue #5971)`,
        );
      }
    }
  }

  if (detached.length > 0) await o.cache?.invalidate(o.repo, "issues_all");
  return detached;
}
