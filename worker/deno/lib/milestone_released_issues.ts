/**
 * Which issues' closed same-repo dependencies the claim gate releases
 * (Issue #5763).
 *
 * The idle census and audit see only open issues, so they cannot tell where a
 * closed dependency sits. Guessing from "another milestone is open" hid
 * claimable work; this asks the gate's own rule, `openMilestoneHolding`,
 * instead. Fails safe: anything unreadable leaves the dependant held.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { createDependencyLandedLookup } from "./dependency_landed.ts";
import type { IssueCache } from "./issue_cache.ts";
import { extractDependencyReferencesDetailed } from "./issue_dependencies.ts";
import {
  createIssueFetcher,
  memoiseIssueFetcher,
  openMilestoneHolding,
} from "./issue_finder_common.ts";

/** Inputs for {@link collectMilestoneReleasedIssues}. */
export interface MilestoneReleasedOptions {
  /** Iteration cache: serves the dependency states the claim scan already read. */
  cache?: IssueCache;
  /** Sink for fail-safe diagnostics; default: `console.warn`. */
  log?: (message: string) => void;
}

/**
 * The numbers of the issues whose every closed same-repo `Depends on`
 * dependency the claim gate releases.
 *
 * An issue is left out, with no `gh` call, when no other milestone is open
 * (the hold cannot fire), it names no same-repo dependency, or it names one
 * that is still in the open listing. Cross-repo references are the consumers'
 * to decide.
 */
export async function collectMilestoneReleasedIssues(
  repo: string,
  issues: readonly {
    number: number;
    milestone: string;
    body?: string | null;
  }[],
  openMilestones: ReadonlySet<string>,
  ghFn: (args: string[]) => Promise<string>,
  options: MilestoneReleasedOptions = {},
): Promise<ReadonlySet<number>> {
  const released = new Set<number>();
  if (openMilestones.size === 0) return released;
  const log = options.log ?? console.warn;
  const lowerRepo = repo.trim().toLowerCase();
  const open = new Set(issues.map((issue) => issue.number));
  const fetcher = memoiseIssueFetcher(createIssueFetcher(ghFn, options.cache));
  const landed = createDependencyLandedLookup(repo, undefined, ghFn, { log });

  for (const issue of issues) {
    if (![...openMilestones].some((title) => title !== issue.milestone)) {
      continue;
    }
    const refs = extractDependencyReferencesDetailed(issue.body ?? "").filter(
      (ref) => (ref.repo ?? repo).trim().toLowerCase() === lowerRepo,
    );
    if (refs.length === 0 || refs.some((ref) => open.has(ref.number))) {
      continue;
    }
    let held = false;
    for (const ref of refs) {
      try {
        const state = await fetcher.getIssueState(repo, ref.number);
        // OPEN here means the listing was truncated.
        held = state.state === "OPEN" ||
          await openMilestoneHolding(ref.number, state.milestone, {
              candidateMilestone: issue.milestone,
              isMilestoneOpen: (title) => openMilestones.has(title),
              isDependencyLanded: landed,
            }) !== undefined;
      } catch (err) {
        held = true;
        log(
          `milestone_released_issues: ${repo}#${ref.number} state unreadable, ` +
            `dependant #${issue.number} stays held — ${
              err instanceof Error ? err.message : String(err)
            }`,
        );
      }
      if (held) break;
    }
    if (!held) released.add(issue.number);
  }
  return released;
}
