/**
 * Fleet-wide tally of fast failures for a repository (Issue #2956).
 *
 * `repo_fast_failure_tracker.ts` counts fast failures *per host*, so a
 * repository that fails fast once on three different hosts never reaches
 * any single host's own threshold and never backs off — the count the fleet
 * actually experienced was invisible, split across sidecars that never
 * compare notes.
 *
 * This module gives the fleet one shared place to compare notes: a single
 * **tally issue** per repository, filed in the repository itself (Issue
 * #2592 — never the worker repository), carrying a machine-readable marker
 * `<!-- VIBE_REPO_FAST_FAILURE_TALLY:<owner/repo> -->`. Every host that
 * records a fast failure for that repository posts one marker comment to
 * it with host, timestamp, issue and phase. The tally counts repository
 * failures in the policy window; action refusals retain their own evidence.
 *
 * The issue body records two stages:
 *
 * - **Tallying** — the issue exists and is collecting marker comments, but
 *   the count has not yet reached the threshold.
 * - **Back-off recorded** — the count reached the threshold, so
 *   `formatRepoFastFailureMarker` (the same back-off marker
 *   `repo_fast_failure_tracker.ts` already reads via
 *   `lookupFleetDiagnosticBackOffs`, Issue #2955) is added to the body.
 *   Every host honours the back-off fleet-wide. When a complete trusted tally
 *   shows that proven action refusals caused the threshold, the lookup
 *   releases the hold by removing the back-off from the body
 *   ({@link releaseActionScopedTallyBackOff}), returning the body to the
 *   first stage and appending one release record that quotes the removed
 *   explanation. Unknown events and repeat clone corruption retain the hold.
 *   The issue stays open: its marker comments and the release record remain
 *   as evidence, and closing it also releases the hold.
 *
 * A tally-only body (no back-off marker yet) therefore does **not** put the
 * repository in the fleet-wide back-off set — only the second state does.
 *
 * Dedup, author verification and the never-throw contract mirror the
 * sibling self-diagnostic filers:
 *
 * - **Dedup on a machine-readable body marker**, never the title.
 * - A marker — in a body or a comment — is text anyone can write, so a
 *   match only counts when a fleet account authored it
 *   ({@link selectFleetAuthoredMatches}, {@link selectFleetAuthoredComments}).
 * - A refused `bug` label is retried once without it.
 * - **Best-effort, never throws.** This runs on the claim-release path, and
 *   a throw there leaves an issue assigned and unpickupable (incident
 *   #2648). Every decision is returned and logged instead.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  ALERT_DEDUP_JSON_FIELDS,
  type AlertDedupAuthorOptions,
  type AlertDedupRow,
  selectFleetAuthoredComments,
  selectFleetAuthoredMatches,
} from "./alert_dedup_authors.ts";
import {
  type FaultEvent,
  recordFaultEvent,
} from "./fault_tolerance_counters.ts";
import { guardedLabelArgs } from "./guarded_issue_labels.ts";
import {
  recordSelfDiagnosticFiling,
  type SelfDiagnosticFiling,
} from "./self_diagnostic_attestation.ts";
import type { CloneCorruptRepeat } from "./corrupt_clone_recovery.ts";
import { redactSecrets } from "./secret_redaction.ts";
import { escalateToHuman } from "./needs_human_escalation.ts";
import { createGhEscalationClient } from "./gh_escalation_client.ts";
import type { RepoFastFailurePolicy } from "./repo_fast_failure_tracker.ts";
import type { Logger } from "../types.ts";
import { fetchIssueCommentPages } from "./issue_comment_pages.ts";

/** Marker prefix; the back-off body carries `<!-- VIBE_REPO_FAST_FAILURE:<repo> -->`. */
export const REPO_FAST_FAILURE_MARKER_PREFIX = "VIBE_REPO_FAST_FAILURE";

/** Marker prefix for the fleet-wide tally issue's body. */
export const REPO_FAST_FAILURE_TALLY_MARKER_PREFIX =
  "VIBE_REPO_FAST_FAILURE_TALLY";

/** Self-diagnostic family id for issues this module files (Issue #1277). */
export const REPO_FAST_FAILURE_FAMILY_ID = "repo-fast-failure";

/** Tolerate a little clock skew on marker timestamps, not a whole window. */
const CLOCK_SKEW_ALLOWANCE_SECONDS = 300;

/** The back-off marker a diagnostic issue for `repo` carries once backed off. */
export function formatRepoFastFailureMarker(repo: string): string {
  return `<!-- ${REPO_FAST_FAILURE_MARKER_PREFIX}:${repo} -->`;
}

/**
 * The marker a released tally body carries in its release record (Issue
 * #5727 review). It keeps a released tally discoverable by the fleet lookup's
 * search, so comment evidence recorded around a release (failures that reach
 * the threshold, a repeat clone corruption) puts the hold back at the next
 * lookup on any host, even after a failed restore or a restart. It is not the
 * back-off marker: a released body does not hold its repository by itself.
 */
export function formatRepoFastFailureReleasedMarker(repo: string): string {
  return `<!-- ${REPO_FAST_FAILURE_MARKER_PREFIX}:${repo}:released -->`;
}

/** Whether a body carries the back-off marker for `repo`. */
export function isRepoFastFailureIssue(body: string, repo: string): boolean {
  return (body ?? "").includes(formatRepoFastFailureMarker(repo));
}

/** The tally marker a repository's fleet-wide tally issue carries. */
export function formatRepoFastFailureTallyMarker(repo: string): string {
  return `<!-- ${REPO_FAST_FAILURE_TALLY_MARKER_PREFIX}:${repo} -->`;
}

/** Whether a body is the fleet-wide tally issue for `repo`. */
export function isRepoFastFailureTallyIssue(
  body: string,
  repo: string,
): boolean {
  return (body ?? "").includes(formatRepoFastFailureTallyMarker(repo));
}

/** Stable title; a human can find it, but dedup never uses it. */
export function formatRepoFastFailureTitle(repo: string): string {
  return `fix(worker): ${repo} keeps failing at setup — runs die in the first minute`;
}

/**
 * Neutralise text that is pasted into a Markdown body.
 *
 * The detail is the agent's own last error line, so it must not be able to
 * close a fence or forge one of our markers.
 *
 * Every angle bracket is replaced by its nearest inert glyph, so no markup
 * of any kind can be opened or closed by construction — the fixed-pattern
 * mangling this replaces was a bad-tag-filter (CodeQL, Issue #2057): a
 * filter that names the forms it knows can be bypassed by the forms it does
 * not. Glyphs rather than HTML entities because the text lands inside a
 * fenced code block, where entities render literally instead of decoding.
 */
