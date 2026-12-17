/**
 * Which red checks on a draft PR cannot pass there (Issue #4951).
 *
 * A fleet draft runs no CI job (`if: ... !github.event.pull_request.draft`),
 * yet `gate` (`if: always()`) still runs and fails on purpose: every job it
 * needs is skipped. Handing that failure to the CI fixer wastes an agent run
 * per scan. A job that actually ran and failed on a draft is a real failure
 * and still goes to the fixer.
 *
 * Issue #5966: the same rule applies to a READY PR whose head keeps a `gate`
 * failure from the run made while it was a draft. {@link isSkippedRunFailure}
 * judges a failing check by its own workflow run, whatever the PR's draft
 * flag is now.
 *
 * Pure: the skipped-check read is injected, so the rule is testable without
 * `gh`.
 */

import type { JobNeedsMap } from "./workflow_job_needs.ts";

/** The fleet's required aggregator; it fails on every draft by design. */
export const DRAFT_BY_DESIGN_CHECK = "gate";

/**
 * Drop the red checks of a draft that cannot pass there: `gate`, or a check
 * whose `needs:` (per `jobNeeds`) were all skipped on this head.
 *
 * `readSkippedNames` is called at most once, and only when a non-`gate` red
 * check has `needs:` to judge. A check with no `needs:` entry (or an empty
 * one) is never by design: with nothing to skip, it ran on its own merits.
 *
 * @param redChecks The draft's red checks.
 * @param jobNeeds The `needs:` topology, or `null` when there is no clone.
 * @param readSkippedNames Names of the head's skipped checks.
 * @returns The red checks that are real failures.
 */
export async function dropDraftByDesignFailures<T extends { name: string }>(
  redChecks: readonly T[],
  jobNeeds: JobNeedsMap | null,
  readSkippedNames: () => Promise<ReadonlySet<string>>,
): Promise<T[]> {
  const kept: T[] = [];
  let skipped: ReadonlySet<string> | undefined;
  for (const check of redChecks) {
    if (check.name === DRAFT_BY_DESIGN_CHECK) continue;
    const needs = jobNeeds?.get(check.name) ?? [];
    if (needs.length > 0) {
      skipped ??= await readSkippedNames();
      if (needs.every((need) => skipped!.has(need))) continue;
    }
    kept.push(check);
  }
  return kept;
}

/** A job of one workflow run: its name and conclusion (`null` while running). */
export interface RunJob {
  name: string;
  conclusion: string | null;
}

const isSkipped = (job: RunJob): boolean =>
  (job.conclusion ?? "").toLowerCase() === "skipped";

/**
 * A failure from a run that skipped every job it depends on is a draft-state
 * run: the run replays its draft event on re-run, so it cannot pass, whatever
 * the PR's draft flag is now (Issue #5966).
 *
 * With `needs`, every need must be a job of the run (other than the check
 * itself) that was skipped. Without known needs, only `gate` qualifies, and
 * only when the run has other jobs and all of them were skipped.
 */
export function isSkippedRunFailure(
  checkName: string,
  runJobs: readonly RunJob[],
  needs: readonly string[] | null | undefined,
): boolean {
  if (needs && needs.length > 0) {
    return needs.every((need) =>
      need !== checkName &&
      runJobs.some((job) => job.name === need && isSkipped(job))
    );
  }
  if (checkName !== DRAFT_BY_DESIGN_CHECK) return false;
  const others = runJobs.filter((job) => job.name !== checkName);
  return others.length > 0 && others.every(isSkipped);
}

/**
 * Drop the red checks whose own workflow run skipped every job they need
 * (Issue #5966). An unreadable run keeps the check: a failed read never hides
 * a failure. Checks that cannot qualify are kept without any read.
 */
export async function dropSkippedRunFailures<
  T extends { id: number; name: string },
>(
  redChecks: readonly T[],
  jobNeeds: JobNeedsMap | null,
  readRunJobs: (check: T) => Promise<readonly RunJob[] | null>,
): Promise<T[]> {
  const kept: T[] = [];
  for (const check of redChecks) {
    const needs = jobNeeds?.get(check.name) ?? null;
    if (
      check.name !== DRAFT_BY_DESIGN_CHECK &&
      (needs === null || needs.length === 0)
    ) {
      kept.push(check);
      continue;
    }
    const jobs = await readRunJobs(check);
    if (jobs === null || !isSkippedRunFailure(check.name, jobs, needs)) {
      kept.push(check);
    }
  }
  return kept;
}
