/**
 * Pure detector for milestone dependency deadlocks (Issues #2829 and #5725).
 *
 * Two holds can close a cycle that stops a milestone from ever finishing.
 *
 * The cross-milestone hold (Issue #2173, Issue #2829) keeps an open issue H
 * waiting while a closed dependency D sits in a *different*, still-open
 * milestone B. When some open issue in B depends on H — directly or through a
 * chain — B cannot close until H lands, and H cannot land until B closes:
 * neither milestone finishes.
 *
 * The deployment hold (Issue #5725) keeps a verification-only issue V waiting
 * until a prerequisite T's code is on the default branch. When T is closed and
 * merged into a still-open milestone M, and V's own milestone rolls up only
 * once V closes, the cycle closes too. M may be V's own milestone: then M waits
 * on V, and V waits on M's rollup.
 *
 * ```mermaid
 * flowchart LR
 *   H["held H (milestone A)"] -- depends on --> D["closed D (milestone B)"]
 *   I["open I (milestone B)"] -- depends on, transitively --> H
 *   D -. B stays open until I lands .-> I
 *   V["held V (milestone M)"] -- requires deployment of --> T["closed T (milestone M)"]
 *   T -. M stays open until V closes .-> V
 * ```
 *
 * This module derives the held set from issue data alone and reports at most
 * one deadlock per blocked milestone. No I/O.
 */

/** An open issue and the issue numbers it depends on. */
export interface DeadlockOpenIssue {
  number: number;
  /** Milestone title, or `null` when the issue has none. */
  milestone: string | null;
  dependsOn: readonly number[];
  /**
   * Issue numbers whose code must be on the default branch before this issue
   * can land (Issue #5725 deployment prerequisites). Absent when there are none.
   */
  requiresDeploymentOf?: readonly number[];
  /** Label names on the issue (Issue #5725). Absent when not read. */
  labels?: readonly string[];
  /**
   * Cross-repo `owner/repo#N` dependency references (Issue #5725). The hold
   * ignores them; the ordering rule treats each as blocking while it is open
   * or its state cannot be read (closed ones are dropped), as work selection does.
   */
  externalDependsOn?: readonly string[];
}

/** A closed issue that some open issue depends on. */
export interface DeadlockClosedDependency {
  number: number;
  /** Milestone title, or `null` when the issue has none. */
  milestone: string | null;
}

/** The issue data the detector reads. All numbers are same-repo: the hold
 * applies only to same-repo dependencies, so callers drop cross-repo refs and
 * carry them in each issue's `externalDependsOn` instead. */
export interface MilestoneDependencyGraph {
  openIssues: readonly DeadlockOpenIssue[];
  closedDependencies: readonly DeadlockClosedDependency[];
  /** Titles of the repository's open milestones. */
  openMilestones: ReadonlySet<string>;
  /**
   * Same-repo dependencies resolved as a merged or closed pull request.
   * They have landed, so they do not hold a dependant even when a milestone
   * is still open. Absent on graphs built before that lookup.
   */
  landedDependencies?: readonly number[];
  /**
   * Closed deployment prerequisites with successful production deployment
   * evidence (Issue #5725). Absent means none is treated as deployed, as the
   * deployment gate does. The deadlock detector does not read it; the ordering
   * rule in `milestone_deadlock_recovery.ts` does.
   */
  deployedDependencies?: readonly number[];
}

/** One deadlocked milestone. */
export interface MilestoneDeadlock {
  /** The still-open milestone whose closed issue holds `heldIssue`. */
  milestone: string;
  /** The open issue held by the cross-milestone or deployment hold. */
  heldIssue: number;
  /** The closed dependency in `milestone` that holds `heldIssue`. */
  closedDependency: number;
  /**
   * Open issues in `milestone` that wait on `heldIssue`, ascending. Includes
   * `heldIssue` itself when it sits in `milestone` (Issue #5725).
   */
  blockingOpenIssues: number[];
  /**
   * Which hold closed the cycle: a `Depends on` dependency in another milestone
   * (Issue #2829), or a deployment prerequisite (Issue #5725).
   */
  kind: HoldKind;
}

/** The two holds a deadlock can come from. */
type HoldKind = "cross-milestone" | "deployment";

interface HeldPair {
  heldIssue: number;
  closedDependency: number;
  milestone: string;
  kind: HoldKind;
}

/** Tie-break order for pairs sharing a held issue and dependency. */
const KIND_ORDER: Record<HoldKind, number> = {
  "cross-milestone": 0,
  deployment: 1,
};

/**
 * Find every milestone deadlocked by the cross-milestone or deployment hold.
 *
 * Results are sorted by milestone title; when several held issues deadlock
 * the same milestone, the lowest held issue (then lowest dependency, then the
 * cross-milestone hold before the deployment hold) is named.
 */
