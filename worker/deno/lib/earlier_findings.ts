/** Per-finding review-fix evidence shared by the worker and fleet reviewer (#3784). */
export interface EarlierVerdict {
  index: number;
  /**
   * `blocked`: what is left waits on another open issue or an action no agent
   * can take. Recorded, never a gap, so it cannot hold the PR in a loop.
   */
  verdict: "fixed" | "partly" | "not fixed" | "blocked";
  note: string;
}

/** Preserve complete problem/Fix pairs; unfamiliar review formats stay whole. */
export function extractEarlierFindings(body: string): string[] {
  const findings: string[] = [];
  let lines: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    if (/^\*\*`[^`]+`\*\*:/.test(line) && lines.length > 0) {
      const text = lines.join("\n").trim();
      if (text) findings.push(text);
      lines = [];
    }
    lines.push(line);
  }
  const text = lines.join("\n").trim();
  if (text) findings.push(text);
  return findings;
}

/** Missing arrays are empty so the expectation check reports each omitted item. */
export function parseEarlierVerdicts(raw: unknown): EarlierVerdict[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error("earlierFindings must be an array");
  return raw.map((v) => {
    if (
      !v || !Number.isInteger(v.index) || v.index < 1 ||
      !["fixed", "partly", "not fixed", "blocked"].includes(v.verdict) ||
      typeof v.note !== "string" || v.note.trim() === ""
    ) throw new Error("invalid earlierFindings verdict");
    return { index: v.index, verdict: v.verdict, note: v.note };
  });
}

/** An earlier finding as the fleet log stores it; a gap also carries the finding it wraps. */
export interface EarlierFinding {
  file: string;
  line: number;
  problem: string;
  fix?: string;
  earlier?: EarlierFinding;
}

/** Opens the original finding inside a gap's text, so a gap quoted as text can be unwrapped. */
const ORIGINAL_MARKER = "Original finding: ";
const GAP_FILE = "(earlier review)";

/** Whether a finding is a structured gap carrying its original finding. */
export function isEarlierGap(
  finding: Pick<EarlierFinding, "file" | "earlier">,
): boolean {
  return finding.file === GAP_FILE && finding.earlier !== undefined;
}
const TEXT_GAP_FIX =
  "Resolve every ask in the original finding, including its Fix, in this change.";
const TEXT_GAP_FIX_TAIL = `\n\n**Fix:** ${TEXT_GAP_FIX}`;

/** The reviewer's verdict for this index, in words; no verdict and a duplicate are named too. */
function verdictText(matches: readonly EarlierVerdict[]): string {
  if (matches.length === 0) return "the reviewer returned no verdict for it";
  if (matches.length > 1) {
    return "the reviewer returned more than one verdict for it";
  }
  const v = matches[0]!;
  return `the reviewer's verdict is ${v.verdict}: ${v.note.trim()}`;
}

/**
 * A gap's own worker-written opening: bare (as this module writes `problem`)
 * or under the `(earlier review)` header a posted review gives it. Only a text
 * that starts this way is a gap; any other finding, or a review summary, that
 * merely quotes the marker is an original and stays whole (PR #4467 review).
 */
