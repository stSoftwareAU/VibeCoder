/**
 * Shared types and helpers for the issue-finding entry points.
 *
 * Used by `find_oldest_issue.ts`, `find_issues_by_label.ts`, and
 * `find_planning_issues.ts`. Holds the public option/result types,
 * a few pure utility functions, and the GitHub `IssueFetcher` adapter
 * used by dependency-blocking checks.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import { IssueCache } from "./issue_cache.ts";
import type { TimelineCache } from "./timeline_cache.ts";
import type { TimelineBatchRegistry } from "./timeline_batch_registry.ts";
import type {
  BlockedCandidateInfo,
  DiagnosticSummary,
  IssueFinderDiagnostics,
} from "./issue_finder_logger.ts";
import type { ContentApprovalDeps } from "./content_approval_tracker.ts";
import type { SelfDiagnosticDeps } from "./collect_self_diagnostic_candidates.ts";
import type { IssueCandidate, SelectionOptions } from "./issue_priority.ts";
import { classifyGitHubError, GitHubErrorCategory } from "./github_errors.ts";
import {
  checkParentBlocked,
  extractDependencyReferencesDetailed,
  normaliseIssueState,
} from "./issue_dependencies.ts";
import { readRequiredCheckNames } from "./required_branch_checks_4613.ts";
import type {
  DependencyBlocker,
  IssueFetcher,
  IssueState,
  OpenIssueStateMap,
} from "./issue_dependencies.ts";
import { fetchNativeSubIssueRefs } from "./native_sub_issues.ts";
import type { SubIssueRef } from "./native_sub_issues.ts";
import type { FilterableIssue } from "./issue_filter.ts";
import type { InFlightClaim } from "./work_stream.ts";
import { fetchOpenMilestoneClosedCounts } from "./issue_query.ts";
import { withGraphQLSource } from "./gh_call_metrics.ts";
import { runGhCommand } from "./github.ts";
import {
  createDependencyLandedLookup,
  type DependencyLandedLookup,
} from "./dependency_landed.ts";
import { extractDeploymentPrerequisites } from "./deployment_prerequisites.ts";
import {
  ISSUE_BODY_CACHE_PREFIX,
  ISSUE_STATE_CACHE_PREFIX,
  ISSUE_SUB_ISSUES_CACHE_PREFIX,
} from "./issue_cache.ts";

/**
 * Options for the issue finder.
 */
