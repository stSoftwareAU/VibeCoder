/**
 * What a babysitter repair publishes as the PR description (Issue #4637).
 *
 * The agent's proposal (`.babysitter-pr-body`) replaces the body the summary
 * sync built, and GitHub closes every issue the body names with a closing
 * keyword when the PR merges. A proposal that said `close #4674` over a
 * committed summary with an unmet criterion re-opened exactly the close that
 * the summary withholds (the #4716 regression).
 *
 * The guard decides whether the governing issue may be closed, from evidence
 * committed at the pushed head and from the proposal's own closure block, and
 * rewrites the proposal to match:
 *
 * ```mermaid
 * flowchart TD
 *     S["Summary committed at the pushed head"] --> M{"Unmet criterion or<br/>no committed summary?"}
 *     P["Proposal's own closure block<br/>(a missing or partial entry)"] --> M
 *     M -- yes --> W["Withhold: negated phrases become complete,<br/>closing keywords become Part of"]
 *     M -- no --> C["Keep the closing keyword, or add Closes #N<br/>unless the text has a closing keyword, or an explicit Part of, Ref, Refs, References, Related to or Relates to #N"]
 * ```
 *
 * The proposal is agent text. Its complete hidden `<!-- vibe-... -->` markers
 * are stripped, and every other HTML-comment delimiter in it is made inert by
 * the shared neutralisation, so an unclosed `<!--` cannot hide the lines the
 * guard appends. The live body's markers are appended in their place, so the
 * summary digest and the worker-issue marker keep reconciling. When the body
 * contains a fence delimiter, restored lines precede the proposal so no code
 * container can swallow them. No guessed closing fence is emitted. The
 * references restored are those GitHub honours in the live body (one line,
 * outside code, plain, colon or full-URL form) that the proposal does not
 * already close in such a form (Issue #5039). On a PR with no governing issue,
 * an issue the proposal explicitly declines is not restored either (Issue
 * #5723).
 *
 * Every function here is pure. The caller reads the live body and the summary
 * as committed at HEAD, never the working tree.
 *
 * Uses Australian English throughout (behaviour, organisation, etc.).
 */

import {
  CLOSING_KEYWORD_RE,
  COLON_CLOSE_RE,
  findOwedCriteria,
  type IssueIdentity,
  PART_OF_RE,
  URL_CLOSE_RE,
  withholdIssueClose,
} from "./missing_criterion_close_guard.ts";
import { maskMarkdownCode } from "./markdown_code_spans.ts";
import { neutraliseAgentMarkers } from "./agent_marker_neutralisation.ts";
import {
  closingKeywordLine,
  githubClosingReferences,
  hasGithubClosingReference,
  hasGithubColonOrUrlClosingReference,
  maskCodeWithPlaceholder,
} from "./pr_body.ts";
import { issueNumberFromMarker } from "./pr_body_sync.ts";
import { issueNumberFromBranch } from "./issue_branch_candidates.ts";

/** GitHub's pull request body limit, in characters (Issue #4359). */
export const PR_BODY_LIMIT = 65_536;

/**
 * `Refs #N`, `Ref #N`, `References #N`, `Related to #N` or `relates to #N` (or
 * `owner/repo#N`): an explicit reference that does not close the issue. No two
 * quantifiers can match the same text: `refs?` and `references?` part on the
 * letter after `ref`, and each separator run is followed by a literal or a
 * non-space character.
 */
const NON_CLOSING_REF_RE =
  /(^|[^\w/])(?:refs?|references?|relat(?:ed|es)\s+to)(?::\s*|\s+)(?:([a-z0-9_.-]+\/[a-z0-9_.-]+))?#(\d+)\b/gi;

/** Opens every HTML comment, a hidden marker included. */
const COMMENT_OPENER = "<!--";

/** Closes every HTML comment, a hidden marker included. */
const COMMENT_CLOSER = "-->";

/** The name a worker marker opens with, after `<!--` and optional whitespace. */
const MARKER_NAME_PREFIX = "vibe-";

/** One whitespace character, as `\s` matches it. */
const WHITESPACE_RE = /\s/;

