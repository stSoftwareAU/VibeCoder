/**
 * Mixed-verification intake (Issue #5971).
 *
 * An issue whose acceptance criteria mix executable code or CI criteria with
 * post-release human or production verification criteria cannot be
 * implemented and closed as one unit: the verification cannot pass until the
 * code is deployed, so the implementing run either waits forever or closes the
 * issue on evidence it never had. At intake the worker moves the verification
 * criteria into a standalone evidence successor issue, which waits for the
 * deployment of the parent (`Requires deployment of #N`, parsed by
 * `deployment_prerequisites.ts`), and releases the claim so the next cycle
 * implements the now code-only issue.
 *
 * Pure-code and pure-evidence issues are never split. A pure post-release
 * evidence issue that sits in a milestone is instead removed from it (outcome
 * `detached`), so the milestone can roll up without it. A criterion phrased as a
 * precondition (`before activating`, `prior to switching on`, `until the owner
 * approves`, `unless`) or as an enablement gate (`stays disabled`, `disabled by
 * default`) gates a consequential step, so it stays in the code issue whatever
 * it verifies: the classifier never decides that a gate can wait for
 * deployment. A criterion that names approval, authorisation, sign-off,
 * enabling, activating or live trading is treated as a gate even without
 * precondition wording, so it fails closed to the code issue.
 *
 * The split is byte-preserving and exactly invertible
 * ({@link restoreSplitBody}), so the content-approval gate can recognise the
 * edited parent by its content rather than by who made the edit.
 *
 * An already-split body is admitted only when the successor it names is real:
 * intake reads that successor back and applies the same check as for a reused
 * one, so a hand-applied split with a bogus successor number asks the one
 * choice that settles it.
 *
 * A reused successor is trusted only when its body already carries the
 * parent's `Requires deployment of #N` and every criterion being moved;
 * otherwise the parent is left unchanged and the one unresolved choice is
 * asked on the issue ({@link renderSplitDecisionQuestion}), because only a
 * trusted person can settle it.
 *
 * Every function here is pure except {@link runMixedVerificationIntake}, which
 * takes its filing and editing effects as injected dependencies.
 *
 * Uses Australian English throughout (behaviour, recognised, organisation, etc.).
 */

import {
  ANY_HEADING_RE,
  CHECKBOX_RE,
  extractAcceptanceCriteria,
  LIST_ITEM_RE,
} from "./acceptance_criteria_gate.ts";
import { neutraliseCommentDelimiters } from "./agent_marker_neutralisation.ts";
import { extractDeploymentPrerequisites } from "./deployment_prerequisites.ts";
import type { RoutedIssueAction } from "./issue_routing_filing.ts";
import { stripWorkerRecordBlocks } from "./worker_record_block.ts";

/** How a single acceptance criterion is classified at intake. */
export type CriterionClass = "executable" | "post_release_evidence";

/** Maximum title length GitHub accepts comfortably for the successor. */
const SUCCESSOR_TITLE_MAX_CHARS = 200;

// A verification term. Literal alternation with one bounded `\b` on each end;
// no nested or overlapping quantifiers, so the pattern is ReDoS safe.
const VERIFICATION_TERM_RE =
  /\b(?:verif(?:y|ies|ied|ication)|confirm(?:s|ed)?|observ(?:e|es|ed|ation)|validat(?:e|es|ed|ion)|evidence|prove(?:s|n)?|sign-off|sign[ \t]+off|signoff|log[ \t]+in|login)\b/i;

// A post-release or real-world context. Each separator is a single bounded
// `[ \t]+` run, so no two quantifiers can overlap. The optional word after
// real/actual is a single `\w+` run followed by one `[ \t]+` run; the two are
// disjoint (a word character is never a space or tab), so it is ReDoS safe.
const POST_RELEASE_CONTEXT_RE = new RegExp(
  [
    String
      .raw`\bafter[ \t]+(?:the[ \t]+)?(?:deploy|deployment|deployed|release|merge)\b`,
    String.raw`\bpost(?:-|[ \t]+)(?:release|deploy|deployment)\b`,
    String.raw`\bonce[ \t]+(?:deployed|released|live)\b`,
    String.raw`\bin[ \t]+production\b`,
    String.raw`\bproduction[ \t]+(?:read|data|deployment|environment)\b`,
    String.raw`\blive[ \t]+(?:account|environment|client|system)\b`,
    String
      .raw`\b(?:real|actual)[ \t]+(?:\w+[ \t]+)?(?:account|client|user|broker|brokerage|device|login)\b`,
    String.raw`\b(?:is|are|was|were|been|gets?)[ \t]+deployed\b`,
    String.raw`\b(?:owner|operator)[ \t]+(?:verif|confirm|observ|check)\w*`,
  ].join("|"),
  "i",
);