export interface FindIssuesOptions {
  /** Shared capacity preview; the implementation claim rechecks atomically. */
  completionAdmissionGate?: (
    candidate: IssueCandidate,
  ) => Promise<string | undefined>;
  /** GitHub username of the worker */
  githubUser: string;
  /** Optional gh command function for testing */
  ghCommandFn?: (args: string[]) => Promise<string>;
  /** Optional cache instance */
  cache?: IssueCache;
  /**
   * Optional timeline cache instance (Issue #1673). When provided,
   * `wasLabelAddedByAllowedAuthor` and `getLabelLastAddInfo` resolve
   * from the file-backed TTL cache before issuing a `gh api timeline`
   * call.
   */
  timelineCache?: TimelineCache;
  /**
   * Optional iteration-scoped batch registry (Issue #1783). When
   * provided, candidate collectors share a single in-memory map of
   * fetched timelines so the same issue is never fetched twice within
   * one iteration. Reset by the main loop at the iteration boundary.
   */
  timelineBatchRegistry?: TimelineBatchRegistry;
  /** Optional function to check if repo is deprioritised */
  isRepoDeprioritised?: (repo: string) => boolean;
  /**
   * Whether this host's token can push workflow files (Issue #1475).
   * Defaults to the launcher's preflight verdict; tests inject it.
   */
  hasWorkflowScope?: boolean;
  /**
   * Whether this install was refused the issue's push for want of the
   * `workflow` scope, under the verdict it still has (Issue #2689). Catches
   * what the title/body read above cannot: an issue that never names a
   * workflow but whose change touches one. Absent: nothing is skipped.
   */
  isWorkflowScopeRefused?: (repo: string, issueNumber: number) => boolean;
  /**
   * Repositories leased **wholesale** on this host (Issue #4176, narrowed by
   * Issue #1091) — the maintenance lane's leases (Issue #213), whose pass
   * may touch any branch of the clone. Skipped entirely, before any
   * eligibility check runs. Absent/empty: unchanged serial behaviour.
   *
   * A sibling *slot*'s hold is deliberately **not** here. It occupies one
   * work stream, and the stream is excluded through {@link
   * FindIssuesOptions.inFlightClaims} so the scan's own occupancy check
   * refuses it — keying this by repository collapsed a repository's parallel
   * milestones into one and idled a slot for 14 minutes with 29 claimable
   * issues in front of it.
   */
  excludeRepos?: ReadonlySet<string>;
  /**
   * Every issue a slot on this host currently holds, with the work stream it
   * occupies (Issue #1091).
   *
   * Overlaid onto each repository's fetched issue list before any
   * availability or occupancy check, so `isMilestoneOccupied` sees a claim
   * the iteration-scoped `IssueCache` predates. One mechanism, not two: the
   * scan's existing per-stream gate simply stops being lied to.
   */
  inFlightClaims?: readonly InFlightClaim[];
  /** Optional function to check if issue is in cooldown */
  isIssueInCooldown?: (repo: string, issueNumber: number) => boolean;
  /**
   * Whether a milestone's branch is paced by its conflict ledger, and why
   * (Issues #1780, #2305).
   *
   * A child run brings the milestone branch level with the default branch
   * before it cuts its issue branch, and it cannot while an attempt is open on
   * this host or the branch's conflict budget is spent. Claiming that
   * milestone's issues meanwhile would claim, defer and comment on one of them
   * on every scan cycle, so they are skipped here — a local ledger read, no API
   * call.
   *
   * Returns a short reason the milestone is paced, or undefined when it is
   * not.
   */
  milestonePacedUntil?: (repo: string, milestone: string) => string | undefined;
  /**
   * Optional async function to check cross-worker cooldown via GitHub comments.
   * Issue #1087: Supplementary to local cooldown — catches cases where
   * a different worker on another machine failed on this issue.
   */
  hasCrossWorkerCooldown?: (
    repo: string,
    issueNumber: number,
  ) => Promise<boolean>;
  /** Optional diagnostics instance for pipeline logging (Issue #1062) */
  diagnostics?: IssueFinderDiagnostics;
  /** Optional content approval deps for testing (Issue #1341) */
  contentApprovalDeps?: ContentApprovalDeps;
  /**
   * Optional injectable deps for tier 2b self-scheduling (Issue #1277).
   *
   * Mainly used by tests to point the filing-attestation reader at a
   * temporary audit directory instead of the host's own. In production the
   * collector reads `${WORK_DIR}/audit` itself.
   */
  selfDiagnosticDeps?: SelfDiagnosticDeps;
  /**
   * Cooldown in seconds for recently-closed PR blocking (Issue #1427).
   * Issues with a PR closed within this window are skipped to prevent
   * duplicate PR creation. Default: 3600 (1 hour).
   */
  closedPrCooldownSeconds?: number;
  /**
   * The PR-maintenance scan author set, as the scans themselves resolve
   * it (Issue #4024).
   *
   * Supplied by the production wiring so the finder can check the fleet
   * invariant — *every open PR the blocking guard can return must be in
   * the PR-maintenance scan set* — once per iteration, and report
   * `inMaintenanceSet` on each blocking PR. When omitted it defaults to
   * the blocking-guard set (no divergence), preserving prior behaviour
   * for callers that do not run maintenance scans.
   */
  maintenanceAuthors?: string[];
  /**
   * Optional override for the priority-tier selection options
   * (Issue #1089/#1725). Mainly used by tests to inject a deterministic
   * `randomFn` so multi-candidate scenarios produce predictable output.
   * In production, defaults to `{ randomFn: Math.random, randomPoolSize: 3 }`.
   */
  selectionOptions?: SelectionOptions;
  /**
   * True when the weekly Claude quota will not last (Issue #1885).
   *
   * Read by `findOldestIssue` only, which passes it to
   * {@link SelectionOptions.weekPaceEngaged}: the scan collects every tier as
   * it always has, and selection refuses to claim a `low-priority` or
   * `idle-task` candidate while the projection says the seven-day window runs
   * out before it resets. The label and planning scans share this options
   * type but have no backlog tier to gate, so they ignore it. Absent means
   * "not gated", which is exactly today's pickup order.
   */
  weekPaceEngaged?: boolean;
  /**
   * One free GraphQL quota reading per scan (Issue #3628).
   *
   * While `remaining < quotaPollParkFloor` repos with
   * `nice >= quotaPollParkNice` are skipped whole, and while
   * `remaining < quotaPollIdleFloor` idle-task collection is deferred
   * fleet-wide. Null — the probe failed, or no caller probed — polls exactly
   * as before. See `polling_quota_gate.ts` for the decision table.
   */
  quotaReading?: { limit: number; remaining: number } | null;
}

/**
 * Result of an issue search.
 */
export interface FindIssuesResult {
  /** The selected issue in pipe-delimited format, or empty string */
  output: string;
  /** Whether an issue was found */
  found: boolean;
  /** Summary for logging */
  summary: string;
  /**
   * Counts collected while scanning (Issue #219). Present whenever the
   * finder actually scanned, so a caller that receives `found: false` can
   * state how many issues were considered, how many were eligible, and
   * which skip reasons dominated — the diagnostics themselves stay gated
   * behind `ISSUE_FINDER_DEBUG`, but these counts do not.
   */
  diagnosticSummary?: DiagnosticSummary;
  /**
   * Per-issue skip reasons collected while scanning (Issue #460).
   *
   * `diagnosticSummary` carries the aggregate counts; this carries the
   * detail behind them, so a caller can say *which* issue was refused and
   * *why*. GRQ#4465 asked a human to work that out from a log that only ever
   * printed the top three aggregate reasons. Same rationale as the counts in
   * Issue #219: the detail rides the result, whether or not the
   * `ISSUE_FINDER_DEBUG` diagnostics are enabled.
   */
  blockedDetails?: BlockedCandidateInfo[];
  /**
   * Repositories the park tier skipped whole this scan (Issue #3628) — their
   * `nice` is at or above the park floor and the GraphQL quota was below the
   * park threshold, so no PR fetch, timeline batch or collector ran for them.
   * Absent means nothing was parked. The caller turns this into the one
   * per-cycle log line.
   */
  parkedRepos?: readonly string[];
  /**
   * Small related issues the run may work in the selected issue's PR (Issue
   * #6281). Set only when bundling is switched on (`issue_bundle_max_size`
   * of at least 2) and the scan found any. They passed every gate the
   * selected issue did; the run vets each again before claiming it.
   */
  bundleCompanions?: readonly number[];
}

/** Check whether an error represents a GitHub API rate limit. */
export function isRateLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return classifyGitHubError(msg).category === GitHubErrorCategory.RateLimit;
}

