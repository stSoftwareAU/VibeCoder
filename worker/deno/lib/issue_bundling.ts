/**
 * Bundle small related issues into one run and one PR (Issue #6281).
 *
 * The fleet and its reviewer often file one edge case at a time in the same
 * area: ten "Fleet secret scan" issues and five suppression-marker doc issues
 * in two weeks, each with its own claim, CI run and review. This module picks,
 * for an issue the scan has already selected (the lead), the other candidates
 * that can be worked in the same PR.
 *
 * It only chooses from the candidates the scan already admitted, so every
 * trust, dependency, `needs-human` and open-PR gate has run on them. On top of
 * that a companion must:
 *
 * - be in the same repository and the same tier (`source`) as the lead;
 * - carry no milestone, like the lead: a milestone is its own stream with its
 *   own branch, so a bundle never crosses one;
 * - share an area with the lead: a file named in both titles, or the same
 *   leading subject words (`Fleet secret scan …`);
 * - be small: no long-job label, and the size indicators
 *   (`detectComplexity`) do not rate its body too complex.
 *
 * The bundle is capped (lead included), so the PR stays easy to review.
 * Output is deterministic: oldest first, then by number.
 *
 * With bundling on (`issue_bundle_max_size`, default
 * {@link DEFAULT_BUNDLE_MAX_SIZE}; 1 turns it off) the run is
 * offered the companions: it re-reads and vets each
 * ({@link vetBundleCompanions}), the setup phase claims each, and the PR body
 * closes each one whose own closure block is all met
 * ({@link buildBundlePrSection}). The body's bundle marker
 * ({@link formatBundleMarker}) makes an open bundled PR hold its companions.
 * See docs/workflows/issue-processing.md, "Bundled runs".
 *
 * No I/O of its own: vetting reads through the functions it is given.
 * Australian English throughout.
 */

import type { IntentRevalidation } from "./intent_revalidation.ts";
import { detectComplexity } from "../commands/assess_clarity.ts";
import {
  extractAcceptanceCriteria,
  parseCompanionClosureEntries,
} from "./acceptance_criteria_gate.ts";
import type { IssueCandidate } from "./issue_priority.ts";
import type { IssueData } from "./issue_data.ts";
import { hasTrustedComment } from "./implementation_comments.ts";
import { hasSecurityLabel } from "./security_fix_gate.ts";
import { isParkedForMissingWorkflowScope } from "./token_scope_fleet_bound.ts";
import type { WorkflowScopeState } from "./workflow_scope.ts";

/**
 * Cap on issues in one bundle, lead included, for the scan's preview log.
 * The preview only names companions; with the switch off nothing is claimed
 * or bundled.
 */
export const BUNDLE_PREVIEW_MAX_SIZE = 4;

/**
 * Bundle cap when `issue_bundle_max_size` is unset. The owner chose a cap of 3
 * when bundling was switched on for the fleet (Issue #6281).
 */
export const DEFAULT_BUNDLE_MAX_SIZE = 3;

/**
 * The bundle cap (`issue_bundle_max_size`): {@link DEFAULT_BUNDLE_MAX_SIZE}
 * when unset, the configured integer when it is 2 or more, and 1 (off) for
 * 1, anything below it, or a value that is not an integer, so a host can opt
 * out and a malformed value never widens a run.
 */
export function resolveBundleMaxSize(
  config: { issueBundleMaxSize?: number },
): number {
  const n = config.issueBundleMaxSize;
  if (n === undefined) return DEFAULT_BUNDLE_MAX_SIZE;
  return typeof n === "number" && Number.isInteger(n) && n >= 2 ? n : 1;
}

/** Number of leading title words that name an area. */
const SUBJECT_WORDS = 3;

/** File-like tokens in a title: `SECURITY-SCAN.md`, `lib/foo.ts`. */
const FILE_TOKEN_RE =
  /[\w./-]*[\w-]+\.(?:md|ts|tsx|js|sh|json|ya?ml|toml|py)\b/gi;

/** Words that open a title without naming its area. */
const OPENING_FILLER = new Set(["the", "a", "an", "fix", "bug", "[security]"]);