// A precondition or enablement gate. A criterion that gates a later step
// (`before activating`, `prior to switching on`, `until the owner approves`,
// `unless`) is owed before that step, so it stays in the code issue whatever
// it verifies (PR #5974 review). Literal alternations with one bounded
// `[ \t]+` run each, so the pattern is ReDoS safe.
const ACTIVATION_GATE_RE =
  /\b(?:before|prior[ \t]+to|until|unless|pre-?conditions?|enablement)\b|\bstays?[ \t]+disabled\b|\bdisabled[ \t]+by[ \t]+default\b/i;

// A consequential approval or activation gate, whatever its wording (PR #5974
// review, second finding). "Live trading requires owner sign-off on the real
// broker account" gates an activation without saying before/until/unless, so
// the classifier fails closed: a criterion naming approval, authorisation,
// sign-off, enabling, activating, going live or live order flow is a gate and
// stays in the code issue. Literal alternations with at most one bounded
// `[ \t]+` run per alternative, so the pattern is ReDoS safe.
const CONSEQUENTIAL_GATE_RE =
  /\b(?:approv(?:al|e|es|ed)|authori[sz](?:ation|e|es|ed)|sign-?off|sign[ \t]+off|signs[ \t]+off|signed[ \t]+off|enabl(?:e|es|ed|ement)|activat(?:e|es|ed|ion)|switch(?:es|ed)?[ \t]+on|turn(?:s|ed)?[ \t]+on|go(?:es)?[ \t]+live|live[ \t]+(?:trading|orders)|order[ \t]+submission)\b/i;

// Automated or hermetic checks. These run in CI and stay executable.
const AUTOMATED_CHECK_RE =
  /\b(?:automated[ \t]+tests?|unit[ \t]+tests?|regression[ \t]+tests?|hermetic|fixtures?|synthetic|in[ \t]+ci)\b/i;

/**
 * Classify one acceptance criterion.
 *
 * A criterion is post-release evidence only when it names a verification term
 * AND a post-release or real-world context, AND it is neither a precondition
 * or activation gate (worded before/until/unless, or naming approval,
 * authorisation, sign-off, enabling, activating or live trading at all) nor an
 * automated check. Everything else stays executable, so the rule fails towards
 * keeping work in the code issue.
 *
 * @param text - One checkbox-stripped criterion, as `extractAcceptanceCriteria` returns it.
 */
export function classifyCriterion(text: string): CriterionClass {
  const evidence = VERIFICATION_TERM_RE.test(text) &&
    POST_RELEASE_CONTEXT_RE.test(text) &&
    !ACTIVATION_GATE_RE.test(text) &&
    !CONSEQUENTIAL_GATE_RE.test(text) &&
    !AUTOMATED_CHECK_RE.test(text);
  return evidence ? "post_release_evidence" : "executable";
}

/** The acceptance criteria of an issue body, split by classification. */
export interface MixedVerificationAssessment {
  /** True when the body carries both executable and post-release evidence criteria. */
  mixed: boolean;
  /** Criteria the code issue keeps, in body order. */
  executable: string[];
  /** Criteria that verify the deployed code, in body order. */
  evidence: string[];
}

/**
 * Assess an issue body's acceptance criteria for mixed verification.
 *
 * Reads the criteria with the existing `extractAcceptanceCriteria`. No criteria
 * list means nothing to split, so the body is not mixed.
 *
 * @param issueBody - The raw issue body.
 */