/**
 * A negated closing phrase such as "does not close #N". GitHub still reads it
 * as a closing reference, so its keyword is replaced by `complete`. Groups:
 * the negation, the rest of the reference from its whitespace onward, the
 * optional repository qualifier, and the issue number.
 *
 * No two quantifiers overlap: the negation and the keyword are fixed words,
 * and the qualifier's two runs are split by a literal `/`, so a hostile run
 * is read in linear time.
 */
const NEGATED_CLOSE_RE =
  /((?:\bnot|\bnever|\bcannot|n['’]t|\bno\s+longer)\s+)(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(\s+(?:([a-z0-9_.-]+\/[a-z0-9_.-]+))?#(\d+)\b)/gi;

/** Any `#N` reference, whether same-repository or qualified. */
const ISSUE_MENTION_RE = /(?<![\w./-])(?:([\w.-]+\/[\w.-]+))?#(\d+)\b/g;

/** Inputs to {@link guardPrBodyProposal}. */
export interface PrBodyGuardInput {
  /** The agent's proposed description, or undefined when it proposed none. */
  proposal: string | undefined;
  /** The body after the summary sync: the source of the markers and of the closing references. */
  liveBody: string;
  /** The summary committed at the pushed head, or undefined when none is committed. */
  summary: string | undefined;
  /** The pull request's repository, `owner/name`. */
  repo: string;
  /**
   * The pull request's head branch. A worker branch (`issue-N-...`) names the
   * governing issue when the live body has lost its worker marker.
   */
  headRefName: string;
}

/**
 * The issue a repair's description is governed by: the worker marker in the
 * live body, else the issue a worker branch (`issue-N-...`) names (Issue #4637).
 * A body with neither is an unrelated pull request.
 */
export function governingIssueNumber(
  liveBody: string,
  headRefName: string,
): number | undefined {
  return issueNumberFromMarker(liveBody) ??
    issueNumberFromBranch(headRefName) ?? undefined;
}

/** A closing reference as `gh pr view --json closingIssuesReferences` reports it. */
export interface ClosingIssueReference {
  number: number;
  repository?: { name: string; owner?: { login: string } };
}

/** A closing reference the body names. */
interface ClosingRef {
  /** `#N` for this repository, `owner/name#N` for another. */
  key: string;
  issueNumber: number;
  /** Whether the reference names an issue in this repository. */
  sameRepo: boolean;
  /** The reference as written, without the lead character. */
  text: string;
}

/**
 * Whether the governing issue may be closed. Absent evidence is not enough:
 * the committed summary must exist and must have no owed criterion (an
 * unmet unknown-evidence entry is not owed, Issue #6334). The close
 * is also withheld when the proposal carries its own owed criterion: a
 * `missing` or `partial` entry in its closure block, even when the committed
 * summary is fully met. The summary's own wording does not decide it: a fully
 * met summary gets `Closes #N` appended unless the proposal already has a
 * closing keyword or explicit non-closing reference for the issue. The
 * assembler also honours prose Part of with no parsed closure entries;
 * all-met entries still allow its append. The guard honours more references
 * the agent chose (`Part of #N`, `Ref #N`, `Refs #N`, `Refs: #N`, `References #N`,
 * `Related to #N` or `Relates to #N`). That can only leave the issue open,
 * never close it, and a proposal is data and not authority to close. A bare
 * mention of the issue is not a closing claim.
 *
 * @param input.summary - The summary committed at the pushed head.
 * @param input.proposal - The agent's proposed description, if any.
 */
export function isIssueCloseAllowed(input: {
  summary: string | undefined;
  proposal: string | undefined;
}): boolean {
  const { summary, proposal } = input;
  if (summary === undefined) return false;
  if (findOwedCriteria(summary).length > 0) return false;
  return proposal === undefined || findOwedCriteria(proposal).length === 0;
}

/**
 * Whether GitHub reports the issue as closed by the PR. A reference whose
 * repository is not given is taken to be this repository's.
 *
 * @param refs - `closingIssuesReferences` from `gh pr view`. The caller has
 *   checked that GitHub returned the field.
 * @param issueNumber - The issue to look for.
 * @param repo - The pull request's repository, `owner/name`.
 */
export function githubClosesIssue(
  refs: readonly ClosingIssueReference[],
  issueNumber: number,
  repo: string,
): boolean {
  return refs.some((ref) => {
    if (ref.number !== issueNumber) return false;
    const repository = ref.repository;
    if (repository === undefined) return true;
    const owner = repository.owner?.login;
    return owner === undefined ||
      `${owner}/${repository.name}`.toLowerCase() === repo.toLowerCase();
  });
}

/**
 * The description to publish for a repair's head (Issue #4637).
 *
 * With a proposal, the result is the proposal with its hidden markers
 * stripped, closing references to other issues restored, the governing issue
 * either kept (its close is allowed) or withheld (its close is not), and the
 * live body's markers appended. Only closing references GitHub honours in the
 * live body are restored: same line, outside code, in the plain, colon or
 * full-URL form. A reference is restored unless the proposal already closes the
 * issue in such a form or, on an unrelated PR, declines it; a line-wrapped or
 * code-split close in the proposal does not count as keeping one. Without a proposal, the live body is the base and
 * only the withholding (and its `Part of #N`) applies.
 *
 * When the body contains any fence delimiter, the restored block is placed
 * before it. Other bodies retain the trailing block layout (Issue #5039).
 *
 * The governing issue is the worker marker in the live body, else the issue the
 * worker branch names ({@link governingIssueNumber}). An unrelated PR, with
 * neither, gets the restored closing references except for an issue the
 * proposal explicitly declines: `Part of #N`, `Ref #N`, `Refs #N`,
 * `References #N`, `Related to #N`, `Relates to #N`, or a negated close such as
 * "does not close #N", whose keyword becomes `complete` (Issue #5723).
 *
 * @throws When the governing issue would still close, or the body is over the
 *   GitHub limit. The caller then leaves the reviews open.
 */
export function guardPrBodyProposal(input: PrBodyGuardInput): string {
  const { proposal, liveBody, summary, repo, headRefName } = input;
  const identity: IssueIdentity = { prRepo: repo, issueRepo: repo };
  const issueNumber = governingIssueNumber(liveBody, headRefName);
  let text = proposal === undefined ? liveBody : stripVibeMarkers(proposal);
  const appended: string[] = [];

  if (proposal !== undefined) {
    // With no governing issue there is no summary to decide a close, so the
    // proposal's explicit non-closing choice decides it: a negated close is
    // rewritten, and an issue it declines is not restored (Issue #5723).
    const declined = new Set<string>();
    if (issueNumber === undefined) {
      for (const negated of negatedCloseIssues(text, repo)) {
        text = withholdNegatedClose(text, negated, repo);
        declined.add(`#${negated}`);
      }
      for (const key of explicitNonClosingKeys(text, repo)) declined.add(key);
    }
    const kept = new Set(effectiveCloses(text, repo).map((ref) => ref.key));
    for (const ref of effectiveCloses(liveBody, repo)) {
      const governed = issueNumber !== undefined && ref.sameRepo &&
        ref.issueNumber === issueNumber;
      if (governed || kept.has(ref.key) || declined.has(ref.key)) continue;
      if (!appended.includes(ref.text)) appended.push(ref.text);
    }
  }

  let closeAllowed: boolean | undefined;
  if (issueNumber !== undefined) {
    closeAllowed = isIssueCloseAllowed({ summary, proposal });
    if (closeAllowed) {
      // A bare mention is not a closing claim: only a closing keyword, or an
      // explicit `Part of #N`, `Refs #N` or `Related to #N` the proposal chose,
      // stops the close being added.
      if (!namesClosingOrPartOf(text, issueNumber, repo)) {
        appended.unshift(`Closes #${issueNumber}`);
      }
    } else {
      text = withholdIssueClose(
        withholdNegatedClose(
          withholdColonAndUrlClose(text, issueNumber, repo),
          issueNumber,
          repo,
        ),
        issueNumber,
        identity,
      );
      if (!mentionsIssue(maskMarkdownCode(text), issueNumber, repo)) {
        appended.unshift(`Part of #${issueNumber}`);
      }
    }
  }

  const tail: string[] = [];
  if (appended.length > 0) tail.push(appended.join("\n"));
  if (proposal !== undefined) {
    const markers = liveVibeMarkers(liveBody);
    if (markers.length > 0) tail.push(markers.join("\n"));
  }
  const body = tail.length > 0
    ? /`{3}|~{3}/.test(text)
      ? `${tail.join("\n\n")}\n\n${text}`
      : `${text}\n\n${tail.join("\n\n")}`
    : text;

  if (issueNumber !== undefined && closeAllowed === false) {
    assertWithheld(body, issueNumber, repo);
  }
  if (body.length > PR_BODY_LIMIT) {
    throw new Error(
      `proposed PR description is ${body.length} characters; GitHub allows ${PR_BODY_LIMIT}`,
    );
  }
  return body;
}

/**
 * Remove every complete hidden vibe marker from agent text, then make every
 * other HTML-comment delimiter inert through the shared neutralisation, so an
 * unclosed `<!--` cannot hide what the guard appends (Issue #4637).
 *
 * Exported so the hostile-input tests can reach the scan directly: a body of
 * 30,000 openers cannot be published, so it cannot go through the guard.
 */
export function stripVibeMarkers(text: string): string {
  const kept: string[] = [];
  let at = 0;
  for (const [start, end] of completeVibeMarkerSpans(text)) {
    kept.push(text.slice(at, start));
    at = end;
  }
  kept.push(text.slice(at));
  return neutraliseAgentMarkers(kept.join("")).text.trimEnd();
}

/**
 * The hidden vibe markers the live body carries, each once, in the order of
 * their final occurrence. The footer follows any quoted summary text, so the
 * footer's marker stays the last of its kind (the reader takes the last).
 *
 * A marker quoted in a Markdown code span or block is not the worker's: the
 * scan runs over the masked body, which keeps every offset, and the marker
 * text is sliced from the original (Issue #4637).
 */
function liveVibeMarkers(body: string): string[] {
  const masked = maskMarkdownCode(body);
  const all = completeVibeMarkerSpans(masked).map(([start, end]) =>
    body.slice(start, end)
  );
  const seen = new Set<string>();
  const kept: string[] = [];
  for (let i = all.length - 1; i >= 0; i--) {
    if (seen.has(all[i]!)) continue;
    seen.add(all[i]!);
    kept.push(all[i]!);
  }
  return kept.reverse();
}

/**
 * The `[start, end)` offsets of every complete hidden vibe marker in `text`,
 * found in one left-to-right pass (Issue #4637).
 *
 * An opener is `<!--`, optional whitespace, then `vibe-` (case-insensitive).
 * Its marker runs to the first `-->` after the `vibe-`, as the regex this
 * replaced did. An opener with no `-->` after it has no marker, and no later
 * opener can have one either, so the scan stops there and the caller defuses
 * the rest. Each character is read a bounded number of times, so a hostile
 * run of openers cannot make the scan quadratic.
 */
function completeVibeMarkerSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let from = 0;
  for (;;) {
    const opener = text.indexOf(COMMENT_OPENER, from);
    if (opener === -1) break;
    const name = skipWhitespace(text, opener + COMMENT_OPENER.length);
    const isVibe =
      text.slice(name, name + MARKER_NAME_PREFIX.length).toLowerCase() ===
        MARKER_NAME_PREFIX;
    if (!isVibe) {
      from = opener + 1;
      continue;
    }
    const close = text.indexOf(
      COMMENT_CLOSER,
      name + MARKER_NAME_PREFIX.length,
    );
    if (close === -1) break;
    const end = close + COMMENT_CLOSER.length;
    spans.push([opener, end]);
    from = end;
  }
  return spans;
}

/** The first index at or after `from` that is not whitespace. */
function skipWhitespace(text: string, from: number): number {
  let at = from;
  while (at < text.length && WHITESPACE_RE.test(text[at]!)) at++;
  return at;
}

/**
 * Every closing reference GitHub honours in `text`: same line, outside code,
 * plain, colon or full-URL form (Issue #5039).
 */
function effectiveCloses(text: string, repo: string): ClosingRef[] {
  const repoKey = repo.toLowerCase();
  return githubClosingReferences(text, repo).map((ref) => {
    const sameRepo = ref.repository === repoKey;
    return {
      key: sameRepo
        ? `#${ref.issueNumber}`
        : `${ref.repository}#${ref.issueNumber}`,
      issueNumber: ref.issueNumber,
      sameRepo,
      text: text.slice(ref.start, ref.end),
    };
  });
}

