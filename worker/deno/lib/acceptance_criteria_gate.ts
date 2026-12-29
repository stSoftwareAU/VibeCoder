/**
 * Deterministic acceptance-criteria closure gate for PR summaries (Issue #518).
 *
 * The planner writes a `## Acceptance Criteria` checklist into every published
 * sub-issue (`prompts/planning/prompt.md`), and until now nothing downstream ever
 * read it back: the implementing run never saw the criteria as a target and the
 * PR summary never said which were met, so a reviewer had to re-derive them by
 * hand. The artefact was written and orphaned.
 *
 * `prompts/issue/prompt.md` closes the loop on the agent side — when the issue body
 * carries criteria, the PR summary must carry a `## Acceptance Criteria` block
 * assessing each one as `met` / `partial` / `missing`, with the file or test that
 * evidences it, a one-line reason for every gap, and an `unrequested` entry for
 * any change in the diff not traceable to the issue. A prose rule alone is a
 * quality escape (the same escape `failure_detection_gate.ts` closes on the
 * planner side), so this module is the deterministic check behind it: an
 * unexplained gap is a failure to surface, not a pass.
 *
 * The exported functions are pure — callers supply the Markdown, so parsing
 * and validation can be unit-tested without a network.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { fieldValue } from "./closure_entry_grammar.ts";
import { reviewBlockTemplateLines } from "./review_block_template.ts";

/** Statuses a criterion may be closed out with. */
export type CriterionStatus = "met" | "partial" | "missing";

/** Statuses that must name the evidence observed. */
const EVIDENCE_REQUIRED: CriterionStatus[] = ["met", "partial"];

/** Statuses that must carry a one-line reason for the gap. */
const REASON_REQUIRED: CriterionStatus[] = ["partial", "missing"];

/** One assessment entry parsed out of the PR summary's closure block. */
export interface ClosureEntry {
  /** `met` / `partial` / `missing`, or `unrequested` for a scope-creep entry. */
  status: CriterionStatus | "unrequested";
  /** Whether the entry names the evidence observed. */
  hasEvidence: boolean;
  /** Whether the entry carries a reason. */
  hasReason: boolean;
  /** The entry text, for failure messages. */
  text: string;
}

/** Verdict of the closure gate. */
export interface AcceptanceClosureResult {
  /** True when the issue body carries criteria, so the gate applies. */
  applicable: boolean;
  /** True when the gate passes (always true when it does not apply). */
  valid: boolean;
  /** Criteria found in the issue body. */
  criteria: string[];
  /** Assessment entries found in the PR summary's closure block. */
  entries: ClosureEntry[];
  /** One line per rule broken — empty when the gate passes. */
  problems: string[];
}

// A heading reading exactly "Acceptance Criteria". Used for the PR summary's
// closure block (`parseClosureEntries`), where a wider heading earlier in the
// summary must not shadow the real block (Issue #4107).
// Every heading tail here is `\s*(?::\s*)?$`, not `\s*:?\s*$`: two whitespace
// runs with only an optional `:` between them backtrack quadratically on a
// heading padded with spaces and then any other character (Issue #3164).
const ACCEPTANCE_HEADING_RE =
  /^\s{0,3}#{1,6}\s+acceptance\s+criteria\s*(?::\s*)?$/i;

// The same heading in an issue body, optionally preceded by up to five words
// (e.g. "Scope and acceptance criteria", Issue #4107). The prefix words
// (`[...]+\s+`) are non-whitespace runs separated by whitespace, so the pattern
// is bounded and has no overlapping quantifiers.
const ISSUE_ACCEPTANCE_HEADING_RE =
  /^\s{0,3}#{1,6}\s+(?:[a-z0-9&,/'.-]+\s+){0,5}acceptance\s+criteria\s*(?::\s*)?$/i;

// A grill-me "Accepted scope so far" heading (Issue #2562). Grill-me states the
// scope it settled under this heading rather than "Acceptance Criteria", so an
// issue refined by grill-me carried no criteria as far as this gate could see.
const ACCEPTED_SCOPE_HEADING_RE =
  /^\s{0,3}#{1,6}\s+accepted\s+scope(?:\s+so\s+far)?\s*(?::\s*)?$/i;