/**
 * Wrap an {@link IssueFetcher} so each issue's body, sub-issues, and state
 * are fetched at most once per the wrapper's lifetime (Issue #2752).
 *
 * `collectWorkOnCandidates` consults the same per-issue data from two places
 * — the dependency-cycle graph build and the dependency-blocking gate
 * (`isDependencyBlocked`, which itself reads the body twice). Memoising by
 * issue number collapses those repeated reads to a single `gh` call each,
 * keeping the cycle-detection feature cost-neutral (and actually trimming the
 * pre-existing double body read). Promises are cached so concurrent callers
 * share one in-flight request.
 */
export function memoiseIssueFetcher(fetcher: IssueFetcher): IssueFetcher {
  const bodyCache = new Map<string, Promise<string>>();
  const subCache = new Map<string, Promise<SubIssueRef[]>>();
  const stateCache = new Map<string, Promise<IssueState>>();
  const checksCache = new Map<string, Promise<string[]>>();
  // Issue #222: keyed by repo AND number. A cross-repo dependency
  // (`Depends on owner/repo#560`) is now resolved against its own repo, so a
  // number-only key would serve another repository's #560 from this repo's
  // entry.
  const key = (repo: string, issueNumber: number) =>
    `${repo.trim().toLowerCase()}#${issueNumber}`;
  return {
    // Issue #6334: defined only when the wrapped fetcher can look checks up.
    ...(fetcher.getRequiredCheckNames
      ? {
        getRequiredCheckNames(repo: string) {
          const k = repo.trim().toLowerCase();
          let p = checksCache.get(k);
          if (!p) {
            p = fetcher.getRequiredCheckNames!(repo);
            checksCache.set(k, p);
          }
          return p;
        },
      }
      : {}),
    getIssueState(repo: string, issueNumber: number) {
      const k = key(repo, issueNumber);
      let p = stateCache.get(k);
      if (!p) {
        p = fetcher.getIssueState(repo, issueNumber);
        stateCache.set(k, p);
      }
      return p;
    },
    getSubIssues(repo: string, issueNumber: number) {
      const k = key(repo, issueNumber);
      let p = subCache.get(k);
      if (!p) {
        p = fetcher.getSubIssues(repo, issueNumber);
        subCache.set(k, p);
      }
      return p;
    },
    getIssueBody(repo: string, issueNumber: number) {
      const k = key(repo, issueNumber);
      let p = bodyCache.get(k);
      if (!p) {
        p = fetcher.getIssueBody(repo, issueNumber);
        bodyCache.set(k, p);
      }
      return p;
    },
  };
}

/** Most aliased `issueOrPullRequest` fields one batched query asks for. */
export const ISSUE_STATE_BATCH_SIZE = 50;

/** GitHub owner/name slug characters; anything else is refused. */
const REPO_SLUG = /^[A-Za-z0-9._-]+$/;

/**
 * Read several issues' states in one aliased GraphQL query per
 * {@link ISSUE_STATE_BATCH_SIZE} numbers (Issue #2662).
 *
 * `issueOrPullRequest` rather than `issue`, because a dependency reference can
 * name a pull request (Issue #3218), whose `MERGED` state normalises to
 * CLOSED exactly as the per-issue view's does. A number GitHub cannot resolve
 * is simply absent from the result. Any failure — an invalid slug, a `gh`
 * error, a GraphQL `errors` payload, malformed JSON — returns what was read
 * so far, and the caller falls back to the per-issue read for the rest, so a
 * failed batch changes the cost, never the verdict.
 *
 * @param repo - Repository in "owner/repo" format
 * @param numbers - Issue or pull request numbers to read
 * @param ghCommandFn - The `gh` seam every call goes through
 * @returns Each resolved number's state
 */
export async function fetchIssueStatesBatch(
  repo: string,
  numbers: readonly number[],
  ghCommandFn: (args: string[]) => Promise<string>,
): Promise<Map<number, IssueState>> {
  const out = new Map<number, IssueState>();
  const [owner, name, extra] = repo.split("/");
  if (
    !owner || !name || extra !== undefined || !REPO_SLUG.test(owner) ||
    !REPO_SLUG.test(name)
  ) {
    return out;
  }
  const unique = [...new Set(numbers)].filter((n) =>
    Number.isSafeInteger(n) && n > 0
  );
  const fields = "number state title milestone { title }";
  for (let i = 0; i < unique.length; i += ISSUE_STATE_BATCH_SIZE) {
    const slice = unique.slice(i, i + ISSUE_STATE_BATCH_SIZE);
    const aliases = slice.map((n, j) =>
      `i${j}: issueOrPullRequest(number: ${n}) { ` +
      `... on Issue { ${fields} } ... on PullRequest { ${fields} } }`
    ).join(" ");
    const query =
      `query { repository(owner: "${owner}", name: "${name}") { ${aliases} } }`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(
        await withGraphQLSource(
          "issue-state-batch",
          () => ghCommandFn(["api", "graphql", "-f", `query=${query}`]),
        ),
      );
    } catch {
      return out;
    }
    if (typeof parsed !== "object" || parsed === null) return out;
    if ((parsed as { errors?: unknown }).errors !== undefined) return out;
    const node = (parsed as {
      data?: { repository?: Record<string, unknown> | null };
    }).data?.repository;
    if (!node) return out;
    slice.forEach((n, j) => {
      const item = node[`i${j}`] as
        | {
          number?: unknown;
          state?: unknown;
          title?: unknown;
          milestone?: { title?: unknown } | null;
        }
        | null
        | undefined;
      if (!item || item.number !== n || typeof item.state !== "string") return;
      const milestone = item.milestone?.title;
      out.set(n, {
        number: n,
        state: normaliseIssueState(item.state),
        title: typeof item.title === "string" ? item.title : "",
        milestone: typeof milestone === "string" ? milestone : null,
      });
    });
  }
  return out;
}