/**
 * Every closing reference under the loose pattern: whitespace, a line break
 * included, between the keyword and `#N`. Only the withhold backstop uses it,
 * the conservative side; the guard's keep and restore decisions use
 * {@link effectiveCloses}.
 */
function closingRefs(masked: string, repo: string): ClosingRef[] {
  const refs: ClosingRef[] = [];
  for (const match of masked.matchAll(CLOSING_KEYWORD_RE)) {
    const issueNumber = Number(match[3]);
    if (!Number.isSafeInteger(issueNumber)) continue;
    const qualifier = match[2]?.toLowerCase();
    const sameRepo = qualifier === undefined ||
      qualifier === repo.toLowerCase();
    refs.push({
      key: `${sameRepo ? "" : qualifier}#${issueNumber}`,
      issueNumber,
      sameRepo,
      text: match[0].slice((match[1] ?? "").length),
    });
  }
  return refs;
}

/**
 * The keys (`#N` for this repository, `owner/name#N` for another) of every
 * issue the text names with an explicit non-closing reference outside code:
 * `Part of #N`, `Ref #N`, `Refs #N`, `References #N`, `Related to #N` or
 * `Relates to #N`.
 */
function explicitNonClosingKeys(text: string, repo: string): Set<string> {
  const masked = maskMarkdownCode(text);
  const repoKey = repo.toLowerCase();
  const keys = new Set<string>();
  for (
    const match of [
      ...masked.matchAll(PART_OF_RE),
      ...masked.matchAll(NON_CLOSING_REF_RE),
    ]
  ) {
    const qualifier = match[2]?.toLowerCase();
    const issueNumber = Number(match[3]);
    if (!Number.isSafeInteger(issueNumber)) continue;
    keys.add(
      qualifier === undefined || qualifier === repoKey
        ? `#${issueNumber}`
        : `${qualifier}#${issueNumber}`,
    );
  }
  return keys;
}