// A "Done when" heading (Issue #3486). An issue whose criteria sit under
// `## Done when` — rather than "Acceptance Criteria" or grill-me's
// "Accepted scope so far" — still states its scope, so the degraded-run guard
// must read it rather than treating the issue as stating no criteria.
const DONE_WHEN_HEADING_RE = /^\s{0,3}#{1,6}\s+done\s+when\s*(?::\s*)?$/i;

// A "Definition of done" heading (Issue #3761). stSoftwareAU/NEAT-AI#4061 stated
// its criteria here rather than under "Acceptance Criteria", so every gate keyed
// on extractAcceptanceCriteria treated it as stating none. Same tail as above.
const DEFINITION_OF_DONE_HEADING_RE =
  /^\s{0,3}#{1,6}\s+definition\s+of\s+done\s*(?::\s*)?$/i;

// Any markdown heading — used as the section boundary.
export const ANY_HEADING_RE = /^\s{0,3}#{1,6}\s+/;

// A top-level markdown list item: "- x", "* x", "1. x", optionally a checkbox.
// The text is `([^\n]*)` with no `$`, not `(.*)$`: `.` stops at a lone `\r`,
// and a failing tail split a padded item's spaces between `\s+` and `(.*)` in
// every possible way — quadratic in the run (Issue #3186).
export const LIST_ITEM_RE = /^\s{0,1}(?:[-*+]|\d+[.)])\s+([^\n]*)/;

// The leading checkbox of a task-list item, stripped from the criterion text.
export const CHECKBOX_RE = /^\[[ xX~]?\]\s*/;

/**
 * Extract a section body from a markdown document — by default the
 * `## Acceptance Criteria` section, matched strictly (no prefix words).
 *
 * @param heading - The heading that opens the section.
 * @returns the raw lines of the section, or `null` when no such heading exists.
 */
function extractSection(
  markdown: string,
  heading: RegExp = ACCEPTANCE_HEADING_RE,
): string[] | null {
  const range = closureSectionRange(markdown, heading);
  return range === null
    ? null
    : markdown.slice(range.start, range.end).split(/\r?\n/);
}

/** Raw offsets of the closure section body, excluding its headings. */
export function closureSectionRange(
  markdown: string,
  heading: { test(line: string): boolean } = ACCEPTANCE_HEADING_RE,
): { start: number; end: number } | null {
  let offset = 0;
  let start: number | null = null;
  for (const line of markdown.split("\n")) {
    if (start !== null && ANY_HEADING_RE.test(line)) {
      return { start, end: offset };
    }
    if (start === null && heading.test(line)) start = offset + line.length + 1;
    offset += line.length + 1;
  }
  return start === null
    ? null
    : { start: Math.min(start, markdown.length), end: markdown.length };
}

/**
 * Group a section's lines into top-level list items, each joined with its own
 * indented continuation lines.
 *
 * Continuations matter because an agent may put the evidence or the reason on a
 * nested bullet under the criterion rather than on the same line.
 */
function collectListItems(sectionLines: string[]): string[] {
  const items: string[] = [];
  let current: string[] | null = null;

  for (const line of sectionLines) {
    const match = line.match(LIST_ITEM_RE);
    if (match) {
      if (current) items.push(current.join(" "));
      current = [match[1]!.trim()];
      continue;
    }
    if (current && line.trim() !== "") {
      current.push(line.trim());
      continue;
    }
    if (current && line.trim() === "") {
      // A blank line ends the item but not the section.
      items.push(current.join(" "));
      current = null;
    }
  }
  if (current) items.push(current.join(" "));

  return items.filter((item) => item.trim() !== "");
}