/**
 * Area keys of an issue title: each file it names (base name, lower case),
 * and its leading subject words.
 */
export function bundleAreaKeys(title: string): string[] {
  const keys = new Set<string>();
  for (const token of title.match(FILE_TOKEN_RE) ?? []) {
    keys.add(`file:${token.split("/").pop()!.toLowerCase()}`);
  }
  const words = title.toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 0);
  while (words.length > 0 && OPENING_FILLER.has(words[0]!)) words.shift();
  if (words.length >= SUBJECT_WORDS) {
    keys.add(`subject:${words.slice(0, SUBJECT_WORDS).join(" ")}`);
  }
  return [...keys];
}

/** Whether an issue is small enough to ride along in another's PR. */
export function isSmallEnoughToBundle(
  issue: { body: string; labels: readonly string[] },
  longJobLabels: readonly string[],
): boolean {
  const long = new Set(longJobLabels.map((l) => l.toLowerCase()));
  if (issue.labels.some((l) => long.has(l.toLowerCase()))) return false;
  return !detectComplexity(issue.body).isComplex;
}

/**
 * The candidates that may share the lead's PR, before the size check (which
 * needs each one's body). At most `maxSize - 1`, oldest first.
 */
export function selectBundleCompanions(
  lead: IssueCandidate,
  pool: readonly IssueCandidate[],
  maxSize: number,
): IssueCandidate[] {
  if (!Number.isInteger(maxSize) || maxSize < 2 || lead.milestone !== "") {
    return [];
  }
  const leadKeys = new Set(bundleAreaKeys(lead.title));
  if (leadKeys.size === 0) return [];
  const seen = new Set<number>([lead.number]);
  return pool
    .filter((c) => {
      if (
        c.repo !== lead.repo || c.source !== lead.source ||
        c.milestone !== "" || seen.has(c.number)
      ) return false;
      seen.add(c.number);
      return bundleAreaKeys(c.title).some((k) => leadKeys.has(k));
    })
    .sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt) || a.number - b.number
    )
    .slice(0, maxSize - 1);
}

/** A companion issue that passed vetting, as the run reads it. */
export interface BundleCompanion {
  number: number;
  title: string;
  body: string;
  labels: string[];
}

/** What vetting needs to read one companion. */
export interface CompanionIssueRead {
  title: string;
  body: string;
  labels: string[];
  state: string;
  milestoneTitle: string;
  /**
   * The fleet parked the issue for a host whose token has the `workflow`
   * scope, and this host's token is not known to have it (Issue #2689).
   */
  parkedForWorkflowScope?: boolean;
  /**
   * A trusted author has commented on the issue. The bundle prompt carries no
   * comments, so such an issue runs alone (Issue #1910).
   */
  hasTrustedComments?: boolean;
}

/** Why a companion was dropped, for the log. */
export type CompanionDrop = { number: number; reason: string };

/**
 * Re-read each companion the scan offered and keep the ones the run may
 * work (Issue #6281). A companion is dropped when it can no longer be read,
 * is closed, has gained a milestone, is too large to ride along, is a routed
 * issue (an idle-task wrapper, an add-repo or seed request) that runs its
 * own pipeline, is parked for a host with the `workflow` scope (Issue #2689),
 * has trusted comments the bundle prompt would not carry (Issue #1910), is a
 * `security` finding (the security-fix gate reads the lead's labels only), or
 * fails the same content-approval check the lead passed.
 * Never throws: a failed read or check drops that companion only.
 */
/**
 * Why a companion's intent revalidation (Issue #5690) keeps it out of the
 * bundle, or null when it may be bundled. The bundle prompt carries no
 * revalidation record for a companion, so only a companion whose record is
 * fully clear is bundled; any other runs alone, where its own claim hands the
 * agent its record (Issue #6281).
 */
export function companionRevalidationDrop(
  r: IntentRevalidation,
): string | null {
  if (r.status === "unverified") {
    return "intent revalidation could not be verified, so it runs alone";
  }
  if (r.status === "review") {
    return "a commit since it was opened touched what it names, so it runs alone and is revalidated there";
  }
  if (r.incomplete.length > 0) {
    return "intent revalidation is incomplete, so it runs alone";
  }
  return null;
}