function safeForBody(text: string): string {
  return (text ?? "")
    .replace(/</g, "‹")
    .replace(/>/g, "›")
    .replace(/```/g, "'''");
}

/** Where a repository's diagnostic issue is filed: the repository itself (Issue #2592). */
export function resolveRepoFastFailureTarget(repo: string): string {
  return repo;
}

/** Characters outside this allowlist cannot appear in a marker attribute. */
function sanitiseMarkerValue(value: string): string {
  return (value ?? "").replace(/[^A-Za-z0-9_.:+#/-]/g, "-");
}

/** One recorded fast-failure comment event. */
export interface FastFailureCommentEvent {
  /** Host that recorded the fast failure. */
  host: string;
  /** ISO timestamp the comment marker carries. */
  at: string;
  /** `<repo>#<issueNumber>` the failed run was claiming. */
  issue: string;
  /** Absent on legacy comments; unknown phases retain their blocking effect. */
  phase?: string;
}

/** An admin repair's refusal belongs to the finding, not the repository. */
export function isActionScopedFailurePhase(phase: string | undefined): boolean {
  return phase === "admin_only_repair";
}

/**
 * The marker a fast-failure tally comment carries.
 *
 * Every attribute is sanitised against an allowlist so none can break out
 * of the attribute or the comment itself.
 */
export function formatFastFailureCommentMarker(
  e: FastFailureCommentEvent,
): string {
  return `<!-- vibe-fast-failure host="${sanitiseMarkerValue(e.host)}" ` +
    `at="${sanitiseMarkerValue(e.at)}" issue="${
      sanitiseMarkerValue(e.issue)
    }"` +
    (e.phase === undefined ? "" : ` phase="${sanitiseMarkerValue(e.phase)}"`) +
    " -->";
}

/** The complete first line written by the worker; quoted markers do not count. */
const FAST_FAILURE_COMMENT_MARKER_RE =
  /^<!-- vibe-fast-failure host="([^"]*)" at="([^"]*)" issue="([^"]*)"(?: phase="([^"]*)")? -->$/;

/** Parse the worker marker on line one, accepting legacy markers without a phase. */
export function parseFastFailureCommentMarker(
  body: string,
): FastFailureCommentEvent | undefined {
  const match = FAST_FAILURE_COMMENT_MARKER_RE.exec(
    (body ?? "").split(/\r?\n/, 1)[0] ?? "",
  );
  if (!match) return undefined;
  return {
    host: match[1]!,
    at: match[2]!,
    issue: match[3]!,
    ...(match[4] === undefined ? {} : { phase: match[4] }),
  };
}

/** The old writer put the phase before its quoted tool output on line two. */
function legacyActionPhase(body: string): string | undefined {
  const line = body.split(/\r?\n/, 2)[1] ?? "";
  const prefix = "admin_only_repair after ";
  if (!line.startsWith(prefix)) return undefined;
  const end = line.indexOf("s: ", prefix.length);
  if (end < 0) return undefined;
  const seconds = line.slice(prefix.length, end);
  return seconds.length > 0 && seconds.length < 20 &&
      Number.isFinite(Number(seconds)) && Number(seconds) >= 0
    ? "admin_only_repair"
    : undefined;
}

/** Counts retain unknown events and separate proven action refusals. */
export interface RepoFastFailureTally {
  count: number;
  repositoryCount: number;
  actionScoped: number;
  /**
   * Fleet-authored repeat-clone-corruption escalation comments on the issue
   * (Issue #2958). Any one makes the hold unconditional, so a release that
   * overwrote the escalation's body cannot lift it (Issue #5727 review).
   */
  cloneEscalations?: number;
}

/** The dedup marker a repeat-clone-corruption escalation comment carries. */
function cloneEscalationMarkerPrefix(repo: string): string {
  return `<!-- needs-human-escalation: clone-corrupt-repeat:${repo}:`;
}

/** Read the full, author-verified tally; an unreadable page never clears a back-off. */
export async function readRepoFastFailureTally(
  repo: string,
  diagnosticRepo: string,
  issueNumber: number,
  policy: RepoFastFailurePolicy,
  now: number,
  gh: (args: string[]) => Promise<string>,
  authors: AlertDedupAuthorOptions,
  log: (message: string) => void,
): Promise<RepoFastFailureTally> {
  const raw = await fetchIssueCommentPages(
    diagnosticRepo,
    issueNumber,
    async (args) => {
      const response = await gh(args);
      if (!response.trim()) {
        throw new Error(
          `empty comments response for ${diagnosticRepo}#${issueNumber}`,
        );
      }
      return response;
    },
  );
  const rows = raw.map((entry) => {
    if (typeof entry !== "object" || entry === null) {
      throw new Error("malformed fast-failure tally comment");
    }
    const row = entry as { body?: unknown; user?: { login?: unknown } };
    if (typeof row.body !== "string") {
      throw new Error("fast-failure tally comment missing body");
    }
    return {
      body: row.body,
      author: typeof row.user?.login === "string" ? row.user.login : null,
    };
  });
  const cloneMarker = cloneEscalationMarkerPrefix(repo);
  const candidates = rows.filter((row) =>
    parseFastFailureCommentMarker(row.body) !== undefined ||
    row.body.startsWith("<!-- vibe-fast-failure ") ||
    row.body.includes(cloneMarker)
  );
  if (candidates.some((row) => row.author === null)) {
    throw new Error("fast-failure tally marker has no readable author");
  }
  const verified = await selectFleetAuthoredComments(
    candidates,
    `repo-fast-failure tally ${repo}`,
    authors,
    log,
  );
  const tally = {
    count: 0,
    repositoryCount: 0,
    actionScoped: 0,
    cloneEscalations: 0,
  };
  for (const row of verified) {
    const event = parseFastFailureCommentMarker(row.body);
    if (!event && row.body.includes(cloneMarker)) {
      tally.cloneEscalations++;
      continue;
    }
    if (!event) {
      if (row.body.startsWith("<!-- vibe-fast-failure ")) {
        throw new Error("malformed fast-failure tally marker");
      }
      continue;
    }
    if (!event.issue.startsWith(`${repo}#`)) {
      throw new Error("fast-failure tally names a different repository");
    }
    const at = Date.parse(event.at) / 1000;
    if (!Number.isFinite(at)) {
      throw new Error("fast-failure tally timestamp is unreadable");
    }
    if (
      at <= now + CLOCK_SKEW_ALLOWANCE_SECONDS &&
      isActionScopedFailurePhase(event.phase ?? legacyActionPhase(row.body))
    ) {
      tally.actionScoped++;
      continue;
    }
    tally.repositoryCount++;
    if (
      at >= now - policy.windowSeconds &&
      at <= now + CLOCK_SKEW_ALLOWANCE_SECONDS
    ) tally.count++;
  }
  return tally;
}

/**
 * True when the body is exactly an ordinary threshold back-off: the marker,
 * then the tally's own explanation, then the tally marker. Only this shape
 * can be released by action-scoped evidence; any other explanation (a
 * repeat clone corruption above all) keeps the hold.
 */
function isOrdinaryTallyBackOff(body: string, repo: string): boolean {
  const paragraphs = body.split("\n\n");
  const explanation = paragraphs[1] ?? "";
  return body.startsWith(`${formatRepoFastFailureMarker(repo)}\n\n`) &&
    explanation.startsWith("**Backed off** at ") &&
    explanation.includes(" fast failures across the fleet in the last ") &&
    paragraphs[2] === formatRepoFastFailureTallyMarker(repo);
}

/** Release only an ordinary tally whose threshold depended on action refusals. */
export function tallyBackOffApplies(
  body: string,
  repo: string,
  tally: RepoFastFailureTally,
  policy: RepoFastFailurePolicy,
): boolean {
  if (!isRepoFastFailureIssue(body, repo)) return false;
  return !(isOrdinaryTallyBackOff(body, repo) && tally.actionScoped > 0 &&
    tally.repositoryCount < policy.threshold &&
    (tally.cloneEscalations ?? 0) === 0);
}

/**
 * Whether a released tally's comment evidence calls for the hold again
 * (Issue #5727 review): repository or unknown failures at the threshold, or a
 * repeat clone corruption. A release needed fewer than the threshold, so
 * either one was recorded around or after it.
 */
export function releasedTallyHolds(
  body: string,
  repo: string,
  tally: RepoFastFailureTally,
  policy: RepoFastFailurePolicy,
): boolean {
  return !isRepoFastFailureIssue(body, repo) &&
    body.includes(formatRepoFastFailureReleasedMarker(repo)) &&
    (tally.repositoryCount >= policy.threshold ||
      (tally.cloneEscalations ?? 0) > 0);
}

/**
 * The ordinary threshold back-off: the marker and its explanation put in
 * front of `body`. The tally writer writes it with the in-window count.
 */
export function formatTallyBackOffBody(
  repo: string,
  count: number,
  policy: RepoFastFailurePolicy,
  now: number,
  body: string,
): string {
  const windowHours = Math.round(policy.windowSeconds / 3600);
  return formatRepoFastFailureMarker(repo) + "\n\n" +
    `**Backed off** at ${
      new Date(now * 1000).toISOString()
    }: ${count} fast failures across the fleet in the last ` +
    `${windowHours} h (threshold ${policy.threshold}). Hosts ` +
    `recheck the tally before skipping ${repo}: proven action refusals can ` +
    `release this hold, which removes this back-off from the body and ` +
    `appends a release record quoting it; the marker comments and any ` +
    `such release record remain as evidence.` +
    "\n\n" + body;
}

/**
 * The back-off the fleet lookup writes back onto a released tally
 * ({@link releasedTallyHolds}). Its explanation states what that decision
 * used, in the order the decision and its warning use: a repeat clone
 * corruption, else the all-time repository-or-unknown count against the
 * threshold. It is never the ordinary threshold explanation, which counts
 * failures inside the window, and carries no part of that shape, so
 * {@link isOrdinaryTallyBackOff} is false and action refusals cannot lift it.
 */
export function formatRestoredTallyBackOffBody(
  repo: string,
  tally: RepoFastFailureTally,
  policy: RepoFastFailurePolicy,
  now: number,
  body: string,
): string {
  const at = new Date(now * 1000).toISOString();
  const reason = (tally.cloneEscalations ?? 0) > 0
    ? `a repeat clone corruption of ${repo} is escalated on this tally`
    : `${tally.repositoryCount} repository or unknown fast failures are ` +
      `recorded on this tally in all (threshold ${policy.threshold})`;
  return formatRepoFastFailureMarker(repo) + "\n\n" +
    `**Backed off** at ${at}: the released back-off holds again because ` +
    `${reason}. Every host skips ${repo} until this issue is closed; the ` +
    `marker comments and the release record remain as evidence.` +
    "\n\n" + body;
}

/** Tally issue body: marker first, then a short explanation of the design. */
export function formatRepoFastFailureTallyBody(
  repo: string,
  policy: RepoFastFailurePolicy,
): string {
  const windowHours = Math.round(policy.windowSeconds / 3600);
  return [
    formatRepoFastFailureTallyMarker(repo),
    "",
    `Auto-filed by the Vibe Coder (Issue #2956): **${repo}** is being ` +
    `tallied for fast failures across the fleet. Every host adds a marker ` +
    `comment here each time its own run fails fast against this ` +
    `repository (inside ${policy.fastFailureSeconds}s, or before any ` +
    `output at all).`,
    "",
    `When ${policy.threshold} fast failures fall inside a rolling ` +
    `${windowHours} h window the back-off marker is added to this issue, ` +
    `and hosts check the tally before honouring the hold (Issue #2955). ` +
    `Proven action refusals can release the back-off by removing it from ` +
    `this issue's body without closing the issue; the marker comments and ` +
    `a release record appended to the body remain as evidence. Repository ` +
    `or unknown failures retain the hold.`,
    "",
    "Closing this issue releases the back-off; a fresh tally starts from " +
    "the next fast failure.",
  ].join("\n");
}

/** What the fleet-wide tally did with this failure. */
export type RepoFastFailureTallyDecision =
  | {
    action: "recorded";
    targetRepo: string;
    issueNumber: number;
    created: boolean;
    count: number;
    backedOff: boolean;
  }
  | { action: "suppressed"; reason: "gh_failed" };

export interface RecordRepoFastFailureTallyOptions
  extends AlertDedupAuthorOptions {
  /** Repository that failed fast. */
  repo: string;
  /** Issue whose run failed fast. */
  failedIssueNumber: number;
  /** One-line reason; sanitised before it is posted. */
  reason: string;
  /** Phase of the failed run; older callers and comments remain unknown. */
  phase?: string;
  /** Host that recorded the fast failure. */
  machineId: string;
  policy: RepoFastFailurePolicy;
  /** gh runner: resolves stdout, rejects on failure. */
  ghFn: (args: string[]) => Promise<string>;
  /** Injected clock (epoch seconds). */
  nowSeconds?: () => number;
  /** Target repo override (tests). */
  targetRepo?: string;
  /** Sink for info-level decisions. */
  log?: (message: string) => void;
  /** Sink for warnings; defaults to `log` (or a no-op). */
  warn?: (message: string) => void;
  /** Records the filing attestation (Issue #1277). Injected by tests. */
  recordFiling?: (filing: SelfDiagnosticFiling) => Promise<boolean>;
  /** Fault-event recorder; defaults to `recordFaultEvent`. Injected by tests. */
  recordFault?: (event: FaultEvent, context?: string) => void;
}

/** A reason line, safe to paste into a tally comment body. */
function sanitiseReason(reason: string): string {
  const collapsed = (reason ?? "").replace(/\s+/g, " ").trim();
  return safeForBody(collapsed).slice(0, 300);
}

interface FindOrCreateTallyIssueOptions extends AlertDedupAuthorOptions {
  /** Repository the tally issue is for. */
  repo: string;
  /** Where the tally issue is (or will be) filed. */
  targetRepo: string;
  policy: RepoFastFailurePolicy;
  ghFn: (args: string[]) => Promise<string>;
  log: (message: string) => void;
  recordFault: (event: FaultEvent, context?: string) => void;
  recordFiling: (filing: SelfDiagnosticFiling) => Promise<boolean>;
}

/** `ok: false` means the caller should suppress the decision as `gh_failed`. */
type FindOrCreateTallyIssueResult =
  | { ok: true; issueNumber: number; created: boolean }
  | { ok: false };

/**
 * Find (or create) the one fleet-wide tally issue for a repository.
 *
 * Shared by {@link recordRepoFastFailureTally} and
 * {@link escalateRepeatCloneCorruption} (Issue #2958) — both post to the
 * same tally issue, just for different triggers. Never throws; a GitHub
 * failure at any step is reported via `recordFault` and `{ ok: false }`.
 */
async function findOrCreateRepoFastFailureTallyIssue(
  opts: FindOrCreateTallyIssueOptions,
): Promise<FindOrCreateTallyIssueResult> {
  const { repo, targetRepo, ghFn, log, recordFault } = opts;

  // 1. Find the existing fleet-authored tally issue, if any.
  let issueNumber: number | undefined;
  try {
    const raw = await ghFn([
      "issue",
      "list",
      "--repo",
      targetRepo,
      "--state",
      "open",
      "--search",
      `"${REPO_FAST_FAILURE_TALLY_MARKER_PREFIX}:${repo}" in:body`,
      "--json",
      ALERT_DEDUP_JSON_FIELDS,
      "--limit",
      "20",
    ]);
    const list = JSON.parse(raw || "[]") as AlertDedupRow[];
    const verified = await selectFleetAuthoredMatches(
      list.filter((row) => isRepoFastFailureTallyIssue(row.body ?? "", repo)),
      `repo-fast-failure tally ${repo}`,
      opts,
      log,
    );
    const match = verified.sort((a, b) => a.number - b.number)[0];
    if (match) issueNumber = match.number;
  } catch (err) {
    recordFault(
      "catch_block_warning",
      `repo fast-failure tally search failed (${repo}): ${err}`,
    );
    return { ok: false };
  }

  if (issueNumber !== undefined) {
    return { ok: true, issueNumber, created: false };
  }

  // 2. None found → create exactly one.
  // Built before the try: a refused label is a programming error and must
  // fail loud, not be reported as a `gh_failed` suppression.
  const labelArgs = guardedLabelArgs(
    ["bug"],
    "worker/deno/lib/repo_fast_failure_issue.ts",
  );
  const title = formatRepoFastFailureTitle(repo);
  const body = formatRepoFastFailureTallyBody(repo, opts.policy);
  const createArgs = [
    "issue",
    "create",
    "--repo",
    targetRepo,
    "--title",
    title,
    "--body",
    body,
  ];
  try {
    let raw: string;
    try {
      raw = await ghFn([...createArgs, ...labelArgs]);
    } catch (labelled) {
      // The monitored repository may not have a `bug` label: retry
      // exactly once without it rather than lose the tally (Issue #2592).
      log(
        `repo-fast-failure tally: create with label failed (${repo}), ` +
          `retrying without --label: ${labelled}`,
      );
      raw = await ghFn(createArgs);
    }
    const m = /\/issues\/(\d+)\s*$/.exec(raw.trim());
    if (!m) {
      recordFault(
        "catch_block_warning",
        `repo fast-failure tally create returned no issue number (${repo}): ${raw}`,
      );
      return { ok: false };
    }
    const newIssueNumber = parseInt(m[1]!, 10);
    await opts.recordFiling({
      repo: targetRepo,
      issueNumber: newIssueNumber,
      familyId: REPO_FAST_FAILURE_FAMILY_ID,
      title,
      body,
      filedBy: "worker/deno/lib/repo_fast_failure_issue.ts",
    });
    return { ok: true, issueNumber: newIssueNumber, created: true };
  } catch (err) {
    recordFault(
      "catch_block_warning",
      `repo fast-failure tally create failed (${repo}): ${err}`,
    );
    return { ok: false };
  }
}

/**
 * Edit a repo-fast-failure issue's body. The sole shared shape of every
 * back-off edit in this module (Issue #2958) — callers build their own
 * `newBody` and handle their own try/catch and logging, since the message
 * and the triggering condition differ between a tally crossing its
 * threshold and a repeat clone corruption backing off immediately.
 */
async function editRepoFastFailureIssueBody(
  ghFn: (args: string[]) => Promise<string>,
  targetRepo: string,
  issueNumber: number,
  newBody: string,
): Promise<string> {
  return await ghFn([
    "issue",
    "edit",
    String(issueNumber),
    "--repo",
    targetRepo,
    "--body",
    newBody,
  ]);
}

/** What {@link releaseActionScopedTallyBackOff} did with one tally. */
export type ActionScopedTallyReleaseOutcome =
  /** The back-off was removed and the release record appended to the body. */
  | "released"
  /** The body changed since the lookup read it; nothing was written. */
  | "skipped"
  /**
   * The tally re-read around the release again calls for the back-off (another
   * host recorded failures after the lookup read the comments), so the hold
   * stays or was restored. See `cause` when the restore itself failed.
   */
  | "held"
  /** The re-read or the body edit failed; nothing was written. See `cause`. */
  | "failed";

export interface ActionScopedTallyReleaseResult {
  outcome: ActionScopedTallyReleaseOutcome;
  /** The redacted gh error behind a `failed` outcome, or a failed restore. */
  cause?: string;
  /** The freshly re-read body, set on a `skipped` outcome. */
  currentBody?: string;
  /**
   * The tally re-read that authorised the edit, so the caller reports the
   * counts the release record names, not the lookup's older read.
   */
  tally?: RepoFastFailureTally;
}

export interface ReleaseActionScopedTallyBackOffOptions {
  /** Repository the diagnostic issue is filed in. */
  diagnosticRepo: string;
  /** The diagnostic issue's number. */
  issueNumber: number;
  /** The body the lookup's search returned for this issue. */
  seenBody: string;
  /** The repository the tally counts failures for. */
  repo: string;
  policy: RepoFastFailurePolicy;
  /** Re-reads the issue's comment evidence; rejects when it is unreadable. */
  rereadTally: () => Promise<RepoFastFailureTally>;
  /** gh runner: resolves stdout, rejects on failure. */
  ghFn: (args: string[]) => Promise<string>;
  /** Epoch seconds the release record is stamped with. */
  now: number;
}

/** The counts a release names: action refusals, repository failures, threshold. */
export function formatActionScopedReleaseCounts(counts: {
  actionScoped: number;
  repositoryCount: number;
  threshold: number;
}): string {
  const plural = (n: number, noun: string) =>
    `${n} ${noun}${n === 1 ? "" : "s"}`;
  return `${
    plural(counts.actionScoped, "admin-only repair refusal")
  } scoped to their action, ${
    plural(counts.repositoryCount, "repository or unknown failure")
  } (threshold ${counts.threshold})`;
}

/** Single-line, redacted text of an error, bounded so it fits a summary line. */
function errorText(err: unknown): string {
  return redactSecrets(err instanceof Error ? err.message : String(err))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

/**
 * Release an ordinary threshold back-off that proven action refusals have
 * lifted (Issue #5727). The body is restored to the tally body exactly as it
 * was before the back-off was added: the back-off marker and its explanation
 * paragraph are dropped, and one release record is appended after the tally
 * body. The record names the counts and the threshold, then quotes the
 * removed explanation verbatim on `> ` lines. It is a single paragraph, and
 * the tally body still opens the body, so a later threshold breach prepends
 * a back-off again and a later release appends a second record, keeping the
 * first. No comment is posted.
 *
 * Precondition: the caller has found `tallyBackOffApplies` false for
 * `seenBody` while the back-off marker is present. That implies an ordinary
 * back-off ({@link isOrdinaryTallyBackOff}) whose action refusals lifted it,
 * so the shape is not checked again here.
 *
 * The body is re-read first and nothing is written when it has changed, since
 * another host may just have re-backed-off or released it. The comment
 * evidence is re-read too, before the edit and again after it: another host
 * can record threshold-reaching failures without changing an already
 * backed-off body, so an unchanged body does not show that the tally still
 * permits release. A tally that calls for the back-off again keeps the hold
 * (`held`); when it only shows after the edit, the original body is restored
 * unless another host has already replaced the released one.
 *
 * Never throws: the lookup that calls it is a degraded-but-continuing path.
 * A released tally never holds its repository, whatever the outcome, so a
 * `failed` outcome is named by the caller rather than treated as a hold.
 */
export async function releaseActionScopedTallyBackOff(
  opts: ReleaseActionScopedTallyBackOffOptions,
): Promise<ActionScopedTallyReleaseResult> {
  const {
    diagnosticRepo,
    issueNumber,
    seenBody,
    repo,
    policy,
    rereadTally,
    ghFn,
    now,
  } = opts;

  let currentBody: string;
  try {
    const parsed = JSON.parse(
      await ghFn([
        "issue",
        "view",
        String(issueNumber),
        "--repo",
        diagnosticRepo,
        "--json",
        "body",
      ]),
    ) as { body?: unknown } | null;
    if (typeof parsed?.body !== "string") {
      throw new Error(
        `expected a string body for ${diagnosticRepo}#${issueNumber}`,
      );
    }
    currentBody = parsed.body;
  } catch (err) {
    return { outcome: "failed", cause: `re-read failed: ${errorText(err)}` };
  }
  if (currentBody !== seenBody) return { outcome: "skipped", currentBody };

  let tally: RepoFastFailureTally;
  try {
    tally = await rereadTally();
  } catch (err) {
    return {
      outcome: "failed",
      cause: `tally re-read failed: ${errorText(err)}`,
    };
  }
  if (tallyBackOffApplies(seenBody, repo, tally, policy)) {
    return { outcome: "held", tally };
  }

  const paragraphs = seenBody.split("\n\n");
  const explanation = paragraphs[1] ?? "";
  const at = new Date(now * 1000).toISOString();
  const quoted = safeForBody(explanation)
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => `> ${line}`)
    .join("\n");
  const record = `**Back-off released** at ${at}: ${
    formatActionScopedReleaseCounts({
      actionScoped: tally.actionScoped,
      repositoryCount: tally.repositoryCount,
      threshold: policy.threshold,
    })
  }. The marker comments remain as evidence. ${
    formatRepoFastFailureReleasedMarker(repo)
  } The removed explanation was:\n${quoted}`;
  const releasedBody = [paragraphs.slice(2).join("\n\n"), record].join(
    "\n\n",
  );
  try {
    await editRepoFastFailureIssueBody(
      ghFn,
      diagnosticRepo,
      issueNumber,
      releasedBody,
    );
  } catch (err) {
    return {
      outcome: "failed",
      cause: `edit failed: ${errorText(err)}`,
      tally,
    };
  }

  // A failure recorded between the check above and the edit left the body
  // unchanged for its writer, so only the comments show it.
  let lateCause: string | undefined;
  try {
    const late = await rereadTally();
    if (!tallyBackOffApplies(seenBody, repo, late, policy)) {
      return { outcome: "released", tally };
    }
    tally = late;
  } catch (err) {
    // The release cannot be confirmed: put the hold back rather than risk
    // losing a genuine one.
    lateCause = `tally re-read after the release failed: ${errorText(err)}`;
  }
  const restoreFailure = await restoreSeenBody(
    ghFn,
    diagnosticRepo,
    issueNumber,
    seenBody,
    releasedBody,
  );
  const cause = [lateCause, restoreFailure].filter(Boolean).join("; ");
  return cause === ""
    ? { outcome: "held", tally }
    : { outcome: "held", cause, tally };
}

/**
 * Put the hold back on a released tally whose comment evidence calls for it
 * ({@link releasedTallyHolds}), found by the fleet lookup (Issue #5727 review).
 * The body is re-read first and left when another host has changed it. The
 * caller holds the repository whatever this returns: the evidence is in the
 * comments and the released marker keeps the issue discoverable, so a failed
 * restore is retried by the next lookup on any host.
 *
 * @returns The redacted failure text, or undefined when the hold was written
 *   or the body had already changed.
 */
export async function restoreReleasedTallyHold(opts: {
  diagnosticRepo: string;
  issueNumber: number;
  seenBody: string;
  repo: string;
  tally: RepoFastFailureTally;
  policy: RepoFastFailurePolicy;
  ghFn: (args: string[]) => Promise<string>;
  now: number;
}): Promise<string | undefined> {
  try {
    const parsed = JSON.parse(
      await opts.ghFn([
        "issue",
        "view",
        String(opts.issueNumber),
        "--repo",
        opts.diagnosticRepo,
        "--json",
        "body",
      ]),
    ) as { body?: unknown } | null;
    if (parsed?.body !== opts.seenBody) return undefined;
    await editRepoFastFailureIssueBody(
      opts.ghFn,
      opts.diagnosticRepo,
      opts.issueNumber,
      formatRestoredTallyBackOffBody(
        opts.repo,
        opts.tally,
        opts.policy,
        opts.now,
        opts.seenBody,
      ),
    );
    return undefined;
  } catch (err) {
    return `restoring the released back-off failed: ${errorText(err)}`;
  }
}

/**
 * Put the back-off body back after a release a concurrent failure outdated.
 * Nothing is written when the body is no longer the released one (another
 * host has re-backed-off or edited it). Returns the redacted failure text, or
 * undefined when the body was restored or deliberately left.
 */
async function restoreSeenBody(
  ghFn: (args: string[]) => Promise<string>,
  diagnosticRepo: string,
  issueNumber: number,
  seenBody: string,
  releasedBody: string,
): Promise<string | undefined> {
  try {
    const parsed = JSON.parse(
      await ghFn([
        "issue",
        "view",
        String(issueNumber),
        "--repo",
        diagnosticRepo,
        "--json",
        "body",
      ]),
    ) as { body?: unknown } | null;
    if (parsed?.body !== releasedBody) return undefined;
    await editRepoFastFailureIssueBody(
      ghFn,
      diagnosticRepo,
      issueNumber,
      seenBody,
    );
    return undefined;
  } catch (err) {
    return `restoring the back-off failed: ${errorText(err)}`;
  }
}

/**
 * Find (or create) the one fleet-wide tally issue for a repository, post a
 * marker comment recording this host's fast failure, count how many fall
 * inside the policy window, and add the back-off marker once the threshold
 * is reached.
 *
 * Never throws: the caller is the claim-release path. A GitHub failure at
 * any step is returned as `suppressed:gh_failed` and counted as a fault
 * event, so a tally that could not be recorded is visible rather than
 * silent.
 */
export async function recordRepoFastFailureTally(
  opts: RecordRepoFastFailureTallyOptions,
): Promise<RepoFastFailureTallyDecision> {
  const log = opts.log ?? (() => {});
  const warn = opts.warn ?? log;
  const recordFault = opts.recordFault ?? recordFaultEvent;
  const repo = opts.repo;
  const now = (opts.nowSeconds ?? (() => Math.floor(Date.now() / 1000)))();
  const decide = (
    decision: RepoFastFailureTallyDecision,
  ): RepoFastFailureTallyDecision => {
    log(
      `repo-fast-failure tally: ${decision.action}${
        decision.action === "suppressed"
          ? `:${decision.reason}`
          : `:#${decision.issueNumber} count=${decision.count} backedOff=${decision.backedOff}`
      } repo=${repo}`,
    );
    return decision;
  };

  const targetRepo = opts.targetRepo ?? resolveRepoFastFailureTarget(repo);

  try {
    // 1-2. Find the existing fleet-authored tally issue, or create one.
    const recordFiling = opts.recordFiling ??
      ((filing: SelfDiagnosticFiling) =>
        recordSelfDiagnosticFiling(filing, { log: opts.log }));
    const found = await findOrCreateRepoFastFailureTallyIssue({
      ...opts,
      repo,
      targetRepo,
      log,
      recordFault,
      recordFiling,
    });
    if (!found.ok) {
      return decide({ action: "suppressed", reason: "gh_failed" });
    }
    const issueNumber = found.issueNumber;
    const created = found.created;

    // 3. Post this host's marker comment.
    const at = new Date(now * 1000).toISOString();
    const marker = formatFastFailureCommentMarker({
      host: opts.machineId,
      at,
      issue: `${repo}#${opts.failedIssueNumber}`,
      phase: opts.phase,
    });
    const commentBody = `${marker}\n${sanitiseReason(opts.reason)}`;
    try {
      await opts.ghFn([
        "issue",
        "comment",
        String(issueNumber),
        "--repo",
        targetRepo,
        "--body",
        commentBody,
      ]);
    } catch (err) {
      warn(
        `repo fast-failure tally comment failed (${repo}, #${issueNumber}): ${err}`,
      );
      recordFault(
        "catch_block_warning",
        `repo fast-failure tally comment failed (${repo}): ${err}`,
      );
      return decide({ action: "suppressed", reason: "gh_failed" });
    }

    // 4. Count fleet-authored marker comments inside the window.
    let body: string;
    let count: number;
    let tally: RepoFastFailureTally;
    try {
      const raw = await opts.ghFn([
        "issue",
        "view",
        String(issueNumber),
        "--repo",
        targetRepo,
        "--json",
        "body",
      ]);
      const parsed = JSON.parse(raw) as {
        body?: unknown;
      } | null;
      if (typeof parsed?.body !== "string") {
        throw new Error(
          `expected a string body for fast-failure tally ${targetRepo}#${issueNumber}`,
        );
      }
      body = parsed.body;
      tally = await readRepoFastFailureTally(
        repo,
        targetRepo,
        issueNumber,
        opts.policy,
        now,
        opts.ghFn,
        opts,
        log,
      );
      count = tally.count;
    } catch (err) {
      warn(
        `repo fast-failure tally count failed (${repo}, #${issueNumber}): ${err}`,
      );
      recordFault(
        "catch_block_warning",
        `repo fast-failure tally count failed (${repo}): ${err}`,
      );
      return decide({ action: "suppressed", reason: "gh_failed" });
    }

    // 5. Back off once the threshold is reached.
    const alreadyBackedOff = isRepoFastFailureIssue(body, repo);
    if (count >= opts.policy.threshold && !alreadyBackedOff) {
      const newBody = formatTallyBackOffBody(
        repo,
        count,
        opts.policy,
        now,
        body,
      );
      try {
        await editRepoFastFailureIssueBody(
          opts.ghFn,
          targetRepo,
          issueNumber,
          newBody,
        );
      } catch (err) {
        warn(
          `repo fast-failure tally back-off edit failed (${repo}, #${issueNumber}): ${err}`,
        );
        recordFault(
          "catch_block_warning",
          `repo fast-failure tally back-off edit failed (${repo}): ${err}`,
        );
        return decide({
          action: "recorded",
          targetRepo,
          issueNumber,
          created,
          count,
          backedOff: false,
        });
      }
      return decide({
        action: "recorded",
        targetRepo,
        issueNumber,
        created,
        count,
        backedOff: true,
      });
    }

    return decide({
      action: "recorded",
      targetRepo,
      issueNumber,
      created,
      count,
      backedOff: tallyBackOffApplies(body, repo, tally, opts.policy),
    });
  } catch (err) {
    // Belt and braces: the release path must never see an exception here.
    recordFault(
      "catch_block_warning",
      `repo fast-failure tally threw (${repo}): ${err}`,
    );
    return decide({ action: "suppressed", reason: "gh_failed" });
  }
}

