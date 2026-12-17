/**
 * Record a merged PR's blocked acceptance criteria as issue dependencies
 * (Issue #5892).
 *
 * A PR's own `## Acceptance Criteria` block can mark a criterion `partial` or
 * `missing` with a reason that starts `blocked: owner/repo#N` (or
 * `blocked: #N`). The merge leaves the issue open (Issue #3177), but without a
 * `Depends on` line the dependency gate never holds it, so every scan
 * re-queues it. These helpers read the blocked references and write them into
 * the issue body's machine-owned worker record block, where
 * `isDependencyBlocked` holds the issue until the dependency closes.
 */

import { parseClosureEntries } from "./acceptance_criteria_gate.ts";
import {
  type BlockedDependency,
  buildDependencyLine,
  formatDependencyRef,
} from "./blocked_outcome.ts";
import { fieldValue } from "./closure_entry_grammar.ts";
import { extractDependencyReferencesDetailed } from "./issue_dependencies.ts";
import { upsertWorkerRecordLine } from "./worker_record_block.ts";

/** Anchored, linear: a reason that *starts* `blocked: [owner/repo]#N`. */
const BLOCKED_REASON_RE =
  /^[`*_]*blocked:\s*(?:([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}))?#(\d{1,9})(?!\d)/i;

/**
 * The dependencies a PR body's unmet criteria say they are blocked on.
 *
 * @param prBody - The merged PR's body.
 * @returns De-duplicated (case-insensitive) references, in body order.
 */
export function blockedCriteriaDependencies(
  prBody: string,
): BlockedDependency[] {
  const found: BlockedDependency[] = [];
  const seen = new Set<string>();
  for (const entry of parseClosureEntries(prBody)) {
    if (entry.status !== "missing" && entry.status !== "partial") continue;
    const reason = fieldValue(entry.text, "reason");
    if (reason === null) continue;
    const match = reason.match(BLOCKED_REASON_RE);
    if (!match) continue;
    const dep: BlockedDependency = match[1]
      ? { repo: match[1], number: Number(match[2]) }
      : { number: Number(match[2]) };
    const key = formatDependencyRef(dep).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(dep);
  }
  return found;
}

/**
 * Add `Depends on` lines for the given dependencies to the worker record
 * block, skipping the issue itself and anything the body already declares.
 *
 * @param body - The issue body.
 * @param deps - Candidate dependencies.
 * @param self - The issue the body belongs to.
 * @returns The new body and the dependencies actually added.
 */
export function withBlockedDependencies(
  body: string,
  deps: readonly BlockedDependency[],
  self: { repo: string; issueNumber: number },
): { body: string; added: BlockedDependency[] } {
  const selfRepo = self.repo.toLowerCase();
  const keyOf = (repo: string | undefined, number: number): string => {
    const sameRepo = repo === undefined || repo.toLowerCase() === selfRepo;
    return `${sameRepo ? "" : repo.toLowerCase()}#${number}`;
  };
  const selfKey = keyOf(undefined, self.issueNumber);
  const declared = new Set(
    extractDependencyReferencesDetailed(body).map((ref) =>
      keyOf(ref.repo, ref.number)
    ),
  );

  let next = body;
  const added: BlockedDependency[] = [];
  for (const dep of deps) {
    if (dep.deployment) continue;
    const key = keyOf(dep.repo, dep.number);
    if (key === selfKey || declared.has(key)) continue;
    declared.add(key);
    next = upsertWorkerRecordLine(next, buildDependencyLine(dep));
    added.push(dep);
  }
  return { body: next, added };
}