export function assessMixedVerification(
  issueBody: string,
): MixedVerificationAssessment {
  const executable: string[] = [];
  const evidence: string[] = [];
  for (const criterion of extractAcceptanceCriteria(issueBody)) {
    if (classifyCriterion(criterion) === "executable") {
      executable.push(criterion);
    } else {
      evidence.push(criterion);
    }
  }
  return {
    mixed: executable.length > 0 && evidence.length > 0,
    executable,
    evidence,
  };
}

/**
 * Whether every acceptance criterion of a body verifies deployed code: at least
 * one post-release evidence criterion and no executable one (Issue #5971).
 *
 * @param issueBody - The raw issue body.
 */
export function isPureEvidence(issueBody: string): boolean {
  const { evidence, executable } = assessMixedVerification(issueBody);
  return evidence.length > 0 && executable.length === 0;
}

/**
 * The comment that records why a pure-evidence issue left its milestone.
 *
 * @param milestone - The milestone the issue was removed from.
 * @param when - Where the removal happened, e.g. `at intake`.
 */
export function renderEvidenceDetachComment(
  milestone: string,
  when: string,
): string {
  return [
    `Removed from milestone '${milestone}' ${when} because every acceptance criterion verifies deployed code, and a milestone must not hold post-release verification that waits on its own rollup (Issue #5971).`,
    "",
    "- The issue body and criteria are unchanged.",
    "- The issue now runs outside the milestone, and the milestone can complete without it.",
  ].join("\n");
}

/**
 * Draft the evidence successor issue for a parent's verification criteria.
 *
 * The `Requires deployment of #N` line is what holds the successor until
 * production deployment evidence contains #N (`deployment_prerequisites.ts`).
 * The body must not carry `Depends on`: that phrase is satisfied when #N
 * closes, which would release the successor before the deployment.
 *
 * @param parentNumber - The number of the issue the criteria were split from.
 * @param parentTitle - The parent's title.
 * @param evidence - The post-release verification criteria, verbatim.
 */
export function buildEvidenceSuccessorDraft(
  parentNumber: number,
  parentTitle: string,
  evidence: readonly string[],
): { title: string; body: string } {
  const title = `Verify #${parentNumber} after deployment: ${parentTitle}`
    .slice(
      0,
      SUCCESSOR_TITLE_MAX_CHARS,
    );
  const paragraph =
    `Post-release verification split from #${parentNumber} at intake (Issue #5971); ` +
    `it checks the code #${parentNumber} delivers once deployed, so it waits for ` +
    `the deployment and never holds #${parentNumber}'s merge or release; it holds ` +
    "no code change; on a failed check, record the result and its limitations " +
    "here and raise a separate, narrowly scoped code issue for the fix, then " +
    "verify again.";
  const body = [
    paragraph,
    "",
    `Requires deployment of #${parentNumber}`,
    "",
    "## Acceptance Criteria",
    ...evidence.map((criterion) => `- ${criterion}`),
    "",
    `<!-- vibe-evidence-successor parent="#${parentNumber}" -->`,
  ].join("\n");
  return { title, body };
}

/** Whether a line continues the list item above it (indented or not, non-blank). */
function isContinuationLine(line: string): boolean {
  return line.trim() !== "" &&
    !LIST_ITEM_RE.test(line) &&
    !ANY_HEADING_RE.test(line);
}

/**
 * The checkbox-stripped, whitespace-joined text of the list item starting at
 * `lines[start]`, and the index just past its continuation lines.
 */
function readListItem(
  lines: readonly string[],
  start: number,
): { text: string; end: number } {
  const parts = [LIST_ITEM_RE.exec(lines[start]!)![1]!.trim()];
  let end = start + 1;
  while (end < lines.length && isContinuationLine(lines[end]!)) {
    parts.push(lines[end]!.trim());
    end++;
  }
  const text = parts.join(" ").replace(CHECKBOX_RE, "").trim();
  return { text, end };
}

/** Split text into lines that keep their terminators (`\n` or `\r\n`). */
function splitKeepingTerminators(text: string): string[] {
  return text === "" ? [] : text.split(/(?<=\n)/);
}

/** A line without its terminator. */
function lineContent(line: string): string {
  return line.replace(/\r?\n$/, "");
}

