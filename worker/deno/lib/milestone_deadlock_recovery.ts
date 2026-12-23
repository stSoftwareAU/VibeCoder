/**
 * Recovery for deadlocks a partial rollup cannot clear (Issue #5725), and the
 * ordering record for dependency loops work selection can order (Issue #4298).
 *
 * A verification issue that `Requires deployment of #N` is held by the
 * deployment gate until #N is in production. When that issue is the only open
 * issue in the milestone that delivered #N, the milestone cannot complete while
 * it waits on the issue. A partial rollup can carry #N to the default branch,
 * but detaching the issue is simpler: its body is untouched, the deployment
 * gate keeps holding it, and the milestone completes normally.
 *
 * A loop among open issues that work selection cannot order has no safe exit
 * the worker may choose: a deployment edge to an open issue can only be
 * satisfied after that issue closes and is deployed, and that issue waits on
 * the loop, so no eligible next action exists. Which prerequisite should go is
 * a product decision, so the worker asks the owner exactly one question and
 * removes nothing itself.
 *
 * A pure `Depends on` loop is different. Work selection's ordering rule
 * (`releasedCycleMembers`, shared with `orderingReleasable` here) releases its
 * lowest member, so the loop is not stalled. The worker writes one cycle-order
 * record on the loop's lowest member for each loop shape and released member
 * it has not yet recorded; a combination already recorded is not written
 * again. The record removes nothing, asks nothing and sets no label, and the
 * order is re-derived from the issue bodies on every scan.
 *
 * ```mermaid
 * flowchart TD
 *   A[deadlock detected] --> B{only open issue in its milestone?}
 *   B -- yes, no detach recorded --> C[record intent then remove milestone]
 *   B -- no, or already detached once --> D[partial rollup]
 *   E[open issues wait on each other via deployment] --> F{question already asked?}
 *   F -- no --> G[one owner question with marker]
 *   F -- yes --> H[wait and re-check next scan]
 *   I[pure Depends on loop] --> J{ordering releases a member?}
 *   J -- yes, no record yet --> K[one cycle-order record on the loop's lowest member]
 *   J -- yes, record exists --> L[nothing new]
 * ```
 *
 * Every action is recorded in a first-line marker comment keyed by a blocker
 * fingerprint. Markers are only honoured from fleet-authored comments and only
 * when they are the first line, so quoting one cannot suppress recovery.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  type AlertDedupAuthorOptions,
  selectFleetAuthoredComments,
} from "./alert_dedup_authors.ts";
import {
  deleteIssueComment,
  fetchMarkerComments,
} from "./marker_comment_pages.ts";
import { logAt } from "./log_sink.ts";
import {
  type DependencyBlocker,
  type DependencyNode,
  detectDependencyCycles,
  releasedCycleMembers,
} from "./issue_dependencies.ts";
import {
  crossMilestoneHeldDependencies,
  type DeadlockOpenIssue,
  type MilestoneDeadlock,
  type MilestoneDependencyGraph,
} from "./milestone_deadlock.ts";
import type { GhCommandFn } from "./milestone_partial_rollup.ts";

/** What the worker recorded for a blocker. */
export type RecoveryAction = "detach" | "owner-question" | "cycle-order";

/** A recovery record read back from a trusted comment. */
export interface RecoveryRecord {
  fingerprint: string;
  action: RecoveryAction;
}

/** First 12 lowercase hex characters of the SHA-256 of `canonical`. */
export async function blockerFingerprint(canonical: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonical),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 12);
}

/** Canonical text of one milestone deadlock, hashed into its fingerprint. */
export function deadlockCanonical(d: MilestoneDeadlock): string {
  return `deadlock|${d.kind}|${d.milestone}|#${d.heldIssue}|` +
    `#${d.closedDependency}|${
      d.blockingOpenIssues.map((n) => "#" + n).join(",")
    }`;
}

/** The marker line a recovery comment opens with. */
export function recoveryMarker(
  fingerprint: string,
  action: RecoveryAction,
): string {
  return `<!-- vibe-deadlock-recovery fingerprint="${fingerprint}" ` +
    `action="${action}" -->`;
}

