/**
 * GitHub API query functions for issue discovery (Issue #910).
 *
 * Replaces worker/shared/issue_query.sh with type-safe TypeScript.
 * Handles all direct GitHub API interactions for issue finding:
 * querying issues, fetching PRs, checking PR blocking, and
 * verifying label authorship for security.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import {
  assignmentIdFromBody,
  extractClosingIssueNumbers,
  extractIssueNumberFromPrTitle,
} from "./pr_body.ts";
import {
  closesWithUnknownEvidence,
  extractPartOfIssueNumbers,
  findMissingCriteria,
  namesIssueOnlyAsPartOf,
} from "./missing_criterion_close_guard.ts";
import { partitionUnmetCriteria } from "./mixed_verification_intake.ts";
import { runGhCommand } from "./github.ts";
import {
  prTitleMatchesIssue,
  prTitleReferencesIssue,
} from "./pr_title_issue_ref.ts";
import { isMilestoneSyncBranch } from "./milestone_sync_branch.ts";
import { issueNumberFromBranch } from "./issue_branch_candidates.ts";
// Issue #2900: re-export the single canonical milestone-branch namer from
// git_branch.ts so PR-blocking uses the same branch name the feature PR
// actually targets (50-char slug cap + trailing-hyphen strip).
import { createMilestoneBranchName } from "./git_branch.ts";
import { isHumanAuthoredPr } from "./fleet_authors.ts";
import { normaliseGhAppLogin } from "./trust_exclusions.ts";
export { createMilestoneBranchName };
import { CLOSED_MILESTONE_CACHE_PREFIX, IssueCache } from "./issue_cache.ts";
import type { IssueSubAgentTier, WorkerConfig } from "../types.ts";
import { subAgentTierFromBody } from "./pr_body.ts";
import { parseBundleMarker } from "./issue_bundling.ts";
import type { FilterableIssue } from "./issue_filter.ts";
import { TimelineCache } from "./timeline_cache.ts";
import { isWorkerPlanningHandoff } from "./planning_handoff_trust.ts";
// Issue #4037: fold the per-tick issue-list fetch into the access store.
import { classifyProbeFailure } from "./idle_detect_diagnostics.ts";
import { recordRepoProbeBestEffort } from "./monitored_repo_access.ts";
import {
  type TimelineLabelEventJson,
  validateIssueLabelsJson,
  validateTimelineLabelEventsJson,
} from "./validation.ts";

/**
 * Open PR data for blocking checks.
 */
export interface OpenPR {
  number: number;
  title: string;
  baseRefName: string;
  headRefName: string;
  /**
   * The fleet login this PR was fetched under (Issue #4024). Stamped by
   * `fetchOpenPRsByUser` from the `--author` it queried, so a blocking
   * decision can name the author and check it against the PR-maintenance
   * scan set. Optional: cache entries written before #4024 lack it.
   */
  author?: string;
  /**
   * The login of the head repository's owner, when the query asked for it
   * (Issue #1264). `gh pr list --head <branch>` matches on `headRefName`
   * alone, so a fork's PR appears in a per-branch listing exactly like a
   * PR from the target repo. Any consumer that acts *destructively* on a
   * listed PR must compare this against the target repo's owner. Optional:
   * queries that do not request the field, and cache entries written
   * before #1264, leave it unset — treat unset as "ownership unknown" and
   * refuse to act.
   */
  headRepositoryOwner?: string;
  /**
   * True when the head branch lives in a **different** repository — a fork
   * (Issue #1264). Set only when the query asked for it; unset means
   * "unknown", which a destructive consumer must treat as "not ours".
   */
  isCrossRepository?: boolean;
  /**
   * True when the PR is a draft (Issue #1800). GitHub refuses to arm
   * auto-merge on a draft, so the sweep skips one rather than failing on
   * it every cycle. Set only when the query asked for it; cache entries
   * written before #1800 leave it unset, which means "unknown" and is
   * treated as not a draft.
   */
  isDraft?: boolean;
  /**
   * The companions a bundled PR works besides the issue its title names, read
   * from the worker's bundle marker in its body (Issue #6281). Set only when
   * the query asked for the body; unset or empty means the PR holds no
   * companion.
   */
  bundleCompanions?: number[];
}

/**
 * A row of the per-author open-PR listing. Kept apart from {@link OpenPR}
 * because {@link OpenPRWithBody} carries `labels` as plain names.
 */
export interface OpenPRByUser extends OpenPR {
  /**
   * The PR's labels (Issue #6122). Set only when the query asked for them;
   * unset means "unknown" — cache entries written before #6122, and
   * prefetched entries whose labels may be incomplete, lack it.
   */
  labels?: { name: string }[];
}

/**
 * Open PR with body content, used by helpers that need to identify
 * worker PRs by body marker (Issue #1787).
 */
export interface OpenPRWithBody extends OpenPR {
  body: string;
  url: string;
  /**
   * The PR's label names (Issue #2409). Carried by {@link fetchAllOpenPRs}
   * only, so a pass that would otherwise ask each repository "which open PRs
   * carry label X?" every cycle can read the answer off the listing the scan
   * already holds. Absent on rows from a listing that did not ask for labels.
   */
  labels?: string[];
  /**
   * The listing author's login, when `gh` reported one (Issue #1846).
   *
   * A GitHub App author is recorded as `<slug>[bot]`, the REST form, not the
   * `app/<slug>` that `gh pr list --json author` reports (Issue #4719). An
   * ordinary user's login is recorded as reported.
   *
   * Named apart from {@link OpenPR.author} deliberately: that field carries
   * the *fleet login the PR was fetched under* (Issue #4024) and feeds
   * `getBlockingPRForIssue`, so overloading it with the listing's own author
   * would silently change which PRs block issue pickup. Unset means the
   * author could not be established — a consumer that acts on authorship
   * must treat that as "unknown" and refuse to act.
   */
  authorLogin?: string;
  /** Head commit SHA, when the query asked for it (Issue #1846). */
  headRefOid?: string;
  /**
   * The PR's armed auto-merge request, when the query asked for it
   * (Issue #1846). `null` means "asked for, not armed"; unset means the
   * query did not ask.
   */
  autoMergeRequest?: { mergeMethod: string } | null;
  /** `MERGEABLE` / `CONFLICTING` / `UNKNOWN`, when asked for (Issue #1846). */
  mergeable?: string;
}

/**
 * Merged PR with head branch info (Issue #1787).
 */
export interface MergedPR {
  /** Null means no marker; absent on older cache rows, which callers re-read. */
  lifecycleAssignmentId?: string | null;
  number: number;
  title: string;
  headRefName: string;
  /**
   * ISO-8601 merge timestamp, or `""` when it could not be read — including
   * from a cache entry written before this field was collected (Issue #482).
   *
   * Consumers that act destructively on the PR/issue link must treat `""` as
   * "ordering unknown" and defer, never as permission to proceed: an issue
   * filed after the merge cannot be the merge's subject, and that is only
   * decidable with this timestamp.
   */
  mergedAt: string;
  /**
   * Issues the PR body's closing keywords name (`Fixes #N`, `Closes #N`, …),
   * same-repository only (Issue #1528). GitHub honours them only on a merge
   * into the default branch, so a sub-issue PR merged into a milestone
   * branch never closed its issue and held the rollup shut; the closers read
   * them here instead. Absent on a cache entry written before this field was
   * collected — treat as no references, never as "no fix".
   */
  closingRefs?: number[];
  /**
   * Same-repository issues the body names as `Part of #N` (Issue #5135). The
   * closers leave such an issue open unless a closing keyword also names it.
   * Absent on a `prs_merged_${user}` entry written before this field was
   * collected (no reader of that key reads it); the `prs_merged_any_v2` key
   * the closer reads was bumped so every entry it serves carries it.
   */
  partOfRefs?: number[];
  /**
   * The `partial` and `missing` entries of the PR body's `## Acceptance
   * Criteria` block (Issues #3177, #4644): a merged PR whose own summary has
   * an owed one (not an unknown external result) does not close its issue. Absent on a cache
   * entry written before this field was collected — treat as none.
   */
  missingCriteria?: string[];
  /**
   * The sub-agent tier from the PR body's `vibe-sub-agent-tier` marker,
   * `sonnet` when the body has none (Issue #3404). Absent on a cache entry
   * written before this field was collected — consumers treat absent as
   * unknown, not as sonnet.
   */
  subAgentTier?: IssueSubAgentTier;
}

/**
 * Recently-closed PR data for duplicate prevention (Issue #1427).
 */
export interface ClosedPR {
  number: number;
  title: string;
  closedAt: string;
  /**
   * Issue #3151: distinguishes a **merged** fleet PR (permanent skip — an
   * issue whose fleet PR merged is done for the fleet, regardless of the
   * cooldown window) from a **closed-unmerged** PR (cooldown-windowed retry
   * path). Optional so older cached `ClosedPR[]` payloads remain valid; a
   * missing value is treated as closed-unmerged.
   */
  merged?: boolean;
  /** Issues the PR body's closing keywords name (Issue #1528); see MergedPR. */
  closingRefs?: number[];
  /**
   * Issues the PR body names only as `Part of #N` (Issue #3177): work left
   * unfinished, so a merge does not end the issue for the fleet. Absent on
   * an older cache row — treat as none.
   */
  partOfRefs?: number[];
  /**
   * The body's `partial` / `missing` closure entries (Issue #3177). The
   * closers leave every issue such a merged PR names open, queued to finish,
   * so its merge does not end the issue for the fleet either. Absent on an
   * older cache row — treat as none.
   */
  missingCriteria?: string[];
}

/**
 * Closed PR with merge state (Issue #1809).
 *
 * Used by repo-wide closed-PR scans (e.g. stuck_recovery's
 * `detectAssignedWithClosedPr`) so callers can distinguish
 * closed-not-merged from merged PRs without an extra `gh pr view`.
 */
export interface ClosedPRWithMerge {
  /** Null means no marker; absent on older cache rows, which callers re-read. */
  lifecycleAssignmentId?: string | null;
  number: number;
  title: string;
  mergedAt: string | null;
  closedAt: string | null;
  /** Issues the PR body's closing keywords name (Issue #1528); see MergedPR. */
  closingRefs?: number[];
  /** Issues the body names only as `Part of #N` (Issue #3177); see ClosedPR. */
  partOfRefs?: number[];
  /** The body's unmet closure entries (Issue #3177); see ClosedPR. */
  missingCriteria?: string[];
}

/**
 * Blocking PR information.
 */
export interface BlockingPRInfo {
  number: number;
  title: string;
  /**
   * The login the blocking PR was fetched under (Issue #4078), carried
   * through from {@link OpenPR.author}. Callers classify the block with
   * it: a PR authored outside the fleet's push-capable accounts is one
   * no maintenance scan will ever fix, answer, or merge, so the blocked
   * issue is escalated instead of left to stall silently (#4023).
   * Empty when the fetch never stamped it (a pre-#4024 cache entry).
   */
  author: string;
  /**
   * Set only when a **non-milestone** issue is held because the fleet's open
   * PRs on the repo's default-branch stream have reached the slot cap
   * (Issue #2663). No single PR is "the" blocker then — the count is — so a
   * reporter states `open` against `cap` rather than naming {@link number}.
   * Absent for a milestone-branch hold, which is still one PR per milestone.
   */
  fleetPrCap?: { open: number; cap: number };
}

/**
 * Validate a raw `subIssuesSummary` field from `gh issue list` (Issue #3314).
 *
 * Only `total` and `completed` are kept (`percentCompleted` is derivable and
 * not needed); malformed shapes (non-numbers, negatives) return `undefined`
 * so an absent or broken field behaves exactly like an issue with no
 * sub-issues at all.
 */
export function parseSubIssuesSummary(
  raw: unknown,
): { total: number; completed: number } | undefined {
  if (!isRecord(raw)) return undefined;
  const { total, completed } = raw;
  if (
    typeof total !== "number" || !Number.isFinite(total) || total < 0 ||
    typeof completed !== "number" || !Number.isFinite(completed) ||
    completed < 0
  ) {
    return undefined;
  }
  return { total, completed };
}

/**
 * Does `issue` have any open native GitHub sub-issues?
 *
 * Lives here (not in `idle_decision_census.ts`, its only prior home) so both
 * the census and the audit (`idle_detect_diagnostics.ts`) can import it
 * without a circular dependency between those two modules (Issue #3314).
 */
export function hasOpenSubIssues(
  issue: { subIssuesSummary?: { total: number; completed: number } },
): boolean {
  // SIMPLE-ON-PURPOSE: native sub-issue counts only, not body task-list children or not-planned closures (over-holds safely) — upgrade when an inversion alert names a task-list-only or not-planned-closed parent.
  const summary = issue.subIssuesSummary;
  if (summary === undefined) return false;
  return summary.total > summary.completed;
}

/**
 * Refuse to treat a failed gh list call as an empty list (Issue #4257).
 *
 * `runGh`-style wrappers return `""` on failure (rate limit, network,
 * auth). Parsing that leniently yields `[]`, and caching it poisons the
 * shared iteration cache for the TTL — every downstream reader then sees
 * an empty repo (the #3906/#3908 incident shape). A genuine empty list
 * is the two-byte output `[]`; anything empty or unparseable is a failed
 * call and throws before any cache write.
 */
function assertListOutput(output: string, context: string): void {
  const trimmed = output.trim();
  if (trimmed === "") {
    throw new Error(
      `${context}: gh returned no output — treating as a failed call, ` +
        `not an empty list (Issue #4257)`,
    );
  }
  try {
    JSON.parse(trimmed);
  } catch {
    throw new Error(
      `${context}: gh output was not valid JSON — treating as a failed ` +
        `call (Issue #4257)`,
    );
  }
}

/**
 * Parse raw gh issue list JSON into FilterableIssue array.
 *
 * Reject malformed lists and rows with field context before callers can
 * cache an incomplete snapshot (Issue #4124). Optional absent fields retain
 * their existing defaults; malformed supplied values are never skipped.
 *
 * @param jsonStr - Raw JSON string from gh CLI
 * @returns Parsed issues
 * @throws When the output is invalid JSON, not an array, or has a malformed row.
 */
export function parseIssueListJson(jsonStr: string): FilterableIssue[] {
  assertListOutput(jsonStr, "parseIssueListJson");
  const raw: unknown = JSON.parse(jsonStr);
  if (!Array.isArray(raw)) {
    throw new Error("parseIssueListJson: expected a JSON array");
  }
  // Inline runtime shape guard — gh CLI output at trust boundary (Issue #1532).
  const issues: FilterableIssue[] = [];
  for (const [index, item] of raw.entries()) {
    const reject: (field: string) => never = (field) => {
      throw new Error(
        `parseIssueListJson: row ${index} — malformed ${field} (Issue #4124)`,
      );
    };
    if (!isRecord(item)) reject("row");
    if (typeof item.number !== "number") reject("number");
    if (typeof item.title !== "string") reject("title");
    const author = singleStringField(item.author, "login");
    if (author === null) {
      reject("author");
    }
    const assignees = stringListField(item.assignees, "login");
    if (assignees === null) {
      reject("assignees");
    }
    const labels = stringListField(item.labels, "name");
    if (labels === null) {
      reject("labels");
    }
    const milestone = singleStringField(item.milestone, "title");
    if (milestone === null) {
      reject("milestone");
    }
    const issue: FilterableIssue = {
      number: item.number,
      title: item.title,
      url: stringOrEmpty(item.url),
      author,
      assignees,
      labels,
      createdAt: stringOrEmpty(item.createdAt),
      updatedAt: stringOrEmpty(item.updatedAt),
      milestone,
    };
    // Body is optional in `FilterableIssue`; include it only when present
    // so older cached payloads remain compatible (Issue #1805).
    if (typeof item.body === "string") {
      issue.body = item.body;
    }
    // Issue #3314: GitHub native sub-issue counts, kept only when valid.
    const subIssuesSummary = parseSubIssuesSummary(item.subIssuesSummary);
    if (subIssuesSummary !== undefined) {
      issue.subIssuesSummary = subIssuesSummary;
    }
    issues.push(issue);
  }
  return issues;
}

/** Type guard for plain objects used by inline validators (Issue #1532). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `""` when absent, the string under `key` when valid, else `null` (Issue #4110). */
function singleStringField(value: unknown, key: string): string | null {
  if (value === undefined || value === null) return "";
  if (!isRecord(value)) return null;
  const inner = value[key];
  return typeof inner === "string" ? inner : null;
}