/**
 * Extract the acceptance criteria stated in an issue body.
 *
 * Reads the list items under the `## Acceptance Criteria` heading, with any
 * task-list checkbox stripped. A heading ending in "acceptance criteria"
 * (e.g. `## Scope and acceptance criteria`) also counts (Issue #4107). When
 * that heading carries no list items, it falls back to the list under a
 * `## Definition of done` heading (Issue #3761).
 * An issue with neither — or with headings that carry no list items — has no
 * criteria, and the gate does not apply.
 *
 * @param issueBody - The raw issue body.
 * @returns The criterion texts, in body order (empty when there are none).
 */
export function extractAcceptanceCriteria(issueBody: string): string[] {
  // The exact heading wins, as before; the wider heading is only a fallback,
  // and an earlier prose heading that merely ends in the phrase must not hide
  // a later list, so every wider match is tried (Issue #4107).
  const exact = listItemsUnder(issueBody, ACCEPTANCE_HEADING_RE);
  if (exact.length > 0) return exact;
  const wider = firstListUnderAny(issueBody, ISSUE_ACCEPTANCE_HEADING_RE);
  if (wider.length > 0) return wider;
  return listItemsUnder(issueBody, DEFINITION_OF_DONE_HEADING_RE);
}

/**
 * Extract the scope an issue settled on (Issue #2562): its acceptance criteria
 * when it states them (the `## Acceptance Criteria` list, or the
 * `## Definition of done` list when there is none — Issue #3761), otherwise
 * the list under a grill-me `### Accepted scope so far` heading, otherwise the
 * list under a `## Done when` heading (Issue #3486).
 *
 * Deliberately separate from {@link extractAcceptanceCriteria}: the closure
 * gate keeps reading only the criteria list, and this wider reading is used
 * where a run's delivery is judged against everything the issue accepted — a
 * degraded run (`degraded_delivery.ts`).
 *
 * @param issueBody - The raw issue body.
 * @returns The scope items, in body order (empty when the issue states none).
 */
export function extractAcceptedScope(issueBody: string): string[] {
  const criteria = extractAcceptanceCriteria(issueBody);
  if (criteria.length > 0) return criteria;
  const acceptedScope = listItemsUnder(issueBody, ACCEPTED_SCOPE_HEADING_RE);
  if (acceptedScope.length > 0) return acceptedScope;
  return listItemsUnder(issueBody, DONE_WHEN_HEADING_RE);
}

/**
 * The checkbox-stripped list items under the first `heading` match that
 * carries any, or none. Unlike {@link listItemsUnder}, a matching heading with
 * no list items does not stop the search.
 */
function firstListUnderAny(markdown: string, heading: RegExp): string[] {
  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!heading.test(lines[i]!)) continue;
    const section: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      if (ANY_HEADING_RE.test(lines[j]!)) break;
      section.push(lines[j]!);
    }
    const items = stripCheckboxes(collectListItems(section));
    if (items.length > 0) return items;
  }
  return [];
}

function stripCheckboxes(items: string[]): string[] {
  return items.map((item) => item.replace(CHECKBOX_RE, "").trim())
    .filter((item) => item !== "");
}

/** The checkbox-stripped list items under `heading`, or none. */
function listItemsUnder(markdown: string, heading: RegExp): string[] {
  const section = extractSection(markdown, heading);
  if (section === null) return [];
  return stripCheckboxes(collectListItems(section));
}