export function detectMilestoneDeadlocks(
  graph: MilestoneDependencyGraph,
): MilestoneDeadlock[] {
  const dependants = buildDependantIndex(graph.openIssues);
  const milestoneOf = new Map<number, string | null>(
    graph.openIssues.map((issue) => [issue.number, issue.milestone]),
  );

  const results = new Map<string, MilestoneDeadlock>();
  for (const pair of findHeldPairs(graph)) {
    if (results.has(pair.milestone)) continue;
    const blocking = blockingOpenIssues(pair, dependants, milestoneOf);
    if (blocking.length === 0) continue;
    results.set(pair.milestone, { ...pair, blockingOpenIssues: blocking });
  }
  return [...results.values()].sort((a, b) =>
    a.milestone < b.milestone ? -1 : a.milestone > b.milestone ? 1 : 0
  );
}

/**
 * The closed same-repo dependencies that hold `issue` through the
 * cross-milestone hold (Issue #2173, Issue #2834): each is closed, carries a
 * milestone that differs from the issue's own (`""` when it has none), that
 * milestone is still open, and the dependency has not landed. Deduplicated, in
 * `dependsOn` order. This is the single owner of the rule: the detector and the
 * ordering rule in `milestone_deadlock_recovery.ts` both read it from here.
 */
export function crossMilestoneHeldDependencies(
  graph: MilestoneDependencyGraph,
  issue: DeadlockOpenIssue,
): number[] {
  const closedMilestone = new Map<number, string | null>(
    graph.closedDependencies.map((dep) => [dep.number, dep.milestone]),
  );
  const landed = new Set(graph.landedDependencies ?? []);
  const held: number[] = [];
  for (const dep of new Set(issue.dependsOn)) {
    // A merged or closed pull request has landed; it does not hold.
    if (landed.has(dep)) continue;
    const milestone = closedMilestone.get(dep);
    if (
      milestone && milestone !== (issue.milestone ?? "") &&
      graph.openMilestones.has(milestone)
    ) {
      held.push(dep);
    }
  }
  return held;
}

/**
 * Held pairs. A cross-milestone pair mirrors the Issue #2173 hold (see
 * {@link crossMilestoneHeldDependencies}). A deployment pair (Issue #5725) is a
 * closed deployment prerequisite whose milestone is still open, even when it
 * equals the dependant's own milestone. Sorted so the per-milestone pick is
 * deterministic.
 */
function findHeldPairs(graph: MilestoneDependencyGraph): HeldPair[] {
  const closedMilestone = new Map<number, string | null>(
    graph.closedDependencies.map((dep) => [dep.number, dep.milestone]),
  );
  const landed = new Set(graph.landedDependencies ?? []);
  const pairs: HeldPair[] = [];
  for (const issue of graph.openIssues) {
    for (const dep of crossMilestoneHeldDependencies(graph, issue)) {
      pairs.push({
        heldIssue: issue.number,
        closedDependency: dep,
        milestone: closedMilestone.get(dep) as string,
        kind: "cross-milestone",
      });
    }
    for (const dep of new Set(issue.requiresDeploymentOf ?? [])) {
      // As for a dependency, a merged or closed pull request has landed.
      if (landed.has(dep)) continue;
      const milestone = closedMilestone.get(dep);
      if (milestone && graph.openMilestones.has(milestone)) {
        pairs.push({
          heldIssue: issue.number,
          closedDependency: dep,
          milestone,
          kind: "deployment",
        });
      }
    }
  }
  return pairs.sort((a, b) =>
    a.heldIssue - b.heldIssue || a.closedDependency - b.closedDependency ||
    KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
  );
}

/**
 * The open issues in the held pair's milestone that wait on the held issue,
 * ascending. The held issue joins them when it sits in that milestone: a
 * same-milestone deployment hold closes the cycle through it (Issue #5725).
 */
function blockingOpenIssues(
  pair: HeldPair,
  dependants: Map<number, number[]>,
  milestoneOf: Map<number, string | null>,
): number[] {
  const waiting = new Set(
    [...collectDependants(pair.heldIssue, dependants)]
      .filter((n) => milestoneOf.get(n) === pair.milestone),
  );
  if (milestoneOf.get(pair.heldIssue) === pair.milestone) {
    waiting.add(pair.heldIssue);
  }
  return [...waiting].sort((a, b) => a - b);
}

/**
 * Map each issue number to the open issues that directly wait on it: through
 * a `Depends on` dependency or a deployment prerequisite (Issue #5725).
 */
function buildDependantIndex(
  openIssues: readonly DeadlockOpenIssue[],
): Map<number, number[]> {
  const index = new Map<number, number[]>();
  for (const issue of openIssues) {
    const waitsOn = new Set([
      ...issue.dependsOn,
      ...(issue.requiresDeploymentOf ?? []),
    ]);
    for (const dep of waitsOn) {
      const list = index.get(dep) ?? [];
      list.push(issue.number);
      index.set(dep, list);
    }
  }
  return index;
}

/** Every open issue that depends on `root`, directly or transitively.
 * The visited set makes a dependency cycle terminate; `root` is excluded. */
function collectDependants(
  root: number,
  dependants: Map<number, number[]>,
): Set<number> {
  const visited = new Set<number>([root]);
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop() as number;
    for (const next of dependants.get(current) ?? []) {
      if (visited.has(next)) continue;
      visited.add(next);
      stack.push(next);
    }
  }
  visited.delete(root);
  return visited;
}
