/**
 * The worker's machine-owned record block in an issue body (Issue #1631).
 *
 * The deferral bookkeeping write (`blocked_deferral.ts`) appends
 * `Depends on owner/repo#N` to an approved issue body, and the
 * content-approval gate reads that as "content changed after approval" — the
 * fleet's own routine write tripping the control meant to catch tampering.
 *
 * Exempting the *author* would defeat the gate: a compromised agent runs as
 * exactly that login. So the exemption is scoped to the **edit**, not the
 * editor. The worker writes its bookkeeping inside a delimited block, and the
 * gate hashes the body with that block removed — but only when every line
 * inside it matches a strict machine grammar. The rule is author-blind:
 *
 * - anyone may write a block, and a block containing anything other than the
 *   permitted grammar is **not** stripped, so it is hashed like any other
 *   content and the gate fires;
 * - the only text that can ever be hidden from the gate is a
 *   `Depends on owner/repo#N` line, whose sole effect is to make the
 *   dependency gate *skip* the issue, or (Issue #2873) a
 *   `Deferred until YYYY-MM-DDTHH:MM:SSZ` line, whose sole effect is to make
 *   discovery skip the issue until that time, or (Issue #5725) a
 *   `Requires deployment of #N` line, whose sole effect is to make the
 *   dependency gate hold the issue until #N's code reaches the default branch
 *   (and lets the milestone deadlock scan raise a partial rollup of
 *   already-merged milestone work through the normal review and CI gates), or
 *   (Issue #6094) an `Awaiting external action from #N` line, whose sole effect
 *   is to make discovery skip the issue until a trusted login deletes the
 *   line. All four are denials, never a path to processing unapproved
 *   content — the direction the gate already fails in.
 *
 * Only the external-action hold line carries a free-form word: it may end with
 * a named required check, ``(required check `NAME`)`` (Issue #6334). It is
 * still only a denial. The name is compared with the checks GitHub really
 * requires on the default branch, and discovery does not pick the issue up
 * until they match or a trusted login deletes the line, so hidden text never
 * releases an issue unless it equals a configured check name.
 *
 * A pair of delimiters with only whitespace between them is what is left when
 * a person deletes the block's last line (Issue #6094). It hides no text, so
 * it is stripped like a block, and the next write reuses it.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { escapeRegExp } from "./regexp_escape.ts";

/** Opening delimiter of the machine-owned block. */
export const WORKER_RECORD_START = "<!-- vibe-worker-record-start -->";

/** Closing delimiter of the machine-owned block. */
export const WORKER_RECORD_END = "<!-- vibe-worker-record-end -->";

/**
 * The exact separator the worker writes between the body and the block.
 *
 * Stripping removes this separator along with the block, so the normalised
 * body is byte-identical to the body that was approved — including whatever
 * trailing newlines it carried. A greedier "any run of newlines" rule would
 * eat those too, and a baseline captured before the block existed would stop
 * matching.
 */
const BLOCK_SEPARATOR = "\n\n";

/**
 * The only line shapes permitted inside the block: the dependency line
 * `buildDependencyLine` writes, with or without an `owner/repo` prefix,
 * (Issue #2873) the time-deferral line `buildTimeDeferralLine` writes, and
 * (Issue #5725) the {@link REQUIRES_DEPLOYMENT_LINE} deployment prerequisite,
 * and (Issue #6094) the {@link EXTERNAL_ACTION_HOLD_LINE} external-action hold.
 */
const PERMITTED_LINE =
  /^Depends on (?:[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+)?#\d+$/;

/** Strict `Deferred until <ISO-8601 UTC>` line — no fractional seconds. */
const DEFERRED_UNTIL_LINE =
  /^Deferred until \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/**
 * Strict `Requires deployment of #N` line (Issue #5725), same-repo only (the
 * gate reads same-repo only). Its sole effect is to hold the issue until #N's
 * code reaches the default branch — a denial, never a path to unapproved work.
 */
const REQUIRES_DEPLOYMENT_LINE = /^Requires deployment of #\d+$/;

/**
 * The check-name grammar (Issue #6334): 1-100 characters, starting
 * alphanumeric, then letters, digits, space and `._/:(),+&[]-`, with no trailing
 * space (so no backtick, angle bracket or newline).
 */
const CHECK_NAME_PATTERN =
  /[A-Za-z0-9](?:[A-Za-z0-9 ._/:(),+&\[\]-]{0,98}[A-Za-z0-9._/:(),+&\[\]-])?/;

/** A whole string that is a check name the hold line may carry. */
export const REQUIRED_CHECK_NAME_RE = new RegExp(
  `^${CHECK_NAME_PATTERN.source}$`,
);

/** True when `name` fits {@link REQUIRED_CHECK_NAME_RE}. */
export function isRequiredCheckName(name: string): boolean {
  return REQUIRED_CHECK_NAME_RE.test(name);
}

/**
 * Strict `Awaiting external action from #N` line (Issue #6094), N being the
 * same-repo merged PR whose closure block left only `external:` criteria unmet,
 * or the issue itself for a no-change run (Issue #6334). It may end with the
 * required check being waited on; group 1 is N, group 2 the check name.
 * Its sole effect is to make discovery skip the issue until a trusted login
 * deletes the line, or the named check is required on the default branch — a
 * denial, never a path to unapproved work.
 */
export const EXTERNAL_ACTION_HOLD_LINE = new RegExp(
  "^Awaiting external action from #(\\d{1,9})" +
    `(?: \\(required check \`(${CHECK_NAME_PATTERN.source})\`\\))?$`,
);

/**
 * Matches a delimited block, capturing its content; tolerates CRLF. A pair with
 * only whitespace between its delimiters matches with no content (Issue
 * #6094). Content never spans another opening delimiter, so an opening
 * delimiter with no close of its own cannot swallow the block after it.
 */
function blockPattern(): RegExp {
  const start = escapeRegExp(WORKER_RECORD_START);
  const end = escapeRegExp(WORKER_RECORD_END);
  return new RegExp(
    `${start}(?:\\s*|\\r?\\n((?:(?!${start})[\\s\\S])*?)\\r?\\n)${end}`,
    "g",
  );
}

/** The block occurrences in `body`, in order. */
function findBlocks(
  body: string,
): { start: number; end: number; content: string }[] {
  const pattern = blockPattern();
  const found: { start: number; end: number; content: string }[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body)) !== null) {
    found.push({
      start: match.index,
      end: match.index + match[0].length,
      content: match[1] ?? "",
    });
  }
  return found;
}