// The status that opens an assessment entry, with any Markdown markers before it.
const ENTRY_STATUS_RE =
  /^[\s*_`]*(unrequested|partially(?:[\s*_`-]+met)?|partial|not[\s*_`-]+met|missing|met)\b/i;

/** Raw offset just past an entry's leading status word, or 0 when it has none. */
export function closureStatusEnd(entry: string): number {
  return entry.match(ENTRY_STATUS_RE)?.[0].length ?? 0;
}

/**
 * Match the entry's leading status, allowing Markdown emphasis/code markers.
 * Status words inside criterion prose or nested test descriptions are not an
 * assessment (for example, "a missing or unreadable value" in a negative test).
 * `partially` / `partially met` read as `partial`, `not met` as `missing`
 * (Issue #5053), so an unmet entry in another spelling is never dropped.
 */
function statusOf(entry: string): ClosureEntry["status"] | null {
  const match = entry.match(ENTRY_STATUS_RE);
  if (!match) return null;
  const word = match[1]!.toLowerCase();
  if (word.startsWith("partial")) return "partial";
  if (word.startsWith("not")) return "missing";
  return word as ClosureEntry["status"];
}

// The `evidence:` and `reason:` field patterns are shared with the
// independent-review gate and live in closure_entry_grammar.ts (Issue #4977),
// so both gates read a field by the same anchored grammar.

/** Whether a labelled field (`evidence:`, `reason:`) is present and filled. */
function hasFilledLabel(
  entry: string,
  label: "evidence" | "reason",
): boolean {
  return fieldValue(entry, label) !== null;
}

/**
 * Parse the `## Acceptance Criteria` closure block out of a PR summary.
 *
 * Only list items starting with a recognised status are treated as assessment
 * entries, so a prose lead-in above the list is ignored rather than mis-counted.
 *
 * @param prSummaryContent - The PR summary (or assembled PR body).
 * @returns The parsed entries, in summary order (empty when the block is absent).
 */
export function parseClosureEntries(prSummaryContent: string): ClosureEntry[] {
  const section = extractSection(prSummaryContent);
  if (section === null) return [];
  return entriesOf(section);
}

/**
 * A bundled companion's closure block heading, `## Acceptance Criteria for #N`
 * (Issue #6281). Group 1 is the issue number, compared after the match.
 */
const COMPANION_ACCEPTANCE_HEADING_RE =
  /^\s{0,3}#{1,6}\s+acceptance\s+criteria\s+for\s+#(\d{1,9})\s*(?::\s*)?$/i;

/**
 * Parse a bundled companion's own closure block, headed
 * `## Acceptance Criteria for #N`, out of a PR summary (Issue #6281).
 *
 * The lead issue's block keeps its exact `## Acceptance Criteria` heading, so
 * neither parser reads the other's entries: each issue in a bundle is checked
 * against its own criteria.
 *
 * @param prSummaryContent - The PR summary.
 * @param issueNumber - The companion issue.
 * @returns The parsed entries, or `null` when the summary has no block for it.
 */
export function parseCompanionClosureEntries(
  prSummaryContent: string,
  issueNumber: number,
): ClosureEntry[] | null {
  const lines = prSummaryContent.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const match = COMPANION_ACCEPTANCE_HEADING_RE.exec(lines[i]!);
    if (!match || Number(match[1]) !== issueNumber) continue;
    const collected: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      if (ANY_HEADING_RE.test(lines[j]!)) break;
      collected.push(lines[j]!);
    }
    return entriesOf(collected);
  }
  return null;
}

/**
 * Every closure block in a PR summary: the lead issue's and each bundled
 * companion's, with the raw offsets of its body and its parsed entries. As in
 * the parsers above, only the first block under each heading is read.
 *
 * @param prSummaryContent - The PR summary.
 * @returns The blocks found (empty when the summary has none).
 */
export function closureBlocks(
  prSummaryContent: string,
): { start: number; end: number; entries: ClosureEntry[] }[] {
  const companions = new Set<number>();
  for (const line of prSummaryContent.split("\n")) {
    const match = COMPANION_ACCEPTANCE_HEADING_RE.exec(line);
    if (match) companions.add(Number(match[1]));
  }
  const headings = [
    ACCEPTANCE_HEADING_RE,
    ...[...companions].map((issueNumber) => ({
      test: (line: string) =>
        Number(COMPANION_ACCEPTANCE_HEADING_RE.exec(line)?.[1]) === issueNumber,
    })),
  ];
  return headings.flatMap((heading) => {
    const range = closureSectionRange(prSummaryContent, heading);
    if (range === null) return [];
    const body = prSummaryContent.slice(range.start, range.end);
    return [{ ...range, entries: entriesOf(body.split(/\r?\n/)) }];
  });
}