// ---------------------------------------------------------------------------
// Repeat clone corruption within 24h — immediate back-off (Issue #2958).
// ---------------------------------------------------------------------------

export interface EscalateRepeatCloneCorruptionOptions
  extends AlertDedupAuthorOptions {
  /** Repository whose clone corrupted twice within 24 h. */
  repo: string;
  /** Issue whose run hit the repeat corruption. */
  failedIssueNumber: number;
  /** The repeat-corruption event recorded by `corrupt_clone_recovery.ts`. */
  repeat: CloneCorruptRepeat;
  policy: RepoFastFailurePolicy;
  /** gh runner: resolves stdout, rejects on failure. */
  ghFn: (args: string[]) => Promise<string>;
  /** Injected clock (epoch seconds). */
  nowSeconds?: () => number;
  /** Target repo override (tests). */
  targetRepo?: string;
  /** Sink for info-level decisions. */
  log?: (line: string) => void;
  /** Sink for warnings; defaults to `log`. */
  warn?: (line: string) => void;
  /** Sink for error-level failures. Defaults to `console.error`. */
  error?: (line: string) => void;
  /** Records the filing attestation (Issue #1277). Injected by tests. */
  recordFiling?: (filing: SelfDiagnosticFiling) => Promise<boolean>;
  /** Fault-event recorder; defaults to `recordFaultEvent`. Injected by tests. */
  recordFault?: (event: FaultEvent, context?: string) => void;
  /** Label applied. Defaults to `"needs-human"`. */
  needsHumanLabel?: string;
  /** Test seam for {@link escalateToHuman}. */
  escalate?: typeof escalateToHuman;
}