/**
 * Whether the text already settles the governing issue's close: a closing
 * keyword for it, an explicit `Part of #N`, or another explicit non-closing
 * reference (`Refs #N`, `Related to #N`). The plain keyword counts only when it
 * is on one line with its `#N` and outside code, as GitHub reads it (Issue
 * #4964), so `Closes\n#N` or ``Closes `x` #N`` does not settle the close. The
 * colon and full-URL forms count on the same terms (one line, outside code),
 * so `Closes:\n#N` does not settle it either. The references count only
 * when they name this repository (or no repository). A bare `#N`, or another
 * repository's `owner/repo#N`, settles nothing.
 */
function namesClosingOrPartOf(
  text: string,
  issueNumber: number,
  repo: string,
): boolean {
  return hasGithubClosingReference(text, issueNumber, repo) ||
    hasGithubColonOrUrlClosingReference(text, issueNumber, repo) ||
    explicitNonClosingKeys(text, repo).has(`#${issueNumber}`);
}

/** This repository's issues named in a negated close outside code, each once. */
function negatedCloseIssues(text: string, repo: string): number[] {
  const found = new Set<number>();
  for (const match of maskMarkdownCode(text).matchAll(NEGATED_CLOSE_RE)) {
    const qualifier = match[3]?.toLowerCase();
    if (qualifier !== undefined && qualifier !== repo.toLowerCase()) continue;
    const issueNumber = Number(match[4]);
    if (Number.isSafeInteger(issueNumber)) found.add(issueNumber);
  }
  return [...found];
}