/** The prose sentence that follows the marker in the split note. */
function splitNoteProse(successorNumber: number): string {
  return `These criteria verify the deployed code and moved to #${successorNumber}, which waits for this issue's deployment. They are not this issue's merge or closure criteria, and none of them is verified yet.`;
}

/**
 * The exact head of the split note, up to and including the blank line that
 * precedes the moved criteria. `at` is `S1:C1,S2:C2`: the 0-based original line
 * index each moved group started at and its line count.
 */
function splitNoteHead(successorNumber: number, at: string): string {
  return `## Post-release verification (split out to #${successorNumber})\n\n` +
    `<!-- vibe-evidence-split successor="#${successorNumber}" at="${at}" -->\n` +
    `${splitNoteProse(successorNumber)}\n\n`;
}

// The split marker line. Anchored, with bounded digit runs and a bounded group
// count, so the pattern is ReDoS safe.
const SPLIT_MARKER_RE =
  /^<!-- vibe-evidence-split successor="#(\d{1,9})" at="(\d{1,6}:\d{1,4}(?:,\d{1,6}:\d{1,4}){0,99})" -->\r?$/gm;

/**
 * The split marker the worker wrote: the LAST match. The worker appends the
 * note after the body, so an earlier match is text the issue itself quotes (for
 * example a code span describing this feature). The byte-for-byte re-split in
 * {@link restoreSplitBody} still decides whether the body is a genuine split.
 */
function lastSplitMarker(body: string): RegExpMatchArray | null {
  const markers = [...body.matchAll(SPLIT_MARKER_RE)];
  return markers.at(-1) ?? null;
}

/**
 * Move the evidence criteria out of an issue body and onto a successor note.
 *
 * The split is byte-preserving and exactly invertible (see
 * {@link restoreSplitBody}). Each top-level list item (with its continuation
 * lines) whose text equals an evidence criterion, first occurrence each, is
 * removed verbatim, terminators included. The result is the remaining text,
 * then `\n\n`, then a marked note naming the successor and the original
 * position of each group, then the removed groups verbatim in ascending
 * original position. Machine-owned worker record blocks are not part of the
 * split: the split operates on the body without them and the block is kept
 * after the note. Fails closed: returns `null` when an evidence criterion is
 * not found, when the criteria the body still carries are not exactly the
 * executable ones in their original order, when there is nothing to move, or
 * when the record blocks are not a pure tail of the body.
 *
 * @param body - The raw issue body.
 * @param evidence - The post-release criteria to move, as extracted.
 * @param successorNumber - The number of the successor issue.
 */
export function splitCriteriaFromBody(
  body: string,
  evidence: readonly string[],
  successorNumber: number,
): string | null {
  const stripped = stripWorkerRecordBlocks(body);
  if (!body.startsWith(stripped)) return null;
  const split = splitStrippedBody(stripped, evidence, successorNumber);
  if (split === null) return null;
  return split + body.slice(stripped.length);
}

/** {@link splitCriteriaFromBody} over a body with no machine-owned blocks. */
function splitStrippedBody(
  body: string,
  evidence: readonly string[],
  successorNumber: number,
): string | null {
  if (evidence.length === 0) return null;
  const expected = extractAcceptanceCriteria(body);
  for (const criterion of evidence) {
    const at = expected.indexOf(criterion);
    if (at >= 0) expected.splice(at, 1);
  }

  const raw = splitKeepingTerminators(body);
  const lines = raw.map(lineContent);
  const pending = [...evidence];
  const kept: string[] = [];
  const groups: Array<{ start: number; count: number; raw: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    if (!LIST_ITEM_RE.test(lines[i]!)) {
      kept.push(raw[i]!);
      continue;
    }
    const item = readListItem(lines, i);
    const at = pending.indexOf(item.text);
    if (at >= 0) {
      pending.splice(at, 1);
      groups.push({
        start: i,
        count: item.end - i,
        raw: raw.slice(i, item.end).join(""),
      });
      i = item.end - 1;
      continue;
    }
    kept.push(raw[i]!);
  }
  if (pending.length > 0) return null;

  const position = groups.map((g) => `${g.start}:${g.count}`).join(",");
  const result = `${kept.join("")}\n\n${
    splitNoteHead(successorNumber, position)
  }${groups.map((g) => g.raw).join("")}`;

  const actual = extractAcceptanceCriteria(result);
  if (actual.length !== expected.length) return null;
  if (actual.some((criterion, index) => criterion !== expected[index])) {
    return null;
  }
  return result;
}