export type EscalateRepeatCloneCorruptionResult =
  | { action: "suppressed"; reason: "gh_failed" }
  | {
    action: "escalated";
    targetRepo: string;
    issueNumber: number;
    created: boolean;
    backedOff: boolean;
    commentPosted: boolean;
    labelAdded: boolean;
  };

const DEFAULT_REPEAT_CLONE_CORRUPTION_LABEL = "needs-human";

/** A no-op Logger whose `warn`/`error` route to the ERROR sink. Issue #2958. */
function buildErrorOnlyLogger(error: (line: string) => void): Logger {
  const noop = () => {};
  const route = (message: string, context?: unknown) => {
    error(
      context === undefined ? message : `${message} ${JSON.stringify(context)}`,
    );
  };
  return {
    info: noop,
    warn: route,
    error: route,
    debug: noop,
    security: noop,
    skipReason: noop,
    timing: noop,
    scanSummary: noop,
    workerSummary: noop,
  };
}

/**
 * Escalate a repeat clone corruption (the same repository's clone
 * corrupting twice within 24 h) straight to a human, backing the repository
 * off fleet-wide immediately rather than waiting for the fast-failure
 * tally's own threshold (Issue #2958).
 *
 * Reuses the repository's one fleet-wide tally issue
 * ({@link findOrCreateRepoFastFailureTallyIssue}) so the fleet keeps a
 * single place to compare notes, rather than filing a second issue type.
 * Posts one `needs-human` escalation comment through {@link escalateToHuman}
 * with `commentFirst: true`, so the label never appears without its
 * explanation; backs the repository off immediately (no threshold) rather
 * than counting towards the ordinary tally.
 *
 * Never throws: the caller is the claim-release path. Every failure is
 * logged via `error` and, when GitHub itself could not be reached for the
 * find-or-create step, the whole escalation is suppressed as `gh_failed`
 * rather than risk a half-done state.
 */