/**
 * Serve an {@link IssueFetcher} from the scan's own listing first (Issue
 * #2662).
 *
 * The open-issue listing every collector ranks from (`fetchAllIssues`)
 * already returned each open issue's title, body and milestone, so:
 *
 * - a listed issue's **body** is the listing's `body` field — the same
 *   GraphQL field `gh issue view --json body` returned, so a dependency is
 *   parsed from the same bytes;
 * - a listed issue's **state** is OPEN, since the listing is open issues
 *   only (the same fact {@link buildOpenIssueStateMap} already relies on);
 * - a dependency the listing does not cover (a closed issue, a merged PR) is
 *   read in **one** aliased GraphQL query per repository, together with every
 *   other uncovered same-repository dependency the listing's bodies name, and
 *   written to the iteration cache under the key the per-issue path uses.
 *   Only numbers that query could not resolve fall through to the wrapped
 *   fetcher's per-issue read.
 *
 * Sub-issues (a REST read) always go to the wrapped fetcher.
 *
 * @param fetcher - The per-issue fetcher to fall back to
 * @param listingFor - The listing the scan holds for a repository, if any
 * @param ghCommandFn - The `gh` seam for the batched query
 * @param cache - Optional iteration cache the batch seeds
 */
export function seedIssueFetcherFromListing(
  fetcher: IssueFetcher,
  listingFor: (repo: string) => readonly FilterableIssue[] | undefined,
  ghCommandFn: (args: string[]) => Promise<string>,
  cache?: IssueCache,
): IssueFetcher {
  const listed = (repo: string, issueNumber: number) =>
    listingFor(repo)?.find((i) => i.number === issueNumber);
  const sameRepo = (a: string, b: string) =>
    a.trim().toLowerCase() === b.trim().toLowerCase();
  const stateKey = (n: number) => `${ISSUE_STATE_CACHE_PREFIX}${n}`;
  const batches = new Map<string, Promise<Map<number, IssueState>>>();

  /** One batch per repository per fetcher lifetime, shared by every caller. */
  const batchFor = (repo: string, requested: number) => {
    const key = repo.trim().toLowerCase();
    let batch = batches.get(key);
    if (!batch) {
      batch = (async () => {
        const listing = listingFor(repo) ?? [];
        const open = new Set(listing.map((i) => i.number));
        const wanted = new Set<number>([requested]);
        for (const issue of listing) {
          const refs = extractDependencyReferencesDetailed(issue.body ?? "");
          for (const ref of refs) {
            if (ref.repo && !sameRepo(ref.repo, repo)) continue;
            if (!open.has(ref.number)) wanted.add(ref.number);
          }
        }
        const unread: number[] = [];
        for (const n of wanted) {
          const hit = cache
            ? await cache.read<IssueState>(repo, stateKey(n))
            : null;
          if (hit === null) unread.push(n);
        }
        const states = await fetchIssueStatesBatch(repo, unread, ghCommandFn);
        if (cache) {
          for (const [n, state] of states) {
            await cache.write(repo, stateKey(n), state);
          }
        }
        return states;
      })();
      batches.set(key, batch);
    }
    return batch;
  };

  return {
    ...(fetcher.getRequiredCheckNames
      ? {
        getRequiredCheckNames: (repo: string) =>
          fetcher.getRequiredCheckNames!(repo),
      }
      : {}),
    async getIssueState(repo: string, issueNumber: number) {
      const issue = listed(repo, issueNumber);
      if (issue) {
        return {
          number: issueNumber,
          state: "OPEN",
          title: issue.title,
          milestone: issue.milestone || null,
        };
      }
      if (listingFor(repo) !== undefined) {
        const cachedState = cache
          ? await cache.read<IssueState>(repo, stateKey(issueNumber))
          : null;
        if (cachedState !== null) return cachedState;
        const state = (await batchFor(repo, issueNumber)).get(issueNumber);
        if (state) return state;
      }
      return fetcher.getIssueState(repo, issueNumber);
    },
    getSubIssues(repo: string, issueNumber: number): Promise<SubIssueRef[]> {
      return fetcher.getSubIssues(repo, issueNumber);
    },
    getIssueBody(repo: string, issueNumber: number) {
      const body = listed(repo, issueNumber)?.body;
      return typeof body === "string"
        ? Promise.resolve(body)
        : fetcher.getIssueBody(repo, issueNumber);
    },
  };
}

/**
 * Create an IssueFetcher from a gh command function.
 */
