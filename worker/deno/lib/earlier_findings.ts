/** Per-finding review-fix evidence shared by the worker and fleet reviewer (#3784). */
import { scrubUntrustedText } from "./prompt_delimiter.ts";

export interface EarlierVerdict {
  index: number;
  /**
   * `blocked`: what is left waits on another open issue or an action no agent
   * can take. Recorded, never a gap, so it cannot hold the PR in a loop.
   */
  verdict: "fixed" | "partly" | "not fixed" | "blocked" | "disproved";
  note: string;
  /** Required for new disproofs; older persisted fixed/blocked records remain readable. */
  evidence?: EarlierDisproofEvidence;
}

interface SourceEvidence {
  file: string;
  quote: string;
}

export interface EarlierDisproofEvidence {
  finding: string;
  headSha: string;
  baseSha: string;
  /** Current contract in the trusted base tree. */
  contract: SourceEvidence;
  /** Relevant implementation/caller evidence in the reviewed head tree. */
  sources: SourceEvidence[];
}

function sourceEvidence(raw: unknown): SourceEvidence {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("invalid disproof source");
  }
  const s = raw as Record<string, unknown>;
  if (
    typeof s.file !== "string" || s.file.length > 512 ||
    s.file.includes("\\") ||
    Array.from(s.file).some((c) =>
      c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127
    ) ||
    s.file.split("/").some((part) => !part || part === "." || part === "..") ||
    typeof s.quote !== "string" || !s.quote.trim() || s.quote.length > 8000
  ) throw new Error("invalid disproof source");
  return { file: s.file, quote: s.quote };
}

function disproofEvidence(raw: unknown): EarlierDisproofEvidence {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("missing disproof evidence");
  }
  const e = raw as Record<string, unknown>;
  if (
    typeof e.finding !== "string" || !e.finding.trim() ||
    typeof e.headSha !== "string" || !/^[a-f0-9]{40}$/.test(e.headSha) ||
    typeof e.baseSha !== "string" || !/^[a-f0-9]{40}$/.test(e.baseSha) ||
    !Array.isArray(e.sources) || e.sources.length === 0 || e.sources.length > 16
  ) throw new Error("invalid disproof evidence");
  return {
    finding: e.finding,
    headSha: e.headSha,
    baseSha: e.baseSha,
    contract: sourceEvidence(e.contract),
    sources: e.sources.map(sourceEvidence),
  };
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
      !["fixed", "partly", "not fixed", "blocked", "disproved"].includes(
        v.verdict,
      ) ||
      typeof v.note !== "string" || v.note.trim() === ""
    ) throw new Error("invalid earlierFindings verdict");
    return {
      index: v.index,
      verdict: v.verdict,
      note: v.note,
      ...(v.verdict === "disproved"
        ? { evidence: disproofEvidence(v.evidence) }
        : {}),
    };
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

/** Same finding identity for posted text, fleet records and carried-forward gaps. */
function earlierFindingIdentity(
  finding: string | EarlierFinding,
): string {
  const original = originalOf(finding);
  if (typeof original === "string") return repairFindingText(original);
  const at = original.line > 0
    ? `${original.file}:${original.line}`
    : original.file;
  return repairFindingText(
    `**\`${at}\`**: ${original.problem}${
      original.fix ? `\n\n**Fix:** ${original.fix}` : ""
    }`,
  );
}

/**
 * What follows a finding's location in single-spaced text, past its Markdown
 * wrapping and the `:`, `—` or line break; null when the text opens with
 * another location.
 */