export async function escalateRepeatCloneCorruption(
  opts: EscalateRepeatCloneCorruptionOptions,
): Promise<EscalateRepeatCloneCorruptionResult> {
  const log = opts.log ?? (() => {});
  const warn = opts.warn ?? log;
  const error = opts.error ?? ((line: string) => console.error(line));
  const recordFault = opts.recordFault ?? recordFaultEvent;
  const repo = opts.repo;
  const repeat = opts.repeat;
  const now = (opts.nowSeconds ?? (() => Math.floor(Date.now() / 1000)))();
  const targetRepo = opts.targetRepo ?? resolveRepoFastFailureTarget(repo);
  const needsHumanLabel = opts.needsHumanLabel ??
    DEFAULT_REPEAT_CLONE_CORRUPTION_LABEL;
  const escalate = opts.escalate ?? escalateToHuman;

  try {
    // 1. Find or create the repository's one fleet-wide tally issue.
    const recordFiling = opts.recordFiling ??
      ((filing: SelfDiagnosticFiling) =>
        recordSelfDiagnosticFiling(filing, { log: opts.log }));
    const found = await findOrCreateRepoFastFailureTallyIssue({
      ...opts,
      repo,
      targetRepo,
      log,
      recordFault,
      recordFiling,
    });
    if (!found.ok) {
      error(
        `repo fast-failure repeat-corruption: find-or-create tally issue failed (${repo})`,
      );
      return { action: "suppressed", reason: "gh_failed" };
    }
    const issueNumber = found.issueNumber;
    const created = found.created;

    // 2. Back off immediately — no threshold — unless already held. An
    // ordinary threshold back-off can be released by action-scoped evidence,
    // so the clone-corruption explanation is put in front of it to make the
    // hold unconditional.
    let backedOff = false;
    try {
      const raw = await opts.ghFn([
        "issue",
        "view",
        String(issueNumber),
        "--repo",
        targetRepo,
        "--json",
        "body",
      ]);
      const parsed = JSON.parse(raw) as { body?: string };
      const body = parsed.body ?? "";
      const marker = formatRepoFastFailureMarker(repo);
      const ordinary = isOrdinaryTallyBackOff(body, repo);
      if (!isRepoFastFailureIssue(body, repo) || ordinary) {
        const nowIso = new Date(now * 1000).toISOString();
        const newBody = marker + "\n\n" +
          `**Backed off** at ${nowIso}: the clone of ${repo} corrupted ` +
          `twice within 24 h on ${repeat.host} (repeat clone corruption). ` +
          `Every host now skips ${repo} until this issue is closed.` +
          "\n\n" + (ordinary ? body.slice(marker.length + 2) : body);
        await editRepoFastFailureIssueBody(
          opts.ghFn,
          targetRepo,
          issueNumber,
          newBody,
        );
        backedOff = true;
      }
    } catch (err) {
      warn(
        `repo fast-failure repeat-corruption: view/edit issue body failed ` +
          `(${repo}, #${issueNumber}): ${err}`,
      );
      recordFault(
        "catch_block_warning",
        `repo fast-failure repeat-corruption view/edit failed (${repo}): ${err}`,
      );
      // Continue: the comment must still be posted even when the back-off
      // edit itself could not be confirmed.
    }

    // 3. Post the one escalation comment, label after (commentFirst).
    const previousGitMessage = repeat.previousGitMessage
      ? sanitiseReason(repeat.previousGitMessage)
      : "not recorded";
    const currentGitMessage = sanitiseReason(repeat.currentGitMessage);
    const aside = repeat.aside ? safeForBody(repeat.aside) : "not recorded";
    const reason = [
      `The clone of **${repo}** corrupted twice within 24 h on host ` +
      `\`${repeat.host}\`:`,
      "",
      `- Previous corruption at ${repeat.previousAt}:`,
      "```",
      previousGitMessage,
      "```",
      `- Current corruption at ${repeat.currentAt}:`,
      "```",
      currentGitMessage,
      "```",
      `- Moved-aside copy: ${aside}`,
      "",
      `The run that hit this was ${repo}#${opts.failedIssueNumber}.`,
    ].join("\n");
    const nextStep = [
      "- [ ] Check the host's disk health (SMART / dmesg for I/O errors).",
      "- [ ] Check the volume the clone lives on for corruption or " +
      "exhaustion.",
      "- [ ] Re-clone the repository by hand and inspect the moved-aside " +
      "copy for the cause.",
      "- [ ] Close this issue to lift the fleet-wide back-off once resolved.",
    ].join("\n");

    const ghClient = createGhEscalationClient(opts.ghFn);
    const logger = buildErrorOnlyLogger(error);
    const dedupKey =
      `clone-corrupt-repeat:${repo}:${repeat.host}:${repeat.previousAt}`;

    const result = await escalate({
      ghClient,
      repo: targetRepo,
      target: { kind: "issue", number: issueNumber },
      needsHumanLabel,
      reason,
      nextStep,
      heading: `Repeat clone corruption on ${repeat.host}`,
      dedupKey,
      deps: {
        dedupAuthors: opts,
        github: {
          // Issue #2958: `needs-human` is a fleet label that exists on
          // every monitored repository (the ordinary escalation path
          // relies on it), so this escalation never creates labels — a
          // missing label reads as a failed label add, which is loud.
          ensureLabelExists: () =>
            Promise.resolve({ ok: true, value: undefined }),
        },
      },
      logger,
      commentFirst: true,
    });

    if (!result.ok) {
      error(
        `repo fast-failure repeat-corruption: escalateToHuman failed ` +
          `(${repo}, #${issueNumber}): ${result.error.message}`,
      );
      return {
        action: "escalated",
        targetRepo,
        issueNumber,
        created,
        backedOff,
        commentPosted: false,
        labelAdded: false,
      };
    }

    const { commentPosted, labelAdded, dedupSkipped } = result.value;
    if (!labelAdded) {
      // Issue #2958: the label is the alert. Whether the comment went up
      // (and the label add failed) or a dedup match skipped it (and the
      // label add failed), a missing label is an ERROR either way.
      error(
        `repo fast-failure repeat-corruption: comment ${
          dedupSkipped ? "matched a prior escalation but" : "posted but"
        } ${needsHumanLabel} label add failed (${repo}, #${issueNumber})`,
      );
    } else if (dedupSkipped && !commentPosted) {
      log(
        `repo fast-failure repeat-corruption: a prior escalation comment ` +
          `already explains it; ${needsHumanLabel} ensured (${repo}, #${issueNumber})`,
      );
    }

    return {
      action: "escalated",
      targetRepo,
      issueNumber,
      created,
      backedOff,
      commentPosted,
      labelAdded,
    };
  } catch (err) {
    // Belt and braces: the release path must never see an exception here.
    error(`repo fast-failure repeat-corruption threw (${repo}): ${err}`);
    recordFault(
      "catch_block_warning",
      `repo fast-failure repeat-corruption threw (${repo}): ${err}`,
    );
    return { action: "suppressed", reason: "gh_failed" };
  }
}
