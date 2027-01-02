/**
 * Issue dependency resolution for parent/child relationships (Issue #484).
 *
 * This module provides TypeScript logic for detecting and resolving issue
 * dependencies, particularly ensuring parent issues are not worked on
 * before their child (sub) issues are completed.
 *
 * Key concepts:
 * - A "parent" issue is one that has sub-issues (children) listed via
 *   GitHub's task list syntax or sub-issues API.
 * - A parent issue should be blocked until all its children are closed.
 * - Forward dependencies ("Depends on #N") are handled by the existing
 *   dependency_checker.sh — this module focuses on reverse/parent-child
 *   relationships.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import type { Result } from "../types.ts";
import type { SubIssueRef } from "./native_sub_issues.ts";
import { maskMarkdownCode, stripMarkdownCode } from "./markdown_code_spans.ts";

/**
 * Represents the state of a GitHub issue for dependency checking.
 */
export interface IssueState {
  number: number;
  state: "OPEN" | "CLOSED";
  title?: string;
  /**
   * The issue's milestone title, or `null` when it has none (Issue #2173).
   *
   * Carried so the selection-time dependency gate can hold a dependant whose
   * closed dependency still sits in another *open* milestone — that
   * dependency's code only reaches the default branch once its milestone's
   * final PR merges. `undefined` means the fetcher did not report a milestone
   * (an older cached entry, or a test fetcher), which reads the same as "no
   * milestone": it never triggers the cross-milestone hold.
   */
  milestone?: string | null;
}

/**
 * A dependency that blocks a candidate (Issue #2473).
 *
 * Extracted from a candidate's dependency graph so the collector can
 * classify whether the blocker is stalled (unclaimable) or merely busy.
 */
export interface DependencyBlocker {
  /** Repository containing the blocking dependency. */
  repo: string;
  /** Issue number of the blocking dependency. */
  number: number;
  /**
   * Type of dependency relationship.
   *
   * - `child` — an open sub-issue of the candidate.
   * - `depends-on` — an open (or milestone-held) forward dependency.
   * - `unreadable-children` (Issue #3321) — the candidate's own sub-issues
   *   could not be read at all; `number` is the candidate issue itself, not
   *   a child, since no child list could be produced to name one. Fails
   *   closed: treated as blocked rather than claimable.
   */
  kind: "child" | "depends-on" | "unreadable-children";
  /**
   * The dependency's milestone title when the hold is the cross-milestone
   * one (Issue #2173): the dependency is *closed*, but sits in another
   * still-open milestone, so its code has not reached the default branch
   * yet. Recorded so a gate comment can name the milestone the dependant
   * is actually waiting on (Issue #2534).
   *
   * Absent for every other blocker — an open dependency, an open child, or
   * a dependency satisfied on close — so `undefined` reads as "not a
   * cross-milestone hold", never as "milestone unknown".
   */
  heldByMilestone?: string;
  /** Issue #5725: a deployment prerequisite, satisfied only once its code is on the default branch. */
  deploymentPending?: true;
}

/**
 * Normalise a raw GitHub `state` string into the binary OPEN/CLOSED used
 * for dependency and blocking checks.
 *
 * Only a literal `OPEN` (case-insensitive) counts as open. Every other value —
 * `CLOSED`, and crucially a pull request's `MERGED` — resolves to CLOSED.
 * A dependency reference can point at a PR number because issues and pull
 * requests share a single numbering space, and a merged PR is *satisfied*, not
 * outstanding. The previous `state === "CLOSED" ? "CLOSED" : "OPEN"` shape
 * mapped `MERGED` to OPEN, so a reference to a merged PR blocked the dependent
 * issue forever (Issue #3218, the #3204 wedge).
 *
 * @param raw - The raw `state` value from `gh issue view --json state`.
 * @returns `"OPEN"` only when the issue/PR is genuinely open, else `"CLOSED"`.
 */
export function normaliseIssueState(raw: string): "OPEN" | "CLOSED" {
  return raw.trim().toUpperCase() === "OPEN" ? "OPEN" : "CLOSED";
}