/**
 * The inverse of {@link splitCriteriaFromBody}: the body a split was made from,
 * or `null` when `body` is not exactly a split this module would have produced.
 *
 * This is the only text the content-approval gate lets differ from the approved
 * body (`content_approval_tracker.ts`). It is accepted by content, never by who
 * edited it: the accepted body is a deterministic function of the approved body
 * and the successor number. The note is parsed back into the original body,
 * then every step is verified: the restored body is still mixed, the criteria
 * the classifier calls evidence are exactly the moved groups in order, and
 * re-splitting the restored body reproduces `body` byte for byte. Moving an
 * executable criterion into a forged note, or editing anything else, fails that
 * last check. A classifier change between the split and the verification makes
 * the check fail closed, so the ordinary editor check applies.
 *
 * @param body - A body with machine-owned record blocks already stripped.
 */
export function restoreSplitBody(body: string): string | null {
  const marker = lastSplitMarker(body);
  if (marker === null) return null;
  const successorNumber = Number(marker[1]);
  const at = marker[2]!;

  const head = splitNoteHead(successorNumber, at);
  const headAt = body.indexOf(head);
  if (headAt < 2 || body.slice(headAt - 2, headAt) !== "\n\n") return null;
  const remaining = body.slice(0, headAt - 2);
  const tailLines = splitKeepingTerminators(body.slice(headAt + head.length));

  const groups: Array<{ start: number; lines: string[] }> = [];
  let consumed = 0;
  let previousEnd = 0;
  for (const part of at.split(",")) {
    const [startText, countText] = part.split(":");
    const start = Number(startText);
    const count = Number(countText);
    if (count < 1 || start < previousEnd) return null;
    if (consumed + count > tailLines.length) return null;
    groups.push({ start, lines: tailLines.slice(consumed, consumed + count) });
    consumed += count;
    previousEnd = start + count;
  }
  if (consumed !== tailLines.length) return null;

  const restored = splitKeepingTerminators(remaining);
  for (const group of groups) {
    if (group.start > restored.length) return null;
    restored.splice(group.start, 0, ...group.lines);
  }
  const original = restored.join("");

  const movedTexts: string[] = [];
  for (const group of groups) {
    const contents = group.lines.map(lineContent);
    if (!LIST_ITEM_RE.test(contents[0]!)) return null;
    movedTexts.push(readListItem(contents, 0).text);
  }
  const assessment = assessMixedVerification(original);
  if (!assessment.mixed) return null;
  if (
    assessment.evidence.length !== movedTexts.length ||
    assessment.evidence.some((text, index) => text !== movedTexts[index])
  ) {
    return null;
  }
  const resplit = splitCriteriaFromBody(
    original,
    assessment.evidence,
    successorNumber,
  );
  return resplit === body ? original : null;
}

/** Injected effects for {@link runMixedVerificationIntake}. */
export interface MixedVerificationIntakeDeps {
  /** File the successor (or reuse an existing one) and report what happened. */
  fileSuccessor(
    draft: { title: string; body: string },
  ): Promise<{ action: RoutedIssueAction; number: number | null }>;
  /**
   * Record that this intake filed `draft` as issue `number`, so the worker may
   * start it after deployment without a label. Must not throw.
   */
  attestSuccessor?(
    number: number,
    draft: { title: string; body: string },
  ): Promise<void>;
  /** Read an issue's current body (the reused successor's). */
  readIssueBody(issueNumber: number): Promise<string>;
  /** Replace the parent issue's body. */
  editIssueBody(body: string): Promise<void>;
  /** Remove the issue from `milestone` and record why on the issue. */
  detachFromMilestone(milestone: string): Promise<void>;
  /** Post `question` on the issue once; a repeat of the same question is not posted again. */
  askDecision(question: string): Promise<void>;
}

/** The marker that opens the one-choice question the intake asks. */
const SPLIT_DECISION_MARKER = "vibe-mixed-verification-decision";