/** The assessment entries among a closure section's list items. */
function entriesOf(section: string[]): ClosureEntry[] {
  const entries: ClosureEntry[] = [];
  for (const item of collectListItems(section)) {
    const text = item.replace(CHECKBOX_RE, "").trim();
    const status = statusOf(text);
    if (!status) continue;
    entries.push({
      status,
      hasEvidence: hasFilledLabel(text, "evidence"),
      hasReason: hasFilledLabel(text, "reason"),
      text,
    });
  }
  return entries;
}

/**
 * Verify that a PR summary closes out the issue's acceptance criteria.
 *
 * Rules, all deterministic:
 *   1. The issue has no criteria → the gate does not apply and passes.
 *   2. The summary must carry a `## Acceptance Criteria` block with at least one
 *      assessment entry per stated criterion.
 *   3. A `met` or `partial` entry must name its evidence (`evidence: …`).
 *   4. A `partial`, `missing` or `unrequested` entry must carry a one-line
 *      reason (`reason: …`) — an unexplained gap is a failure to surface.
 *
 * @param opts.issueBody - The issue body the run implemented.
 * @param opts.prSummaryContent - The PR summary content (or assembled PR body).
 */
export function validateAcceptanceClosure(opts: {
  issueBody: string;
  prSummaryContent: string;
}): AcceptanceClosureResult {
  const criteria = extractAcceptanceCriteria(opts.issueBody);
  if (criteria.length === 0) {
    return {
      applicable: false,
      valid: true,
      criteria,
      entries: [],
      problems: [],
    };
  }

  const entries = parseClosureEntries(opts.prSummaryContent);
  const problems: string[] = [];

  const assessments = entries.filter((e) => e.status !== "unrequested");
  if (assessments.length === 0) {
    problems.push(
      `the PR summary carries no \`## Acceptance Criteria\` closure block, but the issue states ${criteria.length} criteri${
        criteria.length === 1 ? "on" : "a"
      }`,
    );
  } else if (assessments.length < criteria.length) {
    problems.push(
      `only ${assessments.length} of ${criteria.length} acceptance criteria are assessed in the closure block`,
    );
  }

  for (const entry of entries) {
    const status = entry.status;
    if (
      status !== "unrequested" &&
      EVIDENCE_REQUIRED.includes(status) && !entry.hasEvidence
    ) {
      problems.push(
        `\`${status}\` entry names no evidence: "${entry.text}"`,
      );
    }
    const needsReason = status === "unrequested" ||
      REASON_REQUIRED.includes(status as CriterionStatus);
    if (needsReason && !entry.hasReason) {
      problems.push(
        `\`${status}\` entry carries no reason: "${entry.text}"`,
      );
    }
  }

  return {
    applicable: true,
    valid: problems.length === 0,
    criteria,
    entries,
    problems,
  };
}

/**
 * Build the issue comment reported when the closure block is missing or
 * malformed (Issue #4234): it is reported once in the session, the PR's
 * reviewer note carries what the completion re-run reports, and the PR is
 * raised anyway.
 *
 * Names every rule broken and restates the required shape, so the next attempt
 * can fix the summary without re-deriving the format.
 *
 * The shape printed is `REVIEW_BLOCK_TEMPLATE`, the same block the
 * independent-review gate prints, including its `## Standards Review` half:
 * that gate runs immediately after this one at the same chokepoint, so a
 * criteria block written from a template it rejects only trades one finding for
 * the next (Issue #751).
 */
export function buildClosureGateComment(
  result: AcceptanceClosureResult,
): string {
  const problems = result.problems.map((p) => `- ${p}`).join("\n");
  return [
    "⚠️ **Acceptance-criteria closure missing.** This issue states acceptance " +
    "criteria, so the PR summary should close each one out; any left unclosed " +
    "is named on the pull request, which is raised anyway:",
    "",
    problems,
    "",
    "Add a `## Acceptance Criteria` block to " +
    "`docs/archive/pr-summaries/pr-summary-<issue>.md` with one entry per " +
    "criterion, in this shape — the `## Standards Review` half is printed with " +
    "it because the independent-review check runs next and reports a criteria " +
    "block raised without it:",
    "",
    ...reviewBlockTemplateLines(),
  ].join("\n");
}