/**
 * Remove Markdown code spans (fenced blocks and inline code) from an issue
 * body before it is scanned for issue references.
 *
 * The dependency and sub-issue extractors look for phrases such as
 * `depends on #N`, `blocked by #N`, or `- [ ] #N`. When such a phrase appears
 * inside a *code example* — for instance the suggested-fix snippet a
 * scan-finding issue embeds — it is documentation, not a real relationship,
 * and must be ignored. VibeCoder#3204's fix example contained
 * `reasons: ["depends on #5"]`, which was otherwise parsed as a dependency on
 * #5 and blocked the issue forever (Issue #3218).
 *
 * Delegates to the shared, paragraph-aware splitter in
 * `markdown_code_spans.ts` (Issue #3313): an inline span may wrap across a
 * line break within one paragraph, and a fence closes only on a later line
 * starting with the same character, a run at least as long as the opener's,
 * and no info string. An opener with no matching closer still drops
 * everything after it to the end of the body (fail safe: never leak
 * references out of a broken block). Surrounding prose is preserved
 * verbatim.
 *
 * @param body - The raw issue body text.
 * @returns The body with all code spans removed.
 */
export function stripCodeSpans(body: string): string {
  if (!body) return body;
  return stripMarkdownCode(body);
}

/**
 * Blank fenced blocks and inline code spans with spaces of the same length.
 *
 * Unlike {@link stripCodeSpans}, every character stays in place, so a match
 * index in the masked text is the same index in the original. Callers that
 * need attribute text from a real marker use that index and then read the
 * original: stripping would also delete backticks inside the marker's own
 * attributes (Issue #3088).
 *
 * Delegates to the shared, paragraph-aware splitter in
 * `markdown_code_spans.ts` (Issue #3313) — see {@link stripCodeSpans} for the
 * fence and inline-span rules it applies.
 */
export function maskCodeSpans(body: string): string {
  if (!body) return body;
  return maskMarkdownCode(body);
}

/**
 * Find `re` in `output`, ignoring a match that sits inside a fence or an
 * inline code span, and return the match against the original text.
 *
 * The probe runs on {@link maskCodeSpans} so a quoted template does not
 * count. The attributes are then read from the original at the same index,
 * which keeps backtick-quoted words inside a real marker's `reason`.
 */
export function execMarkerOutsideCode(
  output: string,
  re: RegExp,
): RegExpExecArray | undefined {
  const probe = re.exec(maskCodeSpans(output));
  re.lastIndex = 0;
  if (!probe) return undefined;
  const at = re.exec(output.slice(probe.index));
  re.lastIndex = 0;
  if (!at || at.index !== 0) return undefined;
  return at;
}

/**
 * Result of checking whether a parent issue is blocked by open children.
 */
export interface ParentBlockedResult {
  isBlocked: boolean;
  /** Open children, each with its own repo (Issue #3319: may be cross-repo). */
  openChildren: SubIssueRef[];
  /** Closed children, each with its own repo. */
  closedChildren: SubIssueRef[];
  totalChildren: number;
}

/**
 * Dependency graph node for topological ordering.
 */
export interface DependencyNode {
  issueNumber: number;
  dependsOn: number[];
  childOf?: number;
  state: "OPEN" | "CLOSED";
}

/**
 * Result of resolving the work order for a set of issues.
 */
export interface WorkOrderResult {
  /** Issues ready to be worked on (no unmet dependencies) */
  ready: number[];
  /** Issues blocked by dependencies or open children */
  blocked: Array<{ issue: number; blockedBy: number[] }>;
  /** Issues that have circular dependencies (should not happen but handled) */
  circular: number[];
}

/**
 * Interface for fetching issue data — injectable for testing.
 */
export interface IssueFetcher {
  /** Get the state of an issue */
  getIssueState(repo: string, issueNumber: number): Promise<IssueState>;
  /**
   * Get an issue's sub-issues, each with its own repo (Issue #3319). A
   * native sub-issue can live in a different repository from its parent, so
   * the repo is carried per child rather than assumed to be the parent's.
   *
   * Issue #3321: rejects on a lookup failure — a failed call, or empty,
   * unparseable or non-array output — and must never answer `[]` for one.
   * `[]` is reserved for a genuine "this issue has no sub-issues" answer;
   * conflating the two let a parent be claimed while its children were
   * merely unreadable.
   */
  getSubIssues(repo: string, issueNumber: number): Promise<SubIssueRef[]>;
  /** Get the issue body text */
  getIssueBody(repo: string, issueNumber: number): Promise<string>;
  /**
   * The check names required on the default branch (Issue #6334). Read-only;
   * rejects on a failed or malformed read. Absent means a hold that waits on a
   * required check stays.
   */
  getRequiredCheckNames?(repo: string): Promise<string[]>;
}