/** `[]` when absent, the strings under `key` when every element is valid, else `null` (Issue #4110). */
function stringListField(value: unknown, key: string): string[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const element of value) {
    if (!isRecord(element)) return null;
    const inner = element[key];
    if (typeof inner !== "string") return null;
    out.push(inner);
  }
  return out;
}

/** `value` when it is a string, else `""` (Issue #4110). */
function stringOrEmpty(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * Parse raw gh pr list JSON into an OpenPRByUser array.
 *
 * @param jsonStr - Raw JSON string from gh CLI
 * @returns Parsed PRs
 */
export function parsePRListJson(jsonStr: string): OpenPRByUser[] {
  try {
    const raw: unknown = JSON.parse(jsonStr);
    if (!Array.isArray(raw)) return [];
    // Inline runtime shape guard (Issue #1532).
    const items: OpenPRByUser[] = [];
    for (const item of raw) {
      if (!isRecord(item)) continue;
      if (typeof item.number !== "number") continue;
      const entry: OpenPRByUser = {
        number: item.number,
        title: typeof item.title === "string" ? item.title : "",
        baseRefName: typeof item.baseRefName === "string"
          ? item.baseRefName
          : "",
        headRefName: typeof item.headRefName === "string"
          ? item.headRefName
          : "",
      };
      // Issue #1264: `author` and `headRepositoryOwner` are nested login
      // objects in the `gh` JSON. Only set when actually present, so an
      // absent field stays `undefined` ("unknown") rather than "".
      const author = isRecord(item.author) ? item.author.login : undefined;
      if (typeof author === "string" && author !== "") entry.author = author;
      const headOwner = isRecord(item.headRepositoryOwner)
        ? item.headRepositoryOwner.login
        : undefined;
      if (typeof headOwner === "string" && headOwner !== "") {
        entry.headRepositoryOwner = headOwner;
      }
      if (typeof item.isCrossRepository === "boolean") {
        entry.isCrossRepository = item.isCrossRepository;
      }
      if (typeof item.isDraft === "boolean") entry.isDraft = item.isDraft;
      // Issue #6281: keep only the bundle marker's companions, not the body,
      // so the cached listing stays small.
      if (typeof item.body === "string") {
        const companions = parseBundleMarker(item.body);
        if (companions.length > 0) entry.bundleCompanions = companions;
      }
      // Issue #6122: one unreadable label leaves the set unset ("unknown"), as
      // a partial set could hide `needs-human`.
      if (Array.isArray(item.labels)) {
        const labels = item.labels.flatMap((label: unknown) =>
          isRecord(label) && typeof label.name === "string"
            ? [{ name: label.name }]
            : []
        );
        if (labels.length === item.labels.length) entry.labels = labels;
      }
      items.push(entry);
    }
    return items;
  } catch {
    return [];
  }
}

/**
 * The `issues_all` cache payload (Issue #1486).
 *
 * The listing is stored with the `--limit` it was fetched with, so a caller
 * asking for a wider listing is never handed a narrower cached one.
 */
interface AllIssuesCacheEntry {
  /** The `--limit` this listing was fetched with. */
  limit: number;
  /** The issues returned by that listing. */
  issues: FilterableIssue[];
  /**
   * Rows GitHub returned. Older cache entries may have dropped malformed rows.
   *
   * Exhaustion is judged on this, not on `issues.length`: a listing that hit
   * its limit but lost one unparseable row would otherwise look short - and
   * therefore complete - to a wider caller. Absent on a legacy entry.
   */
  rawCount?: number;
}

/**
 * Read an `issues_all` cache payload, tolerating the pre-#1486 bare array.
 *
 * A legacy entry carries no limit, so it is treated as the historical
 * default (100) — the conservative reading, which at worst costs one
 * refetch for a wider caller.
 *
 * @param cached - Whatever the cache returned.
 * @returns The normalised entry, or `null` when there was nothing usable.
 */
function readAllIssuesEntry(cached: unknown): AllIssuesCacheEntry | null {
  if (cached === null || cached === undefined) return null;
  if (Array.isArray(cached)) {
    return { limit: LEGACY_ALL_ISSUES_LIMIT, issues: cached };
  }
  if (!isRecord(cached)) return null;
  if (typeof cached.limit !== "number" || !Array.isArray(cached.issues)) {
    return null;
  }
  return {
    limit: cached.limit,
    issues: cached.issues as FilterableIssue[],
    ...(typeof cached.rawCount === "number"
      ? { rawCount: cached.rawCount }
      : {}),
  };
}

/** Rows in a `gh issue list` payload, or `null` when it is unreadable. */
function countListRows(output: string): number | null {
  try {
    const parsed: unknown = JSON.parse(output.trim() || "[]");
    return Array.isArray(parsed) ? parsed.length : null;
  } catch {
    return null;
  }
}

/** The `--limit` a pre-#1486 cache entry was written with. */
const LEGACY_ALL_ISSUES_LIMIT = 100;

/**
 * gh < 2.94.0 doesn't know the `subIssuesSummary` field (added in cli/cli
 * v2.94.0's `issueOnlyFields`) and rejects it with this message (Issue
 * #3318). The worker container pins a newer gh, but `docs/SETUP.md`'s
 * `apt-get install -y gh` gives operators 2.4.0 (Ubuntu 22.04), 2.23.0
 * (Debian 12) or 2.45.0 (Ubuntu 24.04) — all too old — and
 * `fetchAllIssues` backs the host-run `diagnose-repo`/`diagnose-issue`
 * commands.
 */
const SUBISSUES_SUMMARY_UNSUPPORTED = /Unknown JSON field: "subIssuesSummary"/;

const ALL_ISSUES_FIELDS =
  "number,title,assignees,url,labels,createdAt,updatedAt,author,milestone,body,subIssuesSummary";
/** Same fields, without the field gh < 2.94.0 rejects (Issue #3318). */
const ALL_ISSUES_FIELDS_NO_SUB_ISSUES =
  "number,title,assignees,url,labels,createdAt,updatedAt,author,milestone,body";

function fetchAllIssuesJson(
  repo: string,
  limit: number,
  ghCommandFn: (args: string[]) => Promise<string>,
  fields: string,
): Promise<string> {
  return ghCommandFn([
    "issue",
    "list",
    "--repo",
    repo,
    "--state",
    "open",
    "--json",
    fields,
    "--limit",
    String(limit),
  ]);
}

/**
 * Fetch all open issues for a repo with comprehensive fields.
 *
 * Issue #4037: this is the issue-list fetch the Priority 2 scan already
 * performs for every monitored repo on every tick, so its outcome is
 * folded into the per-repo access store (#4036) — no new API call, and
 * the signal stays fresh on busy ticks when the idle-detect audit never
 * runs. Only a real fetch is recorded: a cache hit returns above, since
 * a cached read is not evidence of current access.
 *
 * Issue #1486: the one `issues_all` entry is shared by callers asking for
 * different limits (200 from `find_oldest_issue`, 100 from `stuck_recovery`
 * and `find_planning_issues`). Whichever call ran first used to decide what
 * every later caller saw, so a pass that asked for 200 could silently be
 * handed a 100-issue listing. The limit the entry was fetched with is now
 * stored beside it and a narrower entry is refetched rather than served —
 * unless GitHub returned fewer rows than that limit, which proves the
 * listing was exhaustive.
 *
 * @param repo - Repository in "owner/repo" format
 * @param cache - Optional cache instance
 * @param limit - Maximum issues to fetch (default: 100)
 * @param ghCommandFn - Optional gh command function for testing
 * @returns Array of filterable issues
 */
export async function fetchAllIssues(
  repo: string,
  cache?: IssueCache,
  limit = 100,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
): Promise<FilterableIssue[]> {
  const cacheKey = "issues_all";

  if (cache) {
    const entry = readAllIssuesEntry(await cache.read<unknown>(repo, cacheKey));
    // Serve when the cached listing is at least as wide as this request, or
    // when it came back short of its own limit (so nothing was truncated).
    const rows = entry === null ? 0 : entry.rawCount ?? entry.issues.length;
    if (entry !== null && (entry.limit >= limit || rows < entry.limit)) {
      return entry.issues;
    }
  }

  // Issue #1784: include `updatedAt` so stale-workflow can read from this
  // shared cache without triggering its own per-label gh calls.
  // Issue #1805: include `body` so milestone-health dependency detection
  // can read from the shared cache instead of issuing a second
  // `gh issue list --milestone …` call per milestone.
  // Issue #3314: include `subIssuesSummary` so native sub-issue blocking
  // can be read from this call instead of a per-issue one.
  let output: string;
  try {
    output = await fetchAllIssuesJson(
      repo,
      limit,
      ghCommandFn,
      ALL_ISSUES_FIELDS,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Issue #3318: gh < 2.94.0 rejects `subIssuesSummary` outright. Retry
    // once without it so host-run `diagnose-repo`/`diagnose-issue` keep
    // working on the gh version `docs/SETUP.md` tells operators to
    // `apt-get install`, exactly as they did before Issue #3314.
    if (SUBISSUES_SUMMARY_UNSUPPORTED.test(message)) {
      try {
        output = await fetchAllIssuesJson(
          repo,
          limit,
          ghCommandFn,
          ALL_ISSUES_FIELDS_NO_SUB_ISSUES,
        );
      } catch (retryErr) {
        const retryMessage = retryErr instanceof Error
          ? retryErr.message
          : String(retryErr);
        recordRepoProbeBestEffort(repo, classifyProbeFailure(retryMessage));
        throw retryErr;
      }
    } else {
      // Best-effort bookkeeping only: the error is re-thrown untouched so
      // every caller's control flow is exactly what it was before #4037.
      recordRepoProbeBestEffort(repo, classifyProbeFailure(message));
      throw err;
    }
  }
  recordRepoProbeBestEffort(repo, "ok");

  // Never cache a failure (Issue #4257): a runGh-style "" or garbage
  // payload must surface as an error, not as "repo has no open issues".
  assertListOutput(output, `fetchAllIssues(${repo})`);
  // Issue #4110: a non-array root (e.g. `{}`) is a failed call, not `[]`.
  const rawCount = countListRows(output);
  if (rawCount === null) {
    throw new Error(
      `fetchAllIssues(${repo}): gh output was not a JSON array — treating as a failed call, not an empty list (Issue #4110)`,
    );
  }

  const issues = parseIssueListJson(output);
  if (cache) {
    const entry: AllIssuesCacheEntry = { limit, issues, rawCount };
    await cache.write(repo, cacheKey, entry);
  }
  return issues;
}

/** Cached row for {@link fetchOpenMilestoneClosedCounts} (Issue #2009). */
interface MilestoneClosedCount {
  title: string;
  closed: number;
}

/**
 * Fetch each open milestone's closed-issue count (Issue #2009).
 *
 * Used by issue selection to recognise a *started* milestone — one that
 * already has at least one closed child — without a per-candidate API
 * call. The listing is the same `repos/<repo>/milestones` payload
 * completion already reads; it is cached under `milestones_open_counts`.
 *
 * A missing `closed_issues` field is treated as 0 (not started). A
 * failed or non-array payload throws rather than reading as "no
 * milestones" (Issue #4257).
 *
 * @param repo - Repository in "owner/repo" format
 * @param cache - Optional cache instance
 * @param ghCommandFn - Optional gh command function for testing
 * @returns Map of milestone title → closed-issue count
 */
export async function fetchOpenMilestoneClosedCounts(
  repo: string,
  cache?: IssueCache,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
): Promise<Map<string, number>> {
  const cacheKey = "milestones_open_counts";

  if (cache) {
    const cached = await cache.read<MilestoneClosedCount[]>(repo, cacheKey);
    if (cached) {
      return new Map(cached.map((row) => [row.title, row.closed]));
    }
  }

  const output = await ghCommandFn([
    "api",
    `repos/${repo}/milestones?state=open&per_page=100`,
  ]);
  assertListOutput(output, `fetchOpenMilestoneClosedCounts(${repo})`);

  const parsed: unknown = JSON.parse(output.trim());
  if (!Array.isArray(parsed)) {
    throw new Error(
      `fetchOpenMilestoneClosedCounts(${repo}): gh output was not a JSON ` +
        `array — treating as a failed call, not an empty list (Issue #4257)`,
    );
  }

  const rows: MilestoneClosedCount[] = [];
  for (const item of parsed) {
    if (!isRecord(item)) continue;
    if (typeof item.title !== "string" || item.title === "") continue;
    const closed = typeof item.closed_issues === "number" &&
        Number.isFinite(item.closed_issues) &&
        item.closed_issues >= 0
      ? item.closed_issues
      : 0;
    rows.push({ title: item.title, closed });
  }

  if (cache) {
    await cache.write(repo, cacheKey, rows);
  }
  return new Map(rows.map((row) => [row.title, row.closed]));
}

/**
 * A closed issue with its milestone title, returned by
 * `fetchAllClosedIssues` (Issue #1908).
 */
interface ClosedIssueAll {
  number: number;
  title: string;
  milestone: string | null;
  /**
   * Last-update timestamp (PR #3640 review). Optional: a cache entry written
   * before this field existed lacks it, and a reader must treat that as
   * "unknown" rather than assume a value.
   */
  updatedAt?: string;
}

/**
 * Default limit for `fetchAllClosedIssues` — wide enough to cover the
 * typical active-milestone backlog across a repo while still bounding
 * the `gh` call cost. Picked to comfortably exceed the pre-#1908
 * per-milestone limit of 200 multiplied by the small number of
 * concurrent active milestones we see in practice.
 */
const CLOSED_ALL_DEFAULT_LIMIT = 500;

/**
 * Fetch all closed issues for a repo in a single batch and cache them
 * under `issues_closed_all` (Issue #1908).
 *
 * Counterpart to `fetchAllIssues` for closed issues. Each entry carries
 * its milestone title so per-milestone callers can filter locally
 * rather than issuing a fresh `gh issue list --milestone …` per
 * milestone scan. The cache key is repo-scoped (no milestone
 * namespacing) so concurrent milestone scans within a single iteration
 * share one round-trip.
 * Command and validation failures propagate without writing to the cache.
 */
export async function fetchAllClosedIssues(
  repo: string,
  cache?: IssueCache,
  limit = CLOSED_ALL_DEFAULT_LIMIT,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
): Promise<ClosedIssueAll[]> {
  const cacheKey = "issues_closed_all";

  if (cache) {
    const cached = await cache.read<ClosedIssueAll[]>(repo, cacheKey);
    if (cached) return cached;
  }

  const output = await ghCommandFn([
    "issue",
    "list",
    "--repo",
    repo,
    "--state",
    "closed",
    "--json",
    "number,title,milestone,updatedAt",
    "--limit",
    String(limit),
  ]);

  // Share the open-list validator: neither failures nor partial lists are
  // evidence of an empty repository (Issue #4124).
  const issues: ClosedIssueAll[] = parseIssueListJson(output).map((item) => ({
    number: item.number,
    title: item.title,
    milestone: item.milestone || null,
    ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}),
  }));
  if (cache) await cache.write(repo, cacheKey, issues);
  return issues;
}

/**
 * Fetch closed issues for a specific milestone, matched by title (Issue #1786,
 * batched via `fetchAllClosedIssues` in Issue #1908).
 *
 * Callers: `milestone_progress.ts` and `milestone_health.ts`. Milestone
 * completion reads by number instead (`fetchClosedIssuesByMilestoneNumber`).
 *
 * Bounded by the 500-issue repo-wide batch: a milestone whose closed issues
 * are older than the newest 500 closed issues in the repo gets none of them
 * back here. For an unbounded read by milestone number, use
 * `fetchClosedIssuesByMilestoneNumber` (Issue #3662).
 *
 * Pre-#1908 this issued one
 * `gh issue list --milestone X --state closed` per milestone; now it
 * filters the shared `fetchAllClosedIssues` batch so concurrent
 * milestone scans within a single iteration share one round-trip.
 *
 * The shape returned (`number, title`) matches the pre-#1908 contract,
 * so callers do not need to change. `updatedAt` is added only when the batch
 * carries it (PR #3640 review), so a row read from an older cache entry keeps
 * the original two-field shape.
 */