const MARKER_PATTERN =
  /^<!-- vibe-deadlock-recovery fingerprint="([0-9a-f]{12})" action="(detach|owner-question|cycle-order)" -->$/;

/**
 * Read the marker from a comment. Only the first line counts, matched whole
 * against an anchored pattern, so a marker quoted later in the body, inside a
 * code span or indented is ignored.
 */
export function parseRecoveryMarker(
  commentBody: string,
): RecoveryRecord | undefined {
  const newline = commentBody.indexOf("\n");
  let firstLine = newline === -1 ? commentBody : commentBody.slice(0, newline);
  if (firstLine.endsWith("\r")) firstLine = firstLine.slice(0, -1);
  const match = MARKER_PATTERN.exec(firstLine);
  if (!match) return undefined;
  return {
    fingerprint: match[1]!,
    action: match[2] as RecoveryAction,
  };
}

/** A trusted recovery record with the id of the comment that carries it. */
interface IdentifiedRecord extends RecoveryRecord {
  id: number;
}

/**
 * Read the fleet-authored recovery records on one issue, with comment ids.
 * The comments are read across every page with `fetchMarkerComments`, which
 * throws on a failed or malformed page; that failure propagates.
 */
async function readIdentifiedRecords(
  repo: string,
  issue: number,
  ghCommandFn: GhCommandFn,
  authorOptions: AlertDedupAuthorOptions,
  log: (message: string) => void,
): Promise<IdentifiedRecord[]> {
  const comments = await fetchMarkerComments(
    repo,
    issue,
    "vibe-deadlock-recovery",
    ghCommandFn,
  );
  const rows = comments
    .map((c) => ({ author: c.author, value: c.body, id: c.id }))
    .filter((row) => parseRecoveryMarker(row.value) !== undefined);

  const fleetRows = await selectFleetAuthoredComments(
    rows,
    `deadlock recovery marker on ${repo}#${issue}`,
    authorOptions,
    log,
    "the deadlock recovery is applied again — a marker anyone can quote " +
      "must not suppress it",
  );
  const records: IdentifiedRecord[] = [];
  for (const row of fleetRows) {
    const record = parseRecoveryMarker(row.value);
    if (record) records.push({ ...record, id: row.id });
  }
  return records;
}

/**
 * Read the fleet-authored recovery records on one issue. A failed read
 * propagates, so the caller logs it and skips the item, never acting without
 * knowing what was already done.
 */
export async function readRecoveryRecords(
  repo: string,
  issue: number,
  ghCommandFn: GhCommandFn,
  authorOptions: AlertDedupAuthorOptions,
  log: (message: string) => void,
): Promise<RecoveryRecord[]> {
  const records = await readIdentifiedRecords(
    repo,
    issue,
    ghCommandFn,
    authorOptions,
    log,
  );
  return records.map(({ fingerprint, action }) => ({ fingerprint, action }));
}

/**
 * Post a recovery comment, then settle against a concurrent scan: two hosts
 * can both read "no record" and both post. After the write, if a trusted
 * record with the same fingerprint and action and a lower comment id exists,
 * this scan lost the race and removes only the comment it created. A failure
 * to verify ownership throws, leaving the comment for a later scan. Only
 * the owner of the earliest trusted record may perform the detach.
 */
export async function postRecoveryComment(
  repo: string,
  issue: number,
  body: string,
  fingerprint: string,
  action: RecoveryAction,
  ghCommandFn: GhCommandFn,
  authorOptions: AlertDedupAuthorOptions,
  log: (message: string, level?: string) => void,
): Promise<boolean> {
  const output = await ghCommandFn([
    "issue",
    "comment",
    String(issue),
    "--repo",
    repo,
    "--body",
    body,
  ]);
  const idMatch = /#issuecomment-(\d+)/.exec(output);
  if (!idMatch) {
    throw new Error(
      `could not verify the ${action} comment id on ${repo}#${issue}`,
    );
  }
  const ownId = Number(idMatch[1]);
  const records = await readIdentifiedRecords(
    repo,
    issue,
    ghCommandFn,
    authorOptions,
    log,
  );
  if (
    !records.some((r) =>
      r.id === ownId && r.fingerprint === fingerprint && r.action === action
    )
  ) {
    throw new Error(
      `could not verify trusted ${action} comment ${ownId} on ${repo}#${issue}`,
    );
  }
  const earlier = records.some((r) =>
    r.fingerprint === fingerprint && r.action === action && r.id < ownId
  );
  if (!earlier) return true;
  const error = await deleteIssueComment(repo, ownId, ghCommandFn);
  if (error) {
    logAt(
      log,
      "warn",
      `could not remove this scan's duplicate ${action} comment ${ownId} ` +
        `on ${repo}#${issue}: ${error.message} (Issue #5725)`,
    );
    return false;
  }
  log(
    `a concurrent scan already recorded ${action} for blocker ` +
      `${fingerprint} on ${repo}#${issue}; removed this scan's duplicate ` +
      `comment ${ownId} (Issue #5725)`,
  );
  return false;
}