/**
 * Extract sub-issue references from an issue body.
 *
 * Detects GitHub task list items that reference issues:
 * - `- [ ] #123` (unchecked task)
 * - `- [x] #123` (checked task)
 * - `- [ ] https://github.com/owner/repo/issues/123`
 *
 * @param body - The issue body text
 * @param repo - Optional repo in "owner/repo" format for URL matching
 * @returns Array of referenced issue numbers
 */
export function extractSubIssueReferences(
  body: string,
  repo?: string,
): number[] {
  if (!body) return [];

  // Issue #3218: ignore task-list / reference syntax quoted inside code
  // examples — an embedded snippet is documentation, not a sub-issue link.
  const scan = stripCodeSpans(body);

  const issueNumbers: Set<number> = new Set();

  // Match task list items with issue references: - [ ] #123 or - [x] #123
  const taskListPattern = /^-\s*\[[ xX]\]\s*#(\d+)/gm;
  let match: RegExpExecArray | null;
  while ((match = taskListPattern.exec(scan)) !== null) {
    const num = parseInt(match[1]!, 10);
    if (!isNaN(num)) {
      issueNumbers.add(num);
    }
  }

  // Match task list items with full GitHub URLs
  if (repo) {
    const escapedRepo = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // The only interpolated value is the repo slug, escaped on the line above,
    // so it cannot inject regex syntax; every quantifier around it is anchored
    // on a literal and none is ambiguous (Issue #1274).
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
    const urlPattern = new RegExp(
      `^-\\s*\\[[ xX]\\]\\s*https://github\\.com/${escapedRepo}/issues/(\\d+)`,
      "gm",
    );
    while ((match = urlPattern.exec(scan)) !== null) {
      const num = parseInt(match[1]!, 10);
      if (!isNaN(num)) {
        issueNumbers.add(num);
      }
    }
  }

  // Also match "Sub-issues" section with plain #N references (common in parent issues)
  // Look for patterns like "Parent of #N" or "Sub-issue: #N"
  const parentOfPattern = /parent\s+of\s+#(\d+)/gi;
  while ((match = parentOfPattern.exec(scan)) !== null) {
    const num = parseInt(match[1]!, 10);
    if (!isNaN(num)) {
      issueNumbers.add(num);
    }
  }

  return [...issueNumbers].sort((a, b) => a - b);
}

/**
 * Check if an issue body contains a back-reference to a parent issue.
 *
 * Detects the parent-link vocabulary the fleet actually writes — `Part of #N`,
 * `Child of #N`, `Parent: #N` and `Parent #N` — confirming the issue is a
 * genuine sub-issue of the parent. Without this confirmation, a task list item
 * like `- [ ] #747 body updated` would be wrongly treated as a blocking
 * sub-issue (see FLEET#1472).
 *
 * Issue #809: the pattern previously accepted only `part of` / `child of`.
 * Every child of #796 wrote `Parent: #796`, so the parent gate found no
 * children at all and the epic was claimed with four children still open. The
 * vocabulary now matches the one `listSubIssuesViaIssueList` already applies in
 * `planning_processor.ts`.
 *
 * The match stays anchored: `parent` must be followed directly by the
 * reference, so a passing mention such as "the parent of #100 is unclear" is
 * not a back-reference, and a word boundary on the number keeps `#100` from
 * matching `#1001`. Code spans are stripped first (Issue #3218) so a
 * `Parent: #N` quoted in a documentation snippet creates no child edge.
 *
 * Every whitespace run in the pattern is bounded (Issue #1274). `parent\s*:?\s*#`
 * put two unbounded whitespace quantifiers either side of an optional colon, so
 * the split between them was fully ambiguous: `Parent` + 65 000 spaces cost
 * 4.1 s in a single `matchAll`, and this body is a *referenced child issue's*,
 * fetched once per `- [ ] #N` line of the parent — a padded body per reference
 * multiplies that on the claim path. `stripCodeSpans` is no defence: it
 * preserves whitespace runs verbatim. Bounding each run at eight characters
 * caps the split at a constant while still matching every real spelling
 * (`Parent: #1`, `Parent:\n#1`, `Part  of #1`); no worker writes eight or more
 * spaces inside one of these links.
 *
 * @param body - The child issue body text
 * @param parentNumber - The parent issue number to look for
 * @returns true if the body references the parent
 */
