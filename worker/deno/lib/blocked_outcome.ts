/**
 * Detection of a "blocked on a dependency" agent outcome (Issue #222).
 *
 * The no-changes handler knew two shapes: *already complete* (close the issue)
 * and *analysis-only* (`needs-human` + release). A run that is neither — the
 * agent read the code, found the work genuinely blocked on another issue, and
 * said so — had nowhere to land. VibeCoder#222 records the result on
 * NEAT-AI-Backpropagation#94: the agent closed its own issue as `not planned`
 * and the worker then described a "## Blocked: …" answer as
 * "analysis-only / recommendation-only".
 *
 * A blocked run is a **deferral**, not a hand-off: the issue keeps its
 * discovery label, records `Depends on owner/repo#N`, and the dependency gate
 * (`isDependencyBlocked`) skips it until that dependency closes.
 *
 * This module holds the pure detection: given the agent's output, is it
 * blocked-shaped, and on what? The GitHub side lives in `blocked_deferral.ts`.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { extractDeploymentPrerequisites } from "./deployment_prerequisites.ts";
import { stripCodeSpans } from "./issue_dependencies.ts";
import { isClosingFence, parseFenceLine } from "./markdown_code_spans.ts";

/** One issue the run reported itself blocked on. */
export interface BlockedDependency {
  /** `owner/repo` when the reference names one; absent for a bare `#N`. */
  repo?: string;
  /** The dependency's issue number. */
  number: number;
  /**
   * Issue #5725: set only for a same-repo bare `#N` declared on a deployment
   * prerequisite line (`Requires deployment of #N` / `Depends on deployment of
   * #N`). The deferral then records `Requires deployment of #N`, which the
   * dependency gate holds until #N's code reaches the default branch, rather
   * than `Depends on #N`, which it releases as soon as #N closes.
   */
  deployment?: true;
}

/** A blocked-shaped agent outcome. */
export interface BlockedOutcome {
  /**
   * The dependency to defer on — the one the run *declared* on a
   * `Depends on` / `Blocked by` line, falling back to the first one named
   * anywhere in the section (Issue #1634).
   */
  dependency: BlockedDependency;
  /** Every dependency named, in the order they appear. */
  dependencies: BlockedDependency[];
  /** The agent's own words: the blocked section, trimmed and bounded. */
  reason: string;
}

/**
 * A line that opens a blocked section.
 *
 * Deliberately anchored to the start of a line so a passing mention ("this is
 * not blocked by anything") cannot trigger a deferral. Markdown heading
 * markers, list bullets and bold markers are skipped, so `## Blocked: …`,
 * `**Blocked**`, `- Depends on x/y#5` and a bare `Blocked by #5` all match.
 */