export function createIssueFetcher(
  ghCommandFn: (args: string[]) => Promise<string>,
  /**
   * Iteration cache (Issue #1818). With it, a referenced issue's state,
   * body and sub-issues are read once per iteration and served from the
   * cache on every idle re-scan; without it each `findNextIssue` re-views
   * them, which is where most of a cycle's `gh issue view` calls went.
   */
  cache?: IssueCache,
): IssueFetcher {
  const cached = async <T>(
    repo: string,
    key: string,
    read: () => Promise<T>,
    /**
     * Shape guard for the cached hit (Issue #3325 defence in depth). A
     * version bump already keeps an old-shaped entry from being read back
     * under this key, but this rejects a hit whose shape still does not
     * match — e.g. corruption — rather than handing the caller malformed
     * data.
     */
    isValidHit: (value: T) => boolean = () => true,
  ): Promise<T> => {
    if (cache) {
      const hit = await cache.read<T>(repo, key);
      if (hit !== null && isValidHit(hit)) return hit;
    }
    const value = await read();
    if (cache) await cache.write(repo, key, value);
    return value;
  };
  return {
    getIssueState(repo: string, issueNumber: number) {
      return cached(
        repo,
        `${ISSUE_STATE_CACHE_PREFIX}${issueNumber}`,
        () => fetchIssueState(ghCommandFn, repo, issueNumber),
      );
    },
    getSubIssues(repo: string, issueNumber: number) {
      return cached(
        repo,
        `${ISSUE_SUB_ISSUES_CACHE_PREFIX}${issueNumber}`,
        () => fetchSubIssues(ghCommandFn, repo, issueNumber),
        isSubIssueRefArray,
      );
    },
    getIssueBody(repo: string, issueNumber: number) {
      return cached(
        repo,
        `${ISSUE_BODY_CACHE_PREFIX}${issueNumber}`,
        () => fetchIssueBody(ghCommandFn, repo, issueNumber),
      );
    },
    // Issue #6334: expires with the cache TTL, so a newly required check is
    // seen by a later scan. A failed read is never cached.
    getRequiredCheckNames(repo: string) {
      return cached(
        repo,
        REQUIRED_CHECK_NAMES_CACHE_KEY,
        () => readRequiredCheckNames(repo, ghCommandFn),
        (hit) =>
          Array.isArray(hit) && hit.every((name) => typeof name === "string"),
      );
    },
  };
}

// Issue #1818: the per-issue cache key prefixes are defined beside the cache
// itself so the close chokepoint can invalidate the same keys this fetcher
// writes; re-exported here because callers have always imported them from this
// module.
export {
  ISSUE_BODY_CACHE_PREFIX,
  ISSUE_STATE_CACHE_PREFIX,
  ISSUE_SUB_ISSUES_CACHE_PREFIX,
};

/** Cache key for a repository's required check names (Issue #6334). */
const REQUIRED_CHECK_NAMES_CACHE_KEY = "required_check_names_v1";

/** The uncached reads behind {@link createIssueFetcher}. */
function uncachedIssueFetcher(
  ghCommandFn: (args: string[]) => Promise<string>,
): IssueFetcher {
  return {
    async getIssueState(repo: string, issueNumber: number) {
      const output = await ghCommandFn([
        "issue",
        "view",
        String(issueNumber),
        "--repo",
        repo,
        "--json",
        // Issue #2173: `milestone` rides this existing per-dependency call, so
        // the cross-milestone hold costs no extra `gh` call per candidate.
        "number,state,title,milestone",
      ]);
      const parsed = JSON.parse(output) as {
        number: number;
        state: string;
        title: string;
        milestone?: { title?: string } | null;
      };
      return {
        number: parsed.number,
        // Issue #3218: a dependency reference can be a PR number; a merged PR
        // reports `MERGED`, which must resolve to CLOSED (not OPEN).
        state: normaliseIssueState(parsed.state),
        title: parsed.title,
        milestone: parsed.milestone?.title ?? null,
      };
    },
    async getSubIssues(repo: string, issueNumber: number) {
      // Issue #2470: query the native GitHub sub-issues API rather than
      // parsing the issue body. Parsing the body re-derived the same
      // task-list references that `checkParentBlocked` already extracts,
      // which bypassed the `hasBackReference` guard (FLEET#1472) and
      // mis-blocked work-on issues whose body contained a plain
      // `- [ ] #N` acceptance-criteria checkbox. The native endpoint
      // returns only genuine sub-issues (and `[]` when there are none),
      // so the body path keeps running with its back-reference check.
      //
      // Issue #3319: the unpaginated single-page read silently dropped a
      // parent's children past the first 30, and discarded each child's own
      // repo — so a cross-repo sub-issue was resolved as if it were this
      // repo's own issue of the same number. `fetchNativeSubIssueRefs`
      // paginates at `per_page=100` and keeps each child's own repo.
      //
      // Issue #3321: a lookup failure (the `gh` call rejecting, empty or
      // unparseable output) must *reject*, never answer `[]`. `[]` means
      // "this issue genuinely has no sub-issues", and `checkParentBlocked`
      // — and in turn `isDependencyBlocked` — would read that as "not
      // blocked", letting a parent be claimed while its children were
      // merely unreadable rather than actually closed. `fetchNativeSubIssueRefs`
      // already throws on each of those failure modes, so this call must
      // not catch and mask it.
      return await fetchNativeSubIssueRefs(repo, issueNumber, ghCommandFn);
    },
    async getIssueBody(repo: string, issueNumber: number) {
      const output = await ghCommandFn([
        "issue",
        "view",
        String(issueNumber),
        "--repo",
        repo,
        "--json",
        "body",
      ]);
      const parsed = JSON.parse(output) as { body?: string };
      return parsed.body ?? "";
    },
    getRequiredCheckNames(repo: string) {
      return readRequiredCheckNames(repo, ghCommandFn);
    },
  };
}

function fetchIssueState(
  ghCommandFn: (args: string[]) => Promise<string>,
  repo: string,
  issueNumber: number,
): Promise<IssueState> {
  return uncachedIssueFetcher(ghCommandFn).getIssueState(repo, issueNumber);
}

function fetchSubIssues(
  ghCommandFn: (args: string[]) => Promise<string>,
  repo: string,
  issueNumber: number,
): Promise<SubIssueRef[]> {
  return uncachedIssueFetcher(ghCommandFn).getSubIssues(repo, issueNumber);
}

