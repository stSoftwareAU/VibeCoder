/**
 * Deployment prerequisites for verification-only issues (Issue #5725).
 *
 * A verification-only issue can need another issue's code *deployed on the
 * default branch*, not just merged into a milestone branch. `Depends on #N`
 * is satisfied when #N closes (or, for a closed #N in a different open
 * milestone, when it lands — Issue #2173/#2834). A deployment prerequisite
 * is stricter: it needs successful production deployment evidence for the
 * delivered revision, even when #N sits in the dependant's own milestone.
 */

import { stripCodeSpans } from "./issue_dependencies.ts";

/**
 * `Requires deployment of #N` and `Depends on deployment of #N`, matched
 * case-insensitively. Each separator is a single bounded run, so the pattern
 * cannot backtrack quadratically on long whitespace runs.
 */
const deploymentPrerequisitePattern =
  /\b(?:requires|depends[ \t]+on)[ \t]+deployment[ \t]+of[ \t]+#(\d+)\b/gi;

/** Same-repo issue numbers the body declares as deployment prerequisites, ascending and de-duplicated. */
export function extractDeploymentPrerequisites(body: string): number[] {
  if (!body) return [];

  // Ignore phrases quoted in code spans or fenced blocks, as the plain
  // dependency parser does (Issue #3218).
  const scan = stripCodeSpans(body);

  const numbers = new Set<number>();
  for (const match of scan.matchAll(deploymentPrerequisitePattern)) {
    const num = parseInt(match[1]!, 10);
    if (!isNaN(num)) numbers.add(num);
  }
  return [...numbers].sort((a, b) => a - b);
}
