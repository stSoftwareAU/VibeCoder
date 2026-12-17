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
import { logAt, type LogLevelName } from "./log_sink.ts";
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

// SIMPLE-ON-PURPOSE: one listing of up to 1000 open issues per milestone (gh pages it) — upgrade when a single open milestone holds 1000 open issues
const MILESTONE_LISTING_LIMIT = 1000;

/**
 * The pure post-release evidence issues among one milestone's open issues.
 *
 * Reads the milestone's own listing, so a candidate is never missed because
 * unrelated open issues elsewhere in the repository are newer, and every
 * returned number was a member of the milestone when it was listed. Strict:
 * a non-array or a row without an integer `number` throws an Error naming the
 * milestone.
 */
async function listEvidenceCandidates(
  o: DetachMilestoneEvidenceOptions,
  milestone: string,
): Promise<number[]> {
  const raw = await o.ghCommandFn([
    "issue",
    "list",
    "--repo",
    o.repo,
    "--milestone",
    milestone,
    "--state",
    "open",
    "--json",
    "number,body",
    "--limit",
    String(MILESTONE_LISTING_LIMIT),
  ]);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      `could not parse the open issues of milestone '${milestone}' in ${o.repo}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error(
      `the open issues of milestone '${milestone}' in ${o.repo} were not a list`,
    );
  }
  if (parsed.length >= MILESTONE_LISTING_LIMIT) {
    logAt(
      o.log,
      "warn",
      `milestone '${milestone}' in ${o.repo} has at least ${MILESTONE_LISTING_LIMIT} open issues, so a post-release evidence issue beyond the listing is not detached this scan (Issue #5971)`,
    );
  }
  const candidates: number[] = [];
  for (const row of parsed) {
    const r = row as { number?: unknown; body?: unknown } | null;
    if (typeof r?.number !== "number" || !Number.isInteger(r.number)) {
      throw new Error(
        `an open issue of milestone '${milestone}' in ${o.repo} has no integer number`,
      );
    }
    if (isPureEvidence(typeof r.body === "string" ? r.body : "")) {
      candidates.push(r.number);
    }
  }
  return candidates;
}

/**
 * Remove each pure post-release evidence issue from its open milestone.
 *
 * Candidates come from a fresh per-milestone listing, which is also the proof
 * that each is still in the milestone, so no edit is made from stale data. A
 * per-issue or per-milestone failure is logged and never thrown.
 *
 * @returns The numbers of the issues that are now out of their milestone.
 */
export async function detachMilestoneEvidenceIssues(
  o: DetachMilestoneEvidenceOptions,
): Promise<number[]> {
  const detached: number[] = [];
  for (const milestone of new Set(o.openMilestones)) {
    let candidates: number[];
    try {
      candidates = await listEvidenceCandidates(o, milestone);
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