/**
 * The one choice a trusted person must make when an evidence successor does
 * not carry what the split needs (Issue #5971).
 *
 * The marker line is built from the two numbers only. `gap` quotes issue-body
 * criteria, which are untrusted, so comment delimiters are neutralised before
 * it is embedded.
 *
 * @param parentNumber - The issue whose criteria would move.
 * @param successorNumber - The evidence successor that falls short.
 * @param gap - What the successor lacks, from {@link reusedSuccessorGap}.
 * @param situation - `same_title` for a successor reused by title, `named`
 *   for one a split body already names.
 */
export function renderSplitDecisionQuestion(
  parentNumber: number,
  successorNumber: number,
  gap: string,
  situation: "same_title" | "named",
): string {
  const choices = situation === "same_title"
    ? [
      `- (a) make #${successorNumber} carry \`Requires deployment of #${parentNumber}\` and every verification criterion of this issue; or`,
      "- (b) remove those verification criteria from this issue's acceptance list, if they are owed elsewhere in a form you accept or are no longer wanted.",
    ]
    : [
      `- (a) make #${successorNumber} carry \`Requires deployment of #${parentNumber}\` and every moved criterion; or`,
      `- (b) undo the split on this issue, putting the moved criteria back in its acceptance list.`,
    ];
  return [
    `<!-- ${SPLIT_DECISION_MARKER} parent="${parentNumber}" successor="${successorNumber}" -->`,
    "**One choice is needed before this issue's verification criteria can be split out (Issue #5971)**",
    "",
    `This issue mixes code criteria with post-release verification. The verification belongs in evidence issue #${successorNumber}, which waits for this issue's deployment, but #${successorNumber} ${
      neutraliseCommentDelimiters(gap)
    }. The worker has left both issues unchanged, so every criterion is still owed by this issue.`,
    "",
    "Choose one:",
    ...choices,
    "",
    "No label change is needed: the worker re-checks on its next claim of this issue and continues with whichever is chosen.",
  ].join("\n");
}

/**
 * Why a reused successor cannot take the criteria being moved, or null when it
 * can (PR #5974 review).
 *
 * `fileRoutedIssue` reuses an owned open issue by title alone, and the title
 * names only the parent. A successor filed on an earlier attempt can therefore
 * lack a criterion added since, or carry another prerequisite; moving the
 * criteria out of the parent then would leave them owed by neither issue.
 *
 * @param successorBody - The reused successor's current body.
 * @param parentNumber - The parent the successor must wait for.
 * @param evidence - The criteria about to be moved, as extracted.
 */
export function reusedSuccessorGap(
  successorBody: string,
  parentNumber: number,
  evidence: readonly string[],
): string | null {
  if (!extractDeploymentPrerequisites(successorBody).includes(parentNumber)) {
    return `does not carry Requires deployment of #${parentNumber}`;
  }
  const carried = new Set(extractAcceptanceCriteria(successorBody));
  const missing = evidence.filter((criterion) => !carried.has(criterion));
  if (missing.length > 0) {
    return `lacks ${missing.map((criterion) => `"${criterion}"`).join(", ")}`;
  }
  return null;
}

/** The issue the intake runs on. */
export interface MixedVerificationIntakeInput {
  issueNumber: number;
  issueTitle: string;
  issueBody: string;
  /** The issue's milestone title; absent or empty means none. */
  milestone?: string;
}

/**
 * What the intake did. `rejected` always carries the error or refusal text.
 * `decision_needed` means an evidence successor falls short, the one choice
 * that settles it was asked on the issue, and nothing was changed.
 */
export type MixedVerificationIntakeOutcome =
  | { kind: "admitted" }
  | { kind: "split"; successor: number; action: RoutedIssueAction }
  | { kind: "detached"; milestone: string }
  | { kind: "decision_needed"; successor: number }
  | { kind: "rejected"; cause: string };

/**
 * Admit a body that is not mixed, after checking that a split body names a real
 * successor; a successor that falls short asks the one choice rather than
 * rejecting. A throw from `readIssueBody` or `askDecision` propagates to the
 * caller's handler.
 */