export function hasBackReference(body: string, parentNumber: number): boolean {
  if (!body) return false;
  const scan = stripCodeSpans(body);
  // A static pattern capturing the number, compared numerically — no dynamic
  // RegExp built from a caller-supplied value (ReDoS/injection risk).
  const parentLinkPattern =
    /\b(?:part\s{1,8}of|child\s{1,8}of|parent\s{0,8}:?)\s{0,8}#(\d+)\b/gi;
  for (const match of scan.matchAll(parentLinkPattern)) {
    if (parseInt(match[1]!, 10) === parentNumber) return true;
  }
  return false;
}

/** One forward dependency reference, with the repo it names (Issue #222). */
export interface DependencyReference {
  /** `owner/repo` when the reference names one; absent for a bare `#N`. */
  repo?: string;
  /** The dependency's issue number. */
  number: number;
}

/**
 * Extract forward dependency references, keeping the repo each one names.
 *
 * Detects patterns like:
 * - "Depends on #123" → `{ number: 123 }` (same repo)
 * - "Blocked by #123" → `{ number: 123 }`
 * - "Depends on owner/repo#123" → `{ repo: "owner/repo", number: 123 }`
 *
 * Issue #222: the cross-repo form previously matched nothing at all, so an
 * issue deferred on another repository's issue was never gated. It is now
 * carried through with its repo, because resolving `owner/repo#123` as if it
 * were this repo's #123 would gate on an unrelated issue.
 *
 * @param body - The issue body text.
 * @returns References in body order, de-duplicated.
 */