/**
 * Whether a cached hit is really a `SubIssueRef[]` (Issue #3325). Guards
 * against a malformed entry under the current versioned key reaching
 * `checkParentBlocked`'s `childKey`, which otherwise throws on a missing
 * `repo` string and fails the parent/child gate open.
 */
function isSubIssueRefArray(value: unknown): value is SubIssueRef[] {
  return Array.isArray(value) &&
    value.every((entry) =>
      typeof entry === "object" && entry !== null &&
      typeof (entry as { repo?: unknown }).repo === "string" &&
      typeof (entry as { number?: unknown }).number === "number"
    );
}

function fetchIssueBody(
  ghCommandFn: (args: string[]) => Promise<string>,
  repo: string,
  issueNumber: number,
): Promise<string> {
  return uncachedIssueFetcher(ghCommandFn).getIssueBody(repo, issueNumber);
}

/**
 * Build an `OpenIssueStateMap` from the cached open-issues list
 * (Issue #1808). Pass-through: callers that already hold the
 * `repoAllIssues` array can reuse it without reissuing
 * `fetchAllIssues`.
 */
export function buildOpenIssueStateMap(
  repoAllIssues: FilterableIssue[],
): OpenIssueStateMap {
  const map: OpenIssueStateMap = new Map();
  for (const issue of repoAllIssues) {
    map.set(issue.number, "OPEN");
  }
  return map;
}

/**
 * The candidate's milestone context for the cross-milestone dependency hold
 * (Issue #2173).
 */
export interface MilestoneScope {
  /** The candidate issue's milestone title (`""` when it has none). */
  candidateMilestone: string;
  /**
   * Whether `title` is still an open milestone in the candidate's repo.
   * Resolved lazily — only a closed dependency carrying a *different*
   * milestone consults it — and may reject, which fails safe (blocked).
   */
  isMilestoneOpen: OpenMilestoneLookup;
  /**
   * Whether the dependency's own code has already landed on the default
   * branch, releasing the hold early (Issue #2834). Falls back to
   * `isMilestoneOpen.isDependencyLanded` when omitted.
   */
  isDependencyLanded?: (issueNumber: number) => Promise<boolean>;
  /** Successful production deployment of the prerequisite revision. */
  isDependencyDeployed?: DependencyLandedLookup;
}

/**
 * The open-milestone predicate carried by {@link MilestoneScope}. A plain
 * function without the optional `isDependencyLanded` tag remains assignable,
 * so every pre-#2834 call site and test compiles unchanged.
 */
export type OpenMilestoneLookup =
  & ((title: string) => Promise<boolean> | boolean)
  & {
    isDependencyLanded?: DependencyLandedLookup;
    isDependencyDeployed?: DependencyLandedLookup;
  };

/**
 * Build the lazy open-milestone lookup behind {@link MilestoneScope}
 * (Issue #2173).
 *
 * Backed by the cached open-milestone listing
 * {@link fetchOpenMilestoneClosedCounts}, whose keys are the titles of the
 * repo's open milestones (its first 100, the page size that listing requests),
 * so a repo's listing costs at most one `gh` call per iteration, shared by
 * every candidate. The listing is fetched on the first
 * query and never when no dependency needs it; a failed listing rejects
 * rather than reading as "no open milestones" (fail loud, and fail safe at
 * the gate).
 *
 * Also attaches {@link DependencyLandedLookup} (Issue #2834) so
 * `isDependencyBlocked` can release a held dependant the moment its own code
 * reaches the default branch, without waiting for the whole milestone.
 *
 * @param repo - Repository in "owner/repo" format
 * @param cache - Optional iteration cache
 * @param ghFn - Optional gh command function for testing
 * @returns A predicate answering "is this milestone still open?"
 */
export function createOpenMilestoneLookup(
  repo: string,
  cache?: IssueCache,
  ghFn?: (args: string[]) => Promise<string>,
): OpenMilestoneLookup {
  let listing: Promise<Map<string, number>> | undefined;
  const lookup: OpenMilestoneLookup = async (title: string) => {
    // The promise is cached, so concurrent callers share one in-flight call.
    // A rejection is not cached: the next candidate retries rather than
    // inheriting a transient failure for the whole iteration.
    if (!listing) {
      listing = fetchOpenMilestoneClosedCounts(repo, cache, ghFn);
      listing.catch(() => {
        listing = undefined;
      });
    }
    return (await listing).has(title);
  };
  lookup.isDependencyLanded = createDependencyLandedLookup(
    repo,
    undefined,
    ghFn ?? runGhCommand,
  );
  lookup.isDependencyDeployed = createDependencyLandedLookup(
    repo,
    undefined,
    ghFn ?? runGhCommand,
    { requireDeployment: true },
  );
  return lookup;
}

/**
 * One reason an issue is held, as collected by {@link isDependencyBlocked}.
 *
 * Canonically declared in `issue_dependencies.ts` and re-exported here so the
 * diagnose commands can keep importing it alongside
 * {@link describeDependencyBlockers}.
 */
export type { DependencyBlocker };

/**
 * Render collected {@link DependencyBlocker}s as one human-readable reason
 * (Issue #2533), shared by `diagnose_issue` and `diagnose_repo` so both
 * commands name a cross-milestone hold the same way.
 *
 * Renders three kinds: `child` (an open sub-issue), `depends-on` (an open or
 * milestone-held forward dependency, or a deployment prerequisite — Issue
 * #5725, rendered as "requires deployment of" / "not yet deployed"), and
 * `unreadable-children` (Issue #3321) — the parent/child gate could not read
 * this issue's sub-issues at all, so it is treated as blocked rather than
 * claimable.
 *
 * @param repo - The candidate's repo, so only cross-repo blockers are qualified
 * @param blockers - Blockers collected by {@link isDependencyBlocked}
 * @returns The reason, or `""` when there are no blockers
 */