function afterLocation(
  text: string,
  at: Pick<EarlierFinding, "file" | "line">,
): string | null {
  const start = text.replace(/^(?:\*\*)?`?/, "");
  // A whole-file finding is stored with line 0, which a copy may carry.
  const withLine = `${at.file}:${at.line}`;
  const location = at.line > 0 || start.startsWith(withLine)
    ? withLine
    : at.file;
  if (!start.startsWith(location)) return null;
  const rest = start.slice(location.length);
  const mark = /^`?(?:[:—]\*\*|(?:\*\*)?(?: ?[:—])?) /.exec(rest);
  return mark ? rest.slice(mark[0].length) : null;
}

/** Drops an optional `Problem:` label, with any bold closing on either side of its colon. */
function withoutProblemLabel(text: string): string {
  return text.replace(/^(?:\*\*)?Problem(?::(?:\*\*)?|\*\*:) /, "");
}

/**
 * Whether a reviewer's copy names this finding. The fleet reviewer reads a
 * structured finding as a record, so it has no posted separators to copy
 * (#6137): those are formatting, while the location, problem and Fix must
 * match. A finding held as posted text is compared as posted.
 */
function copiesEarlierFinding(
  copy: string,
  finding: string | EarlierFinding,
): boolean {
  if (earlierFindingIdentity(copy) === earlierFindingIdentity(finding)) {
    return true;
  }
  const original = originalOf(finding);
  if (typeof finding === "string" || typeof original === "string") return false;
  const flat = (text: string) => text.replace(/\s+/g, " ").trim();
  // A copied gap record puts its own location before the text originalOf unwraps.
  const whole = flat(copy);
  const gap = withoutProblemLabel(
    afterLocation(whole, { file: GAP_FILE, line: 0 }) ?? "",
  );
  const text = originalOf(GAP_TEXT_HEAD.test(gap) ? gap : whole) as string;
  const rest = afterLocation(text, original);
  if (rest === null) return false;
  const problem = flat(original.problem);
  const fix = flat(original.fix ?? "");
  // A gap whose original has no Fix is recorded with the worker's own.
  const gapFix = !fix && isEarlierGap(finding) ? flat(finding.fix ?? "") : "";
  // The unstripped text too: the problem itself may open with `Problem:`.
  return [rest, withoutProblemLabel(rest)].some((body) => {
    if (!body.startsWith(problem)) return false;
    const tail = body.slice(problem.length);
    if (!fix && tail === "") return true;
    const label = /^ (?:\*\*)?Fix(?::(?:\*\*)?|\*\*:) /.exec(tail);
    const wanted = fix || gapFix;
    return label !== null && wanted !== "" &&
      tail.slice(label[0].length) === wanted;
  });
}

/**
 * The findings as the verifier's prompt shows them. `buildPrePrVerifierPrompt`
 * fences them as JSON, and that scrub rewrites text such as `${{ … }}`, so a
 * verifier can only copy the rewritten form. The verifier's own copy is never scrubbed:
 * the scrub is not idempotent. An entry whose shown text also stands for a
 * different finding (two secrets, one redaction placeholder) identifies
 * neither, and is null. If the scrub broke the JSON, only a raw copy matches.
 */
function shownFindings(
  expected: readonly (string | EarlierFinding)[],
): (string | EarlierFinding | null)[] {
  let shown: (string | EarlierFinding)[];
  try {
    shown = JSON.parse(scrubUntrustedText(JSON.stringify(expected)));
  } catch {
    return expected.map(() => null);
  }
  const raw = expected.map(earlierFindingIdentity);
  const keys = shown.map(earlierFindingIdentity);
  return shown.map((finding, i) =>
    keys.some((key, j) => key === keys[i] && raw[j] !== raw[i]) ? null : finding
  );
}

/**
 * Validate the independent reviewer's citations against immutable git objects.
 * This checks provenance, not the semantics of a rebuttal: the existing
 * independent reviewer must judge those. Never accept the implementer's note
 * as a verdict. Returned indices are local to this pass, never persisted proof.
 */
export async function verifiedEarlierDisproofs(
  expected: readonly (string | EarlierFinding)[],
  verdicts: readonly EarlierVerdict[],
  context: {
    headSha: string;
    baseSha: string;
    readSource: (sha: string, file: string) => Promise<string | null>;
  },
): Promise<ReadonlySet<number>> {
  const checked = new Set<number>();
  if (!verdicts.some((v) => v.verdict === "disproved")) return checked;
  const counts = new Map<number, number>();
  for (const v of verdicts) counts.set(v.index, (counts.get(v.index) ?? 0) + 1);
  const { headSha, baseSha } = context;
  const shown = shownFindings(expected);
  const contains = async (sha: string, source: SourceEvidence) => {
    const text = await context.readSource(sha, source.file);
    return text !== null &&
      text.replace(/\r\n/g, "\n").includes(source.quote.replace(/\r\n/g, "\n"));
  };
  for (const v of verdicts) {
    if (
      v.verdict !== "disproved" ||
      counts.get(v.index) !== 1
    ) continue;
    const finding = expected[v.index - 1];
    // Reparse injected/old records too: malformed evidence is unresolved.
    let e: EarlierDisproofEvidence;
    try {
      e = disproofEvidence(v.evidence);
    } catch {
      continue;
    }
    const asShown = shown[v.index - 1];
    if (
      !finding || !v.note.trim() || e.headSha !== headSha ||
      e.baseSha !== baseSha ||
      !(copiesEarlierFinding(e.finding, finding) ||
        (asShown && copiesEarlierFinding(e.finding, asShown))) ||
      !await contains(baseSha, e.contract)
    ) continue;
    let valid = true;
    for (const source of e.sources) {
      if (!await contains(headSha, source)) {
        valid = false;
        break;
      }
    }
    if (valid) checked.add(v.index);
  }
  return checked;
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
  independentlyDisproved: ReadonlySet<number> = new Set(),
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
      (matches[0]!.verdict === "fixed" || matches[0]!.verdict === "blocked" ||
        (matches[0]!.verdict === "disproved" &&
          independentlyDisproved.has(index)))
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

/**
 * Add the findings the code derives afresh at every head, posting each once
 * (#5791). One already carried as an earlier-finding gap stays as that gap,
 * which `persistentEarlierFindings` counts; copies beyond the number the code
 * found are dropped. File and problem identify a finding; the line only pairs
 * the same problem at several lines, since it can move between heads.
 */
export function withCodeOwedFindings<T extends EarlierFinding>(
  findings: readonly T[],
  owed: readonly T[],
): T[] {
  const same = (a: EarlierFinding, b: EarlierFinding) =>
    a.file === b.file && a.problem === b.problem;
  const unposted = [...owed];
  const kept = new Set<T>();
  // Pair each gap at its own line first, then at whatever line is left.
  for (const anyLine of [false, true]) {
    for (const gap of findings) {
      const original = gap.earlier;
      if (!original || !isEarlierGap(gap) || kept.has(gap)) continue;
      const at = unposted.findIndex((o) =>
        same(o, original) && (anyLine || o.line === original.line)
      );
      if (at < 0) continue;
      unposted.splice(at, 1);
      kept.add(gap);
    }
  }
  const surplus = (f: T) => {
    const original = f.earlier;
    return original !== undefined && isEarlierGap(f) && !kept.has(f) &&
      owed.some((o) => same(o, original));
  };
  return [...findings.filter((f) => !surplus(f)), ...unposted];
}