export async function fetchClosedIssuesByMilestone(
  repo: string,
  milestoneTitle: string,
  cache?: IssueCache,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
): Promise<Array<{ number: number; title: string; updatedAt?: string }>> {
  const all = await fetchAllClosedIssues(
    repo,
    cache,
    CLOSED_ALL_DEFAULT_LIMIT,
    ghCommandFn,
  );
  return all
    .filter((issue) => issue.milestone === milestoneTitle)
    .map((issue) => ({
      number: issue.number,
      title: issue.title,
      ...(issue.updatedAt !== undefined ? { updatedAt: issue.updatedAt } : {}),
    }));
}

/**
 * Fetch every closed issue in one milestone, read by milestone NUMBER through
 * paginated REST (Issue #3662).
 *
 * Unlike `fetchClosedIssuesByMilestone`, this is not bounded by the 500-issue
 * repo-wide batch: `repos/<repo>/issues?milestone=N&state=closed` pages through
 * every closed issue in the milestone, so an older milestone whose issues have
 * fallen out of the newest-first batch still reads in full. Pull requests are
 * dropped by the `--jq` filter.
 *
 * Failure throws, unlike `fetchClosedIssuesByMilestone` which swallows gh
 * failures into an uncached []. A failed read must not look like "no closed
 * issues", so a blank or unparseable page, or a gh error, propagates to the
 * caller. Nothing is cached on a failure.
 *
 * Cache: stored under `issues_closed_milestone_<N>`, one entry per milestone.
 * A worker close or reopen does not carry the milestone number, so
 * `noteGhIssueClose` drops every `issues_closed_milestone_` key in the repo.
 * Otherwise the entry lives until its TTL (600 seconds by default) or until
 * `invalidateRepo` clears the whole repo.
 *
 * @param repo - Repository in "owner/repo" format
 * @param milestoneNumber - The milestone's number, not its title; must be a
 *   positive integer because it is interpolated into a REST path
 * @param cache - Optional file cache, keyed per milestone
 * @param ghCommandFn - Runs `gh` (injectable for testing)
 * @returns Closed issues in the milestone across every page, in page order
 * @throws When `milestoneNumber` is not a positive integer, when gh fails, or
 *   when any page is blank, not JSON, or not an array
 */
export async function fetchClosedIssuesByMilestoneNumber(
  repo: string,
  milestoneNumber: number,
  cache?: IssueCache,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
): Promise<Array<{ number: number; title: string; updatedAt?: string }>> {
  // Checked before any gh call or cache read: the number goes into a REST path.
  if (!Number.isInteger(milestoneNumber) || milestoneNumber <= 0) {
    throw new Error(
      `fetchClosedIssuesByMilestoneNumber(${repo}): milestone number must be ` +
        `a positive integer, got ${milestoneNumber}`,
    );
  }

  const cacheKey = `${CLOSED_MILESTONE_CACHE_PREFIX}${milestoneNumber}`;
  const context =
    `fetchClosedIssuesByMilestoneNumber(${repo}, ${milestoneNumber})`;

  if (cache) {
    const cached = await cache.read<
      Array<{ number: number; title: string; updatedAt?: string }>
    >(repo, cacheKey);
    if (Array.isArray(cached)) return cached;
  }

  // Errors propagate: no try/catch here, so a failed read is never an [].
  const output = await ghCommandFn([
    "api",
    `repos/${repo}/issues?milestone=${milestoneNumber}&state=closed&per_page=100`,
    "--paginate",
    "--jq",
    '[.[] | select(has("pull_request") | not) | {number, title, updated_at}]',
  ]);

  // `--paginate` prints one JSON array per page, one per line, so the payload
  // is validated line by line: assertListOutput parses the whole string and
  // would reject a multi-page payload. Blank output has no lines at all and
  // must still throw rather than read as "no closed issues" (Issue #4257).
  const lines = output.split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    throw new Error(
      `${context}: gh returned no output — treating as a failed call, ` +
        `not an empty list (Issue #4257)`,
    );
  }

  const issues: Array<{ number: number; title: string; updatedAt?: string }> =
    [];
  for (const line of lines) {
    assertListOutput(line, context);
    const page: unknown = JSON.parse(line);
    if (!Array.isArray(page)) {
      throw new Error(`${context}: a page was not a JSON array`);
    }
    for (const item of page) {
      if (!isRecord(item) || typeof item.number !== "number") continue;
      issues.push({
        number: item.number,
        title: typeof item.title === "string" ? item.title : "",
        ...(typeof item.updated_at === "string" && item.updated_at !== ""
          ? { updatedAt: item.updated_at }
          : {}),
      });
    }
  }

  // Written only after every page parsed: a failure above never reaches here.
  if (cache) await cache.write(repo, cacheKey, issues);
  return issues;
}

/**
 * Open issue payload returned by `fetchOpenIssuesByMilestone` (Issue #1805).
 *
 * `number` and `title` are required for the milestone progress/completion
 * helpers. `assignees` and `body` are populated from the shared
 * `issues_all` cache so milestone-health can classify issues without a
 * second `gh issue list` call.
 */
export interface OpenMilestoneIssue {
  number: number;
  title: string;
  assignees: string[];
  body: string;
  /**
   * Login of the account that opened the issue (Issue #1246). Already present
   * in the shared `issues_all` payload; projected here so the milestone
   * helpers can tell the fleet's own tracking issue from a look-alike without
   * a second `gh` call.
   */
  author: string;
}

/**
 * Filter cached open issues to those in a specific milestone
 * (Issue #1786, extended in Issue #1805).
 *
 * Reads through `fetchAllIssues` so the cached `issues_all` payload is
 * reused, then applies a local milestone-title filter. Returns the
 * `OpenMilestoneIssue` shape — `number` and `title` for progress
 * counting plus `assignees` and `body` for milestone-health
 * classification.
 */
export async function fetchOpenIssuesByMilestone(
  repo: string,
  milestoneTitle: string,
  cache?: IssueCache,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
): Promise<OpenMilestoneIssue[]> {
  const all = await fetchAllIssues(repo, cache, 200, ghCommandFn);
  return all
    .filter((issue) => issue.milestone === milestoneTitle)
    .map((issue) => ({
      number: issue.number,
      title: issue.title,
      assignees: issue.assignees ?? [],
      body: issue.body ?? "",
      author: issue.author ?? "",
    }));
}

/**
 * The width of the open-issue listing the claim scan reads, and the most
 * labelled issues one scan collector considers per label per repo (Issue
 * #4464).
 *
 * The idle-decision census counts claimable work from the same listing, so a
 * per-label cap narrower than this width makes the census count work the scan
 * never looks at. The listing is newest-first, so a narrower cap drops the
 * OLDEST labelled issues: the ones the scan is most likely to have missed.
 */
export const SCAN_LABELLED_ISSUE_LIMIT = 200;

/**
 * Fetch issues with a specific label from the shared `issues_all` batch.
 *
 * Filters the cached `fetchAllIssues` payload locally — one gh call per
 * repo regardless of how many labels are queried within the TTL window.
 *
 * Issue #1909: removed the per-label fallback that fired when the batch
 * was empty. On a quiet repo (zero open issues) the fallback issued one
 * `gh issue list --label X` per label per iteration without any chance
 * of returning a match — the batch is the source of truth, and an empty
 * batch means there are no labelled issues to find.
 *
 * Known limitation: the listing is requested at a width of
 * `Math.max(100, limit)` (Issue #4464), so a caller asking for more than
 * 100 labelled issues is not silently cut to the 100-issue default on a cold
 * cache. A repo with more open issues than that width whose labelled subset
 * falls outside the newest ones will under-report here. The scan collectors
 * pass {@link SCAN_LABELLED_ISSUE_LIMIT}, the same width as the scan's own
 * listing, so they do not inherit that limit. The census reads that same
 * listing, so a narrower request here would let the scan miss work it counts.
 *
 * @param repo - Repository in "owner/repo" format
 * @param label - Label to filter by
 * @param cache - Optional cache instance
 * @param limit - Maximum issues to return (default: 50). The listing filtered
 *   is requested at `Math.max(100, limit)`, so a limit above 100 is honoured.
 * @param ghCommandFn - Optional gh command function for testing
 * @returns Issues with the specified label
 */
export async function fetchIssuesByLabel(
  repo: string,
  label: string,
  cache?: IssueCache,
  limit = 50,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
): Promise<FilterableIssue[]> {
  const allIssues = await fetchAllIssues(
    repo,
    cache,
    Math.max(100, limit),
    ghCommandFn,
  );
  return allIssues
    .filter((issue) => issue.labels.includes(label))
    .slice(0, limit);
}

/**
 * Fetch open PRs by user with base/head branch info.
 *
 * @param repo - Repository in "owner/repo" format
 * @param githubUser - GitHub username
 * @param cache - Optional cache instance
 * @param ghCommandFn - Optional gh command function for testing
 * @param forceRefresh - When true, bypass the cache read and fetch live
 *   from GitHub, then overwrite the cache with the fresh result (Issue
 *   #3150). Used by the live claim-time re-check so a stale `prs_${user}`
 *   entry written at discovery cannot hide a just-opened sibling PR.
 * @param requireLabels - When true, a cached listing with any entry lacking a
 *   `labels` array is a miss: it is re-listed live and overwritten (Issue
 *   #6122), and a live listing with any such PR is refused. Callers that do not
 *   read labels leave it false.
 * @returns Array of open PRs
 * @throws Error when `requireLabels` is true and a live PR lacks `labels`;
 *   nothing is cached. A `gh` failure also propagates.
 */
export async function fetchOpenPRsByUser(
  repo: string,
  githubUser: string,
  cache?: IssueCache,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
  forceRefresh = false,
  requireLabels = false,
): Promise<OpenPRByUser[]> {
  const cacheKey = `prs_${githubUser}`;

  if (cache && !forceRefresh) {
    const cached = await cache.read<OpenPRByUser[]>(repo, cacheKey);
    if (
      cached &&
      (!requireLabels || cached.every((pr) => Array.isArray(pr.labels)))
    ) return cached;
  }

  const output = await ghCommandFn([
    "pr",
    "list",
    "--repo",
    repo,
    "--state",
    "open",
    "--author",
    githubUser,
    "--json",
    // Issue #1800: `isDraft` lets the auto-merge sweep skip a draft PR
    // instead of failing to arm it every cycle.
    // Issue #6281: `body` carries a bundled PR's companion marker; only the
    // companions are kept (see parsePRListJson).
    "number,title,baseRefName,headRefName,isDraft,labels,body",
    "--limit",
    String(OPEN_PR_BY_USER_LIMIT),
  ]);

  // Issue #4024: stamp the queried author onto each PR so a blocking
  // decision can report who owns the PR and whether the PR-maintenance
  // scans cover them.
  const prs = parsePRListJson(output).map((pr) => ({
    ...pr,
    author: githubUser,
  }));
  // Issue #6122: unknown labels must not read as "not held".
  const unlabelled = requireLabels
    ? prs.find((pr) => pr.labels === undefined)
    : undefined;
  if (unlabelled) {
    throw new Error(
      `gh pr list for ${repo} returned PR #${unlabelled.number} without a readable \`labels\` field`,
    );
  }
  if (cache) await cache.write(repo, cacheKey, prs);
  return prs;
}

/**
 * Fetch open PRs across every fleet account (Issue #3100).
 *
 * The open-PR duplicate guard must see PRs raised by *any* fleet account,
 * not just the current host — otherwise a second host opens a duplicate PR
 * for the same issue (Issue #3095). This calls `fetchOpenPRsByUser` once per
 * distinct author and concatenates the results, de-duplicating by PR number.
 *
 * Reusing the per-author helper keeps the per-user cache keys (`prs_${user}`)
 * intact. Empty/blank authors are skipped.
 *
 * @param repo - Repository in "owner/repo" format
 * @param authors - Fleet GitHub usernames (deduplicated internally)
 * @param cache - Optional cache instance
 * @param ghCommandFn - Optional gh command function for testing
 * @param perAuthorOut - Optional map populated with each author's open-PR
 *   count (Issue #3138 guard observability). Keyed by the author login as
 *   supplied; existing keys are overwritten.
 * @param forceRefresh - When true, bypass the per-user cache read and fetch
 *   each author's PRs live (Issue #3150). Threaded through to
 *   `fetchOpenPRsByUser` so the live claim-time re-check sees just-opened
 *   sibling PRs regardless of a stale discovery-time cache entry.
 * @param requireLabels - Threaded through to `fetchOpenPRsByUser`: re-list an
 *   author live when the cached entries lack labels (Issue #6122).
 * @returns De-duplicated array of open PRs across all fleet authors
 */
export async function fetchOpenPRsForFleet(
  repo: string,
  authors: string[],
  cache?: IssueCache,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
  perAuthorOut?: Record<string, number>,
  forceRefresh = false,
  requireLabels = false,
): Promise<OpenPRByUser[]> {
  const distinctAuthors = [
    ...new Set(authors.filter((a) => a && a.trim().length > 0)),
  ];

  const seen = new Set<number>();
  const merged: OpenPRByUser[] = [];
  for (const author of distinctAuthors) {
    const prs = await fetchOpenPRsByUser(
      repo,
      author,
      cache,
      ghCommandFn,
      forceRefresh,
      requireLabels,
    );
    if (perAuthorOut) perAuthorOut[author] = prs.length;
    for (const pr of prs) {
      if (!seen.has(pr.number)) {
        seen.add(pr.number);
        merged.push(pr);
      }
    }
  }
  return merged;
}

/**
 * `--json` fields the un-filtered open-PR listing requests (Issue #1846).
 *
 * One listing per repo per cycle serves every consumer, so the field set is
 * the union of what they need: the branch/body fields the PR-link and
 * branch-cleanup helpers read, plus the author and head-ownership fields
 * the bot-PR lookup (`pr_bot_lookup.ts`) decides admission on.
 */
const OPEN_PR_LIST_FIELDS =
  "number,title,baseRefName,headRefName,body,url,author," +
  "isCrossRepository,headRefOid,autoMergeRequest,mergeable,isDraft";

/**
 * {@link OPEN_PR_LIST_FIELDS} plus `labels`, for the one all-authors listing
 * (Issue #2409). Kept off the per-author listings deliberately: nothing reads
 * labels there, and their field list is shared with the cross-repo prefetch.
 */
const ALL_OPEN_PR_LIST_FIELDS = `${OPEN_PR_LIST_FIELDS},labels`;

/**
 * Fetch all open PRs for a repo, regardless of author (Issue #1787).
 *
 * Used by helpers that need to look up PRs by head branch or by issue
 * reference in the title without restricting to worker-authored PRs.
 * Cache key is `prs_open_all`; pair with the iteration-scoped
 * `IssueCache` so the per-iteration `gh pr list` count drops to one.
 */
