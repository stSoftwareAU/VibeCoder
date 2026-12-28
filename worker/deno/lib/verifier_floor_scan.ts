/**
 * Deterministic floor scan for the pre-PR verifier (Issue #6277).
 *
 * Between 1 and 27 Dec 2026 the fleet reviewer sent back fleet PRs for three
 * kinds of defect a program can point at, all of which the pre-PR verifier had
 * passed:
 *
 * - `recorder-assertion`: a test asserts a call, read or request recorder
 *   (`assertEquals(fake.successorReads, [])`, `assert(requestedUrls.every(…))`)
 *   rather than an outcome (PRs #5974, #5967). `CODING-STANDARDS.md`
 *   refuses it under **Dummy tests and "how" tests are refused** and **Fake
 *   the external service, do not assert the request**.
 * - `shared-temp`: a test names the shared temp directory or a host-shared
 *   state directory (`/tmp/…`, `TMPDIR`, `sharedTmpStateDir`,
 *   `defaultLabelCacheDir`) rather than a directory it created (PRs #5980,
 *   #5901); **Never let a unit test inherit the host's state**.
 * - `bounded-listing`: source code asks for a capped listing (`--limit`, or a
 *   listing helper given a bare count), which comes back truncated without
 *   saying so (PR #5995).
 *
 * Each hit becomes a checklist item the verifier must answer, exactly as the
 * dummy-test scan's notes do, so an unanswered or `missing` item blocks. They
 * are items, not findings, because each pattern has a correct use the diff
 * alone cannot tell apart (an outcome store named `…Requests`, a `/tmp/`
 * string that never touches the filesystem, a listing whose saturation is
 * checked). Only added lines are read; comment lines are skipped. Every
 * pattern is linear.
 *
 * Only the verifier applies it. The fleet reviewer is unchanged.
 *
 * Australian English throughout.
 *
 * @module
 */

import type { CapabilityReview } from "./capability_security_guidance.ts";
import { maskSource, parseHunks } from "./dummy_test_scan.ts";
import { inlineSafe } from "./review_checklists.ts";

/** The checklist id the items are reported under. */
export const VERIFIER_FLOOR_CHECKLIST = "verifier-floor-scan";

export type VerifierFloorKind =
  | "recorder-assertion"
  | "shared-temp"
  | "bounded-listing";

/** One item per file and kind; `lines` are the added lines that matched. */
export interface VerifierFloorNote {
  file: string;
  lines: number[];
  kind: VerifierFloorKind;
}

/** At most this many items of each kind, so a huge diff stays readable. */
export const MAX_VERIFIER_FLOOR_NOTES = 10;
/** At most this many lines are named in one item. */
export const MAX_VERIFIER_FLOOR_LINES = 5;

const CODE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TEST_PATH =
  /(?:^|\/)tests?\/|_test\.[a-z]+$|\.test\.[a-z]+$|\.spec\.[a-z]+$/i;

