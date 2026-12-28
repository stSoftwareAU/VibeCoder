/**
 * Bundle small related issues into one run and one PR (Issue #6281).
 *
 * The fleet and its reviewer often file one edge case at a time in the same
 * area: ten "Fleet secret scan" issues and five suppression-marker doc issues
 * in two weeks, each with its own claim, CI run and review. This module picks,
 * for an issue the scan has already selected (the lead), the other candidates
 * that can be worked in the same PR.
 *
 * It only chooses from the candidates the scan already admitted, so every
 * trust, dependency, `needs-human` and open-PR gate has run on them. On top of
 * that a companion must:
 *
 * - be in the same repository and the same tier (`source`) as the lead;
 * - carry no milestone, like the lead: a milestone is its own stream with its
 *   own branch, so a bundle never crosses one;
 * - share an area with the lead: a file named in both titles, or the same
 *   leading subject words (`Fleet secret scan …`);
 * - be small: no long-job label, and the size indicators
 *   (`detectComplexity`) do not rate its body too complex.
 *
 * The bundle is capped (lead included), so the PR stays easy to review.
 * Output is deterministic: oldest first, then by number.
 *
 * Pure functions, no I/O. Australian English throughout.
 */

import { detectComplexity } from "../commands/assess_clarity.ts";
import type { IssueCandidate } from "./issue_priority.ts";

/**
 * Cap on issues in one bundle, lead included, for the scan's preview log.
 * The preview only names companions; nothing is claimed or bundled yet.
 */
export const BUNDLE_PREVIEW_MAX_SIZE = 4;

/** Number of leading title words that name an area. */
const SUBJECT_WORDS = 3;

/** File-like tokens in a title: `SECURITY-SCAN.md`, `lib/foo.ts`. */
const FILE_TOKEN_RE =
  /[\w./-]*[\w-]+\.(?:md|ts|tsx|js|sh|json|ya?ml|toml|py)\b/gi;

/** Words that open a title without naming its area. */
const OPENING_FILLER = new Set(["the", "a", "an", "fix", "bug", "[security]"]);

/**
 * Area keys of an issue title: each file it names (base name, lower case),
 * and its leading subject words.
 */
export function bundleAreaKeys(title: string): string[] {
  const keys = new Set<string>();
  for (const token of title.match(FILE_TOKEN_RE) ?? []) {
    keys.add(`file:${token.split("/").pop()!.toLowerCase()}`);
  }
  const words = title.toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 0);
  while (words.length > 0 && OPENING_FILLER.has(words[0]!)) words.shift();
  if (words.length >= SUBJECT_WORDS) {
    keys.add(`subject:${words.slice(0, SUBJECT_WORDS).join(" ")}`);
  }
  return [...keys];
}

/** Whether an issue is small enough to ride along in another's PR. */
export function isSmallEnoughToBundle(
  issue: { body: string; labels: readonly string[] },
  longJobLabels: readonly string[],
): boolean {
  const long = new Set(longJobLabels.map((l) => l.toLowerCase()));
  if (issue.labels.some((l) => long.has(l.toLowerCase()))) return false;
  return !detectComplexity(issue.body).isComplex;
}

/**
 * The candidates that may share the lead's PR, before the size check (which
 * needs each one's body). At most `maxSize - 1`, oldest first.
 */
export function selectBundleCompanions(
  lead: IssueCandidate,
  pool: readonly IssueCandidate[],
  maxSize: number,
): IssueCandidate[] {
  if (!Number.isInteger(maxSize) || maxSize < 2 || lead.milestone !== "") {
    return [];
  }
  const leadKeys = new Set(bundleAreaKeys(lead.title));
  if (leadKeys.size === 0) return [];
  const seen = new Set<number>([lead.number]);
  return pool
    .filter((c) => {
      if (
        c.repo !== lead.repo || c.source !== lead.source ||
        c.milestone !== "" || seen.has(c.number)
      ) return false;
      seen.add(c.number);
      return bundleAreaKeys(c.title).some((k) => leadKeys.has(k));
    })
    .sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt) || a.number - b.number
    )
    .slice(0, maxSize - 1);
}