export function describeDependencyBlockers(
  repo: string,
  blockers: readonly DependencyBlocker[],
): string {
  if (blockers.length === 0) return "";
  const lowerRepo = repo.trim().toLowerCase();
  const ref = (b: DependencyBlocker) =>
    b.repo.trim().toLowerCase() === lowerRepo
      ? `#${b.number}`
      : `${b.repo}#${b.number}`;
  const parts: string[] = [];
  const children = blockers.filter((b) => b.kind === "child");
  if (children.length > 0) {
    parts.push(
      `blocked by open sub-issue(s): ${children.map(ref).join(", ")}`,
    );
  }
  for (const dep of blockers.filter((b) => b.kind === "depends-on")) {
    if (dep.deploymentPending) {
      parts.push(
        dep.heldByMilestone
          ? `held: ${
            ref(dep)
          } is closed but not yet deployed to the default branch (milestone '${dep.heldByMilestone}' is still open)`
          : `requires deployment of ${ref(dep)}, which is not resolved`,
      );
      continue;
    }
    parts.push(
      dep.heldByMilestone
        ? `held: dependency ${
          ref(dep)
        } is closed but in open milestone '${dep.heldByMilestone}'`
        : `depends on ${ref(dep)} which is not resolved`,
    );
  }
  for (
    const unreadable of blockers.filter((b) => b.kind === "unreadable-children")
  ) {
    parts.push(
      `sub-issues of ${ref(unreadable)} could not be read (treated as blocked)`,
    );
  }
  return parts.join("; ");
}

/**
 * The blocker a same-repo deployment prerequisite raises, or `undefined` when
 * it is satisfied (Issue #5725). Called once per number named by
 * `Requires deployment of #N` / `Depends on deployment of #N`.
 *
 * Unlike the cross-milestone hold, a closed prerequisite in the candidate's own
 * milestone is not satisfied on close: its code may sit only on the milestone
 * branch. It is satisfied only by successful production deployment evidence
 * for the delivered revision, including closed or absent milestones.
 */
export async function deploymentPrerequisiteBlocker(
  repo: string,
  dep: number,
  fetcher: IssueFetcher,
  openStateMap: OpenIssueStateMap | undefined,
  milestoneScope: MilestoneScope | undefined,
): Promise<DependencyBlocker | undefined> {
  const pending = (heldByMilestone?: string): DependencyBlocker => ({
    repo,
    number: dep,
    kind: "depends-on",
    ...(heldByMilestone === undefined ? {} : { heldByMilestone }),
    deploymentPending: true,
  });
  if (openStateMap?.has(dep)) return pending();
  let state: IssueState;
  try {
    state = await fetcher.getIssueState(repo, dep);
  } catch {
    // An unreadable prerequisite fails safe — blocked.
    return pending();
  }
  if (state.state === "OPEN") return pending();
  const milestone = state.milestone;
  const deployed = milestoneScope?.isDependencyDeployed ??
    milestoneScope?.isMilestoneOpen.isDependencyDeployed;
  try {
    if (deployed && await deployed(dep)) return undefined;
  } catch {
    // Missing or unreadable deployment evidence fails safe — blocked.
  }
  // Only describe an open milestone as holding deployment when confirmed.
  if (milestone && milestoneScope) {
    try {
      if (await milestoneScope.isMilestoneOpen(milestone)) {
        return pending(milestone);
      }
    } catch {
      return pending(milestone);
    }
  }
  return pending();
}

/**
 * The open milestone still holding a **closed** same-repo dependency, or
 * `undefined` when the dependency is satisfied (Issues #2173, #2834).
 *
 * The one owner of the cross-milestone rule: `isDependencyBlocked` applies it
 * at claim time and `collectMilestoneReleasedIssues` reads the same verdict
 * for the idle census and audit (Issue #5763). A failed lookup fails safe —
 * the dependency's milestone is reported as holding.
 */
export async function openMilestoneHolding(
  dep: number,
  depMilestone: string | null | undefined,
  scope: MilestoneScope,
): Promise<string | undefined> {
  if (!depMilestone || depMilestone === scope.candidateMilestone) {
    return undefined;
  }
  try {
    if (!(await scope.isMilestoneOpen(depMilestone))) return undefined;
    // Issue #2834: code already on the default branch (directly, or through a
    // merged partial rollup) releases the hold before the milestone closes.
    const landed = scope.isDependencyLanded ??
      scope.isMilestoneOpen.isDependencyLanded;
    return landed && await landed(dep) ? undefined : depMilestone;
  } catch {
    return depMilestone;
  }
}