export async function vetBundleCompanions(options: {
  numbers: readonly number[];
  longJobLabels: readonly string[];
  read: (issueNumber: number) => Promise<CompanionIssueRead>;
  isRouted: (title: string, body: string) => boolean;
  contentApproved: (
    issueNumber: number,
    issue: CompanionIssueRead,
  ) => Promise<boolean>;
  /** The companion's intent revalidation (Issue #5690), as its own claim would run it. */
  revalidate: (
    issueNumber: number,
    issue: CompanionIssueRead,
  ) => Promise<IntentRevalidation>;
}): Promise<{ kept: BundleCompanion[]; dropped: CompanionDrop[] }> {
  const kept: BundleCompanion[] = [];
  const dropped: CompanionDrop[] = [];
  for (const number of options.numbers) {
    const drop = (reason: string) => dropped.push({ number, reason });
    let issue: CompanionIssueRead;
    try {
      issue = await options.read(number);
    } catch (err) {
      drop(`unreadable: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (issue.state.toUpperCase() !== "OPEN") {
      drop("closed");
      continue;
    }
    if (issue.milestoneTitle) {
      drop("in a milestone");
      continue;
    }
    if (!isSmallEnoughToBundle(issue, options.longJobLabels)) {
      drop("too large to bundle");
      continue;
    }
    if (options.isRouted(issue.title, issue.body)) {
      drop("routed to its own pipeline");
      continue;
    }
    if (issue.parkedForWorkflowScope) {
      drop("parked for a host with the workflow scope");
      continue;
    }
    if (issue.hasTrustedComments) {
      drop("has trusted comments, so it runs alone");
      continue;
    }
    // Issue #6281: the security-fix gate (and the prompt's security evidence
    // contract) reads the lead's labels only, so a `security` finding runs
    // alone, where both apply to it.
    if (hasSecurityLabel(issue.labels.join(","))) {
      drop("security finding, so it runs alone through the security-fix gate");
      continue;
    }
    let approved = false;
    try {
      approved = await options.contentApproved(number, issue);
    } catch {
      approved = false;
    }
    if (!approved) {
      drop("content approval check failed");
      continue;
    }
    let revalidationDrop: string | null;
    try {
      revalidationDrop = companionRevalidationDrop(
        await options.revalidate(number, issue),
      );
    } catch {
      revalidationDrop =
        "intent revalidation could not be verified, so it runs alone";
    }
    if (revalidationDrop) {
      drop(revalidationDrop);
      continue;
    }
    kept.push({
      number,
      title: issue.title,
      body: issue.body,
      labels: issue.labels,
    });
  }
  return { kept, dropped };
}

/** Opening of the worker-written bundle marker in a PR body. */
export const BUNDLE_MARKER_PREFIX = "<!-- vibe-bundle companions=";

/** Closing marker of the worker-written bundle section in a PR body. */
export const BUNDLE_SECTION_END = "<!-- /vibe-bundle -->";

/**
 * The bundle marker the worker writes into a bundled PR's body, naming the
 * companions it works besides the lead (Issue #6281). The discovery and claim
 * scans read it back with {@link parseBundleMarker}, so an open bundled PR
 * holds its companions just as it holds the issue its title names.
 */
export function formatBundleMarker(companions: readonly number[]): string {
  return `${BUNDLE_MARKER_PREFIX}"${companions.join(",")}" -->`;
}

/** The marker as written: digits and commas only, quoted. */
const BUNDLE_MARKER_RE = /<!-- vibe-bundle companions="([\d,]{1,200})" -->/g;

/**
 * The companions a PR body's bundle markers name, in order, without repeats.
 * A body with no marker names none. Only a fleet-authored PR is read, and a
 * marker can only add a hold, never lift one.
 */
export function parseBundleMarker(body: string): number[] {
  const numbers = new Set<number>();
  for (const match of body.matchAll(BUNDLE_MARKER_RE)) {
    for (const part of match[1]!.split(",")) {
      const n = Number(part);
      if (part !== "" && Number.isSafeInteger(n) && n > 0) numbers.add(n);
    }
  }
  return [...numbers];
}

/** Whether a companion's own closure block lets the PR close it. */
export interface CompanionClosure {
  number: number;
  closes: boolean;
  /** Why the PR does not close it; set only when `closes` is false. */
  reason?: string;
}

/**
 * Check one companion against its own acceptance criteria (Issue #6281).
 *
 * The PR closes the companion only when the summary carries its own
 * `## Acceptance Criteria for #N` block, every entry there is `met` with
 * evidence, and the block assesses at least as many criteria as the
 * companion's issue states. Anything less leaves it `Part of #N`, so the
 * issue stays open and is queued to finish, as an unmet lead criterion does
 * (Issue #3177).
 */
export function decideCompanionClosure(
  summary: string,
  companion: Pick<BundleCompanion, "number" | "body">,
): CompanionClosure {
  const number = companion.number;
  const entries = parseCompanionClosureEntries(summary, number);
  if (entries === null) {
    return {
      number,
      closes: false,
      reason: "the summary has no closure block for it",
    };
  }
  const assessed = entries.filter((e) => e.status !== "unrequested");
  if (assessed.length === 0) {
    return {
      number,
      closes: false,
      reason: "its closure block assesses no criterion",
    };
  }
  const unmet = assessed.filter((e) => e.status !== "met");
  if (unmet.length > 0) {
    return {
      number,
      closes: false,
      reason: `${unmet.length} of its criteria are marked partial or missing`,
    };
  }
  if (assessed.some((e) => !e.hasEvidence)) {
    return {
      number,
      closes: false,
      reason: "a met criterion names no evidence",
    };
  }
  const stated = extractAcceptanceCriteria(companion.body).length;
  if (assessed.length < stated) {
    return {
      number,
      closes: false,
      reason: `only ${assessed.length} of its ${stated} criteria are assessed`,
    };
  }
  return { number, closes: true };
}

/**
 * The PR-body section for a bundled PR (Issue #6281): the bundle marker, then
 * one line per companion, `Closes #N` when its own closure block is all met,
 * otherwise `Part of #N` with the reason. The section is worker-written and
 * goes beside the summary, never inside it, so the summary's own closing
 * keywords for other issues stay neutralised (Issue #4783). Empty when there
 * are no companions.
 */
export function buildBundlePrSection(
  summary: string,
  companions: readonly Pick<BundleCompanion, "number" | "body">[],
): string {
  if (companions.length === 0) return "";
  const lines = companions.map((c) => {
    const closure = decideCompanionClosure(summary, c);
    return closure.closes
      ? `- Closes #${c.number}`
      : `- Part of #${c.number}: not closed, because ${closure.reason}.`;
  });
  return [
    "",
    formatBundleMarker(companions.map((c) => c.number)),
    "## Bundled issues",
    "",
    "This PR also works these small related issues. Each is checked against its own acceptance criteria.",
    "",
    ...lines,
    BUNDLE_SECTION_END,
    "",
  ].join("\n");
}

/**
 * The bundle section of an existing PR body, as written, or "" when it has
 * none. A body refresh carries it over through {@link narrowBundlePrSection}
 * (Issue #6281): it narrows a `Closes` line the refreshed summary no longer
 * supports, and never widens what the PR closes, because the refresh cannot
 * re-read the companions' issues.
 */
export function extractBundlePrSection(body: string): string {
  const start = body.indexOf(BUNDLE_MARKER_PREFIX);
  if (start < 0) return "";
  const end = body.indexOf(BUNDLE_SECTION_END, start);
  if (end < 0) return "";
  return `\n${body.slice(start, end + BUNDLE_SECTION_END.length)}\n`;
}

/**
 * The bundle section of a timed-out run's draft PR (Issue #6281): the marker,
 * so the draft holds its companions, and `Part of #N` for each, because a
 * draft closes nothing. Empty when there are no companions.
 */
export function buildDraftBundleSection(companions: readonly number[]): string {
  if (companions.length === 0) return "";
  return [
    "",
    formatBundleMarker(companions),
    "## Bundled issues",
    "",
    "This draft also carries work for these issues. They stay open until the run that finishes it checks each against its own acceptance criteria.",
    "",
    ...companions.map((n) => `- Part of #${n}`),
    BUNDLE_SECTION_END,
    "",
  ].join("\n");
}

/**
 * `body` with its bundle section, if any, replaced by `section` (appended
 * when the body has none). An empty `section` removes it.
 */
export function replaceBundlePrSection(body: string, section: string): string {
  const existing = extractBundlePrSection(body).trim();
  const base = existing === ""
    ? body
    : body.replace(existing, "").replace(/\n{3,}/g, "\n\n");
  return section === "" ? base : `${base.trimEnd()}\n${section}`;
}

/**
 * A companion's fresh read as vetting sees it (Issue #6281), with the two
 * pickup checks the lead runs on its own comments: the workflow-scope park
 * (Issue #2689) and whether a trusted author has commented (Issue #1910).
 */
export function companionReadFromIssue(
  data: Pick<
    IssueData,
    "title" | "body" | "labels" | "state" | "milestoneTitle" | "comments"
  >,
  options: {
    fleetAuthors: string[];
    workflowScope: WorkflowScopeState;
    allowedAuthors: readonly string[];
    authorisedCommenters: readonly string[];
  },
): CompanionIssueRead {
  const comments = data.comments ?? [];
  return {
    title: data.title,
    body: data.body ?? "",
    labels: data.labels ?? [],
    state: data.state,
    milestoneTitle: data.milestoneTitle ?? "",
    parkedForWorkflowScope: isParkedForMissingWorkflowScope(
      comments,
      options.fleetAuthors,
      options.workflowScope,
    ),
    hasTrustedComments: hasTrustedComment(comments, options),
  };
}

/**
 * `newBody` made to keep holding every companion `existingBody`'s marker
 * names (Issue #6281). A run that completes a PR another bundled run opened
 * may not have claimed all of that PR's companions: the scan does not offer
 * an issue the PR already holds. Their work is still on the branch, so the
 * new body keeps them in its marker with `Part of #N`, and the PR goes on
 * holding them until it merges. `newBody` is returned unchanged when it
 * already names them all.
 */
export function keepHeldCompanions(
  newBody: string,
  existingBody: string,
): string {
  const named = parseBundleMarker(newBody);
  const held = parseBundleMarker(existingBody).filter((n) =>
    !named.includes(n)
  );
  if (held.length === 0) return newBody;
  const heldLines = held.map((n) =>
    `- Part of #${n}: not closed, because this run did not check it.`
  );
  const current = extractBundlePrSection(newBody).trim();
  if (current === "") {
    return replaceBundlePrSection(
      newBody,
      [
        "",
        formatBundleMarker(held),
        "## Bundled issues",
        "",
        "This PR also carries work for these issues from an earlier run. They stay open.",
        "",
        ...heldLines,
        BUNDLE_SECTION_END,
        "",
      ].join("\n"),
    );
  }
  const updated = current
    .replace(formatBundleMarker(named), formatBundleMarker([...named, ...held]))
    .replace(
      BUNDLE_SECTION_END,
      `${heldLines.join("\n")}\n${BUNDLE_SECTION_END}`,
    );
  return newBody.replace(current, updated);
}

/** A companion's closing line in the bundle section, as the worker writes it. */
const BUNDLE_CLOSES_LINE_RE = /^- Closes #(\d{1,9})$/gm;

/**
 * A carried-over bundle section narrowed to the refreshed summary (Issue
 * #6281): each `- Closes #N` line whose companion's own closure block in
 * `summary` is now absent, empty, partial, missing or short of evidence
 * becomes `- Part of #N` with the reason. The marker is kept, so the hold
 * stays, and a `Part of` line is never widened to `Closes`: a refresh cannot
 * re-read the companion's issue to count its stated criteria.
 */
export function narrowBundlePrSection(
  section: string,
  summary: string,
): string {
  return section.replace(BUNDLE_CLOSES_LINE_RE, (line, num: string) => {
    const closure = decideCompanionClosure(summary, {
      number: Number(num),
      body: "",
    });
    return closure.closes
      ? line
      : `- Part of #${num}: not closed, because ${closure.reason}.`;
  });
}
