/**
 * Tell an approval gate's red from a code failure's (Issue #5895).
 *
 * A check that declares a human gate (`vibe-human-gate:`, Issue #2726) waits
 * on a person, and an aggregate check such as `gate` is red only because a job
 * it needs is. No push clears either, so a pull request whose every red check
 * is one of the two has nothing to repair and must never be redone.
 *
 * Pure: the caller supplies which checks declared a gate and the `needs:`
 * graph read from the repository's own workflows.
 *
 * Uses Australian English throughout (behaviour, organisation).
 */

import type { JobNeedsMap } from "./workflow_job_needs.ts";

/**
 * The red checks that are not explained by a human gate.
 *
 * An aggregate is explained only when it is known in the graph, at least one
 * job it needs is red, and every red job it needs is itself explained. With no
 * graph, only the declared gates are, so an unknown aggregate stays a code
 * failure.
 *
 * @param redChecks - Every red check name on the head.
 * @param isGate - Whether a check declared a human gate on this head.
 * @param jobNeeds - The `needs:` graph, or null when it could not be read.
 * @returns The names still to be repaired, in the order given.
 */
export function redChecksBeyondHumanGates(
  redChecks: readonly string[],
  isGate: (checkName: string) => boolean,
  jobNeeds: JobNeedsMap | null,
): string[] {
  const red = new Set(redChecks);
  const explained = new Set(redChecks.filter(isGate));
  // Repeat until nothing changes: an aggregate may need another aggregate.
  for (let before = -1; before !== explained.size;) {
    before = explained.size;
    for (const name of red) {
      if (explained.has(name)) continue;
      const redNeeds = (jobNeeds?.get(name) ?? []).filter((need) =>
        need !== name && red.has(need)
      );
      if (
        redNeeds.length > 0 && redNeeds.every((need) => explained.has(need))
      ) explained.add(name);
    }
  }
  return redChecks.filter((name) => !explained.has(name));
}