/** The first argument of an assertion, as a dotted path. */
const ASSERT_ARG =
  /\b(?:assert[A-Za-z]*|expect)\s*\(\s*(?:await\s+)?!?\s*([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*){0,8})/g;
/** A path segment that names a recorder of calls, reads or requests. */
const RECORDER_SEGMENT =
  /^(?:calls|callCount|callArgs|requests|requestedUrls|invocations|reads)$|[a-z](?:Calls|CallCount|Reads|Requests|RequestedUrls|Urls|Invocations)$/;

const SHARED_TEMP =
  /["'`]\/tmp\/|Deno\.env\.get\(\s*["']TMPDIR["']\s*\)|\$\{?TMPDIR\b|\bos\.tmpdir\(\)|\bsharedTmpStateDir\s*\(|\bdefaultLabelCacheDir\s*\(/;
const OWN_TEMP = /\bmakeTempDir(?:Sync)?\b|\bmktemp\b|\bmkdtemp/;
/**
 * A `--limit` flag, or a listing helper (`fetchAllIssues`, `listOpen…`) called
 * with a bare count of ten or more, as PR #5995's `fetchAllIssues(…, 200, …)`.
 */
const LIMIT_LISTING =
  /--limit\b|\b(?:fetch|list)[A-Z][\w$]*\s*\([^()]*?[,(]\s*\d{2,}\s*[,)]/;
/** An assertion whose argument starts on the next row. */
const OPEN_ASSERT = /\b(?:assert[A-Za-z]*|expect)\s*\(\s*$/;
const PAGINATED = /--paginate\b/;

function isCommentLine(text: string): boolean {
  return /^\s*(?:\/\/|\/?\*|#)/.test(text);
}

/** Scan a unified diff for the three floor patterns, on added lines only. */
export function scanVerifierFloors(diff: string): VerifierFloorNote[] {
  const notes: VerifierFloorNote[] = [];
  const count = new Map<VerifierFloorKind, number>();
  const add = (file: string, line: number, kind: VerifierFloorKind) => {
    const held = notes.find((x) => x.file === file && x.kind === kind);
    if (held) {
      if (!held.lines.includes(line)) held.lines.push(line);
      return;
    }
    const n = count.get(kind) ?? 0;
    if (n >= MAX_VERIFIER_FLOOR_NOTES) return;
    count.set(kind, n + 1);
    notes.push({ file, lines: [line], kind });
  };
  for (const hunk of parseHunks(diff)) {
    if (!CODE_FILE.test(hunk.file)) continue;
    const isTest = TEST_PATH.test(hunk.file);
    for (const [i, row] of hunk.lines.entries()) {
      if (!row.added || isCommentLine(row.text)) continue;
      if (isTest) {
        // An assertion opened at the end of the row reads its argument from
        // the next one, as PR #5967's `assert(\n requestedUrls.every(…))`.
        const next = hunk.lines[i + 1];
        const masked = maskSource(
          OPEN_ASSERT.test(row.text) && next ? row.text + next.text : row.text,
          "ts",
        );
        for (const m of masked.matchAll(ASSERT_ARG)) {
          const segments = m[1]!.split(/\??\./);
          if (segments.some((s) => RECORDER_SEGMENT.test(s))) {
            add(hunk.file, row.line, "recorder-assertion");
            break;
          }
        }
        if (SHARED_TEMP.test(row.text) && !OWN_TEMP.test(row.text)) {
          add(hunk.file, row.line, "shared-temp");
        }
      } else if (LIMIT_LISTING.test(row.text) && !PAGINATED.test(row.text)) {
        add(hunk.file, row.line, "bounded-listing");
      }
    }
  }
  return notes;
}

/** The checklist item text for one note. */
export function verifierFloorItem(note: VerifierFloorNote): string {
  const shown = note.lines.slice(0, MAX_VERIFIER_FLOOR_LINES).join(", ");
  const more = note.lines.length > MAX_VERIFIER_FLOOR_LINES
    ? ` and ${note.lines.length - MAX_VERIFIER_FLOOR_LINES} more`
    : "";
  const where = `${
    inlineSafe(note.file, 200).replace(/[^\w./ ()@+~[\]-]/g, "_")
  } line(s) ${shown}${more}`;
  switch (note.kind) {
    case "recorder-assertion":
      return `${where} assert(s) a recorder of calls, reads or requests: met only if each asserts an outcome the caller observes (the record a fake external service stored, a delivered message), not which calls or requests the code made, their count, order or text; such a "how" assertion is refused even beside an outcome assertion.`;
    case "shared-temp":
      return `${where} name(s) the shared temp directory or a host-shared state directory: met only if each is a string that never reaches the filesystem, or the test and the code it drives read, write and list only paths inside a directory the test created and removes; check the production defaults the test reaches (a cache or state directory derived from TMPDIR or from a sibling of the test's directory), not only this line.`;
    case "bounded-listing":
      return `${where} request(s) a \`--limit\` listing, which is truncated without notice: met only if the code paginates, or detects a full page and treats the result as incomplete; a capped listing read as complete, so an item past the cap is treated as absent, is missing.`;
  }
}

/** The notes as a checklist section that merges through `mergeCapabilityReview`. */
export function verifierFloorReview(
  notes: readonly VerifierFloorNote[],
): CapabilityReview {
  if (notes.length === 0) {
    return {
      markdown: "",
      state: { problem: null, expected: [] },
      retry: false,
    };
  }
  const items = notes.map(verifierFloorItem);
  return {
    markdown: [
      "### Verifier floor scan: patterns the fleet reviewer has refused",
      "",
      "The deterministic floor scan found added lines that match a defect the fleet reviewer has sent PRs back for: a test asserting a call or request recorder, a test reaching shared temp or host state, or a capped listing. Judge each one; read the code it reaches, and run it where that settles the question. Report EVERY item below in the reply `checklist` array as `met`, `missing` or `not applicable`, copying the checklist name and the item text exactly. Any `missing` item is also a blocking finding.",
      "",
      `Checklist \`${VERIFIER_FLOOR_CHECKLIST}\``,
      ...items.map((item, i) => `${i + 1}. ${item}`),
    ].join("\n"),
    state: {
      problem: null,
      expected: items.map((item) => ({
        checklist: VERIFIER_FLOOR_CHECKLIST,
        item,
      })),
    },
    retry: false,
  };
}