export async function fetchAllOpenPRs(
  repo: string,
  cache?: IssueCache,
  limit = 50,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
): Promise<OpenPRWithBody[]> {
  const cacheKey = "prs_open_all";

  if (cache) {
    const cached = await cache.read<OpenPRWithBody[]>(repo, cacheKey);
    if (cached) return cached;
  }

  const output = await ghCommandFn([
    "pr",
    "list",
    "--repo",
    repo,
    "--state",
    "open",
    "--json",
    ALL_OPEN_PR_LIST_FIELDS,
    "--limit",
    String(limit),
  ]);

  // Never cache a failure (Issue #4257): "no open PRs" is the answer that
  // marks a branch deletion safe, so a failed call must throw rather than
  // masquerade as it.
  assertListOutput(output, `fetchAllOpenPRs(${repo})`);

  const parsed: unknown = JSON.parse(output.trim());
  if (!Array.isArray(parsed)) {
    // Same rule as the empty/unparseable output above (Issue #1846): an
    // object payload is `gh` reporting a failure (`{"message":"Not Found"}`),
    // not a repo with no open PRs. Throw rather than let it read as one.
    throw new Error(
      `fetchAllOpenPRs(${repo}): gh output was not a JSON array — ` +
        `treating as a failed call, not an empty list (Issue #4257)`,
    );
  }

  const prs: OpenPRWithBody[] = [];
  for (const item of parsed) {
    if (!isRecord(item)) continue;
    if (typeof item.number !== "number") continue;
    const pr: OpenPRWithBody = {
      number: item.number,
      title: typeof item.title === "string" ? item.title : "",
      baseRefName: typeof item.baseRefName === "string" ? item.baseRefName : "",
      headRefName: typeof item.headRefName === "string" ? item.headRefName : "",
      body: typeof item.body === "string" ? item.body : "",
      url: typeof item.url === "string" ? item.url : "",
    };
    // Issue #1846: carried only when `gh` actually reported them, so an
    // absent field stays "unknown" rather than becoming a false negative.
    // Issue #4719: `gh` reports a GitHub App author as `app/<slug>` with
    // `is_bot: true`. Only that shape is rewritten, so an ordinary user's
    // login is never changed.
    const author = isRecord(item.author) ? item.author : undefined;
    const login = typeof author?.login === "string" ? author.login.trim() : "";
    if (login !== "") {
      pr.authorLogin = author?.is_bot === true
        ? normaliseGhAppLogin(login)
        : login;
    }
    if (typeof item.isCrossRepository === "boolean") {
      pr.isCrossRepository = item.isCrossRepository;
    }
    if (typeof item.headRefOid === "string") pr.headRefOid = item.headRefOid;
    if (typeof item.mergeable === "string") pr.mergeable = item.mergeable;
    // Issue #4951: the CI-fix scan's draft rule reads it off the bot door too.
    if (typeof item.isDraft === "boolean") pr.isDraft = item.isDraft;
    // Issue #6281: the census reads the bundle hold off this listing too.
    const companions = parseBundleMarker(pr.body);
    if (companions.length > 0) pr.bundleCompanions = companions;
    if (item.autoMergeRequest === null) {
      pr.autoMergeRequest = null;
    } else if (isRecord(item.autoMergeRequest)) {
      const method = item.autoMergeRequest.mergeMethod;
      pr.autoMergeRequest = {
        mergeMethod: typeof method === "string" ? method : "",
      };
    }
    // Issue #2409: label names, tolerating a row with none or with junk.
    pr.labels = Array.isArray(item.labels)
      ? item.labels.flatMap((label) =>
        isRecord(label) && typeof label.name === "string" ? [label.name] : []
      )
      : [];
    prs.push(pr);
  }

  if (cache) await cache.write(repo, cacheKey, prs);
  return prs;
}

// ---------------------------------------------------------------------------
// Settled PR listings (Issue #2409)
// ---------------------------------------------------------------------------

/**
 * How long a merged/closed per-author listing may be served while nothing
 * observable could have changed it (Issue #2409).
 */
export const SETTLED_PR_LISTING_MAX_AGE_SECONDS = 3600;

/** Inside this age a settled listing is served as it always was. */
const SETTLED_PR_LISTING_FRESH_SECONDS = 600;

/**
 * The `--limit` `fetchOpenPRsByUser` passes to `gh pr list`. A full listing is
 * truncated, so `openPrNumbersByUser` treats one as unknown. The duplicate
 * guard (the own-PR rule in `getBlockingPRForIssue`, Issue #2663) needs every
 * open PR of the author, or an older own PR is missed (Issue #4518).
 */
export const OPEN_PR_BY_USER_LIMIT = 100;

/** A merged/closed listing, with the open PRs seen while it has been cached. */
interface SettledListing<T> {
  v: 1;
  prs: T[];
  /** Epoch seconds the listing was fetched — not refreshed by bookkeeping. */
  cachedAt: number;
  /** Every open PR of this author seen since; one going missing invalidates. */
  openSeen: number[];
}

function isSettledListing<T>(value: unknown): value is SettledListing<T> {
  return isRecord(value) && value.v === 1 && Array.isArray(value.prs) &&
    typeof value.cachedAt === "number" && Array.isArray(value.openSeen);
}

/**
 * This author's open PR numbers in the repository, or `null` when they cannot
 * be known — the listing failed, or came back full and is therefore truncated.
 */
async function openPrNumbersByUser(
  repo: string,
  githubUser: string,
  cache: IssueCache,
  ghCommandFn: (args: string[]) => Promise<string>,
): Promise<number[] | null> {
  try {
    const open = await fetchOpenPRsByUser(repo, githubUser, cache, ghCommandFn);
    if (open.length >= OPEN_PR_BY_USER_LIMIT) return null;
    return open.map((pr) => pr.number);
  } catch {
    return null;
  }
}

/**
 * Read a merged/closed per-author listing that is still known to be current.
 *
 * Such a listing changes only when one of that author's **open** PRs in the
 * repository stops being open, and the open set is already known cheaply (the
 * cross-repo prefetch, Issue #1486). So the listing is served for up to
 * {@link SETTLED_PR_LISTING_MAX_AGE_SECONDS} *while every open PR seen since it
 * was cached is still open*, and is a miss the moment one is gone — at any
 * age, the first ten minutes included. Re-fetching it every ten minutes cost
 * `20 repos × authors × 2 states` GraphQL calls per host per ten minutes, the
 * largest single consumer of a quota the fleet was exhausting ~25 minutes into
 * every hour.
 *
 * Open PRs are remembered as they are seen, so one opened after the listing
 * was cached invalidates it when it goes. Only a PR that opens **and** closes
 * between two consecutive reads is missed, for at most the maximum age — and a
 * stale answer cannot cause duplicate work, because the pickup pre-check looks
 * for an existing PR live (`merged_pr_precheck_phase.ts`).
 *
 * Fails towards asking: an open set that cannot be known serves the listing
 * only inside the old ten-minute window.
 */
async function readSettledListing<T>(
  repo: string,
  githubUser: string,
  cacheKey: string,
  cache: IssueCache,
  ghCommandFn: (args: string[]) => Promise<string>,
  nowSeconds: number,
): Promise<T[] | null> {
  // An entry written before Issue #2409 is a bare array with no record of the
  // open PRs seen. It is served exactly as it always was — inside the cache's
  // own TTL — so an upgrade throws nothing away; it cannot be extended.
  const legacy = await cache.read<unknown>(repo, cacheKey);
  if (Array.isArray(legacy)) return legacy as T[];

  const entry = await cache.read<unknown>(repo, cacheKey, {
    ttlSeconds: SETTLED_PR_LISTING_MAX_AGE_SECONDS,
  });
  if (!isSettledListing<T>(entry)) return null;
  const age = nowSeconds - entry.cachedAt;
  if (age < 0 || age >= SETTLED_PR_LISTING_MAX_AGE_SECONDS) return null;

  const open = await openPrNumbersByUser(repo, githubUser, cache, ghCommandFn);
  if (open === null) {
    return age < SETTLED_PR_LISTING_FRESH_SECONDS ? entry.prs : null;
  }
  const openNow = new Set(open);
  if (entry.openSeen.some((number) => !openNow.has(number))) return null;

  const seen = new Set(entry.openSeen);
  const unseen = open.filter((number) => !seen.has(number));
  if (unseen.length > 0) {
    await cache.write(repo, cacheKey, {
      ...entry,
      openSeen: [...entry.openSeen, ...unseen],
    });
  }
  return entry.prs;
}

/** Cache a freshly fetched merged/closed listing beside the open set. */
async function writeSettledListing<T>(
  repo: string,
  githubUser: string,
  cacheKey: string,
  prs: T[],
  cache: IssueCache,
  ghCommandFn: (args: string[]) => Promise<string>,
  nowSeconds: number,
): Promise<void> {
  const open = await openPrNumbersByUser(repo, githubUser, cache, ghCommandFn);
  const entry: SettledListing<T> = {
    v: 1,
    prs,
    cachedAt: nowSeconds,
    openSeen: open ?? [],
  };
  await cache.write(repo, cacheKey, entry);
}

/**
 * PR state values accepted by branch-keyed and title-search helpers
 * (Issue #1795). The narrow union mirrors the values `gh pr list
 * --state` accepts.
 */
export type PRStateFilter = "open" | "closed" | "merged";

/**
 * PR shape returned by the title-search helper (Issue #1795). Includes
 * `mergedAt` so callers can distinguish closed-not-merged from merged
 * PRs without an extra `gh pr view` call. `closedAt` lets callers apply
 * a cooldown window for closed PRs (Issue #1796).
 */
export interface TitleSearchPR {
  number: number;
  title: string;
  baseRefName: string;
  headRefName: string;
  mergedAt: string | null;
  closedAt: string | null;
  /**
   * The PR author's login, or `""` when GitHub did not report one
   * (Issue #1124).
   *
   * A PR title is text anybody who can open a PR chooses, so a title
   * match on its own proves nothing; the author is the only
   * authenticated part of the row. Consumers that treat a match as
   * "the fleet already has this in hand" check this against the fleet
   * identity before believing it.
   */
  author: string;
  /**
   * True when the PR's head branch lives in a fork rather than in the
   * target repository (Issue #1124).
   *
   * This is the head-branch check. Pushing the head branch into the
   * target repository needs write access there, so a same-repository
   * head is evidence no unprivileged account could manufacture; a fork
   * head is exactly what an attacker planting a `(#N)` title on a
   * public repository has. Absent from cache entries written before
   * #1124, where it reads as `false` — the behaviour those entries were
   * written under.
   */
  isCrossRepository: boolean;
}

/**
 * Minimal PR shape returned by the all-state branch helper
 * (Issue #1795). Rows are same-repository PRs only (Issue #3595): the
 * fork-headed ones are dropped before caching, so no reader needs an
 * `isCrossRepository` field. Carries `number`, `title`, `headRefName` and,
 * when the read provided it, `state`.
 */
export interface BranchPR {
  number: number;
  title: string;
  headRefName: string;
  /**
   * GitHub PR state (`OPEN`, `MERGED`, `CLOSED`) as of the read that filled the
   * cache (PR #3640 review). Optional: a row lacks it when the gh read omitted
   * it or gave a non-string or empty value, and a reader must treat that as
   * "unknown" and read the PR live rather than assume a state.
   */
  state?: string;
}

/**
 * Fetch open/closed/merged PRs whose head branch is `branchName`
 * (Issue #1795).
 *
 * Wraps `gh pr list --head <branch> --state <state>`. Cache key is
 * namespaced by both branch and state so per-branch checks across
 * different states do not collide. Pair with the iteration-scoped
 * `IssueCache` so repeated per-branch lookups (e.g. branch-cleanup
 * scans, PR-link checks) collapse to one network call per
 * (branch, state) pair.
 *
 * Returns an empty array on parse failure rather than throwing so
 * callers can apply fail-safe behaviour matching the existing inline
 * implementations. `throwOnError` lets a sweep handle request failures
 * itself, including stopping immediately for a rate-limit cool-down.
 */
export async function fetchPRsByBranch(
  repo: string,
  branchName: string,
  state: PRStateFilter,
  cache?: IssueCache,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
  options: { throwOnError?: boolean } = {},
): Promise<OpenPR[]> {
  const cacheKey = `prs_branch_${state}_${branchName}`;

  if (cache) {
    const cached = await cache.read<OpenPR[]>(repo, cacheKey);
    if (cached) return cached;
  }

  let output: string;
  try {
    output = await ghCommandFn([
      "pr",
      "list",
      "--repo",
      repo,
      "--head",
      branchName,
      "--state",
      state,
      "--json",
      // Issue #1264: ownership fields travel with every per-branch listing
      // so a consumer that closes a PR can tell a fleet PR on this repo
      // from an outsider's fork PR that merely shares the branch name.
      "number,title,baseRefName,headRefName,author,headRepositoryOwner," +
      "isCrossRepository",
      "--limit",
      "50",
    ]);
  } catch (error) {
    if (options.throwOnError) throw error;
    return [];
  }

  const prs = parsePRListJson(output);
  if (cache) await cache.write(repo, cacheKey, prs);
  return prs;
}

/**
 * Fetch closed PRs whose head branch is `branchName`, with merge state
 * (Issue #3152).
 *
 * `gh pr list --state closed` returns BOTH closed-not-merged and merged
 * PRs, so the query includes `mergedAt` to let callers distinguish the
 * two. Used by the PR-creation path to detect a prior attempt's
 * closed-unmerged PR on the deterministic branch and reuse it (reopen)
 * rather than opening a duplicate.
 *
 * Cache key is `prs_branch_closedmerge_${branchName}` — distinct from the
 * state-keyed `fetchPRsByBranch` cache so the two never collide.
 *
 * Returns an empty array on parse failure rather than throwing so callers
 * can apply fail-safe behaviour.
 */