/** True when every line inside a block is machine-written bookkeeping. */
export function isMachineOwnedContent(content: string): boolean {
  const lines = content.split("\n").map((line) => line.replace(/\r$/, ""));
  const meaningful = lines.filter((line) => line.trim() !== "");
  if (meaningful.length === 0) return false;
  return meaningful.every((line) =>
    PERMITTED_LINE.test(line) || DEFERRED_UNTIL_LINE.test(line) ||
    REQUIRES_DEPLOYMENT_LINE.test(line) ||
    EXTERNAL_ACTION_HOLD_LINE.test(line)
  );
}

/** True for the pair left when every line of a block was deleted. */
function isEmptiedBlock(content: string): boolean {
  return content.trim() === "";
}

/** Render the delimited block around the given bookkeeping lines. */
export function buildWorkerRecordBlock(lines: readonly string[]): string {
  return `${WORKER_RECORD_START}\n${lines.join("\n")}\n${WORKER_RECORD_END}`;
}

/**
 * The bookkeeping lines inside `body`'s machine-owned block, in order.
 *
 * Reads only the machine-owned block (Issue #2873): text outside the
 * delimiters, or inside a hand-written block wearing the same delimiters, is
 * never mistaken for worker-written bookkeeping.
 */
export function readWorkerRecordLines(body: string): string[] {
  const block = findBlocks(body).find((candidate) =>
    isMachineOwnedContent(candidate.content)
  );
  if (!block) return [];
  return block.content
    .split("\n")
    .map((entry) => entry.replace(/\r$/, "").trim())
    .filter((entry) => entry !== "");
}

/** Options accepted by {@link upsertWorkerRecordLine}. */
export interface UpsertWorkerRecordLineOptions {
  /**
   * Drop any existing block line matching this pattern before adding `line`
   * (Issue #2873). Lets a caller keep at most one line of a kind — a fresh
   * `Deferred until` replaces an earlier one rather than accumulating.
   */
  replaces?: RegExp;
}

/**
 * Add `line` to the body's machine-owned block, creating the block when the
 * body has none. An existing line is left alone rather than duplicated. When
 * the only block is a pair emptied by a deletion, it is filled in place (Issue
 * #6094).
 *
 * Otherwise only a block whose content is machine-owned is extended: a block
 * carrying anything else is somebody's hand-written text wearing the
 * delimiters, and the worker does not write into it.
 */
export function upsertWorkerRecordLine(
  body: string,
  line: string,
  options?: UpsertWorkerRecordLineOptions,
): string {
  const blocks = findBlocks(body);
  const block =
    blocks.find((candidate) => isMachineOwnedContent(candidate.content)) ??
      blocks.find((candidate) => isEmptiedBlock(candidate.content));
  if (!block) {
    return `${body}${BLOCK_SEPARATOR}${buildWorkerRecordBlock([line])}`;
  }
  let existing = block.content
    .split("\n")
    .map((entry) => entry.replace(/\r$/, "").trim())
    .filter((entry) => entry !== "");
  if (options?.replaces) {
    existing = existing.filter((entry) => !options.replaces!.test(entry));
  }
  if (existing.includes(line)) return body;
  return body.slice(0, block.start) +
    buildWorkerRecordBlock([...existing, line]) +
    body.slice(block.end);
}

/** How many characters of separator sit immediately before `start`. */
function separatorLength(body: string, start: number): number {
  for (const separator of ["\r\n\r\n", BLOCK_SEPARATOR]) {
    if (body.startsWith(separator, start - separator.length)) {
      return separator.length;
    }
  }
  return 0;
}

/**
 * Remove every machine-owned block from `body`, and every pair emptied by a
 * deletion, along with the separator the worker wrote before it, leaving all
 * other content byte-identical.
 *
 * A block carrying any other text is left in place, so it is
 * hashed like any other text and the content-approval gate still sees it.
 */
export function stripWorkerRecordBlocks(body: string): string {
  if (!body.includes(WORKER_RECORD_START)) return body;
  let out = "";
  let cursor = 0;
  for (const block of findBlocks(body)) {
    if (
      !isMachineOwnedContent(block.content) && !isEmptiedBlock(block.content)
    ) continue;
    const separator = separatorLength(body, block.start);
    out += body.slice(cursor, block.start - separator);
    cursor = block.end;
  }
  return out + body.slice(cursor);
}