export function extractDependencyReferencesDetailed(
  body: string,
): DependencyReference[] {
  if (!body) return [];

  // Issue #3218: ignore dependency phrases quoted inside code examples — a
  // scan-finding's suggested-fix snippet is documentation, not a dependency.
  const scan = stripCodeSpans(body);

  const refs: DependencyReference[] = [];
  const seen = new Set<string>();
  const depPattern =
    /(?:depends\s+on|blocked\s+by)\s+([A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+)?#(\d+)/gi;
  let match: RegExpExecArray | null;
  while ((match = depPattern.exec(scan)) !== null) {
    const num = parseInt(match[2]!, 10);
    if (isNaN(num)) continue;
    const repo = match[1];
    const key = `${(repo ?? "").toLowerCase()}#${num}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ ...(repo ? { repo } : {}), number: num });
  }
  return refs;
}

/**
 * Extract same-repo forward dependency references from an issue body.
 *
 * Detects patterns like:
 * - "Depends on #123"
 * - "Blocked by #123"
 *
 * A cross-repo reference (`Depends on owner/repo#123`) names an issue in
 * another repository and is deliberately **not** returned here — callers that
 * resolve dependencies across repos use
 * {@link extractDependencyReferencesDetailed}.
 *
 * @param body - The issue body text
 * @returns Array of dependency issue numbers (same-repo only)
 */
export function extractDependencyReferences(body: string): number[] {
  const numbers = extractDependencyReferencesDetailed(body)
    .filter((ref) => ref.repo === undefined)
    .map((ref) => ref.number);
  return [...new Set(numbers)].sort((a, b) => a - b);
}

/**
 * Optional pre-built lookup of currently-open issue numbers for a
 * single repository (Issue #1808).
 *
 * When a caller already holds the cached `fetchAllIssues` result for
 * the repo, it can derive this map once and pass it to
 * `checkParentBlocked` so per-child `getIssueState` calls collapse to
 * local map reads. Issue numbers absent from the map are looked up
 * via the regular per-issue fallback.
 */
export type OpenIssueStateMap = Map<number, "OPEN">;

/**
 * Build a case-insensitive, trimmed "is this the parent's own repo" test
 * (Issue #3319). Mirrors `isSameRepo` in `issue_finder_common.ts`'s
 * `isDependencyBlocked`.
 */
function childIsSameRepo(parentRepo: string): (repo: string) => boolean {
  const normalised = parentRepo.trim().toLowerCase();
  return (repo: string) => repo.trim().toLowerCase() === normalised;
}

/**
 * Check whether a parent issue is blocked by open child issues.
 *
 * A parent issue is blocked if it has sub-issues and any of them are still open.
 * This implements the core requirement of Issue #484: parent issues should not
 * be worked on before child issues are completed.
 *
 * @param fetcher - Injectable issue data fetcher
 * @param repo - Repository in "owner/repo" format
 * @param issueNumber - The issue number to check
 * @param openStateMap - Optional cached open-state map (Issue #1808).
 *   When supplied, child issues present in the map are resolved
 *   without a per-issue `getIssueState` call. Children absent from
 *   the map fall back to the fetcher (closed / not-yet-loaded path).
 * @returns Result containing blocked status and details. Issue #3321: a
 *   `getSubIssues` rejection (a lookup failure) propagates as `{ ok: false }`
 *   here, which `isDependencyBlocked` treats as blocked rather than
 *   claimable.
 */
export async function checkParentBlocked(
  fetcher: IssueFetcher,
  repo: string,
  issueNumber: number,
  openStateMap?: OpenIssueStateMap,
): Promise<Result<ParentBlockedResult>> {
  try {
    // Get sub-issues for this issue — each keeps its own repo (Issue #3319).
    const apiChildren = await fetcher.getSubIssues(repo, issueNumber);

    // Also check the issue body for task list references, but only include
    // those where the referenced issue links back (e.g. "Part of #parent").
    // Without this bi-directional check, plain checklist items like
    // "- [ ] #747 body updated" are wrongly treated as blocking sub-issues
    // (see FLEET#1472). Body-derived refs are always same-repo.
    const childMap = new Map<string, SubIssueRef>();
    const childKey = (ref: SubIssueRef) =>
      `${ref.repo.trim().toLowerCase()}#${ref.number}`;
    for (const child of apiChildren) childMap.set(childKey(child), child);

    try {
      const body = await fetcher.getIssueBody(repo, issueNumber);
      const bodyRefs = extractSubIssueReferences(body, repo);
      for (const ref of bodyRefs) {
        const candidate: SubIssueRef = { repo, number: ref };
        if (childMap.has(childKey(candidate))) continue; // Already confirmed via API
        try {
          const refBody = await fetcher.getIssueBody(repo, ref);
          if (hasBackReference(refBody, issueNumber)) {
            childMap.set(childKey(candidate), candidate);
          }
        } catch {
          // Can't verify back-reference — do NOT assume it's a child
        }
      }
    } catch {
      // If we can't get the body, continue with just sub-issues from API
    }

    const allChildren = [...childMap.values()];

    // No children at all — not blocked
    if (allChildren.length === 0) {
      return {
        ok: true,
        value: {
          isBlocked: false,
          openChildren: [],
          closedChildren: [],
          totalChildren: 0,
        },
      };
    }

    // Check the state of each child
    const openChildren: SubIssueRef[] = [];
    const closedChildren: SubIssueRef[] = [];
    const sameRepo = childIsSameRepo(repo);

    for (const child of allChildren) {
      // Issue #1808: prefer the cached open-state map, but only for a
      // same-repo child — the map is per-repository and a cross-repo
      // child's number has no meaning in it.
      if (sameRepo(child.repo) && openStateMap?.has(child.number)) {
        openChildren.push(child);
        continue;
      }
      try {
        const childState = await fetcher.getIssueState(
          child.repo,
          child.number,
        );
        if (childState.state === "OPEN") {
          openChildren.push(child);
        } else {
          closedChildren.push(child);
        }
      } catch {
        // If we can't check a child's state, assume it's open (fail closed
        // for parent blocking — we don't want to work on a parent if we
        // can't verify children are done)
        openChildren.push(child);
      }
    }

    const byRepoThenNumber = (a: SubIssueRef, b: SubIssueRef) => {
      const repoCmp = a.repo.toLowerCase().localeCompare(b.repo.toLowerCase());
      return repoCmp !== 0 ? repoCmp : a.number - b.number;
    };

    return {
      ok: true,
      value: {
        isBlocked: openChildren.length > 0,
        openChildren: openChildren.sort(byRepoThenNumber),
        closedChildren: closedChildren.sort(byRepoThenNumber),
        totalChildren: allChildren.length,
      },
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

/**
 * Build a dependency graph for a set of issues.
 *
 * Constructs a graph that includes both forward dependencies ("Depends on #N")
 * and parent/child relationships. This enables topological ordering to
 * determine which issues can be worked on first.
 *
 * @param fetcher - Injectable issue data fetcher
 * @param repo - Repository in "owner/repo" format
 * @param issueNumbers - The issue numbers to analyse
 * @returns Array of dependency nodes
 */
export async function buildDependencyGraph(
  fetcher: IssueFetcher,
  repo: string,
  issueNumbers: number[],
): Promise<DependencyNode[]> {
  const nodes: DependencyNode[] = [];
  const issueSet = new Set(issueNumbers);

  for (const issueNumber of issueNumbers) {
    const dependsOn: number[] = [];
    let childOf: number | undefined;

    try {
      // Check forward dependencies
      const body = await fetcher.getIssueBody(repo, issueNumber);
      const forwardDeps = extractDependencyReferences(body);

      // Only include dependencies within our issue set
      for (const dep of forwardDeps) {
        if (issueSet.has(dep)) {
          dependsOn.push(dep);
        }
      }

      // Check if this issue is a child of any other issue in the set
      for (const potentialParent of issueNumbers) {
        if (potentialParent === issueNumber) continue;

        try {
          const parentBody = await fetcher.getIssueBody(repo, potentialParent);
          const childRefs = extractSubIssueReferences(parentBody, repo);
          if (childRefs.includes(issueNumber)) {
            childOf = potentialParent;
            break;
          }
        } catch {
          // Skip if we can't read parent body
        }
      }

      // Get issue state
      const state = await fetcher.getIssueState(repo, issueNumber);

      nodes.push({
        issueNumber,
        dependsOn,
        childOf,
        state: state.state,
      });
    } catch {
      // If we can't fetch data for an issue, add it with unknown state
      nodes.push({
        issueNumber,
        dependsOn: [],
        state: "OPEN",
      });
    }
  }

  return nodes;
}

/**
 * Resolve the work order for a set of issues based on their dependencies.
 *
 * Uses topological sort to determine which issues are ready to work on,
 * which are blocked, and which have circular dependencies.
 *
 * Issues are "ready" if:
 * 1. All their forward dependencies are closed
 * 2. They are not a parent with open children
 * 3. They are OPEN (closed issues are excluded)
 *
 * @param nodes - Dependency graph nodes
 * @returns Work order result with ready, blocked, and circular issues
 */
export function resolveWorkOrder(nodes: DependencyNode[]): WorkOrderResult {
  const ready: number[] = [];
  const blocked: Array<{ issue: number; blockedBy: number[] }> = [];
  const circular: number[] = [];

  // Build lookup maps
  const nodeMap = new Map<number, DependencyNode>();
  const childrenMap = new Map<number, number[]>();

  for (const node of nodes) {
    nodeMap.set(node.issueNumber, node);
    if (node.childOf !== undefined) {
      const existing = childrenMap.get(node.childOf) ?? [];
      existing.push(node.issueNumber);
      childrenMap.set(node.childOf, existing);
    }
  }

  // Detect circular dependencies using DFS
  const visited = new Set<number>();
  const inStack = new Set<number>();

  function hasCycle(nodeNum: number): boolean {
    if (inStack.has(nodeNum)) return true;
    if (visited.has(nodeNum)) return false;

    visited.add(nodeNum);
    inStack.add(nodeNum);

    const node = nodeMap.get(nodeNum);
    if (node) {
      for (const dep of node.dependsOn) {
        if (hasCycle(dep)) return true;
      }
    }

    inStack.delete(nodeNum);
    return false;
  }

  for (const node of nodes) {
    visited.clear();
    inStack.clear();
    if (hasCycle(node.issueNumber)) {
      circular.push(node.issueNumber);
    }
  }

  // Classify each open issue
  for (const node of nodes) {
    // Skip closed issues
    if (node.state === "CLOSED") continue;

    // Skip circular dependencies
    if (circular.includes(node.issueNumber)) continue;

    const blockedBy: number[] = [];

    // Check forward dependencies — blocked if any dependency is still open
    for (const dep of node.dependsOn) {
      const depNode = nodeMap.get(dep);
      if (depNode && depNode.state === "OPEN") {
        blockedBy.push(dep);
      }
    }

    // Check if this is a parent with open children
    const children = childrenMap.get(node.issueNumber) ?? [];
    for (const child of children) {
      const childNode = nodeMap.get(child);
      if (childNode && childNode.state === "OPEN") {
        blockedBy.push(child);
      }
    }

    if (blockedBy.length > 0) {
      blocked.push({
        issue: node.issueNumber,
        blockedBy: blockedBy.sort((a, b) => a - b),
      });
    } else {
      ready.push(node.issueNumber);
    }
  }

  return {
    ready: ready.sort((a, b) => a - b),
    blocked,
    circular: circular.sort((a, b) => a - b),
  };
}

/**
 * Detect which issues lie on a dependency/parent cycle (Issue #2752).
 *
 * A cycle exists when an issue (transitively) blocks itself — e.g.
 * A depends on B and B depends on A (A→B→A), or a parent/child loop.
 * The blocking edges are:
 *   - forward dependency: `A.dependsOn` includes B  ⇒  A→B ("A blocked by B")
 *   - parent/child:       `B.childOf === A`         ⇒  A→B ("A blocked by B")
 *
 * Returns only the issues that genuinely sit *on* a cycle (those that can
 * reach themselves through the blocking edges). An issue that merely points
 * *into* a cycle without being part of it is not flagged. An acyclic graph
 * returns an empty array.
 *
 * @param nodes - Dependency graph nodes
 * @returns Sorted issue numbers that participate in a cycle
 */
/**
 * Build the "is blocked by" adjacency for a dependency graph: an edge A→B
 * means "A is blocked by B". Forward dependencies contribute A→dep; a
 * parent/child relationship contributes parent→child.
 */
function buildBlockingAdjacency(
  nodes: DependencyNode[],
): Map<number, Set<number>> {
  const adjacency = new Map<number, Set<number>>();
  const ensure = (n: number): Set<number> => {
    let set = adjacency.get(n);
    if (!set) {
      set = new Set<number>();
      adjacency.set(n, set);
    }
    return set;
  };

  for (const node of nodes) {
    const from = ensure(node.issueNumber);
    for (const dep of node.dependsOn) {
      from.add(dep);
      ensure(dep);
    }
    if (node.childOf !== undefined) {
      // The parent is blocked by this child.
      ensure(node.childOf).add(node.issueNumber);
      ensure(node.issueNumber);
    }
  }

  return adjacency;
}

export function detectDependencyCycles(nodes: DependencyNode[]): number[] {
  const adjacency = buildBlockingAdjacency(nodes);

  const onCycle = new Set<number>();
  for (const start of adjacency.keys()) {
    // DFS from `start`: it is on a cycle iff it can reach itself.
    const stack = [...(adjacency.get(start) ?? [])];
    const seen = new Set<number>();
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (current === start) {
        onCycle.add(start);
        break;
      }
      if (seen.has(current)) continue;
      seen.add(current);
      for (const next of adjacency.get(current) ?? []) {
        stack.push(next);
      }
    }
  }

  return [...onCycle].sort((a, b) => a - b);
}

/**
 * Find a concrete cycle path through `start`, returning the ordered issue
 * numbers from `start` back towards `start` (the closing node is omitted —
 * e.g. a A→B→A cycle returns `[A, B]`). Returns `[start]` for a self-loop
 * and `[]` when `start` is not on any cycle. Used to render a human-readable
 * blocker message (Issue #2752).
 */
export function findCyclePath(
  nodes: DependencyNode[],
  start: number,
): number[] {
  const adjacency = buildBlockingAdjacency(nodes);
  const path: number[] = [];
  const visited = new Set<number>();

  const dfs = (node: number): boolean => {
    path.push(node);
    visited.add(node);
    for (const next of adjacency.get(node) ?? []) {
      if (next === start) return true; // closed the loop back to start
      if (!visited.has(next) && dfs(next)) return true;
    }
    path.pop();
    visited.delete(node);
    return false;
  };

  for (const next of adjacency.get(start) ?? []) {
    if (next === start) return [start]; // self-loop
    if (dfs(next)) return [start, ...path];
  }
  return [];
}

/**
 * The cycle members work selection releases now (Issues #4298 and #5725): the
 * lowest-numbered member of each cycle in `nodes` whose every blocker is a
 * same-repo member of a cycle in `nodes` other than the issue itself, with no
 * deployment prerequisite still pending. `blockersOf` answers an issue's blockers, or
 * `undefined` when work selection refuses the issue outright, so such an issue
 * is never released. This is the single owner of the rule:
 * `collectWorkOnCandidates` and `orderingReleasable` both call it.
 *
 * @param repo - The repository the blockers must name, in "owner/repo" format
 * @param nodes - Dependency graph nodes
 * @param blockersOf - The blockers of one issue, or `undefined` when refused
 * @returns Ascending issue numbers released by the ordering rule
 */
export function releasedCycleMembers(
  repo: string,
  nodes: DependencyNode[],
  blockersOf: (issue: number) => readonly DependencyBlocker[] | undefined,
): number[] {
  const cycleSet = new Set(detectDependencyCycles(nodes));
  const released: number[] = [];
  for (const issueNumber of [...cycleSet].sort((a, b) => a - b)) {
    const path = findCyclePath(nodes, issueNumber);
    if (path.length === 0 || Math.min(...path) !== issueNumber) continue;
    const blockers = blockersOf(issueNumber);
    if (!blockers) continue;
    const onlyCycle = blockers.every((b) =>
      b.repo === repo && b.number !== issueNumber && cycleSet.has(b.number) &&
      !b.deploymentPending
    );
    if (onlyCycle) released.push(issueNumber);
  }
  return released;
}

/**
 * Build a dependency graph over a fixed set of issues for cycle detection
 * (Issue #2752).
 *
 * Unlike {@link buildDependencyGraph}, this fetches each node at most once
 * (one body read for forward dependencies, one sub-issues read for
 * parent/child edges) — O(n) calls rather than O(n²) — and only records
 * edges whose endpoints are both in `issueNumbers`. State is not needed for
 * structural cycle detection, so every node is recorded as `OPEN`.
 *
 * @param fetcher - Injectable issue data fetcher
 * @param repo - Repository in "owner/repo" format
 * @param issueNumbers - The issue numbers to analyse
 * @returns Dependency nodes ready for {@link detectDependencyCycles}
 */
export async function buildWorkOnDependencyGraph(
  fetcher: IssueFetcher,
  repo: string,
  issueNumbers: number[],
): Promise<DependencyNode[]> {
  const set = new Set(issueNumbers);
  const nodes = new Map<number, DependencyNode>();
  for (const n of issueNumbers) {
    nodes.set(n, { issueNumber: n, dependsOn: [], state: "OPEN" });
  }

  for (const n of issueNumbers) {
    const node = nodes.get(n)!;

    // Forward dependencies ("Depends on #N" / "Blocked by #N").
    try {
      const body = await fetcher.getIssueBody(repo, n);
      for (const dep of extractDependencyReferences(body)) {
        if (set.has(dep) && !node.dependsOn.includes(dep)) {
          node.dependsOn.push(dep);
        }
      }
    } catch {
      // Unreadable body — skip forward edges for this node.
    }

    // Parent/child edges: each genuine sub-issue is a child of `n`. The graph
    // is single-repo, so a cross-repo sub-issue with the same number as one
    // of this repo's nodes is not treated as that node's child (Issue
    // #3319).
    try {
      const children = await fetcher.getSubIssues(repo, n);
      const sameRepo = childIsSameRepo(repo);
      for (const child of children) {
        if (!sameRepo(child.repo)) continue;
        if (!set.has(child.number)) continue;
        const childNode = nodes.get(child.number);
        if (childNode) childNode.childOf = n;
      }
    } catch {
      // Unreadable sub-issues — skip parent edges for this node.
    }
  }

  return [...nodes.values()];
}

/**
 * Format a parent-blocked result as a human-readable message.
 *
 * @param issueNumber - The parent issue number
 * @param result - The blocked check result
 * @param repo - The parent's own repo (Issue #3319): a same-repo child
 *   renders as `#n`, a cross-repo child as `owner/repo#n`.
 * @returns Formatted message string
 */
export function formatParentBlockedMessage(
  issueNumber: number,
  result: ParentBlockedResult,
  repo: string,
): string {
  if (!result.isBlocked) {
    if (result.totalChildren === 0) {
      return `Issue #${issueNumber} has no sub-issues — not blocked.`;
    }
    return `Issue #${issueNumber} — all ${result.totalChildren} sub-issues are closed. Ready to work on.`;
  }

  const sameRepo = childIsSameRepo(repo);
  const refLabel = (child: SubIssueRef) =>
    sameRepo(child.repo) ? `#${child.number}` : `${child.repo}#${child.number}`;
  const openRefs = result.openChildren.map(refLabel).join(", ");
  return `Issue #${issueNumber} is blocked by ${result.openChildren.length} open sub-issue(s): ${openRefs}. ` +
    `${result.closedChildren.length}/${result.totalChildren} sub-issues completed.`;
}