/**
 * Whether a deadlock is a detach candidate: a deployment deadlock whose held
 * issue sits in the deadlocked milestone and is that milestone's only open
 * issue in the graph. The single owner of the "lone verification issue" rule.
 */
export function isDetachCandidate(
  d: MilestoneDeadlock,
  graph: MilestoneDependencyGraph,
): boolean {
  if (d.kind !== "deployment") return false;
  const held = graph.openIssues.find((i) => i.number === d.heldIssue);
  if (!held || held.milestone !== d.milestone) return false;
  const inMilestone = graph.openIssues
    .filter((i) => i.milestone === d.milestone)
    .map((i) => i.number);
  return inMilestone.length === 1 && inMilestone[0] === d.heldIssue;
}

/**
 * Whether the worker may detach the held issue from the milestone: a
 * {@link isDetachCandidate}, and no detach already recorded for this blocker (a
 * recorded attempt also covers an interrupted edit or a human re-attachment).
 */
export function canDetachVerification(
  d: MilestoneDeadlock,
  graph: MilestoneDependencyGraph,
  records: readonly RecoveryRecord[],
  fingerprint: string,
): boolean {
  return isDetachCandidate(d, graph) &&
    !records.some((r) =>
      r.action === "detach" && r.fingerprint === fingerprint
    );
}

/**
 * The open issue numbers in one milestone, from an authoritative per-milestone
 * listing (the repo-wide listing is capped, so it cannot prove a milestone has
 * a single open issue). Strict: a non-array or a row without an integer
 * `number` throws an Error naming the milestone, so the caller detaches nothing.
 */