/** Whether a masked body mentions `#N` in any form. */
function mentionsIssue(
  masked: string,
  issueNumber: number,
  repo: string,
): boolean {
  return [...masked.matchAll(ISSUE_MENTION_RE)].some((match) =>
    Number(match[2]) === issueNumber &&
    (match[1] === undefined || match[1].toLowerCase() === repo.toLowerCase())
  );
}

/**
 * Replace the keyword of each negated phrase that names the issue, so GitHub
 * no longer reads it as a closing reference. A phrase naming another
 * repository's issue is left alone.
 */
function withholdNegatedClose(
  text: string,
  issueNumber: number,
  repo: string,
): string {
  return text.replace(
    NEGATED_CLOSE_RE,
    (
      match: string,
      negation: string,
      rest: string,
      qualifier: string | undefined,
      num: string,
    ) => {
      if (Number(num) !== issueNumber) return match;
      if (
        qualifier !== undefined &&
        qualifier.toLowerCase() !== repo.toLowerCase()
      ) {
        return match;
      }
      return `${negation}complete${rest}`;
    },
  );
}

/**
 * The `[start, end)` offsets of each colon or full-URL closing phrase that
 * names `issueNumber` in `repo`, covering only the keyword and its separator
 * (Issue #4637). Phrases are found in the masked body, and a match that
 * reaches into code is skipped, so a phrase inside a code span or block is
 * never rewritten.
 */
