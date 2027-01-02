/**
 * The external-action hold (Issue #6094).
 *
 * A merged `Part of #N` PR whose closure block leaves only `external:`
 * criteria unmet leaves the issue open (Issue #3177), but nothing told
 * discovery the remaining step is not one an agent can take, so every scan
 * re-claimed it and each run repeated an unavailable step. The worker now
 * records `Awaiting external action from #<pr>` in the issue body's
 * machine-owned record block (`worker_record_block.ts`) and posts one comment
 * naming the exact external step(s). An `external:` entry that only records
 * unknown evidence (Issue #6334) is not a step and is never held.
 *
 * A line may name a required check only an administrator can configure (Issue
 * #6334). Discovery then reads the default branch's required checks, and stops
 * skipping the issue once every line's check is there (`time_deferral.ts`).
 *
 * The line's sole effect is to make discovery skip the issue (it shares the
 * `isTimeDeferred` gate) until a trusted login deletes it, or the named check
 * is required — a denial, never a path to unapproved work. The comment carries
 * a marker so that, once a trusted login has deleted the line, the worker does
 * not add it back for the same PR; a deletion by anyone else is written back.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { neutraliseCommentDelimiters } from "./agent_marker_neutralisation.ts";
import { redactSecrets } from "./secret_redaction.ts";
import {
  EXTERNAL_ACTION_HOLD_LINE,
  isRequiredCheckName,
  readWorkerRecordLines,
} from "./worker_record_block.ts";

/** Longest action text carried into the public comment. */
const MAX_ACTION_LENGTH = 500;

/**
 * The `Awaiting external action from #<n>` line the record block carries,
 * naming `requiredCheck` when given (Issue #6334). A name outside the grammar
 * is left off, so the hold needs a manual release rather than breaking the block.
 */
export function buildExternalActionHoldLine(
  prNumber: number,
  requiredCheck?: string,
): string {
  const line = `Awaiting external action from #${prNumber}`;
  return requiredCheck !== undefined && isRequiredCheckName(requiredCheck)
    ? `${line} (required check \`${requiredCheck}\`)`
    : line;
}

/** One hold line: the number it names and any required check. */
export interface ExternalActionHold {
  prNumber: number;
  requiredCheck?: string;
}

/**
 * The hold lines in the body's machine-owned block. A line outside the block
 * does not count (the author-blind rule `worker_record_block.ts` documents).
 */
export function externalActionHolds(body: string): ExternalActionHold[] {
  const holds: ExternalActionHold[] = [];
  for (const line of readWorkerRecordLines(body)) {
    const match = EXTERNAL_ACTION_HOLD_LINE.exec(line);
    if (!match) continue;
    holds.push({
      prNumber: Number(match[1]),
      ...(match[2] === undefined ? {} : { requiredCheck: match[2] }),
    });
  }
  return holds;
}

/** The distinct numbers named by the body's hold lines. */
export function externalActionHoldPrs(body: string): number[] {
  return [...new Set(externalActionHolds(body).map((h) => h.prNumber))];
}

/**
 * True while the body's record block carries any external-action hold,
 * including one waiting on a required check nobody has looked up.
 */
export function isExternalActionHeld(body: string): boolean {
  return externalActionHoldPrs(body).length > 0;
}

/** The hidden marker the hold comment opens with. */
export function externalActionHoldMarker(prNumber: number): string {
  return `<!-- vibe-external-action-hold pr="${prNumber}" -->`;
}

/** One untrusted action as a single safe line, capped. */
function sanitiseAction(action: string): string {
  const flat = action.replace(/\s+/g, " ").trim();
  const safe = neutraliseCommentDelimiters(redactSecrets(flat));
  return safe.length > MAX_ACTION_LENGTH
    ? `${safe.slice(0, MAX_ACTION_LENGTH)}…`
    : safe;
}

/**
 * The public comment announcing the hold.
 *
 * @param prNumber - The merged PR whose closure block named the steps.
 * @param actions - The external steps, untrusted agent text.
 * @param blocked - True when the issue is also blocked on another issue.
 * @param requiredChecks - The checks waited on, given only when every hold line
 *   names one (Issue #6334), so the hold releases itself.
 */
export function buildExternalActionHoldComment(
  prNumber: number,
  actions: readonly string[],
  blocked: boolean,
  requiredChecks: readonly string[] = [],
): string {
  const bullets = actions.map((a) => `- ${sanitiseAction(a)}`).join("\n");
  const names = requiredChecks.map((c) => `\`${sanitiseAction(c)}\``)
    .join(", ");
  const release = requiredChecks.length > 0
    ? `A repository administrator must make check(s) ${names} required on ` +
      `the default branch, keeping the other required checks and the bypass ` +
      `settings as they are. The worker checks that setting as it scans (this ` +
      `can take a few minutes to notice) and resumes the issue by itself once ` +
      `it is there; nobody needs to edit the issue. A trusted maintainer can ` +
      `also release it by deleting the ` +
      `\`Awaiting external action from #${prNumber}\` line(s) from the worker ` +
      `record block at the end of this issue's description.`
    : `Once the step is done, delete the line ` +
      `\`Awaiting external action from #${prNumber}\` from the worker record ` +
      `block at the end of this issue's description. When a trusted ` +
      `maintainer deletes it, the worker queues the issue again on its next ` +
      `scan and does not add the hold back for PR #${prNumber}; a deletion by ` +
      `anyone else is written back.`;
  return `${externalActionHoldMarker(prNumber)}\n` +
    `The worker is holding this issue: PR #${prNumber} merged, ` +
    `and what is left on this issue is an \`external:\` step no agent can ` +
    `take${blocked ? " or is blocked on another issue" : ""}, so claiming it ` +
    `again would only repeat a step that is not available. The external ` +
    `step(s) PR #${prNumber} names:\n\n${bullets}\n\n` +
    release;
}