export async function listOpenMilestoneIssueNumbers(
  repo: string,
  milestone: string,
  ghCommandFn: GhCommandFn,
): Promise<number[]> {
  const raw = await ghCommandFn([
    "issue",
    "list",
    "--repo",
    repo,
    "--milestone",
    milestone,
    "--state",
    "open",
    "--json",
    "number",
    "--limit",
    "100",
  ]);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      `could not parse the open issues of milestone '${milestone}' in ${repo}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error(
      `the open issues of milestone '${milestone}' in ${repo} were not a list`,
    );
  }
  return parsed.map((row) => {
    const n = (row as { number?: unknown } | null)?.number;
    if (typeof n !== "number" || !Number.isInteger(n)) {
      throw new Error(
        `an open issue of milestone '${milestone}' in ${repo} has no ` +
          `integer number`,
      );
    }
    return n;
  });
}

/** A loop of open issues waiting on each other. */
export interface StalledCycle {
  members: number[];
  edges: { from: number; to: number; kind: "depends-on" | "deployment" }[];
}

/** The single repository token the ordering graph is built under: every number in it is same-repo. */
const GRAPH_REPO = "milestone-graph";

/**
 * A cross-repo `owner/repo#N` reference as a blocker. The graph builder keeps
 * a reference only while it is open or its state cannot be read (as work
 * selection does), so every reference reaching here blocks.
 */
function externalBlocker(ref: string): DependencyBlocker {
  const at = ref.lastIndexOf("#");
  return {
    repo: at < 0 ? ref : ref.slice(0, at),
    number: at < 0 ? 0 : Number(ref.slice(at + 1)),
    kind: "depends-on",
  };
}

/** An issue carrying a label work selection refuses. */
function isRefused(
  issue: DeadlockOpenIssue,
  refusedLabels: readonly string[],
): boolean {
  return (issue.labels ?? []).some((l) => refusedLabels.includes(l));
}

/**
 * The open issues work selection's ordering rule releases now (Issues #4298 and
 * #5725). The rule itself is owned by `releasedCycleMembers`, which
 * `collectWorkOnCandidates` also calls. This restates the blockers from the
 * graph: open `Depends on` issues, closed `Depends on` dependencies held by the
 * cross-milestone hold (Issue #2173, via `crossMilestoneHeldDependencies`),
 * deployment prerequisites that are open or not in `deployedDependencies`, and
 * cross-repo references still open or unreadable. An issue carrying a label
 * work selection refuses (the configured names in `refusedLabels`) is
 * never released because it is not a node: it is left out of the graph as work
 * selection leaves it out of its cycle graph (`filterAndSort` drops it), so a
 * wait on it is an off-cycle blocker. The scan reads every open issue rather than work selection's
 * candidate set, so the pickup label, assignees, PR, deferral and in-flight
 * gates are not modelled. Sub-issues are not modelled. A cross-repo dependency
 * blocks while it is open or its state cannot be read, as in work selection.
 * So the scan can call a member releasable that work selection does not yet
 * pick up.
 */
export function orderingReleasable(
  graph: MilestoneDependencyGraph,
  refusedLabels: readonly string[],
): Set<number> {
  const open = new Set(graph.openIssues.map((i) => i.number));
  const deployed = new Set(graph.deployedDependencies ?? []);
  const closedMilestone = new Map<number, string | null>(
    graph.closedDependencies.map((dep) => [dep.number, dep.milestone]),
  );
  const byNumber = new Map<number, DeadlockOpenIssue>(
    graph.openIssues.map((i) => [i.number, i]),
  );
  const nodeSet = new Set(
    graph.openIssues.filter((i) => !isRefused(i, refusedLabels)).map((i) =>
      i.number
    ),
  );
  const nodes: DependencyNode[] = graph.openIssues.filter((i) =>
    nodeSet.has(i.number)
  ).map((i) => ({
    issueNumber: i.number,
    dependsOn: [...new Set(i.dependsOn)].filter((d) => nodeSet.has(d)),
    state: "OPEN",
  }));
  const blockersOf = (issueNumber: number): DependencyBlocker[] | undefined => {
    const issue = byNumber.get(issueNumber);
    if (!issue) return undefined;
    const blockers: DependencyBlocker[] = [];
    for (const d of new Set(issue.dependsOn)) {
      if (open.has(d)) {
        blockers.push({ repo: GRAPH_REPO, number: d, kind: "depends-on" });
      }
    }
    for (const d of crossMilestoneHeldDependencies(graph, issue)) {
      blockers.push({
        repo: GRAPH_REPO,
        number: d,
        kind: "depends-on",
        heldByMilestone: closedMilestone.get(d) ?? undefined,
      });
    }
    for (const d of new Set(issue.requiresDeploymentOf ?? [])) {
      if (open.has(d) || !deployed.has(d)) {
        blockers.push({
          repo: GRAPH_REPO,
          number: d,
          kind: "depends-on",
          deploymentPending: true,
        });
      }
    }
    for (const ref of issue.externalDependsOn ?? []) {
      blockers.push(externalBlocker(ref));
    }
    return blockers;
  };
  return new Set(releasedCycleMembers(GRAPH_REPO, nodes, blockersOf));
}

/**
 * Every loop among open issues, each with the edges wholly inside it: the
 * strongly connected components that contain a cycle, in ascending order of
 * their lowest member. Both the deployment-loop and the ordered-loop detectors
 * read these, so they agree on what a loop is.
 */
function findLoops(graph: MilestoneDependencyGraph): StalledCycle[] {
  const open = new Set(graph.openIssues.map((i) => i.number));
  const edges: StalledCycle["edges"] = [];
  const seenEdge = new Set<string>();
  for (const issue of graph.openIssues) {
    const add = (to: number, kind: "depends-on" | "deployment") => {
      if (to === issue.number || !open.has(to)) return;
      const key = `${issue.number}>${to}:${kind}`;
      if (seenEdge.has(key)) return;
      seenEdge.add(key);
      edges.push({ from: issue.number, to, kind });
    };
    for (const to of issue.dependsOn) add(to, "depends-on");
    for (const to of issue.requiresDeploymentOf ?? []) add(to, "deployment");
  }

  const nodes: DependencyNode[] = graph.openIssues.map((i) => ({
    issueNumber: i.number,
    dependsOn: [
      ...new Set(
        edges.filter((e) => e.from === i.number).map((e) => e.to),
      ),
    ],
    state: "OPEN",
  }));
  const onCycle = new Set(detectDependencyCycles(nodes));

  const successors = new Map<number, number[]>();
  for (const e of edges) {
    if (!onCycle.has(e.from) || !onCycle.has(e.to)) continue;
    const list = successors.get(e.from) ?? [];
    list.push(e.to);
    successors.set(e.from, list);
  }
  const reach = (start: number): Set<number> => {
    const seen = new Set<number>();
    const stack = [...(successors.get(start) ?? [])];
    while (stack.length > 0) {
      const n = stack.pop()!;
      if (seen.has(n)) continue;
      seen.add(n);
      stack.push(...(successors.get(n) ?? []));
    }
    return seen;
  };

  const reachable = new Map<number, Set<number>>();
  for (const n of onCycle) reachable.set(n, reach(n));

  const assigned = new Set<number>();
  const loops: StalledCycle[] = [];
  for (const start of [...onCycle].sort((a, b) => a - b)) {
    if (assigned.has(start)) continue;
    const members = [...onCycle]
      .filter((m) =>
        m === start ||
        (reachable.get(start)!.has(m) && reachable.get(m)!.has(start))
      )
      .sort((a, b) => a - b);
    for (const m of members) assigned.add(m);
    const set = new Set(members);
    const componentEdges = edges
      .filter((e) => set.has(e.from) && set.has(e.to))
      .sort((a, b) =>
        a.from - b.from || a.to - b.to || a.kind.localeCompare(b.kind)
      );
    loops.push({ members, edges: componentEdges });
  }
  return loops;
}

/**
 * Find loops among open issues that include a deployment edge and that the
 * ordering rule cannot move: a loop is reported only when none of its members
 * is released by `orderingReleasable`. A pure `Depends on` loop, or a
 * deployment loop whose lowest `Depends on` member can still be worked, is
 * left to work selection, and is checked again once that member closes.
 */
export function detectDeploymentCycles(
  graph: MilestoneDependencyGraph,
  refusedLabels: readonly string[],
): StalledCycle[] {
  const releasable = orderingReleasable(graph, refusedLabels);
  return findLoops(graph).filter((loop) =>
    loop.edges.some((e) => e.kind === "deployment") &&
    !loop.members.some((m) => releasable.has(m))
  );
}

/**
 * A pure `Depends on` loop that work selection's ordering rule releases
 * (Issues #4298 and #5725).
 */
export interface OrderedCycle extends StalledCycle {
  /** The lowest member the ordering rule releases; the ordering rule puts it first. */
  released: number;
}

/**
 * Find loops among open issues with no deployment edge that have at least one
 * member `orderingReleasable` releases. Work selection orders such a loop
 * itself, so it is not stalled; the worker records how it is ordered
 * (`renderCycleOrderRecord`). Sorted by the loop's lowest member.
 */
export function detectOrderedCycles(
  graph: MilestoneDependencyGraph,
  refusedLabels: readonly string[],
): OrderedCycle[] {
  const releasable = orderingReleasable(graph, refusedLabels);
  const ordered: OrderedCycle[] = [];
  for (const loop of findLoops(graph)) {
    if (loop.edges.some((e) => e.kind === "deployment")) continue;
    const released = loop.members.find((m) => releasable.has(m));
    if (released !== undefined) ordered.push({ ...loop, released });
  }
  return ordered;
}

/** Canonical text of one stalled loop, hashed into its fingerprint. */
export function cycleCanonical(c: StalledCycle): string {
  return "cycle|" +
    c.edges.map((e) => `#${e.from}>#${e.to}:${e.kind}`).join(",");
}

/**
 * Canonical text of one ordered loop: the loop plus the member the ordering
 * rule releases, so a record is written once for each such combination.
 */
export function orderedCycleCanonical(c: OrderedCycle): string {
  return `${cycleCanonical(c)}|released#${c.released}`;
}

/**
 * The record written once for a pure `Depends on` loop that the ordering rule
 * releases (Issues #4298 and #5725). It removes nothing and asks nothing: it
 * states which member the ordering rule puts first.
 */
export function renderCycleOrderRecord(
  c: OrderedCycle,
  fingerprint: string,
): string {
  const edges = c.edges.map((e) => `- #${e.from} depends on #${e.to}`);
  return [
    recoveryMarker(fingerprint, "cycle-order"),
    "",
    `These open issues wait on each other in a \`Depends on\` loop. Under the ` +
    `worker's ordering rule, #${c.released} is the member to ` +
    `work first: the other members wait on it as ordinary dependencies and ` +
    `are unblocked as it closes. Work selection picks it up only when it is ` +
    `otherwise claimable (for example, it carries a pickup label and is ` +
    `unassigned).`,
    "",
    ...edges,
    "",
    `- No prerequisite was removed: every \`Depends on\` line stays in the ` +
    `issue bodies.`,
    `- The order is re-derived every scan from the current issue bodies. This ` +
    `record is written on the loop's lowest member once for each loop shape ` +
    `and released member, so it names the member the ordering rule put first ` +
    `when it was written.`,
    `- To change the order, the owner edits a \`Depends on\` line. No ` +
    `question is asked and no label is set.`,
  ].join("\n");
}

/**
 * The comment posted when the worker detaches the verification issue
 * (Issue #5725). No VibeCoder issue number: it is posted in the target repo
 * (Issue #5792).
 */
export function renderDetachComment(
  d: MilestoneDeadlock,
  fingerprint: string,
): string {
  return [
    recoveryMarker(fingerprint, "detach"),
    "",
    `The worker reserved one attempt to remove #${d.heldIssue} from milestone '${d.milestone}' ` +
    `because it is that milestone's only open issue and it requires ` +
    `deployment of #${d.closedDependency}, which is merged into ` +
    `'${d.milestone}' but not yet deployed. The milestone could not complete ` +
    `while it waited on this issue, so #${d.closedDependency} could never ` +
    `be deployed.`,
    "",
    `- The issue body, including its dependencies and acceptance criteria, is unchanged.`,
    `- The deployment gate keeps #${d.heldIssue} held, without agent runs, ` +
    `until successful production deployment evidence contains ` +
    `#${d.closedDependency}.`,
    `- After removal, the milestone can complete through its normal rollup, review and CI ` +
    `gates.`,
    `- If the issue remains in the milestone or you put it back, the worker will ` +
    `use the partial ` +
    `rollup for this blocker.`,
  ].join("\n");
}

/**
 * The single owner question posted for a stalled deployment loop
 * (Issue #5725). No VibeCoder issue number: it is posted in the target repo
 * (Issue #5792).
 */
export function renderOwnerQuestion(
  c: StalledCycle,
  fingerprint: string,
): string {
  const edges = c.edges.map((e) =>
    e.kind === "deployment"
      ? `- #${e.from} requires deployment of #${e.to}`
      : `- #${e.from} depends on #${e.to}`
  );
  return [
    recoveryMarker(fingerprint, "owner-question"),
    "",
    `These open issues wait on each other in a loop the worker cannot order:`,
    "",
    ...edges,
    "",
    `A deployment prerequisite on an open issue cannot be met while that ` +
    `issue waits on the loop. Which prerequisite should go? For example:`,
    "",
    `- (a) Remove a \`Requires deployment of #N\` line if verification does ` +
    `not need #N in production.`,
    `- (b) Remove a \`Depends on #N\` line that is not a real prerequisite.`,
    `- (c) Split the verification into its own issue that requires ` +
    `deployment of the delivered work.`,
    "",
    `The worker removes no prerequisite itself. The issues stay open and ` +
    `held without agent runs, other work continues, and the worker re-checks ` +
    `every scan and resumes once the loop is gone.`,
  ].join("\n");
}