function governingColonAndUrlCloses(
  text: string,
  issueNumber: number,
  repo: string,
): Array<[number, number]> {
  const masked = maskMarkdownCode(text);
  const repoKey = repo.toLowerCase();
  const spans: Array<[number, number]> = [];
  for (const match of masked.matchAll(COLON_CLOSE_RE)) {
    if (Number(match[4]) !== issueNumber) continue;
    const qualifier = match[3]?.toLowerCase();
    if (qualifier !== undefined && qualifier !== repoKey) continue;
    const span = proseSpan(text, masked, match, match[2]!.length);
    if (span) spans.push(span);
  }
  for (const match of masked.matchAll(URL_CLOSE_RE)) {
    if (Number(match[5]) !== issueNumber) continue;
    if (`${match[3]}/${match[4]}`.toLowerCase() !== repoKey) continue;
    const span = proseSpan(text, masked, match, match[2]!.length);
    if (span) spans.push(span);
  }
  return spans.sort((a, b) => a[0] - b[0]);
}

/**
 * The keyword span of a match, when every character from the keyword to the
 * end of the match is prose. The masked and original texts have the same
 * length, so a match that touched code differs between them.
 */
function proseSpan(
  text: string,
  masked: string,
  match: RegExpMatchArray,
  partLength: number,
): [number, number] | undefined {
  const start = (match.index ?? 0) + match[1]!.length;
  const end = (match.index ?? 0) + match[0].length;
  if (text.slice(start, end) !== masked.slice(start, end)) return undefined;
  return [start, start + partLength];
}

/**
 * Replace the keyword and separator of each colon or full-URL closing phrase
 * that names the withheld issue with `Part of `, so GitHub no longer reads it
 * as a closing reference (Issue #4637). A phrase naming another issue or
 * another repository is left alone, and so is one inside code.
 */
function withholdColonAndUrlClose(
  text: string,
  issueNumber: number,
  repo: string,
): string {
  let out = "";
  let at = 0;
  for (
    const [start, end] of governingColonAndUrlCloses(text, issueNumber, repo)
  ) {
    out += `${text.slice(at, start)}Part of `;
    at = end;
  }
  return out + text.slice(at);
}

/**
 * Fail loud if a closing keyword for the withheld issue survives the rewrite.
 *
 * The backstop reads the body with code replaced by a non-space placeholder
 * (Issue #4964), so a code span between the keyword and `#N` ("Closes `x`
 * #N") is not read as a close, as GitHub does not read it either. The backstop
 * keeps the looser whitespace pattern, so a keyword split by a line break still
 * throws here: the conservative side.
 *
 * Exported so the tests can reach the backstop directly: the withhold rewrites
 * every plain and colon or URL closing reference for the issue first, so no
 * proposal reaches the throw through {@link guardPrBodyProposal}.
 */
export function assertWithheld(
  body: string,
  issueNumber: number,
  repo: string,
): void {
  const masked = maskCodeWithPlaceholder(body);
  const survives = closingKeywordLine(masked, issueNumber) !== null ||
    closingRefs(masked, repo).some((ref) =>
      ref.sameRepo && ref.issueNumber === issueNumber
    ) ||
    governingColonAndUrlCloses(body, issueNumber, repo).length > 0;
  if (survives) {
    throw new Error(
      `proposed PR description still closes #${issueNumber} after the withhold; refusing to publish`,
    );
  }
}
