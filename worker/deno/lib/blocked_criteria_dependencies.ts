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
 *
 * The rule (Issue #5892): `Depends on` lines are recorded only when every
 * unmet entry is blocked or external — its `reason:` starts `blocked:` or
 * `external:`. An entry with any other reason, or no `reason:` field, is
 * doable work. While one remains nothing is recorded and no gh call is made,
 * so the issue stays queued for the next run to finish the doable part.
 */

import {
  type BlockedDependency,
  buildDependencyLine,
  formatDependencyRef,
} from "./blocked_outcome.ts";
import { bodyDeclaresDependency } from "./blocked_deferral.ts";
import { fieldValue } from "./closure_entry_grammar.ts";
import { upsertWorkerRecordLine } from "./worker_record_block.ts";

/** Anchored, linear: a reason that *starts* `blocked:` (emphasis allowed). */
const BLOCKED_PREFIX_RE = /^[`*_]*blocked:[`*_]*\s*/i;
/** Anchored, linear: a reason that *starts* `external:` (emphasis allowed). */
const EXTERNAL_PREFIX_RE = /^[`*_]*external:[`*_]*\s*/i;
const URL_REF_RE =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100})\/issues\/(\d{1,9})(?!\d)/i;
const SHORT_REF_RE =
  /^(?:([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}))?#(\d{1,9})(?!\d)/;

const UNREADABLE_CAP = 200;

/**
 * The dependencies the unmet closure entries say they are blocked on, and how
 * many entries are doable work (Issue #5892).
 *
 * An entry is blocked or external when its `reason:` starts `blocked:` or
 * `external:`. An entry with no `reason:` field, or with any other reason, is
 * doable.
 *
 * @param unmetEntries - Closure-entry texts that are partial or missing.
 * @returns De-duplicated (case-insensitive) references in entry order, the
 *   `blocked:` reasons that name no readable issue reference, and the number
 *   of doable entries.
 */
export function blockedCriteriaDependencies(
  unmetEntries: readonly string[],
): {
  dependencies: BlockedDependency[];
  unreadable: string[];
  doable: number;
} {
  const dependencies: BlockedDependency[] = [];
  const unreadable: string[] = [];
  const seen = new Set<string>();
  let doable = 0;
  for (const text of unmetEntries) {
    const reason = fieldValue(text, "reason");
    if (reason === null) {
      doable++;
      continue;
    }
    if (EXTERNAL_PREFIX_RE.test(reason)) continue;
    const prefix = reason.match(BLOCKED_PREFIX_RE);
    if (!prefix) {
      doable++;
      continue;
    }
    const rest = reason.slice(prefix[0].length);
    const url = rest.match(URL_REF_RE);
    const short = url ? null : rest.match(SHORT_REF_RE);
    const repo = url ? url[1] : short?.[1];
    const num = url ? url[2] : short?.[2];
    if (num === undefined) {
      unreadable.push(reason.slice(0, UNREADABLE_CAP));
      continue;
    }
    const dep: BlockedDependency = repo
      ? { repo, number: Number(num) }
      : { number: Number(num) };
    const key = formatDependencyRef(dep).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    dependencies.push(dep);
  }
  return { dependencies, unreadable, doable };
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
  let next = body;
  const added: BlockedDependency[] = [];
  const batch = new Set<string>();
  for (const dep of deps) {
    const sameRepo = dep.repo === undefined ||
      dep.repo.toLowerCase() === selfRepo;
    if (sameRepo && dep.number === self.issueNumber) continue;
    const key = formatDependencyRef(dep).toLowerCase();
    if (batch.has(key)) continue;
    batch.add(key);
    if (
      bodyDeclaresDependency(next, {
        dependency: dep,
        dependencies: [dep],
        reason: "",
      })
    ) continue;
    next = upsertWorkerRecordLine(next, buildDependencyLine(dep));
    added.push(dep);
  }
  return { body: next, added };
}

/** Outcome of {@link recordBlockedCriteriaDependencies}. */
export interface BlockedDependencyRecord {
  recorded: string[];
  unreadable: string[];
  /**
   * The doable criteria that held back the `Depends on` lines (Issue #5892);
   * 0 when not applicable.
   */
  heldForDoable: number;
  error?: string;
}

/**
 * Record the unmet entries' blocked references as `Depends on` lines in the
 * issue body. Nothing is recorded, and no gh call is made, while any unmet
 * entry is doable work (Issue #5892). Never throws; a failure is returned in
 * `error`.
 */
export async function recordBlockedCriteriaDependencies(
  repo: string,
  issueNumber: number,
  unmetEntries: readonly string[],
  ghCommandFn: (args: string[]) => Promise<string>,
): Promise<BlockedDependencyRecord> {
  const { dependencies, unreadable, doable } = blockedCriteriaDependencies(
    unmetEntries,
  );
  if (dependencies.length === 0) {
    return { recorded: [], unreadable, heldForDoable: 0 };
  }
  // Issue #5892: a doable criterion keeps the issue queued, so its blocked
  // siblings are not held behind a dependency either.
  if (doable > 0) return { recorded: [], unreadable, heldForDoable: doable };
  try {
    const output = await ghCommandFn([
      "issue",
      "view",
      String(issueNumber),
      "--repo",
      repo,
      "--json",
      "body",
    ]);
    const data = JSON.parse(output) as { body?: unknown } | null;
    if (typeof data?.body !== "string") {
      return {
        recorded: [],
        unreadable,
        heldForDoable: 0,
        error:
          "issue view returned no body field — not editing the issue description",
      };
    }
    const next = withBlockedDependencies(data.body, dependencies, {
      repo,
      issueNumber,
    });
    if (next.added.length === 0) {
      return { recorded: [], unreadable, heldForDoable: 0 };
    }
    await ghCommandFn([
      "issue",
      "edit",
      String(issueNumber),
      "--repo",
      repo,
      "--body",
      next.body,
    ]);
    return {
      recorded: next.added.map(formatDependencyRef),
      unreadable,
      heldForDoable: 0,
    };
  } catch (error) {
    return {
      recorded: [],
      unreadable,
      heldForDoable: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** The reason suffix describing a record attempt; empty when nothing applies. */
export function describeDependencyRecord(
  result: BlockedDependencyRecord,
): string {
  let note = "";
  if (result.error !== undefined) {
    note += ` — could not record Depends on …: ${result.error}`;
  } else if (result.recorded.length > 0) {
    note += ` — recorded Depends on ${
      result.recorded.join(", ")
    } so the dependency gate holds it`;
  } else if (result.heldForDoable > 0) {
    const one = result.heldForDoable === 1;
    note += ` — not recording Depends on …: ${result.heldForDoable} ${
      one ? "criterion is" : "criteria are"
    } not blocked on another issue, so the issue stays queued to finish ${
      one ? "it" : "them"
    }`;
  }
  if (result.unreadable.length > 0) {
    note += ` — blocked reason(s) name no readable issue reference: ${
      result.unreadable.join("; ")
    }`;
  }
  return note;
}