const GAP_TEXT_HEAD =
  /^(?:\*\*`\(earlier review\)`\*\*: )?Earlier finding \d+ is not independently verified as fixed \(/;
/** Closes the verdict in a gap's head and opens the quoted original. */
const GAP_TEXT_QUOTE = `). ${ORIGINAL_MARKER}`;

/** A gap carries the finding it wraps, never the wrapper, so it stays one level deep. */
function originalOf(finding: string | EarlierFinding): string | EarlierFinding {
  if (typeof finding === "string") {
    const head = GAP_TEXT_HEAD.exec(finding);
    if (!head) return finding;
    // The first quote opening after the head: an original that itself quotes
    // the marker is kept whole rather than cut at its own copy.
    const at = finding.indexOf(GAP_TEXT_QUOTE, head[0].length);
    if (at < 0) return finding;
    const quoted = finding.slice(at + GAP_TEXT_QUOTE.length);
    // A posted gap ends with its own generic Fix, then (as the last finding)
    // the review summary; reusing either would grow one per round.
    const tail = quoted.indexOf(TEXT_GAP_FIX_TAIL);
    return tail < 0 ? quoted : quoted.slice(0, tail);
  }
  return finding.file === GAP_FILE && finding.earlier
    ? originalOf(finding.earlier)
    : finding;
}

/** One posted finding as stable problem/Fix text; a gap yields its original. */
function repairFindingText(finding: string): string {
  const original = originalOf(finding) as string;
  // Posted findings end their Fix paragraph before the review summary and
  // checklist. Unknown formats stay whole so we never discard an unknown ask.
  const recognised = /^\*\*`[^`]+`\*\*:/.test(finding) ||
    GAP_TEXT_HEAD.test(finding);
  const fixAt = recognised ? original.indexOf("\n\n**Fix:** ") : -1;
  const end = fixAt < 0 ? -1 : original.indexOf("\n\n", fixAt + 2);
  const text = end < 0 ? original : original.slice(0, end);
  // The initial post uses a Markdown location; a repeated gap quotes the
  // same location as plain text with an em dash (earlierFindingGaps above).
  return text.replace(/^\*\*`([^`]+)`\*\*: /, "$1 — ")
    .replace(/\s+/g, " ").trim();
}

/** Stable problem/Fix text for retry identity; review verdicts are not new work. */
export function reviewRepairFindings(body: string): string[] {
  return extractEarlierFindings(body).map(repairFindingText).sort();
}

/**
 * Reviews needed before the babysitter stops repairing a finding that keeps
 * coming back. Each review that carries a finding forward as an
 * earlier-finding gap records one push that did not resolve it.
 */
export const PERSISTENT_FINDING_REVIEWS = 2;

/** A review as the persistence count needs it: its decision and its text. */
export interface ReviewForPersistence {
  state?: string | null;
  body?: string | null;
}

/** True for a review that carries a verdict; plain comments and drafts do not. */
export function isReviewDecision(state: string | null | undefined): boolean {
  return state !== "COMMENTED" && state !== "PENDING";
}

/**
 * Original findings the latest review still carries, after being carried
 * forward as gaps in at least `threshold` consecutive reviews.
 *
 * A finding that survives push after push is one the worker cannot resolve on
 * this branch: it needs work owned by another issue, an owner decision, or
 * scope the worker cannot reach. Repairing it again only burns time and
 * tokens, so the babysitter stops instead. A review that no longer carries a
 * finding (fixed, or superseded by an approval) ends its streak, so a finding
 * resolved earlier never holds a later round. Plain comments are not review
 * decisions and neither extend nor end a streak. The count reads the PR's own
 * review history, oldest first, so every fleet host reaches the same answer.
 */
export function persistentEarlierFindings(
  reviews: readonly ReviewForPersistence[],
  threshold = PERSISTENT_FINDING_REVIEWS,
): string[] {
  let streaks = new Map<string, number>();
  for (const review of reviews) {
    if (!isReviewDecision(review.state)) continue;
    const carried = new Set<string>();
    for (const finding of extractEarlierFindings(review.body ?? "")) {
      if (GAP_TEXT_HEAD.test(finding)) carried.add(repairFindingText(finding));
    }
    const next = new Map<string, number>();
    for (const text of carried) next.set(text, (streaks.get(text) ?? 0) + 1);
    streaks = next;
  }
  return [...streaks].filter(([, n]) => n >= threshold).map(([text]) => text)
    .sort();
}

/**
 * The code owes a blocking finding for each missing, duplicate or unresolved
 * verdict. The finding names the reviewer's verdict and note and quotes the
 * original finding as text (`file:line`, problem), with the original Fix
 * addressed to the fleet; the original also rides along as `earlier` data so
 * the next round unwraps it instead of nesting another layer (#4446).
 * `expected` entries are structured findings (fleet log) or the text of a
 * posted finding (the worker's PR-feedback path).
 */
export function earlierFindingGaps(
  expected: readonly (string | EarlierFinding)[],
  verdicts: readonly EarlierVerdict[],
): {
  file: string;
  line: number;
  problem: string;
  fix: string;
  earlier?: EarlierFinding;
}[] {
  return expected.flatMap((wrapped, offset) => {
    const index = offset + 1;
    const matches = verdicts.filter((v) => v.index === index);
    if (
      matches.length === 1 &&
      (matches[0]!.verdict === "fixed" || matches[0]!.verdict === "blocked")
    ) return [];
    const original = originalOf(wrapped);
    const head =
      `Earlier finding ${index} is not independently verified as fixed (${
        verdictText(matches)
      }). ${ORIGINAL_MARKER}`;
    if (typeof original === "string") {
      return [{
        file: GAP_FILE,
        line: 0,
        problem: `${head}${original}`,
        fix: TEXT_GAP_FIX,
      }];
    }
    const at = original.line > 0
      ? `${original.file}:${original.line}`
      : original.file;
    return [{
      file: GAP_FILE,
      line: 0,
      problem: `${head}${at} — ${original.problem}`,
      fix: original.fix?.trim() ||
        "Resolve every ask in the original finding in this change.",
      earlier: original,
    }];
  });
}