async function admitOrCheckSplit(
  input: MixedVerificationIntakeInput,
  deps: MixedVerificationIntakeDeps,
): Promise<MixedVerificationIntakeOutcome> {
  const stripped = stripWorkerRecordBlocks(input.issueBody);
  const restored = restoreSplitBody(stripped);
  if (restored === null) return { kind: "admitted" };
  const marker = lastSplitMarker(stripped)!;
  const successor = Number(marker[1]);
  const gap = reusedSuccessorGap(
    await deps.readIssueBody(successor),
    input.issueNumber,
    assessMixedVerification(restored).evidence,
  );
  if (gap === null) return { kind: "admitted" };
  const question = renderSplitDecisionQuestion(
    input.issueNumber,
    successor,
    gap,
    "named",
  );
  await deps.askDecision(question);
  return { kind: "decision_needed", successor };
}

/**
 * Split a mixed issue at intake, or admit it unchanged.
 *
 * Order matters: the successor is filed before the parent is edited, so a
 * failed edit leaves a successor that the next cycle reuses rather than a
 * parent whose criteria were moved to nothing. A reused successor is read
 * back first, and the parent is edited only when it already carries every
 * criterion being moved and the parent's deployment prerequisite; otherwise
 * the one choice is asked and the parent is left unchanged. Every other
 * refusal (filing, edit, move or read failure) is `rejected`.
 *
 * A body that is not mixed is admitted, unless it is exactly the split of a
 * mixed body ({@link restoreSplitBody}). Anyone with edit rights can apply that
 * split by hand with a bogus successor number, which would leave the moved
 * criteria owed by no real issue, so the named successor is read back and must
 * carry the parent's `Requires deployment of #N` and every moved criterion.
 * Otherwise the one choice is asked on the issue and the body is left
 * unchanged. A plain code-only body never reads a successor.
 *
 * A body that is pure post-release evidence and sits in a milestone is removed
 * from that milestone, because a milestone must not hold verification that
 * waits on its own rollup; a failure of the removal or of its comment rejects
 * the issue.
 *
 * @param input - The issue being admitted.
 * @param deps - The filing, editing and milestone removal effects.
 */
export async function runMixedVerificationIntake(
  input: MixedVerificationIntakeInput,
  deps: MixedVerificationIntakeDeps,
): Promise<MixedVerificationIntakeOutcome> {
  try {
    const assessment = assessMixedVerification(input.issueBody);
    if (!assessment.mixed) {
      if (
        isPureEvidence(input.issueBody) && input.milestone !== undefined &&
        input.milestone !== ""
      ) {
        await deps.detachFromMilestone(input.milestone);
        return { kind: "detached", milestone: input.milestone };
      }
      return await admitOrCheckSplit(input, deps);
    }

    const draft = buildEvidenceSuccessorDraft(
      input.issueNumber,
      input.issueTitle,
      assessment.evidence,
    );
    const filed = await deps.fileSuccessor(draft);
    if (
      (filed.action !== "created" && filed.action !== "reused") ||
      filed.number === null
    ) {
      return {
        kind: "rejected",
        cause: `evidence successor was ${filed.action} with number ${
          filed.number ?? "none"
        }; expected created or reused with a number`,
      };
    }

    if (filed.action === "reused") {
      const gap = reusedSuccessorGap(
        await deps.readIssueBody(filed.number),
        input.issueNumber,
        assessment.evidence,
      );
      if (gap !== null) {
        const question = renderSplitDecisionQuestion(
          input.issueNumber,
          filed.number,
          gap,
          "same_title",
        );
        await deps.askDecision(question);
        return { kind: "decision_needed", successor: filed.number };
      }
    }

    const newBody = splitCriteriaFromBody(
      input.issueBody,
      assessment.evidence,
      filed.number,
    );
    if (newBody === null) {
      return {
        kind: "rejected",
        cause:
          "could not move the verification criteria out of the acceptance list",
      };
    }

    // Before the edit: a retry after a failed edit reuses the same issue. A
    // reused issue whose text differs from the draft fails the later check.
    await deps.attestSuccessor?.(filed.number, draft);
    await deps.editIssueBody(newBody);
    return {
      kind: "split",
      successor: filed.number,
      action: filed.action,
    };
  } catch (err) {
    return {
      kind: "rejected",
      cause: err instanceof Error ? err.message : String(err),
    };
  }
}