const BLOCKED_SECTION_RE =
  /^[ \t]*(?:[-*+]\s+)?(?:#{1,6}\s*)?(?:\*\*|__)?(?:blocked|depends\s+on)\b/i;

/**
 * A markdown heading that opens a `## Blocked:` section. The committed path
 * accepts only this documented shape, not a bullet or a passing mention
 * (Issue #3088 review).
 */
const BLOCKED_HEADING_RE = /^[ \t]*#{1,6}\s+(?:\*\*|__)?blocked\b/i;

/**
 * A line that *declares* the dependency — `Depends on …` / `Blocked by …`
 * (Issue #1634).
 *
 * Narrower than {@link BLOCKED_SECTION_RE} on purpose: a `## Blocked: …`
 * heading opens the section but does not name the dependency, and its one-line
 * summary routinely mentions the issue that *caused* the block. The heading
 * must therefore not match here — only the declaration the hand-off shape asks
 * the agent to end with.
 */
const DEPENDENCY_DECLARATION_RE =
  /^[ \t]*(?:[-*+]\s+)?(?:#{1,6}\s*)?(?:\*\*|__)?(?:depends\s+on|blocked\s+by)\b/i;

/**
 * A `Requires deployment of #N` declaration line (Issue #5725). Read only on
 * the no-changes shape: the committed path ({@link detectBlockedOutcome}'s
 * `declaredHeadingOnly`) keeps its pre-#5725 behaviour, so a run that
 * committed work is never deferred on a deployment line.
 */
const DEPLOYMENT_DECLARATION_RE =
  /^[ \t]*(?:[-*+]\s+)?(?:#{1,6}\s*)?(?:\*\*|__)?requires\s+deployment\s+of\b/i;

/** A markdown heading — where a blocked section ends. */
const HEADING_RE = /^[ \t]*#{1,6}\s/;

/** `owner/repo#N` or `#N`, anywhere in a line. */
const ISSUE_REF_RE =
  /(?:^|[\s(<[])(?:([A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+))?#(\d+)\b/g;

/** Longest reason quoted back into the deferral comment. */
const MAX_REASON_LENGTH = 1000;

/** How many lines after the opening line are read as part of the section. */
const MAX_SECTION_LINES = 20;

/** Case-insensitive `owner/repo` comparison. */
function sameRepo(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** Issue references named in `text`, in order, de-duplicated. */
function referencesIn(text: string): BlockedDependency[] {
  const found: BlockedDependency[] = [];
  const seen = new Set<string>();
  ISSUE_REF_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ISSUE_REF_RE.exec(text)) !== null) {
    const number = parseInt(match[2]!, 10);
    if (Number.isNaN(number)) continue;
    const repo = match[1];
    const key = `${(repo ?? "").toLowerCase()}#${number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({ ...(repo ? { repo } : {}), number });
  }
  return found;
}

/**
 * The blocked section of an agent's output: the opening line plus the lines
 * that follow it, up to the next heading or {@link MAX_SECTION_LINES}.
 */
function blockedSection(lines: readonly string[], start: number): string {
  const section: string[] = [lines[start] ?? ""];
  for (
    let i = start + 1;
    i < lines.length && section.length <= MAX_SECTION_LINES;
    i++
  ) {
    const line = lines[i]!;
    if (HEADING_RE.test(line)) break;
    section.push(line);
  }
  return section.join("\n").trim();
}

/**
 * Mark every line that is a fence or sits inside a fenced block.
 *
 * The section scan runs over the *original* lines so the reason can be quoted
 * verbatim (code spans and all), which means it must skip fenced content
 * itself — an example block containing `## Blocked:` is documentation. Uses
 * the shared fence rule in `markdown_code_spans.ts` (Issue #3313) — the same
 * rule `stripCodeSpans` applies — so the two agree on what is fenced: a
 * closer must use the opener's character, be at least as long, and carry no
 * info string. An unclosed fence fails safe, marking every line to the end
 * of the output as fenced.
 */
function fencedLines(lines: readonly string[]): boolean[] {
  const fenced: boolean[] = [];
  let opener: ReturnType<typeof parseFenceLine> = null;
  for (const line of lines) {
    if (opener === null) {
      const candidate = parseFenceLine(line);
      if (candidate) {
        opener = candidate;
        fenced.push(true);
        continue;
      }
      fenced.push(false);
      continue;
    }
    fenced.push(true);
    if (isClosingFence(line, opener)) opener = null;
  }
  return fenced;
}

/**
 * The dependency the run actually declared: the first non-self reference on a
 * `Depends on` / `Blocked by` line inside the section (Issue #1634).
 *
 * A run whose section explains the fault in prose ("the stub landed with
 * #588") and ends `Depends on #591` was deferred on #588, because the caller
 * took the first reference in the whole section. The declaration line is the
 * agent's own answer to "what blocks this", so it wins.
 *
 * @param strippedSection - The section with code spans and fences removed.
 * @param isSelf - Predicate marking the issue being worked, which is never its
 *   own dependency.
 * @param deployment - Read `Requires deployment of #N` / `Depends on
 *   deployment of #N` lines as deployment prerequisites (Issue #5725). False
 *   on the committed shape, which keeps its pre-#5725 behaviour.
 * @returns The declared dependency, or `undefined` when no declaration line
 *   names one.
 */
function declaredDependency(
  strippedSection: string,
  isSelf: (dep: BlockedDependency) => boolean,
  deployment: boolean,
): BlockedDependency | undefined {
  for (const line of strippedSection.split("\n")) {
    const declares = DEPENDENCY_DECLARATION_RE.test(line) ||
      (deployment && DEPLOYMENT_DECLARATION_RE.test(line));
    if (!declares) continue;
    const declared = referencesIn(line).find((dep) => !isSelf(dep));
    if (!declared) continue;
    // Issue #5725: on the no-changes shape, a same-repo reference on a
    // deployment prerequisite line is recorded as one, so the gate holds until
    // the code is deployed. The committed shape never sets the flag.
    if (
      deployment &&
      declared.repo === undefined &&
      extractDeploymentPrerequisites(line).includes(declared.number)
    ) {
      return { ...declared, deployment: true };
    }
    return declared;
  }
  return undefined;
}

/** Trim a reason to {@link MAX_REASON_LENGTH}, marking the cut. */
function boundReason(reason: string): string {
  return reason.length <= MAX_REASON_LENGTH
    ? reason
    : `${reason.slice(0, MAX_REASON_LENGTH - 1)}…`;
}

/**
 * Detect a blocked-on-a-dependency outcome in an agent's output.
 *
 * Requires **both** signals, so a passing mention of the word "blocked" never
 * defers an issue by itself:
 *   1. a line that opens a `Blocked` / `Depends on` section, and
 *   2. an issue reference (`owner/repo#N` or `#N`) naming something other than
 *      the issue being worked.
 *
 * Code spans and fenced blocks are stripped first (matching
 * `extractDependencyReferences`), so a `Depends on #5` quoted inside an
 * example is documentation, not a dependency.
 *
 * @param output - The agent's stdout for the run.
 * @param self - The issue being worked, so it is never its own dependency.
 * @param options.declaredHeadingOnly - Committed-path shape. Only a
 *   `## Blocked:` heading opens a section, and only a `Depends on` /
 *   `Blocked by` line names the dependency. The first-reference fallback
 *   does not defer a run that already committed (Issue #3088 review).
 * @returns The blocked outcome, or `undefined` when the output is not
 *   blocked-shaped.
 */
export function detectBlockedOutcome(
  output: string,
  self: { repo: string; issueNumber: number },
  options?: { declaredHeadingOnly?: boolean },
): BlockedOutcome | undefined {
  if (!output.trim()) return undefined;

  const lines = output.split("\n");
  const fenced = fencedLines(lines);
  for (let i = 0; i < lines.length; i++) {
    if (fenced[i]) continue;
    const opener = options?.declaredHeadingOnly
      ? BLOCKED_HEADING_RE
      : BLOCKED_SECTION_RE;
    if (!opener.test(lines[i]!)) continue;
    const section = blockedSection(lines, i);
    // The section is quoted back verbatim, but references are read from the
    // code-stripped text: a `Depends on #5` inside a fenced example is
    // documentation, not a dependency (matching `extractDependencyReferences`).
    const stripped = stripCodeSpans(section);
    const isSelf = (dep: BlockedDependency): boolean =>
      dep.number === self.issueNumber &&
      (dep.repo === undefined || sameRepo(dep.repo, self.repo));
    const dependencies = referencesIn(stripped).filter((dep) => !isSelf(dep));
    const declared = declaredDependency(
      stripped,
      isSelf,
      !options?.declaredHeadingOnly,
    );
    if (options?.declaredHeadingOnly) {
      if (!declared) continue;
      return {
        dependency: declared,
        dependencies,
        reason: boundReason(section),
      };
    }
    const first = dependencies[0];
    if (!first) continue;
    return {
      // The declared dependency wins; the first reference is the fallback for
      // a section that never states one (Issue #1634).
      dependency: declared ?? first,
      dependencies,
      reason: boundReason(section),
    };
  }
  return undefined;
}

/** Render a dependency as `owner/repo#N`, or `#N` for a same-repo reference. */
export function formatDependencyRef(dep: BlockedDependency): string {
  return `${dep.repo ?? ""}#${dep.number}`;
}

/**
 * The body line the dependency gate reads — `Depends on owner/repo#N`, or
 * `Requires deployment of #N` for a deployment prerequisite (Issue #5725).
 *
 * `extractDependencyReferences` / `isDependencyBlocked` parse exactly this
 * form, so a deferred issue is skipped by the next claim until the dependency
 * closes (or, for a deployment prerequisite, until its code is deployed).
 */
export function buildDependencyLine(dep: BlockedDependency): string {
  if (dep.deployment) {
    return `Requires deployment of ${formatDependencyRef(dep)}`;
  }
  return `Depends on ${formatDependencyRef(dep)}`;
}
