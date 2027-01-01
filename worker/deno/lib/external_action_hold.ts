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
 * The line's sole effect is to make discovery skip the issue (it shares the
 * `isTimeDeferred` gate) until a trusted login deletes it — a denial, never a
 * path to unapproved work. The comment carries a marker so that, once a
 * trusted login has deleted the line, the worker does not add it back for the
 * same PR; a deletion by anyone else is written back.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { neutraliseCommentDelimiters } from "./agent_marker_neutralisation.ts";
import { redactSecrets } from "./secret_redaction.ts";
import {
  EXTERNAL_ACTION_HOLD_LINE,
  readWorkerRecordLines,
} from "./worker_record_block.ts";

/** Longest action text carried into the public comment. */
const MAX_ACTION_LENGTH = 500;

/** The `Awaiting external action from #<n>` line the record block carries. */
export function buildExternalActionHoldLine(prNumber: number): string {
  return `Awaiting external action from #${prNumber}`;
}

/**
 * The merged PR numbers named by hold lines in the body's machine-owned block.
 * A line outside the block does not count (the author-blind rule
 * `worker_record_block.ts` documents).
 */
export function externalActionHoldPrs(body: string): number[] {
  const prs: number[] = [];
  for (const line of readWorkerRecordLines(body)) {
    const match = EXTERNAL_ACTION_HOLD_LINE.exec(line);
    if (match) prs.push(Number(match[1]));
  }
  return prs;
}

/** True while the body's record block carries any external-action hold. */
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
 */
export function buildExternalActionHoldComment(
  prNumber: number,
  actions: readonly string[],
  blocked: boolean,
): string {
  const bullets = actions.map((a) => `- ${sanitiseAction(a)}`).join("\n");
  return `${externalActionHoldMarker(prNumber)}\n` +
    `The worker is holding this issue: PR #${prNumber} merged, ` +
    `and every criterion it left unmet is an \`external:\` step no agent can ` +
    `take${blocked ? " or is blocked on another issue" : ""}, so claiming it ` +
    `again would only repeat a step that is not available. The external ` +
    `step(s) PR #${prNumber} names:\n\n${bullets}\n\n` +
    `Once the step is done, delete the line ` +
    `\`Awaiting external action from #${prNumber}\` from the worker record ` +
    `block at the end of this issue's description. When a trusted ` +
    `maintainer deletes it, the worker queues the issue again on its next ` +
    `scan and does not add the hold back for PR #${prNumber}; a deletion by ` +
    `anyone else is written back.`;
}