export async function fetchClosedPRsByBranch(
  repo: string,
  branchName: string,
  cache?: IssueCache,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
): Promise<ClosedPRWithMerge[]> {
  if (!branchName) return [];

  const cacheKey = `prs_branch_closedmerge_${branchName}`;
  if (cache) {
    const cached = await cache.read<ClosedPRWithMerge[]>(repo, cacheKey);
    if (cached) return cached;
  }

  let output: string;
  try {
    output = await ghCommandFn([
      "pr",
      "list",
      "--repo",
      repo,
      "--head",
      branchName,
      "--state",
      "closed",
      "--json",
      "number,title,mergedAt,closedAt",
      "--limit",
      "50",
    ]);
  } catch {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(output.trim() || "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const prs: ClosedPRWithMerge[] = [];
  for (const item of parsed) {
    if (!isRecord(item)) continue;
    if (typeof item.number !== "number") continue;
    prs.push({
      number: item.number,
      title: typeof item.title === "string" ? item.title : "",
      mergedAt: typeof item.mergedAt === "string" ? item.mergedAt : null,
      closedAt: typeof item.closedAt === "string" ? item.closedAt : null,
    });
  }

  if (cache) await cache.write(repo, cacheKey, prs);
  return prs;
}

/**
 * Invalidate the `fetchPRsByBranch` cache entry for a given
 * (branch, state) pair (Issue #1795). Use after creating, closing, or
 * merging a PR for that branch.
 */
export async function invalidatePRsByBranch(
  cache: IssueCache,
  repo: string,
  branchName: string,
  state: PRStateFilter,
): Promise<void> {
  await cache.invalidate(repo, `prs_branch_${state}_${branchName}`);
}

/**
 * Fetch PRs in the given state whose title references `issueNumber`
 * (Issue #1795).
 *
 * Wraps the standard worker title-search expression
 * `in:title (#N) OR in:title (Issue #N)` so per-issue lookups across
 * `stuck_recovery.ts` and `stuck_detection.ts` share a single cached
 * result per (issue, state) pair. Cache key is
 * `prs_title_${state}_${issueNumber}` — distinct from the user-keyed
 * `prs_${user}` shape so worker-author-only queries do not pollute
 * this all-author cache.
 *
 * Returns an empty array on parse failure rather than throwing.
 * `onUnreadable` distinguishes read/parse failures from a successful empty
 * search for callers that must not cache a verdict from incomplete evidence.
 *
 * **Fork-headed PRs are dropped (Issue #1124).** The search matches an
 * attacker-writable title on a public repository, and every consumer reads
 * a match as "the fleet already has this issue in hand" and stays quiet.
 * The head branch is the part of the row nobody outside the repository can
 * produce: pushing it into the target repository needs write access, so a
 * same-repository head is evidence and a fork head is a claim. The claims
 * are dropped, loudly, and the author GitHub authenticated is named in the
 * log line and kept on the row so consumers can check it too.
 *
 * The fail direction is towards **acting**: a dropped row means "no PR
 * found", so the worker files or recovers. A duplicate PR is recoverable in
 * a moment; an issue silently starved by a planted title is not.
 *
 * @param log - Sink for the dropped-row warning. Defaults to `console.error`.
 */
export async function fetchPRsForIssueByTitle(
  repo: string,
  issueNumber: number,
  state: PRStateFilter,
  cache?: IssueCache,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
  log: (message: string) => void = console.error,
  onUnreadable?: () => void,
): Promise<TitleSearchPR[]> {
  const cacheKey = `prs_title_${state}_${issueNumber}`;

  if (cache) {
    const cached = await cache.read<TitleSearchPR[]>(repo, cacheKey);
    if (cached) return cached;
  }

  const search =
    `in:title (#${issueNumber}) OR in:title (Issue #${issueNumber})`;

  let output: string;
  try {
    output = await ghCommandFn([
      "pr",
      "list",
      "--repo",
      repo,
      "--state",
      state,
      "--search",
      search,
      "--json",
      "number,title,baseRefName,headRefName,mergedAt,closedAt,author,isCrossRepository",
      "--limit",
      "50",
    ]);
  } catch {
    onUnreadable?.();
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(output.trim() || "[]");
  } catch {
    onUnreadable?.();
    return [];
  }
  if (!Array.isArray(parsed)) {
    onUnreadable?.();
    return [];
  }

  const prs: TitleSearchPR[] = [];
  for (const item of parsed) {
    if (!isRecord(item)) continue;
    if (typeof item.number !== "number") continue;
    const author =
      isRecord(item.author) && typeof item.author.login === "string"
        ? item.author.login
        : "";
    const title = typeof item.title === "string" ? item.title : "";
    const headRefName = typeof item.headRefName === "string"
      ? item.headRefName
      : "";
    if (item.isCrossRepository === true) {
      log(
        `[title-search] ${repo}#${issueNumber}: ignoring PR #${item.number} ` +
          `by ${author || "an unknown author"} — its head branch is in a ` +
          `fork, so the "(#${issueNumber})" title is not evidence the fleet ` +
          `opened it. Treating the issue as having no PR.`,
      );
      continue;
    }
    // Issue #3476: GitHub's `in:title` search can match an issue number that
    // appears inside a milestone branch name (e.g. `Sync main into
    // milestone/42-foo`). Only the fleet's own delimited title form is
    // evidence the PR delivers this issue.
    if (!prTitleMatchesIssue(title, issueNumber)) {
      log(
        `[title-search] ${repo}#${issueNumber}: ignoring PR #${item.number} ` +
          `"${title}" — its title does not carry "(#${issueNumber})" or ` +
          `"(Issue #${issueNumber})", so it is not this issue's PR ` +
          `(Issue #3476).`,
      );
      continue;
    }
    // A milestone sync PR never delivers an individual sub-issue.
    if (isMilestoneSyncBranch(headRefName)) {
      log(
        `[title-search] ${repo}#${issueNumber}: ignoring PR #${item.number} ` +
          `"${title}" — its head '${headRefName}' is a milestone sync branch ` +
          `(Issue #3476).`,
      );
      continue;
    }
    prs.push({
      number: item.number,
      title,
      baseRefName: typeof item.baseRefName === "string" ? item.baseRefName : "",
      headRefName,
      mergedAt: typeof item.mergedAt === "string" ? item.mergedAt : null,
      closedAt: typeof item.closedAt === "string" ? item.closedAt : null,
      author,
      isCrossRepository: false,
    });
  }

  if (cache) await cache.write(repo, cacheKey, prs);
  return prs;
}

/**
 * Find merged PRs whose same-repository issue branch names `issueNumber`.
 *
 * This is a separate recovery lookup for adopted PRs whose title predates
 * canonical issue-title repair. GitHub's `head:issue-N` search matches the
 * issue branch prefix; the returned head is parsed again so `issue-42` never
 * claims issue 420. Fork heads and rows without a merge timestamp are ignored.
 * The title-search contract remains limited to canonical title references.
 * Successful results, including empty lists, use the issue cache's TTL;
 * unreadable searches are not cached so the next scan retries them.
 */
export async function fetchMergedPRsByIssueBranch(
  repo: string,
  issueNumber: number,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
  cache?: IssueCache,
): Promise<TitleSearchPR[] | null> {
  const cacheKey = `prs_branch_merged_issue_${issueNumber}`;
  if (cache) {
    const cached = await cache.read<TitleSearchPR[]>(repo, cacheKey);
    if (cached) return cached;
  }
  let output: string;
  try {
    output = await ghCommandFn([
      "pr",
      "list",
      "--repo",
      repo,
      "--state",
      "merged",
      "--search",
      `head:issue-${issueNumber}`,
      "--json",
      "number,title,baseRefName,headRefName,mergedAt,closedAt,author,isCrossRepository",
      "--limit",
      "1000",
    ]);
  } catch {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(output.trim());
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;

  const prs: TitleSearchPR[] = [];
  for (const item of parsed) {
    if (
      !isRecord(item) || typeof item.number !== "number" ||
      item.isCrossRepository !== false ||
      typeof item.headRefName !== "string" ||
      issueNumberFromBranch(item.headRefName) !== issueNumber ||
      typeof item.mergedAt !== "string" || item.mergedAt.length === 0
    ) {
      continue;
    }
    prs.push({
      number: item.number,
      title: typeof item.title === "string" ? item.title : "",
      baseRefName: typeof item.baseRefName === "string" ? item.baseRefName : "",
      headRefName: item.headRefName,
      mergedAt: item.mergedAt,
      closedAt: typeof item.closedAt === "string" ? item.closedAt : null,
      author: isRecord(item.author) && typeof item.author.login === "string"
        ? item.author.login
        : "",
      isCrossRepository: false,
    });
  }
  if (cache) await cache.write(repo, cacheKey, prs);
  return prs;
}

/**
 * Invalidate the `fetchPRsForIssueByTitle` cache entry for a given
 * (issue, state) pair (Issue #1795). Use after creating, closing, or
 * merging a PR linked to that issue.
 */
export async function invalidatePRsForIssueByTitle(
  cache: IssueCache,
  repo: string,
  issueNumber: number,
  state: PRStateFilter,
): Promise<void> {
  await cache.invalidate(repo, `prs_title_${state}_${issueNumber}`);
}

/** Cache key for the all-state branch lookup; `v2` retires pre-#3595 entries. */
function allStateBranchCacheKey(branchName: string): string {
  return `prs_all_branch_v2_${branchName}`;
}

/**
 * Fetch all-state PRs whose head branch is `branchName` (Issue #1795).
 *
 * Wraps `gh pr list --state all --head <branch> --limit 100`. Used by
 * `hasExistingMilestoneSummaryPr` (`milestone_completion.ts`) which
 * needs to detect a PR for the milestone branch in any state to avoid
 * recreating one. Cache key is `prs_all_branch_v2_${branchName}` —
 * distinct from the per-state branch helper so an all-state lookup
 * does not poison or get poisoned by single-state caches.
 *
 * Only same-repository PRs are returned (Issue #3595):
 * `gh pr list --head` matches the ref name alone, so a PR from a fork whose
 * branch reuses `branchName` is listed too, and a fork-headed PR proves
 * nothing about this repository's branch. A row whose `isCrossRepository` is
 * not exactly `false` is dropped. The `v2` key means an entry written under
 * the old `prs_all_branch_${branchName}` key, which may hold fork-headed rows,
 * is never read.
 *
 * Each row carries the PR `state` when the read provided it (PR #3640
 * review), so a caller can drop non-open PRs without a per-PR read; a row
 * has none when the gh read omitted it or gave a non-string or empty value. The state is as of
 * the cached read, so a caller that acts on a PR still confirms it live.
 *
 * Returns an empty array on parse failure rather than throwing.
 */
export async function fetchAllStatePRsByBranch(
  repo: string,
  branchName: string,
  cache?: IssueCache,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
): Promise<BranchPR[]> {
  const cacheKey = allStateBranchCacheKey(branchName);

  if (cache) {
    const cached = await cache.read<BranchPR[]>(repo, cacheKey);
    if (cached) return cached;
  }

  let output: string;
  try {
    output = await ghCommandFn([
      "pr",
      "list",
      "--repo",
      repo,
      "--state",
      "all",
      "--head",
      branchName,
      "--json",
      "number,title,headRefName,state,isCrossRepository",
      "--limit",
      "100",
    ]);
  } catch {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(output.trim() || "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const prs: BranchPR[] = [];
  for (const item of parsed) {
    if (!isRecord(item)) continue;
    if (typeof item.number !== "number") continue;
    // Issue #3595: a fork-headed PR proves nothing; keep only `false`.
    if (item.isCrossRepository !== false) continue;
    prs.push({
      number: item.number,
      title: typeof item.title === "string" ? item.title : "",
      headRefName: typeof item.headRefName === "string" ? item.headRefName : "",
      ...(typeof item.state === "string" && item.state !== ""
        ? { state: item.state }
        : {}),
    });
  }

  if (cache) await cache.write(repo, cacheKey, prs);
  return prs;
}

/**
 * Invalidate the `fetchAllStatePRsByBranch` cache entry for the given
 * branch (Issue #1795).
 */
export async function invalidateAllStatePRsByBranch(
  cache: IssueCache,
  repo: string,
  branchName: string,
): Promise<void> {
  await cache.invalidate(repo, allStateBranchCacheKey(branchName));
}

/**
 * One row of {@link fetchAllStateIssuesByMilestone}.
 *
 * `body` and `author` are carried so `milestone_completion.ts` can prove a
 * tracking-shaped issue is the fleet's own tracker before adopting it
 * (Issue #1246).
 */
export interface AllStateMilestoneIssue {
  number: number;
  title: string;
  body: string;
  author: string;
}

/**
 * Fetch all-state issues for a given milestone number (Issue #1795).
 *
 * Wraps `gh issue list --milestone <number> --state all`. Used by
 * `hasExistingMilestoneTrackingIssue` (`milestone_completion.ts`) so
 * the worker can detect an existing tracking issue without re-issuing
 * a global title-search per scan. Cache key is
 * `issues_all_milestone_v2_${milestoneNumber}`.
 *
 * Returns an empty array on parse failure rather than throwing.
 */
export async function fetchAllStateIssuesByMilestone(
  repo: string,
  milestoneNumber: number,
  cache?: IssueCache,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
): Promise<AllStateMilestoneIssue[]> {
  // Issue #1246: the cache key carries the payload shape. The pre-#1246
  // entries hold only `number`/`title`, and a tracker read back without its
  // body and author cannot be verified — which would make the worker file a
  // duplicate tracker until the old entry expired.
  const cacheKey = `issues_all_milestone_v2_${milestoneNumber}`;

  if (cache) {
    const cached = await cache.read<AllStateMilestoneIssue[]>(repo, cacheKey);
    if (cached) return cached;
  }

  let output: string;
  try {
    output = await ghCommandFn([
      "issue",
      "list",
      "--repo",
      repo,
      "--milestone",
      String(milestoneNumber),
      "--state",
      "all",
      "--json",
      // Issue #1246: `body` and `author` are the authenticated evidence that
      // a tracking-shaped issue really is the fleet's own tracker.
      "number,title,body,author",
      "--limit",
      "100",
    ]);
  } catch {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(output.trim() || "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const issues: AllStateMilestoneIssue[] = [];
  for (const item of parsed) {
    if (!isRecord(item)) continue;
    if (typeof item.number !== "number") continue;
    const author = item.author;
    issues.push({
      number: item.number,
      title: typeof item.title === "string" ? item.title : "",
      body: typeof item.body === "string" ? item.body : "",
      author: isRecord(author) && typeof author.login === "string"
        ? author.login
        : "",
    });
  }

  if (cache) await cache.write(repo, cacheKey, issues);
  return issues;
}

/**
 * Invalidate the `fetchAllStateIssuesByMilestone` cache entry for the
 * given milestone number (Issue #1795).
 */
export async function invalidateAllStateIssuesByMilestone(
  cache: IssueCache,
  repo: string,
  milestoneNumber: number,
): Promise<void> {
  await cache.invalidate(repo, `issues_all_milestone_v2_${milestoneNumber}`);
}

/**
 * Recent merged PR with file-change count (Issue #1799).
 */
export interface RecentMergedPR {
  number: number;
  title: string;
  changedFiles: number;
}

/**
 * Fetch recent merged PRs across all authors (Issue #1799).
 *
 * Used by `recent_activity.ts` to summarise recent repository activity
 * for prompt context. Cache key is `prs_recent_merged_${limit}` so
 * different limits do not collide. Cache TTL inherits from the supplied
 * `IssueCache` instance.
 */
export async function fetchRecentMergedPRs(
  repo: string,
  limit = 10,
  cache?: IssueCache,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
): Promise<RecentMergedPR[]> {
  const cacheKey = `prs_recent_merged_${limit}`;

  if (cache) {
    const cached = await cache.read<RecentMergedPR[]>(repo, cacheKey);
    if (cached) return cached;
  }

  const output = await ghCommandFn([
    "pr",
    "list",
    "--repo",
    repo,
    "--state",
    "merged",
    "--json",
    "number,title,changedFiles",
    "--limit",
    String(limit),
  ]);

  let parsed: unknown;
  try {
    parsed = JSON.parse(output.trim() || "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const prs: RecentMergedPR[] = [];
  for (const item of parsed) {
    if (!isRecord(item)) continue;
    if (typeof item.number !== "number") continue;
    prs.push({
      number: item.number,
      title: typeof item.title === "string" ? item.title : "",
      changedFiles: typeof item.changedFiles === "number"
        ? item.changedFiles
        : 0,
    });
  }

  if (cache) await cache.write(repo, cacheKey, prs);
  return prs;
}

/**
 * `gh pr list` without `--search` orders by creation date, not update
 * recency (Issue #2901): a PR merged or closed after `limit` newer-numbered
 * PRs were created never enters a window ordered that way. Passing this as
 * `--search` orders by update recency instead, so a merge or close always
 * puts the PR back at the front of the window.
 */
export const RECENCY_ORDER_SEARCH = "sort:updated-desc";

/**
 * Fetch merged PRs by a given user (Issue #1787).
 *
 * Used by branch cleanup, merged-PR-driven issue closure, and the
 * closed-PR self-healing path. Cache key is `prs_merged_${user}`. Ordered by
 * update recency, not creation date, so a long-lived PR's merge keeps it in
 * the window (Issue #2901).
 */
export async function fetchMergedPRsByUser(
  repo: string,
  githubUser: string,
  cache?: IssueCache,
  limit = 30,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
  /** Clock override, epoch seconds (tests). */
  nowSeconds: () => number = () => Math.floor(Date.now() / 1000),
): Promise<MergedPR[]> {
  const cacheKey = `prs_merged_${githubUser}`;

  if (cache) {
    // Issue #2409: served while no open PR of this author has gone.
    const cached = await readSettledListing<MergedPR>(
      repo,
      githubUser,
      cacheKey,
      cache,
      ghCommandFn,
      nowSeconds(),
    );
    if (cached) return cached;
  }

  const output = await ghCommandFn([
    "pr",
    "list",
    "--repo",
    repo,
    "--state",
    "merged",
    "--author",
    githubUser,
    "--search",
    RECENCY_ORDER_SEARCH,
    "--json",
    "number,title,headRefName,mergedAt,body",
    "--limit",
    String(limit),
  ]);

  // Never cache a failure (Issue #4257): the old `|| "[]"` fallback turned
  // a failed call's empty output into a cacheable empty list, and branch
  // cleanup / close-issues then saw a repo with no merged PRs for the TTL.
  assertListOutput(output, `fetchMergedPRsByUser(${repo})`);

  const prs = parseMergedPrListing(output);

  if (cache) {
    await writeSettledListing(
      repo,
      githubUser,
      cacheKey,
      prs,
      cache,
      ghCommandFn,
      nowSeconds(),
    );
  }
  return prs;
}

/**
 * Parse a `gh pr list --state merged --json
 * number,title,headRefName,mergedAt,body` listing. The body itself is not
 * kept — only the closing and `Part of` references the closers need from it
 * (Issue #5135) and the sub-agent tier its marker names (`sonnet` when it has none, Issue #3404).
 */
function parseMergedPrListing(output: string): MergedPR[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.trim());
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const prs: MergedPR[] = [];
  for (const item of parsed) {
    if (!isRecord(item)) continue;
    if (typeof item.number !== "number") continue;
    const body = typeof item.body === "string" ? item.body : "";
    const missingCriteria = findMissingCriteria(body);
    prs.push({
      number: item.number,
      title: typeof item.title === "string" ? item.title : "",
      headRefName: typeof item.headRefName === "string" ? item.headRefName : "",
      mergedAt: typeof item.mergedAt === "string" ? item.mergedAt : "",
      closingRefs: extractClosingIssueNumbers(body),
      partOfRefs: extractPartOfIssueNumbers(body),
      subAgentTier: subAgentTierFromBody(body) ?? "sonnet",
      lifecycleAssignmentId: assignmentIdFromBody(body) ?? null,
      ...(missingCriteria.length > 0 ? { missingCriteria } : {}),
    });
  }
  return prs;
}

/**
 * Fetch a repo's most recently merged PRs, **whoever authored them**
 * (Issue #2537).
 *
 * GitHub honours `Closes #N` only on a merge into the default branch, so the
 * worker closes a milestone child itself. That close must not depend on who
 * wrote the PR: a human's PR merged into a milestone branch left GRQ-AutoTrader
 * #824 open for a day, holding three `top-priority` dependants, because every
 * host listed only its own PRs. Merging needs write access, so no author
 * filter is protecting anything here.
 *
 * Cached under `prs_merged_any_v2` for the cache's normal TTL — at worst a close
 * lands one TTL late, and each host spends one listing per repo per TTL.
 * Ordered by update recency, not creation date, so a long-lived PR's merge
 * keeps it in the window (Issue #2901).
 *
 * Bumped from `prs_merged_any` by Issue #5135: entries now carry `partOfRefs`,
 * and an older entry without it would read as "no `Part of`" and close an
 * issue the PR left open.
 */
export async function fetchMergedPRsAnyAuthor(
  repo: string,
  cache?: IssueCache,
  limit = 30,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
): Promise<MergedPR[]> {
  const cacheKey = "prs_merged_any_v2";
  if (cache) {
    const cached = await cache.read<MergedPR[]>(repo, cacheKey);
    if (Array.isArray(cached)) return cached;
  }

  const output = await ghCommandFn([
    "pr",
    "list",
    "--repo",
    repo,
    "--state",
    "merged",
    "--search",
    RECENCY_ORDER_SEARCH,
    "--json",
    "number,title,headRefName,mergedAt,body",
    "--limit",
    String(limit),
  ]);
  // Never cache a failure (Issue #4257).
  assertListOutput(output, `fetchMergedPRsAnyAuthor(${repo})`);

  const prs = parseMergedPrListing(output);
  if (cache) await cache.write(repo, cacheKey, prs);
  return prs;
}

/**
 * Read one merged PR by number, in the shape {@link fetchMergedPRsAnyAuthor}
 * returns, for a PR that has left that listing's window (Issue #6094).
 *
 * @throws When the call fails or its answer is not a PR, so the caller retries
 *   rather than reading a bad answer as "nothing to do".
 */
export async function fetchMergedPrByNumber(
  repo: string,
  prNumber: number,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
): Promise<MergedPR> {
  const output = await ghCommandFn([
    "pr",
    "view",
    String(prNumber),
    "--repo",
    repo,
    "--json",
    "number,title,headRefName,mergedAt,body",
  ]);
  const pr = parseMergedPrListing(`[${output}]`)[0];
  if (pr?.number !== prNumber) {
    throw new Error(`gh pr view returned no PR #${prNumber} for ${repo}`);
  }
  return pr;
}

/**
 * Default number of fleet PRs that may be open at once on a repository's
 * default-branch (non-milestone) stream — `fleet_pr_slots` (Issue #2663).
 *
 * The owner's rule is one fleet PR per slot. No host's config carries the
 * fleet's size (each host knows only its own `max_concurrent_issues`), so the
 * default cannot be derived from config; it is fixed at 8 — the ceiling of
 * `max_concurrent_issues` (1–8), so one host at its maximum never holds itself,
 * and four hosts at the default two slots fill it exactly. Operators set the
 * real figure with `fleet_pr_slots`, per repository with `repo_config`.
 */
export const DEFAULT_FLEET_PR_SLOTS = 8;

/** A usable slot cap: a positive integer, or `fallback`. */
function positiveSlotsOr(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    return fallback;
  }
  return value;
}

/**
 * Resolve the fleet PR cap for a repository's default-branch stream
 * (Issue #2663): `repo_config.<repo>.fleet_pr_slots` wins over the global
 * `fleet_pr_slots`, which wins over {@link DEFAULT_FLEET_PR_SLOTS}. A value
 * that is not a positive integer (config arrives untrusted) falls back a
 * level rather than disabling the gate.
 */
export function resolveFleetPrSlots(
  config: Partial<Pick<WorkerConfig, "fleetPrSlots" | "repoConfig">>,
  repo: string,
): number {
  const globalValue = positiveSlotsOr(
    config.fleetPrSlots,
    DEFAULT_FLEET_PR_SLOTS,
  );
  return positiveSlotsOr(config.repoConfig?.[repo]?.fleetPrSlots, globalValue);
}

/**
 * The login that authored an open PR, for the fleet classification.
 *
 * {@link OpenPR.author} is the fleet login the PR was fetched under
 * (`fetchOpenPRsForFleet`). A row from the repo-wide listing
 * (`fetchAllOpenPRs`, which the idle census and the claimable audit read)
 * carries the listing's own author as `authorLogin` instead. Falling back to
 * it lets those consumers classify exactly as the scan does (Issue #2663);
 * with neither, the author is unknown and the PR stays fleet-owned (the
 * fail-safe in {@link isHumanAuthoredPr}).
 */
function prAuthorForGate(pr: OpenPR): string | undefined {
  if (typeof pr.author === "string" && pr.author.trim() !== "") {
    return pr.author;
  }
  const listed = (pr as { authorLogin?: unknown }).authorLogin;
  return typeof listed === "string" ? listed : undefined;
}

/**
 * True when `pr` is the fleet's PR for issue `issueNumber`: its title ends in
 * the worker's `(#N)` / `(Issue #N)` suffix, or its head branch is the
 * worker's `issue-N` / `issue-N-…` branch (so `issue-17-…` is not issue 1's).
 */
function isPrForIssue(pr: OpenPR, issueNumber: number): boolean {
  const fromTitle = extractIssueNumberFromPrTitle(pr.title ?? "");
  if (fromTitle.ok && fromTitle.value === issueNumber) return true;
  const head = pr.headRefName ?? "";
  return head === `issue-${issueNumber}` ||
    head.startsWith(`issue-${issueNumber}-`);
}

/** True when an open PR is on a repo's default-branch (non-milestone) stream. */
function isDefaultStreamPr(pr: OpenPR): boolean {
  const base = pr.baseRefName ?? "";
  const head = pr.headRefName ?? "";
  if (base.startsWith("milestone/")) return false;
  if (head.startsWith("milestone/") || head.includes("merge-milestone")) {
    return false;
  }
  return true;
}

/**
 * Check if a specific issue is blocked by open fleet PRs (milestone-aware).
 *
 * - Only **fleet-authored** PRs count. A human's open PR never defers an
 *   issue: the developer manages their own PR, and one unrelated human PR
 *   must not park a repo's whole `work-on` queue (Issue #4133).
 * - Milestone issues are blocked by a PR targeting their milestone branch —
 *   one PR per milestone stream, so multiple milestones mean multiple PRs.
 * - Non-milestone issues are blocked only while the fleet's open PRs on the
 *   default-branch stream number at least `fleetPrSlots` — one fleet PR per
 *   slot (Issue #2663). Milestone-branch and milestone-merge PRs are not on
 *   that stream and never count.
 * - When `issueNumber` is given, that issue's own fleet DRAFT never holds it
 *   (Issue #4146), and one on the default-branch stream exempts it from the
 *   cap as well: finishing it adds no PR, so a stranded draft continuation is
 *   preferred over new work when the cap is full (Issue #5996). The issue's
 *   own non-draft fleet PR always holds it (Issue #2663).
 *
 * The returned info carries the PR's `author` (Issue #4078); a default-stream
 * hold also carries `fleetPrCap`, the count against the cap, and names the
 * first counted PR only so existing callers keep a PR to point at.
 *
 * @param prs - Array of open PRs
 * @param milestoneTitle - The issue's milestone title (empty if none)
 * @param pushCapableAuthors - The fleet's push-capable logins
 *   (`resolveFleetMaintenanceAuthorSet`: host login + `fleet_pr_authors` ∪
 *   `service_accounts`). PRs authored outside this set are ignored. Pass `[]`
 *   only where the set is genuinely unavailable — an empty set cannot
 *   classify anything, so every PR counts (fail-safe, see
 *   {@link isHumanAuthoredPr}).
 * @param fleetPrSlots - The default-branch cap ({@link resolveFleetPrSlots});
 *   anything but a positive integer means {@link DEFAULT_FLEET_PR_SLOTS}.
 * @returns Blocking PR info, or null if not blocked
 */
export function getBlockingPRForIssue(
  prs: OpenPR[],
  milestoneTitle: string,
  pushCapableAuthors: readonly string[],
  fleetPrSlots: number = DEFAULT_FLEET_PR_SLOTS,
  issueNumber?: number,
): BlockingPRInfo | null {
  if (prs.length === 0) return null;

  // Issue #4133: someone else's PR is not the worker's work stream. Issue
  // #4146: neither is the fleet's own DRAFT for this issue — a timed-out run
  // keeps one so the next run can resume the branch and finish the job, and
  // holding the issue on it would strand the work it exists to continue.
  const ownDrafts: OpenPR[] = [];
  const fleetPrs: OpenPR[] = [];
  for (const pr of prs) {
    if (isHumanAuthoredPr(prAuthorForGate(pr), pushCapableAuthors)) continue;
    const isOwnDraft = issueNumber !== undefined && pr.isDraft === true &&
      isPrForIssue(pr, issueNumber);
    (isOwnDraft ? ownDrafts : fleetPrs).push(pr);
  }
  if (fleetPrs.length === 0) return null;

  // An issue whose own fleet PR is open is never claimable again, on any
  // stream and whatever the cap (Issue #2663). Before the per-slot cap, any
  // open fleet PR held every non-milestone issue, which hid this; with the
  // cap a lone PR holds nothing, and the issue it delivers was re-claimed
  // while that PR waited for CI or review.
  if (issueNumber !== undefined) {
    // Issue #6281: a bundled PR holds each companion its marker names, draft
    // or not: the companion is not that PR's own issue, so finishing the
    // draft is the lead's run, never a run of the companion's own.
    const own = fleetPrs.find((pr) =>
      isPrForIssue(pr, issueNumber) ||
      (pr.bundleCompanions ?? []).includes(issueNumber)
    );
    if (own) return toBlockingPRInfo(own);
  }

  if (milestoneTitle !== "") {
    // Milestone issue: only blocked by PRs targeting the same milestone branch
    const milestoneBranch = createMilestoneBranchName(milestoneTitle);
    const blocking = fleetPrs.find((pr) => pr.baseRefName === milestoneBranch);
    return blocking ? toBlockingPRInfo(blocking) : null;
  }

  // Non-milestone issue: one fleet PR per slot on the default-branch stream.
  // Issue #5996: finishing the issue's own fleet draft on that stream opens
  // no new PR, so the cap never holds it — a stranded draft continuation is
  // preferred over new work even when other fleet PRs fill the cap.
  if (ownDrafts.some(isDefaultStreamPr)) return null;
  const cap = positiveSlotsOr(fleetPrSlots, DEFAULT_FLEET_PR_SLOTS);
  const onStream = fleetPrs.filter(isDefaultStreamPr);
  if (onStream.length < cap) return null;
  return {
    ...toBlockingPRInfo(onStream[0]!),
    fleetPrCap: { open: onStream.length, cap },
  };
}

/**
 * One-line description of a hold for skip logs (Issue #2663): the PR, and
 * for a default-branch slot hold the count against the cap as well — the
 * count is the gate; the PR is kept so a log grep still finds it.
 */
export function describeBlockingPr(info: BlockingPRInfo): string {
  if (!info.fleetPrCap) return `PR #${info.number}`;
  const { open, cap } = info.fleetPrCap;
  return `PR #${info.number} (${open} fleet PR${open === 1 ? "" : "s"} ` +
    `open on the default branch, cap ${cap})`;
}

/** Project an open PR onto the blocking-guard result shape (Issue #4078). */
function toBlockingPRInfo(pr: OpenPR): BlockingPRInfo {
  const author = prAuthorForGate(pr);
  return {
    number: pr.number,
    title: pr.title,
    author: typeof author === "string" ? author.trim() : "",
  };
}

/**
 * Fetch the current labels for a single issue, with optional caching
 * (Issue #1787).
 *
 * Wraps `gh issue view --json labels` so multiple per-issue label
 * checks within one iteration share one network call. The cache key
 * is namespaced by issue number (`issue_labels_${num}`); pair with a
 * short TTL on the supplied `IssueCache` (60–300s recommended) so
 * mutations elsewhere are visible quickly.
 *
 * Returns `null` on parse/validation failure so callers can apply
 * fail-safe behaviour matching the existing inline implementations.
 */
export async function fetchIssueLabels(
  repo: string,
  issueNumber: number,
  cache?: IssueCache,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
): Promise<string[] | null> {
  const cacheKey = `issue_labels_${issueNumber}`;

  if (cache) {
    const cached = await cache.read<string[]>(repo, cacheKey);
    if (cached) return cached;
  }

  let raw: string;
  try {
    raw = await ghCommandFn([
      "issue",
      "view",
      String(issueNumber),
      "--repo",
      repo,
      "--json",
      "labels",
    ]);
  } catch {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  const validated = validateIssueLabelsJson(parsed);
  if (!validated.ok) return null;

  const labels = validated.value.labels.map((l) => l.name);
  if (cache) await cache.write(repo, cacheKey, labels);
  return labels;
}

/**
 * Check if an issue has the ignore-open-prs label added by an allowed author.
 *
 * Issue #1787: routes the per-issue label fetch through the new
 * `fetchIssueLabels` helper so duplicate reads across the candidate
 * collectors (each one calls `hasIgnoreOpenPRsLabel` for blocked
 * issues) collapse to one `gh issue view` call per iteration.
 *
 * @param repo - Repository in "owner/repo" format
 * @param issueNumber - Issue number
 * @param ignoreLabel - The ignore-open-prs label name
 * @param allowedAuthors - Authorised GitHub usernames
 * @param ghCommandFn - Optional gh command function for testing
 * @param cache - Optional timeline cache for read-through label-author check
 * @param issueCache - Optional issue cache for read-through label fetch
 * @param listedLabels - The labels the scan's listing already returned for
 *   this issue (Issue #2662). When supplied, no `gh issue view --json labels`
 *   is made; the label's author is still verified against the timeline.
 * @returns True if the label was added by an allowed author
 */
export async function hasIgnoreOpenPRsLabel(
  repo: string,
  issueNumber: number,
  ignoreLabel: string,
  allowedAuthors: string[],
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
  cache?: TimelineCache,
  issueCache?: IssueCache,
  listedLabels?: readonly string[],
): Promise<boolean> {
  const labels = listedLabels ?? await fetchIssueLabels(
    repo,
    issueNumber,
    issueCache,
    ghCommandFn,
  );
  if (labels === null) return false;
  if (!labels.includes(ignoreLabel)) return false;

  // Verify label was added by an allowed author
  return await wasLabelAddedByAllowedAuthor(
    repo,
    issueNumber,
    ignoreLabel,
    allowedAuthors,
    ghCommandFn,
    cache,
  );
}

/**
 * Information about the most recent "labeled" event for a given label.
 */
export interface LabelLastAddInfo {
  /** Unix timestamp (seconds) when the label was last added. */
  addedAt: number;
  /** GitHub username that added the label. */
  addedBy: string;
}

/**
 * Fetch (or read from cache) the **complete** parsed timeline for the given
 * issue, returning `null` instead of throwing (Issue #1673, #3327).
 *
 * Every caller asks a "most recent event" question — the latest
 * `needs-human` removal (#1878), the latest trusted re-approval, the latest
 * reopen — so the answer must come from the whole timeline. This used to read
 * `timeline?per_page=100` alone, which is page 1: the **oldest** 100 events.
 * On a busy issue (GRQ-AutoTrader#2089, 131 events) the developer's removal
 * sat on page 2, the lookup returned a removal from four days earlier, and the
 * grill-me processor re-added `needs-human` on every scan (Issue #3327).
 *
 * Delegates to {@link fetchCompleteTimeline}: a complete cache entry is
 * honoured, a partial one is refused, and the REST timeline is paginated to
 * exhaustion. Errors, validation failures and the page cap fall through to a
 * `null` return so each caller keeps its own fail-safe behaviour — a timeline
 * that could not be read in full is never treated as authoritative.
 */
export async function fetchTimelineWithCache(
  repo: string,
  issueNumber: number,
  ghCommandFn: (args: string[]) => Promise<string>,
  cache?: TimelineCache,
): Promise<TimelineLabelEventJson[] | null> {
  try {
    return await fetchCompleteTimeline(repo, issueNumber, ghCommandFn, cache);
  } catch {
    return null;
  }
}

/**
 * Get information about the most recent "labeled" event for the given label
 * on the given issue (Issue #1561).
 *
 * Used to detect re-approval: if a trusted author re-adds the work-on label
 * after the worker captured a content snapshot, the later label-add event
 * indicates a fresh approval and the stored snapshot should be refreshed
 * rather than triggering a false "Issue Modified After Approval" alarm.
 *
 * Issue #1673: When `cache` is provided, reads from the file-backed TTL
 * cache before issuing a `gh api .../timeline` call.
 *
 * @returns `{ addedAt, addedBy }` when the timeline contains a "labeled"
 *   event for this label with a parseable timestamp, otherwise `null`.
 */
export async function getLabelLastAddInfo(
  repo: string,
  issueNumber: number,
  labelName: string,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
  cache?: TimelineCache,
): Promise<LabelLastAddInfo | null> {
  const timeline = await fetchTimelineWithCache(
    repo,
    issueNumber,
    ghCommandFn,
    cache,
  );
  if (timeline === null) return null;
  return lastAddInfoFromTimeline(timeline, labelName);
}

/**
 * Extract the most-recent `labeled` event for `labelName` from an already
 * fetched timeline. Shared by {@link getLabelLastAddInfo} (fail-safe `null`)
 * and {@link getLabelLastAddInfoComplete} (errors propagate).
 *
 * Issue #1617: exported so a caller that needs *both* the last add and the
 * last remove — the content-approval gate, which counts a trusted
 * `needs-human` removal as re-approval — can answer both from a single
 * {@link fetchTimelineWithCache} call rather than fetching the timeline twice.
 */
export function lastAddInfoFromTimeline(
  timeline: TimelineLabelEventJson[],
  labelName: string,
): LabelLastAddInfo | null {
  const labelEvents = timeline.filter(
    (e) => e.event === "labeled" && e.label?.name === labelName,
  );
  const lastEvent = labelEvents[labelEvents.length - 1];
  if (!lastEvent?.actor?.login) return null;
  if (!lastEvent.created_at) return null;

  const ms = Date.parse(lastEvent.created_at);
  if (Number.isNaN(ms)) return null;

  return {
    addedAt: Math.floor(ms / 1000),
    addedBy: lastEvent.actor.login,
  };
}

/**
 * Exhaustive variant of {@link getLabelLastAddInfo} for callers that **mutate**
 * on the answer (Issue #3709, SEC-c41e97b60238).
 *
 * Both variants read the fully paginated timeline and refuse partial cache
 * entries (Issue #3327 brought `getLabelLastAddInfo` up to this source of
 * truth). They differ only on failure: `getLabelLastAddInfo` returns `null`,
 * while this variant lets errors and page caps propagate so a caller that
 * removes a label and names the adder in a public comment
 * (`stripUntrustedWorkOnLabel`) can fail closed rather than act on nothing.
 */
export async function getLabelLastAddInfoComplete(
  repo: string,
  issueNumber: number,
  labelName: string,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
  cache?: TimelineCache,
): Promise<LabelLastAddInfo | null> {
  const timeline = await fetchCompleteTimeline(
    repo,
    issueNumber,
    ghCommandFn,
    cache,
  );
  if (timeline === null) return null;
  return lastAddInfoFromTimeline(timeline, labelName);
}

/**
 * Information about the most recent "unlabeled" event for a given label.
 */
export interface LabelLastRemoveInfo {
  /** Unix timestamp (seconds) when the label was last removed. */
  removedAt: number;
  /** GitHub username that removed the label. */
  removedBy: string;
}

/**
 * Get information about the most recent "unlabeled" event for the given
 * label on the given issue (Issue #1878).
 *
 * Used by the grill-me processor to detect when a non-worker user has
 * explicitly removed `needs-human` after a Round N comment was posted —
 * that removal is the developer's "go" signal even if no separate reply
 * comment was authored. Without this signal the worker keeps re-adding
 * `needs-human` whenever the user removes it, producing the
 * "constantly labelling as needs-human" loop the issue reports.
 *
 * Mirrors `getLabelLastAddInfo` but inspects `unlabeled` events instead
 * of `labeled`. When `cache` is provided, reads from the file-backed
 * TTL cache before issuing a `gh api .../timeline` call.
 *
 * @returns `{ removedAt, removedBy }` when the timeline contains an
 *   `unlabeled` event for this label with a parseable timestamp,
 *   otherwise `null`.
 */
export async function getLabelLastRemoveInfo(
  repo: string,
  issueNumber: number,
  labelName: string,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
  cache?: TimelineCache,
): Promise<LabelLastRemoveInfo | null> {
  const timeline = await fetchTimelineWithCache(
    repo,
    issueNumber,
    ghCommandFn,
    cache,
  );
  if (timeline === null) return null;
  return lastRemoveInfoFromTimeline(timeline, labelName);
}

/**
 * Extract the most-recent `unlabeled` event for `labelName` from an already
 * fetched timeline (Issue #1617).
 *
 * The mirror of {@link lastAddInfoFromTimeline}, extracted from
 * {@link getLabelLastRemoveInfo} so both questions can be answered from one
 * fetched timeline.
 */
export function lastRemoveInfoFromTimeline(
  timeline: TimelineLabelEventJson[],
  labelName: string,
): LabelLastRemoveInfo | null {
  const labelEvents = timeline.filter(
    (e) => e.event === "unlabeled" && e.label?.name === labelName,
  );
  const lastEvent = labelEvents[labelEvents.length - 1];
  if (!lastEvent?.actor?.login) return null;
  if (!lastEvent.created_at) return null;

  const ms = Date.parse(lastEvent.created_at);
  if (Number.isNaN(ms)) return null;

  return {
    removedAt: Math.floor(ms / 1000),
    removedBy: lastEvent.actor.login,
  };
}

/**
 * The most recent `assigned` event for `login` in a chronological timeline
 * (oldest first), or null when absent (Issue #3476). The last matching event
 * is the latest, matching {@link lastRemoveInfoFromTimeline}.
 */
export function latestAssignedAtFromTimeline(
  timeline: TimelineLabelEventJson[],
  login: string,
): string | null {
  const assigned = timeline.filter(
    (e) => e.event === "assigned" && e.assignee?.login === login,
  );
  const last = assigned[assigned.length - 1];
  return last?.created_at ?? null;
}

/**
 * The most recent `reopened` event in a chronological timeline (oldest
 * first), or null when absent (Issue #3476).
 */
export function latestReopenedAtFromTimeline(
  timeline: TimelineLabelEventJson[],
): string | null {
  const reopened = timeline.filter((e) => e.event === "reopened");
  const last = reopened[reopened.length - 1];
  return last?.created_at ?? null;
}

/**
 * REST timeline page size (the GitHub API maximum) and the hard page cap used
 * by the paginated reserved-label trust gate (Issue #3200). Mirrors the
 * constants in `verifyOperationalLabels` (Issue #3165): a full page at the cap
 * means more events may exist than we can read, so the gate fails closed rather
 * than honour a possibly-stale trusted add.
 */
const TIMELINE_PER_PAGE = 100;
const MAX_TIMELINE_PAGES = 100;

/**
 * Read the REST timeline to exhaustion, writing the result to `cache` as a
 * **complete** entry (Issue #3200, extracted in Issue #3709).
 *
 * Deliberately does not read from the cache: callers differ on what a cached
 * entry may be used for, so the cache-read policy stays with them.
 *
 * @returns every timeline event, or null when a page fails validation.
 * @throws when `ghCommandFn` fails, a page is unparseable, or the timeline
 *   exceeds {@link MAX_TIMELINE_PAGES} — failing closed rather than acting on
 *   a timeline that could not be read in full.
 */
async function paginateTimeline(
  repo: string,
  issueNumber: number,
  ghCommandFn: (args: string[]) => Promise<string>,
  cache?: TimelineCache,
): Promise<TimelineLabelEventJson[] | null> {
  const timeline: TimelineLabelEventJson[] = [];
  for (let page = 1; page <= MAX_TIMELINE_PAGES; page++) {
    const timelineJson = await ghCommandFn([
      "api",
      `repos/${repo}/issues/${issueNumber}/timeline?per_page=${TIMELINE_PER_PAGE}&page=${page}`,
    ]);
    const parsedTimeline: unknown = JSON.parse(timelineJson);
    const timelineValidated = validateTimelineLabelEventsJson(parsedTimeline);
    if (!timelineValidated.ok) return null;
    const pageEvents = timelineValidated.value;
    timeline.push(...pageEvents);
    if (pageEvents.length < TIMELINE_PER_PAGE) {
      // A short (or empty) page is the last page — stop paginating.
      break;
    }
    if (page === MAX_TIMELINE_PAGES) {
      // A full page at the cap means more events may exist beyond what we can
      // read. Throw rather than honour a possibly-stale trusted add — the
      // caller's contract is to surface (not swallow) an unresolvable timeline.
      throw new Error(
        `timeline exceeded ${MAX_TIMELINE_PAGES} pages — failing closed`,
      );
    }
  }

  // Paginated to exhaustion, so mark the cached entry complete (Issue #3296).
  if (cache) await cache.write(repo, issueNumber, timeline, true);
  return timeline;
}

/**
 * Fetch the full timeline for an issue, preferring a **complete** cache entry
 * (Issue #3709).
 *
 * A partial cache entry is refused and the REST timeline is paginated to
 * exhaustion instead. Errors and the page cap propagate; use
 * {@link fetchTimelineWithCache} for the same read with a fail-safe `null`.
 */
export async function fetchCompleteTimeline(
  repo: string,
  issueNumber: number,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
  cache?: TimelineCache,
): Promise<TimelineLabelEventJson[] | null> {
  if (cache) {
    const cached = await cache.readComplete(repo, issueNumber);
    if (cached !== null) return cached;
  }
  return await paginateTimeline(repo, issueNumber, ghCommandFn, cache);
}

/**
 * Check if a label was added by an allowed author.
 *
 * Security check: verifies the label was added by an authorised user
 * to prevent unauthorised users from directing the worker.
 *
 * Issue #1673: When `cache` is provided, reads from the file-backed TTL
 * cache before issuing a `gh api .../timeline` call. Cache misses fall
 * through to the API path and store the result for subsequent reads.
 *
 * Fleet-worker exclusion (Issue #3416): in a multi-account fleet, sibling
 * worker logins are required to appear in `allowedAuthors` (the PR-dedup
 * requirement — see `resolveFleetAuthors` / `fleet_pr_authors`). Left
 * unchecked, that lets a reserved discovery label (`work-on`,
 * `top-priority`, `low-priority`) a worker applied directly (bypassing the
 * `addLabelToIssue` allowlist) be honoured fleet-wide instead of stripped —
 * contradicting the documented backstop in `worker_label_guard.ts`. Any
 * login in `fleetWorkerLogins` is therefore treated as untrusted, mirroring
 * `verifyOperationalLabels` (Issue #3225). Defaults to `[]` so non-fleet
 * callers keep the original behaviour exactly.
 *
 * Planning hand-off (Issue #2688): the single exception is `planning`
 * added by a fleet worker to hand off a `work-on` issue a trusted,
 * non-worker author queued — see `isWorkerPlanningHandoff`.
 *
 * @param repo - Repository in "owner/repo" format
 * @param issueNumber - Issue number
 * @param labelName - Label to check
 * @param allowedAuthors - Authorised GitHub usernames
 * @param ghCommandFn - Optional gh command function for testing
 * @param cache - Optional timeline cache for read-through
 * @param fleetWorkerLogins - Fleet worker logins (own host + siblings) excluded from label-adder trust (Issue #3416)
 * @returns True if the label was added by an allowed author
 */
export async function wasLabelAddedByAllowedAuthor(
  repo: string,
  issueNumber: number,
  labelName: string,
  allowedAuthors: string[],
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
  cache?: TimelineCache,
  fleetWorkerLogins: string[] = [],
): Promise<boolean> {
  // A cache hit may only *deny* trust, never grant it (Issue #3709,
  // SEC-e70b8134af26).
  //
  // The cache is a file under TMPDIR. `TimelineCache` now binds that directory
  // to the worker's own account (per-user path, 0700, ownership-checked), but
  // a cache is still the wrong sole basis for a trust decision: any path by
  // which an attacker-authored entry reaches the cache would otherwise make an
  // attacker-applied `work-on` label look trusted, with no API call to
  // contradict it. Denials carry no such risk — the worst case is a redundant
  // live read — and denial is the dominant outcome during a scan, so this
  // keeps the Issue #1673 N+1 collapse while removing the escalation path.
  //
  // Issue #3296: only a *complete* (fully paginated) cached timeline is even
  // considered. A partial page-1-only entry — written by
  // `fetchTimelineWithCache` before Issue #3327 — holds the oldest 100 events, so on a
  // busy issue (>100 timeline events) it can hide the genuinely most-recent
  // reserved-label add behind a stale one.
  if (cache) {
    const cached = await cache.readComplete(repo, issueNumber);
    if (
      cached !== null &&
      !labelMatchesAllowedAuthor(
        cached,
        labelName,
        allowedAuthors,
        fleetWorkerLogins,
      )
    ) {
      return false;
    }
  }

  // No cache, a cache miss, or a cached entry that would have granted trust —
  // confirm against the API. We deliberately do NOT use
  // `fetchTimelineWithCache` here because the historical contract is to
  // surface API errors to the caller (assertRejects in existing tests),
  // whereas the cache-then-API helper swallows them.
  //
  // `paginateTimeline` reads the REST timeline to exhaustion (mirroring
  // verifyOperationalLabels, Issue #3165). The timeline API returns events
  // oldest-first, capped at 100 per page (the API maximum). Issue #3089 raised
  // the page size from 30 to 100 but still read only a single page, so on a
  // busy issue the genuinely most-recent reserved-label add (work-on /
  // top-priority / low-priority) could fall beyond page 1 and be missed —
  // leaving only a stale trusted add inside the window and bypassing this
  // trust gate (Issue #3200). Reading every page guarantees the last
  // `labeled` event is the true most-recent one.
  const timeline = await paginateTimeline(
    repo,
    issueNumber,
    ghCommandFn,
    cache,
  );
  if (timeline === null) return false;

  return labelMatchesAllowedAuthor(
    timeline,
    labelName,
    allowedAuthors,
    fleetWorkerLogins,
  );
}

/**
 * Shared timeline-search logic used by both the cached and uncached
 * paths of `wasLabelAddedByAllowedAuthor`.
 */
function labelMatchesAllowedAuthor(
  timeline: TimelineLabelEventJson[],
  labelName: string,
  allowedAuthors: string[],
  fleetWorkerLogins: string[] = [],
): boolean {
  const labelEvents = timeline.filter(
    (e) => e.event === "labeled" && e.label?.name === labelName,
  );
  const lastEvent = labelEvents[labelEvents.length - 1];
  if (!lastEvent?.actor?.login) return false;

  const adder = lastEvent.actor.login.toLowerCase();
  // Issue #2688: the one fleet-worker add honoured — `planning` handed off
  // from a `work-on` issue a trusted human queued.
  if (
    isWorkerPlanningHandoff(
      timeline,
      labelName,
      allowedAuthors,
      fleetWorkerLogins,
    )
  ) return true;
  // Issue #3416: a fleet worker login (own host + siblings) must appear in
  // allowedAuthors for PR-dedup, but must never be trusted to self-apply a
  // reserved discovery label — treat it as untrusted so it is stripped,
  // mirroring the operational-label backstop (verifyOperationalLabels, #3225).
  if (fleetWorkerLogins.some((a) => a.toLowerCase() === adder)) return false;
  return allowedAuthors.some((a) => a.toLowerCase() === adder);
}

/**
 * Timestamp (ISO-8601) of the most recent `labeled` event for `labelName`
 * whose actor is a trusted adder — an `allowedAuthors` login that is not a
 * fleet worker (same trust rule as {@link wasLabelAddedByAllowedAuthor}).
 * Returns null when the last add is untrusted or carries no timestamp.
 */
export function trustedLabelAddedAt(
  timeline: TimelineLabelEventJson[],
  labelName: string,
  allowedAuthors: string[],
  fleetWorkerLogins: string[] = [],
): string | null {
  if (
    !labelMatchesAllowedAuthor(
      timeline,
      labelName,
      allowedAuthors,
      fleetWorkerLogins,
    )
  ) {
    return null;
  }
  const labelEvents = timeline.filter(
    (e) => e.event === "labeled" && e.label?.name === labelName,
  );
  const last = labelEvents[labelEvents.length - 1];
  return typeof last?.created_at === "string" && last.created_at !== ""
    ? last.created_at
    : null;
}

/**
 * True when `labelAddedAt` is a valid timestamp strictly after the PR's
 * close/merge time — i.e. a human re-applied the discovery label after the
 * fleet's PR landed, which reopens the issue for the fleet (VibeCoder#42).
 * A PR with no usable `closedAt` cannot be compared and keeps blocking.
 */
export function isRelabelledAfterClosedPR(
  closedPR: Pick<ClosedPR, "closedAt">,
  labelAddedAt: string | null,
): boolean {
  if (labelAddedAt === null) return false;
  const closed = Date.parse(closedPR.closedAt);
  const added = Date.parse(labelAddedAt);
  if (!Number.isFinite(closed) || !Number.isFinite(added)) return false;
  return added > closed;
}

/**
 * Did a trusted author re-apply `labelName` to the issue AFTER `closedPR`
 * closed or merged? (VibeCoder#42)
 *
 * The closed-PR gate marks an issue whose fleet PR merged as done for the
 * fleet, permanently. Its documented escape hatch is "a human re-opens the
 * issue or re-applies the discovery label" — but the gate matched on the PR
 * title alone and never looked at the timeline, so a re-label (e.g.
 * `work-on` → `top-priority` after two partial PRs landed) was silently
 * ignored and the issue could never be picked up again. This helper supplies
 * the missing comparison.
 *
 * Cache trust follows {@link wasLabelAddedByAllowedAuthor} (Issue #3709): a
 * complete cached timeline may only *deny* a reopen (no trusted add after
 * the PR). A cached entry that would grant it is re-confirmed live, because
 * granting a pickup from a file under TMPDIR is exactly the escalation path
 * that finding closed. Denial dominates during a scan, so the N+1 collapse
 * is kept where it matters.
 */
export async function wasLabelReappliedAfterClosedPR(
  repo: string,
  issueNumber: number,
  labelName: string,
  allowedAuthors: string[],
  closedPR: Pick<ClosedPR, "closedAt">,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
  cache?: TimelineCache,
  fleetWorkerLogins: string[] = [],
): Promise<boolean> {
  if (cache) {
    const cached = await cache.readComplete(repo, issueNumber);
    if (
      cached !== null &&
      !isRelabelledAfterClosedPR(
        closedPR,
        trustedLabelAddedAt(
          cached,
          labelName,
          allowedAuthors,
          fleetWorkerLogins,
        ),
      )
    ) {
      return false;
    }
  }
  const timeline = await paginateTimeline(
    repo,
    issueNumber,
    ghCommandFn,
    cache,
  );
  if (timeline === null) return false;
  return isRelabelledAfterClosedPR(
    closedPR,
    trustedLabelAddedAt(timeline, labelName, allowedAuthors, fleetWorkerLogins),
  );
}

// =============================================================================
// Recently-closed PR blocking (Issue #1427)
// =============================================================================

/**
 * Parse raw gh pr list JSON for closed PRs into ClosedPR array.
 *
 * @param jsonStr - Raw JSON string from gh CLI
 * @returns Parsed closed PRs
 */
export function parseClosedPRListJson(jsonStr: string): ClosedPR[] {
  try {
    const raw: unknown = JSON.parse(jsonStr);
    if (!Array.isArray(raw)) return [];
    // Inline runtime shape guard (Issue #1532).
    const items: ClosedPR[] = [];
    for (const item of raw) {
      if (!isRecord(item)) continue;
      if (typeof item.number !== "number") continue;
      if (typeof item.title !== "string") continue;
      items.push({
        number: item.number,
        title: item.title,
        closedAt: typeof item.closedAt === "string" ? item.closedAt : "",
      });
    }
    return items;
  } catch {
    return [];
  }
}

/**
 * Fetch closed PRs by a user (Issue #1809).
 *
 * Used by repo-wide closed-PR scans (e.g. stuck_recovery's
 * `detectAssignedWithClosedPr`) so per-issue title-search calls
 * collapse to one `gh pr list` per repo. Cache key is
 * `prs_closed_${user}`. Pair with the iteration-scoped `IssueCache`.
 *
 * The richer `{ number, title, mergedAt, closedAt }` shape is also
 * read by `fetchRecentlyClosedPRsByUser` (Issue #1427) which filters
 * locally by cooldown, so both helpers share one network call.
 *
 * @param repo - Repository in "owner/repo" format
 * @param githubUser - GitHub username
 * @param limit - Maximum PRs to fetch (default: 100)
 * @param cache - Optional cache instance
 * @param ghCommandFn - Optional gh command function for testing
 * @returns Array of closed PRs with merge state
 *
 * Ordered by update recency, not creation date, so a long-lived PR's close
 * or merge keeps it in the window (Issue #2901).
 */
export async function fetchClosedPRsByUser(
  repo: string,
  githubUser: string,
  limit = 100,
  cache?: IssueCache,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
  /** Clock override, epoch seconds (tests). */
  nowSeconds: () => number = () => Math.floor(Date.now() / 1000),
): Promise<ClosedPRWithMerge[]> {
  const cacheKey = `prs_closed_${githubUser}`;

  if (cache) {
    // Issue #2409: served while no open PR of this author has gone.
    const cached = await readSettledListing<ClosedPRWithMerge>(
      repo,
      githubUser,
      cacheKey,
      cache,
      ghCommandFn,
      nowSeconds(),
    );
    if (cached) return cached;
  }

  const output = await ghCommandFn([
    "pr",
    "list",
    "--repo",
    repo,
    "--state",
    "closed",
    "--author",
    githubUser,
    "--search",
    RECENCY_ORDER_SEARCH,
    "--json",
    "number,title,mergedAt,closedAt,body",
    "--limit",
    String(limit),
  ]);

  let parsed: unknown;
  try {
    parsed = JSON.parse(output.trim() || "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const prs: ClosedPRWithMerge[] = [];
  for (const item of parsed) {
    if (!isRecord(item)) continue;
    if (typeof item.number !== "number") continue;
    prs.push({
      number: item.number,
      title: typeof item.title === "string" ? item.title : "",
      mergedAt: typeof item.mergedAt === "string" ? item.mergedAt : null,
      closedAt: typeof item.closedAt === "string" ? item.closedAt : null,
      lifecycleAssignmentId:
        assignmentIdFromBody(typeof item.body === "string" ? item.body : "") ??
          null,
      // Issue #1528: what the body's closing keywords name, not the body.
      closingRefs: extractClosingIssueNumbers(
        typeof item.body === "string" ? item.body : "",
      ),
      partOfRefs: extractPartOfIssueNumbers(
        typeof item.body === "string" ? item.body : "",
      ),
      missingCriteria: findMissingCriteria(
        typeof item.body === "string" ? item.body : "",
      ),
    });
  }

  if (cache) {
    await writeSettledListing(
      repo,
      githubUser,
      cacheKey,
      prs,
      cache,
      ghCommandFn,
      nowSeconds(),
    );
  }
  return prs;
}

/**
 * Invalidate the `fetchClosedPRsByUser` / `fetchRecentlyClosedPRsByUser`
 * cache entry (Issue #1809). Use after closing or merging a PR authored
 * by `githubUser` so a follow-up scan in the same iteration sees the
 * fresh state.
 */
export async function invalidateClosedPRsByUser(
  repo: string,
  githubUser: string,
  cache: IssueCache,
): Promise<void> {
  await cache.invalidate(repo, `prs_closed_${githubUser}`);
}

/**
 * Fetch recently-closed (not merged) PRs by a user within a cooldown window.
 *
 * Used to prevent the worker from immediately re-creating a PR for an issue
 * whose previous PR was just closed (Issue #1427).
 *
 * Issue #1809: reads through `fetchClosedPRsByUser` so this helper and
 * the repo-wide closed-PR scan in `stuck_recovery.ts` share one
 * `prs_closed_${user}` cache and one network call per iteration.
 *
 * @param repo - Repository in "owner/repo" format
 * @param githubUser - GitHub username
 * @param cooldownSeconds - Only return PRs closed within this many seconds
 * @param cache - Optional cache instance
 * @param ghCommandFn - Optional gh command function for testing
 * @returns Array of recently-closed PRs
 */
export async function fetchRecentlyClosedPRsByUser(
  repo: string,
  githubUser: string,
  cooldownSeconds: number,
  cache?: IssueCache,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
): Promise<ClosedPR[]> {
  const all = await fetchClosedPRsByUser(
    repo,
    githubUser,
    100,
    cache,
    ghCommandFn,
  );

  // Filter to only include PRs closed within the cooldown window.
  const cutoffMs = Date.now() - (cooldownSeconds * 1000);
  const recent: ClosedPR[] = [];
  for (const pr of all) {
    if (!pr.closedAt) continue;
    if (new Date(pr.closedAt).getTime() < cutoffMs) continue;
    recent.push({
      number: pr.number,
      title: pr.title,
      closedAt: pr.closedAt,
      merged: pr.mergedAt !== null && pr.mergedAt !== "",
    });
  }
  return recent;
}

/**
 * Fetch the fleet-wide set of PRs that should block re-picking up an issue
 * (Issue #3151).
 *
 * Mirrors `fetchOpenPRsForFleet` for the closed/merged side of the
 * duplicate-PR guard. The single-account `fetchRecentlyClosedPRsByUser`
 * missed a PR merged or closed by a **sibling** fleet account, so after a
 * sibling merged a PR the issue was re-picked-up and a second PR opened
 * (the Failure Mode B in #3136). Unions across every supplied fleet author
 * (typically `[githubUser, ...allowedAuthors, ...fleetPrAuthors]`) two
 * classes of PR:
 *
 *   - **Merged** PRs — included regardless of age. Once any fleet PR for an
 *     issue merges, that issue is done for the fleet: re-pickup requires a
 *     human to re-open the issue or re-apply the discovery label (the
 *     collectors honour a re-label dated after the merge via
 *     {@link wasLabelReappliedAfterClosedPR}, VibeCoder#42). Marked
 *     `merged: true` so the skip is otherwise *permanent*, not
 *     cooldown-windowed.
 *   - **Closed-unmerged** PRs — included only when closed within
 *     `cooldownSeconds`, so the retry path stays available once the window
 *     elapses. Marked `merged: false`.
 *
 * `gh pr list --state closed` returns both closed-unmerged and merged PRs
 * (merged PRs carry a non-null `mergedAt`), so one `fetchClosedPRsByUser`
 * call per author covers both classes — no extra `gh` calls beyond the
 * per-author closed-PR fetch the guard already makes. Results are
 * de-duplicated by PR number; a merged classification always wins over a
 * closed-unmerged one for the same number. Empty/blank authors are skipped.
 *
 * @param repo - Repository in "owner/repo" format
 * @param authors - Fleet GitHub usernames (deduplicated internally)
 * @param cooldownSeconds - Closed-unmerged PRs older than this are excluded;
 *   merged PRs are always included regardless
 * @param cache - Optional cache instance
 * @param ghCommandFn - Optional gh command function for testing
 * @returns De-duplicated closed/merged PRs across all fleet authors
 */
export async function fetchRecentlyClosedPRsForFleet(
  repo: string,
  authors: string[],
  cooldownSeconds: number,
  cache?: IssueCache,
  ghCommandFn: (args: string[]) => Promise<string> = runGhCommand,
): Promise<ClosedPR[]> {
  const distinctAuthors = [
    ...new Set(authors.filter((a) => a && a.trim().length > 0)),
  ];

  const cutoffMs = Date.now() - (cooldownSeconds * 1000);
  const byNumber = new Map<number, ClosedPR>();

  for (const author of distinctAuthors) {
    const all = await fetchClosedPRsByUser(
      repo,
      author,
      100,
      cache,
      ghCommandFn,
    );
    for (const pr of all) {
      const isMerged = pr.mergedAt !== null && pr.mergedAt !== "";
      if (isMerged) {
        // Merged fleet PR → permanent skip, regardless of cooldown window.
        byNumber.set(pr.number, {
          number: pr.number,
          title: pr.title,
          closedAt: pr.closedAt ?? pr.mergedAt ?? "",
          merged: true,
          ...(pr.closingRefs ? { closingRefs: pr.closingRefs } : {}),
          ...(pr.partOfRefs ? { partOfRefs: pr.partOfRefs } : {}),
          ...(pr.missingCriteria?.length
            ? { missingCriteria: pr.missingCriteria }
            : {}),
        });
        continue;
      }
      // Closed-unmerged → retry path: only block within the cooldown window.
      if (!pr.closedAt) continue;
      if (new Date(pr.closedAt).getTime() < cutoffMs) continue;
      // Never downgrade a PR already classified as merged for this number.
      if (byNumber.get(pr.number)?.merged) continue;
      byNumber.set(pr.number, {
        number: pr.number,
        title: pr.title,
        closedAt: pr.closedAt,
        merged: false,
        ...(pr.closingRefs ? { closingRefs: pr.closingRefs } : {}),
      });
    }
  }

  return [...byNumber.values()];
}

/**
 * Whether a **merged** PR positively names `issueNumber` (Issue #4478).
 *
 * Positive identification is the PR body's closing keywords (`closingRefs`)
 * or the canonical delimited title form `(Issue #N)`, `(#N)`, `[#N]`. A bare
 * `#N` in a title is only a mention, e.g. a PR that *filed* the issue, and
 * must not decide a merged verdict, which is permanent (Issue #3151).
 */
export function mergedPrNamesIssue(
  pr: ClosedPR,
  issueNumber: number,
): boolean {
  // Issue #3177: the closers leave an issue open, queued to finish, when the
  // merged PR's closure block marks a criterion `partial` or `missing` —
  // even under `Closes #N`. The scan must agree, or
  // the issue and every issue that depends on it are stranded for good.
  // Issue #6334: unknown evidence is not owed, and a PR whose only unmet
  // entries are unknown finished the issue, even under `Part of #N`.
  const missing = pr.missingCriteria ?? [];
  if (partitionUnmetCriteria(missing).owed.length > 0) return false;
  // Issue #3177: a body that says only `Part of #N` left the work unfinished
  // on purpose, and the closers keep the issue open to resume it. The title
  // still says `(Issue #N)`, so letting it decide stranded the issue for good.
  // The closers share this helper since Issue #5135.
  if (
    !closesWithUnknownEvidence(missing) &&
    namesIssueOnlyAsPartOf(pr, issueNumber)
  ) {
    return false;
  }
  if ((pr.closingRefs ?? []).includes(issueNumber)) return true;
  return prTitleMatchesIssue(pr.title, issueNumber);
}

/**
 * Check if an issue is blocked by a recently-closed PR (Issue #1427).
 *
 * A **merged** PR blocks only on positive identification (Issue #4478), via
 * {@link mergedPrNamesIssue}, because its verdict is permanent (Issue #3151).
 * A **closed-unmerged** PR keeps the over-matching
 * {@link prTitleReferencesIssue}, since its cooldown lapses and the retry
 * path is the safer side to over-match on.
 *
 * Issue #319: this used to test the title for a bare `#N` with a `RegExp`
 * built from the issue number, which knows nothing about *which* issue a PR
 * was for. PR #212 — "…stservice's open PR #188 did not block VibeCoderST
 * claiming NEAT-AI-Lamarck#187 … (Issue #209)" — was a PR for issue #209, yet
 * it blocked #178, #184, #187, #188 and #209 alike. Because a **merged** PR
 * stays in this set permanently (Issue #3151), those issues were stranded for
 * good, under a skip reason that reads as a passing "cooldown". Issue #4478
 * closed that gap for the merged verdict: a bare `#N` in a merged PR's title
 * no longer blocks, so only {@link mergedPrNamesIssue} decides it.
 *
 * @param closedPRs - Array of recently-closed PRs
 * @param issueNumber - The issue number to check
 * @returns The blocking closed PR, or null if not blocked
 */
export function isBlockedByRecentlyClosedPR(
  closedPRs: ClosedPR[],
  issueNumber: number,
): ClosedPR | null {
  if (closedPRs.length === 0) return null;
  return closedPRs.find((pr) =>
    pr.merged === true
      ? mergedPrNamesIssue(pr, issueNumber)
      : prTitleReferencesIssue(pr.title, issueNumber)
  ) ??
    null;
}