/**
 * Check if an issue is blocked by dependencies or sub-issues.
 *
 * Issue #1808: when `openStateMap` is supplied, child-issue and
 * forward-dependency state lookups resolve from the local map first;
 * misses fall back to the per-issue fetcher path.
 *
 * Issue #2173: when `milestoneScope` is supplied, a **closed** same-repo
 * dependency that sits in a *different*, still-open milestone keeps blocking.
 * Its code reaches the default branch — and so the dependant's milestone
 * branch — only once that milestone's final PR merges, so releasing the
 * dependant on close alone would build it against work that is not there yet.
 * A dependency with no milestone, or one in the candidate's own milestone, is
 * satisfied on close exactly as before. Omitting `milestoneScope` keeps the
 * pre-#2173 behaviour; a failed open-milestone lookup fails safe (blocked).
 *
 * The hold is same-repo only: milestone titles are per-repository, so another
 * repo's milestone title has no meaning in this repo's open-milestone listing.
 *
 * Issue #2834: before honouring that cross-milestone hold, the dependency's
 * own code is checked for having already landed on the default branch (via
 * `milestoneScope.isDependencyLanded` or the lookup carried on
 * `isMilestoneOpen`); if it has, the hold is released early rather than
 * waiting for the whole milestone to close.
 *
 * When `blockers` is provided, collects all blockers instead of returning
 * early on the first one. Used to classify whether blockers are claimable
 * or stalled (Issue #2473).
 *
 * Issue #3321: an unreadable sub-issues lookup (`checkParentBlocked`
 * returning `{ ok: false }`) counts as blocked, mirroring the fail-safe
 * already applied to a forward dependency that cannot be read.
 *
 * Issue #5725: a verification-only issue can need another issue's code
 * *deployed on the default branch* (`Requires deployment of #N` or
 * `Depends on deployment of #N`, same repo only). Such a prerequisite is held
 * even when it is closed and sits in the candidate's own milestone — its code
 * may exist only on the milestone branch, and a claimed verification would
 * then find nothing to verify and repeat forever. It is satisfied only by
 * successful production deployment of the delivered revision. Closure,
 * merge ancestry alone, or missing/unreadable deployment evidence never
 * releases this hold. The blocker is marked `deploymentPending` and, when
 * a milestone holds it, `heldByMilestone`. The body read is reused.
 */
export async function isDependencyBlocked(
  repo: string,
  issueNumber: number,
  fetcher: IssueFetcher,
  openStateMap?: OpenIssueStateMap,
  milestoneScope?: MilestoneScope,
  blockers?: DependencyBlocker[],
): Promise<boolean> {
  try {
    // Check parent/child blocking
    const parentResult = await checkParentBlocked(
      fetcher,
      repo,
      issueNumber,
      openStateMap,
    );
    if (!parentResult.ok) {
      // Issue #3321: an unreadable sub-issues lookup must fail closed — the
      // parent/child gate cannot tell whether this issue has open children,
      // so it is treated as blocked rather than claimable.
      if (blockers) {
        blockers.push({
          repo,
          number: issueNumber,
          kind: "unreadable-children",
        });
      } else {
        return true;
      }
    } else if (parentResult.value.isBlocked) {
      if (parentResult.value.openChildren) {
        for (const child of parentResult.value.openChildren) {
          if (blockers) {
            blockers.push({
              repo: child.repo,
              number: child.number,
              kind: "child",
            });
          }
          if (!blockers) return true;
        }
      }
    }

    // Check forward dependencies. Issue #222: a cross-repo reference
    // (`Depends on owner/repo#N`) is resolved against *its own* repo — the
    // form the blocked-run deferral writes — while a bare `#N` stays this
    // repo's issue and keeps using the cached open-state map.
    const body = await fetcher.getIssueBody(repo, issueNumber);
    const deps = extractDependencyReferencesDetailed(body);
    for (const dep of deps) {
      const depRepo = dep.repo ?? repo;
      const isSameRepo = depRepo.trim().toLowerCase() === repo.trim()
        .toLowerCase();
      // Map hit → still open; immediate block.
      if (isSameRepo && openStateMap?.has(dep.number)) {
        if (blockers) {
          blockers.push({
            repo: depRepo,
            number: dep.number,
            kind: "depends-on",
          });
        } else {
          return true;
        }
        continue;
      }
      let depState: IssueState;
      try {
        depState = await fetcher.getIssueState(depRepo, dep.number);
      } catch {
        // If we can't check, assume blocked (fail safe)
        if (blockers) {
          blockers.push({
            repo: depRepo,
            number: dep.number,
            kind: "depends-on",
          });
        } else {
          return true;
        }
        continue;
      }
      if (depState.state === "OPEN") {
        if (blockers) {
          blockers.push({
            repo: depRepo,
            number: dep.number,
            kind: "depends-on",
          });
        } else {
          return true;
        }
        continue;
      }

      // Issue #2173: closed, but another open milestone of *this* repo may
      // still hold its code off the default branch.
      if (!milestoneScope || !isSameRepo) continue;
      const heldByMilestone = await openMilestoneHolding(
        dep.number,
        depState.milestone,
        milestoneScope,
      );
      if (heldByMilestone === undefined) continue;
      if (blockers) {
        // Issue #2534: record the milestone so a gate comment can name it.
        blockers.push({
          repo: depRepo,
          number: dep.number,
          kind: "depends-on",
          heldByMilestone,
        });
      } else {
        return true;
      }
    }

    // Issue #5725: deployment prerequisites, read from the same body.
    for (const dep of extractDeploymentPrerequisites(body)) {
      const blocker = await deploymentPrerequisiteBlocker(
        repo,
        dep,
        fetcher,
        openStateMap,
        milestoneScope,
      );
      if (!blocker) continue;
      if (blockers) {
        blockers.push(blocker);
      } else {
        return true;
      }
    }

    return blockers ? blockers.length > 0 : false;
  } catch {
    // Issue #2494: a partial collection still blocks. Supplying the out-param
    // suppresses the early `return true` above, so an unreadable issue body
    // (a rate limit, a network blip) now lands here with blockers already
    // found — answering `false` would release a dependant this scan knows is
    // blocked. Fail safe on what was collected.
    return blockers ? blockers.length > 0 : false;
  }
}
