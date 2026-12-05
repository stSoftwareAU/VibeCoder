/**
 * Wires the milestone-deadlock detector into a partial rollup (Issue #2835,
 * extended to deployment prerequisites in Issue #5725).
 *
 * `milestone_deadlock.ts` finds dependency deadlocks from issue data alone —
 * cross-milestone holds and deployment prerequisites (Issue #5725);
 * `milestone_partial_rollup.ts` raises the PR that breaks one. This module is
 * the glue: it builds the dependency graph from live issue listings, runs the
 * detector, and raises (or reports) a partial rollup for every deadlock found.
 *
 * ```mermaid
 * flowchart LR
 *   A[fetch open + closed issues] --> B[build dependency graph]
 *   B --> C[detectMilestoneDeadlocks]
 *   C --> D[createPartialRollup]
 *   D -- created --> E[arm via armCreatedPr]
 *   D -- exists --> F[log PR number]
 *   D -- deferred --> G[log reason]
 *   D -- failed --> H[log WARNING]
 *   C -- lone held verification issue --> I[detach from milestone + marker comment]
 *   B --> J[detectDeploymentCycles]
 *   J -- loop of open issues --> K[one owner question]
 *   B --> L[detectOrderedCycles]
 *   L -- pure Depends on loop, ordering releases a member --> M[one cycle-order record on the loop's lowest member]
 * ```
 *
 * A deployment deadlock whose held issue is its milestone's only open issue is
 * cleared by detaching that issue instead of raising a rollup, and a loop of
 * open issues that wait on each other through a deployment prerequisite gets
 * one owner question (Issue #5725; see `milestone_deadlock_recovery.ts`). A
 * pure `Depends on` loop that work selection orders gets one cycle-order record
 * on the loop's lowest member (Issues #4298 and #5725). It is written once for
 * each loop shape and released member, and nothing else is edited. The loop
 * questions and records run whether or not the repository has an open
 * milestone; only the milestone deadlock scan needs one.
 *
 * Deliberately does **not** import `milestone_completion.ts` — that module
 * imports this one to wire the scan into `processRepoMilestones`, and a
 * back-import would form a cycle.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { createMilestoneBranchName } from "./git_branch.ts";
import { extractDependencyReferencesDetailed } from "./issue_dependencies.ts";
import { extractDeploymentPrerequisites } from "./deployment_prerequisites.ts";
import {
  createDependencyLandedLookup,
  type DependencyLandedLookup,
} from "./dependency_landed.ts";
import { fetchAllClosedIssues, fetchAllIssues } from "./issue_query.ts";
import type { IssueCache } from "./issue_cache.ts";
import type { AlertDedupAuthorOptions } from "./alert_dedup_authors.ts";
import {
  createPartialRollup,
  type GhCommandFn,
} from "./milestone_partial_rollup.ts";
import {
  detectMilestoneDeadlocks,
  type MilestoneDeadlock,
  type MilestoneDependencyGraph,
} from "./milestone_deadlock.ts";
import { logAt } from "./log_sink.ts";
import {
  blockerFingerprint,
  canDetachVerification,
  cycleCanonical,
  deadlockCanonical,
  detectDeploymentCycles,
  detectOrderedCycles,
  isDetachCandidate,
  listOpenMilestoneIssueNumbers,
  orderedCycleCanonical,
  orderingReleasable,
  postRecoveryComment,
  readRecoveryRecords,
  renderCycleOrderRecord,
  renderDetachComment,
  renderOwnerQuestion,
} from "./milestone_deadlock_recovery.ts";

/** Same page size `fetchOpenIssuesByMilestone` uses, so the two share a cache entry. */
const OPEN_ISSUES_LIMIT = 200;

/**
 * The most cross-repo dependency states one scan pass reads. References past
 * the cap are not read and stay blocking, with one warn line (Issue #5725).
 */
export const MAX_CROSS_REPO_STATE_READS = 20;

/**
 * The cross-repo `owner/repo#N` references that still block: open, or whose
 * state cannot be read (fail safe, as work selection's `getIssueState` gate
 * does). Only references from trusted issue authors reach this helper. A state is read only
 * for a reference to a monitored repository (`monitoredRepos`, compared
 * case-insensitively), and at most {@link MAX_CROSS_REPO_STATE_READS} distinct
 * references are read per pass. Every other reference stays blocking without
 * a read, so its state never changes what the scan posts. Each read reference
 * is read once; a `closed` answer drops it. A failed or unrecognised answer
 * keeps it with one warn line (Issue #5725).
 */
async function resolveOpenExternalRefs(
  refs: readonly string[],
  monitoredRepos: readonly string[],
  ghCommandFn: GhCommandFn,
  log: (m: string) => void,
): Promise<Set<string>> {
  const monitored = new Map(
    monitoredRepos.map((r) => [r.toLowerCase(), r] as const),
  );
  const blocking = new Set<string>();
  const overCap: string[] = [];
  let reads = 0;
  for (const ref of new Set(refs)) {
    const at = ref.lastIndexOf("#");
    const slug = monitored.get(ref.slice(0, at).toLowerCase());
    const number = ref.slice(at + 1);
    blocking.add(ref);
    if (slug === undefined) continue;
    if (reads >= MAX_CROSS_REPO_STATE_READS) {
      overCap.push(ref);
      continue;
    }
    reads++;
    let cause: string | undefined;
    try {
      const state = (await ghCommandFn([
        "api",
        `repos/${slug}/issues/${number}`,
        "--jq",
        ".state",
      ])).trim();
      if (state === "closed") {
        blocking.delete(ref);
        continue;
      }
      if (state !== "open") cause = `unexpected state ${JSON.stringify(state)}`;
    } catch (err) {
      cause = err instanceof Error ? err.message : String(err);
    }
    if (cause !== undefined) {
      logAt(
        log,
        "warn",
        `could not read the state of cross-repo dependency ${ref}; ` +
          `treating it as blocking: ${cause} (Issue #5725)`,
      );
    }
  }
  if (overCap.length > 0) {
    logAt(
      log,
      "warn",
      `read ${MAX_CROSS_REPO_STATE_READS} cross-repo dependency states this ` +
        `pass; treating ${overCap.join(", ")} as blocking without a read ` +
        `(Issue #5725)`,
    );
  }
  return blocking;
}

/**
 * Build the {@link MilestoneDependencyGraph} the deadlock detector reads,
 * from live open and (when needed) closed issue listings.
 *
 * Only same-repo dependency references are kept for the milestone hold — the
 * Issue #2173 cross-milestone hold applies only within a repository, so a
 * cross-repo `Depends on owner/repo#N` reference is dropped here exactly as
 * `isDependencyBlocked` drops it in `issue_finder_common.ts`. Those references
 * are kept, as `owner/repo#N`, in each open issue's `externalDependsOn`, where
 * the ordering rule reads them (Issue #5725). A reference to a repository in
 * `monitoredRepos` from a trusted issue author is read once with
 * `gh api repos/<owner>/<repo>/issues/<n> --jq .state`, up to
 * {@link MAX_CROSS_REPO_STATE_READS} per pass: a closed one is dropped, an
 * open or unreadable one is kept (and an unreadable one is warned about), so
 * it blocks as in work selection. A reference to any other repository, or past
 * the cap, or from an untrusted author, is kept without a read. Each open issue also carries its label
 * names, which the ordering rule reads.
 *
 * `Requires deployment of #N` and `Depends on deployment of #N` lines are read
 * into each open issue's `requiresDeploymentOf` (Issue #5725). They resolve
 * through the same listings and direct lookups as dependencies, so a
 * deployment prerequisite that is closed in an open milestone is found even
 * when it sits in the dependant's own milestone.
 *
 * Each closed deployment prerequisite is then answered by `isDependencyDeployed`
 * (a deployment-requiring lookup): a `true` answer lists it in
 * `deployedDependencies`. A lookup that throws leaves the number out, with one
 * warn line, so it counts as undeployed. Without a lookup no prerequisite is
 * deployed.
 *
 * Closed issues are fetched only when at least one open issue depends on, or
 * requires deployment of, a number that is not itself open — a repo with no
 * such candidate never pays for the extra `gh` call. A number in neither
 * listing is read with `gh api repos/<owner>/<repo>/issues/<n>`, which answers
 * for pull requests too. A merged or closed pull request has landed
 * (`landedDependencies`) and is not warned about. A number that does not exist
 * is still named,
 * once, in one warn log line for the cycle. Any other lookup failure is
 * thrown.
 */
export async function buildMilestoneDependencyGraph(
  repo: string,
  openMilestones: readonly string[],
  ghCommandFn: GhCommandFn,
  log: (m: string) => void,
  cache?: IssueCache,
  isDependencyLanded?: DependencyLandedLookup,
  isDependencyDeployed?: DependencyLandedLookup,
  monitoredRepos: readonly string[] = [],
  trustedAuthors: readonly string[] = [],
): Promise<MilestoneDependencyGraph> {
  const openIssuesRaw = await fetchAllIssues(
    repo,
    cache,
    OPEN_ISSUES_LIMIT,
    ghCommandFn,
  );

  const trusted = new Set(trustedAuthors.map((a) => a.toLowerCase()));
  const trustedNumbers = new Set(
    openIssuesRaw.filter((i) => trusted.has(i.author.toLowerCase())).map((i) =>
      i.number
    ),
  );
  const openIssuesWithRefs = openIssuesRaw.map((issue) => {
    const body = issue.body ?? "";
    const refs = extractDependencyReferencesDetailed(body);
    const dependsOn = refs
      .filter((ref) =>
        ref.repo === undefined || ref.repo.toLowerCase() === repo.toLowerCase()
      )
      .map((ref) => ref.number);
    const externalDependsOn = refs
      .filter((ref) =>
        ref.repo !== undefined && ref.repo.toLowerCase() !== repo.toLowerCase()
      )
      .map((ref) => `${ref.repo}#${ref.number}`);
    return {
      number: issue.number,
      milestone: issue.milestone || null,
      dependsOn,
      requiresDeploymentOf: extractDeploymentPrerequisites(body),
      labels: issue.labels,
      externalDependsOn,
    };
  });

  const openExternal = await resolveOpenExternalRefs(
    openIssuesWithRefs.filter((i) => trustedNumbers.has(i.number)).flatMap((
      i,
    ) => i.externalDependsOn),
    monitoredRepos,
    ghCommandFn,
    log,
  );
  const openIssues = openIssuesWithRefs.map((issue) => ({
    ...issue,
    externalDependsOn: issue.externalDependsOn.filter((r) =>
      !trustedNumbers.has(issue.number) || openExternal.has(r)
    ),
  }));

  const openNumbers = new Set(openIssues.map((issue) => issue.number));
  const candidates = new Set<number>();
  for (const issue of openIssues) {
    for (const dep of [...issue.dependsOn, ...issue.requiresDeploymentOf]) {
      if (!openNumbers.has(dep)) candidates.add(dep);
    }
  }

  if (candidates.size === 0) {
    return {
      openIssues,
      closedDependencies: [],
      openMilestones: new Set(openMilestones),
      landedDependencies: [],
      deployedDependencies: [],
    };
  }

  const closedIssues = await fetchAllClosedIssues(
    repo,
    cache,
    undefined,
    ghCommandFn,
  );
  const closedByNumber = new Map(
    closedIssues.map((issue) => [issue.number, issue]),
  );
  const closedDependencies = [...candidates]
    .filter((n) => closedByNumber.has(n))
    .map((n) => {
      const issue = closedByNumber.get(n)!;
      return { number: issue.number, milestone: issue.milestone || null };
    });

  const unresolved = [...candidates].filter((n) => !closedByNumber.has(n))
    .sort((a, b) => a - b);
  const landedDependencies: number[] = [];
  const lookedUpClosed: { number: number; milestone: string | null }[] = [];
  const missing: number[] = [];
  for (const number of unresolved) {
    let raw: string;
    try {
      raw = await ghCommandFn(["api", `repos/${repo}/issues/${number}`]);
    } catch (err) {
      if (isMissingIssue(err)) {
        missing.push(number);
        continue;
      }
      const message = err instanceof Error ? err.message : String(err);
      throw lookupFailure(repo, number, `failed: ${message}`);
    }
    const looked = parseDirectIssueLookup(raw, repo, number);
    if (isLandedPullRequest(looked)) {
      landedDependencies.push(number);
      continue;
    }
    if (looked.state === "closed") {
      lookedUpClosed.push({ number, milestone: looked.milestone });
    }
  }

  // A deployment wait can only justify another rollup while the prerequisite
  // is absent from the default branch. Deployment itself is a separate gate.
  if (isDependencyLanded) {
    const deploymentNumbers = new Set(
      openIssues.flatMap((issue) => issue.requiresDeploymentOf),
    );
    for (const dep of [...closedDependencies, ...lookedUpClosed]) {
      if (
        deploymentNumbers.has(dep.number) && dep.milestone &&
        openMilestones.includes(dep.milestone) &&
        await isDependencyLanded(dep.number)
      ) {
        landedDependencies.push(dep.number);
      }
    }
  }

  // Closed deployment prerequisites with production deployment evidence
  // (Issue #5725). A lookup that throws leaves the number out: it is undeployed.
  const deployedDependencies: number[] = [];
  if (isDependencyDeployed) {
    const deploymentNumbers = new Set(
      openIssues.flatMap((issue) => issue.requiresDeploymentOf),
    );
    for (const dep of [...closedDependencies, ...lookedUpClosed]) {
      if (!deploymentNumbers.has(dep.number)) continue;
      try {
        if (await isDependencyDeployed(dep.number)) {
          deployedDependencies.push(dep.number);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logAt(
          log,
          "warn",
          `could not read the deployment evidence for #${dep.number} in ` +
            `${repo}; treating it as not deployed: ${message} (Issue #5725)`,
        );
      }
    }
  }

  // One line per cycle, not one line per number.
  if (missing.length > 0) {
    logAt(
      log,
      "warn",
      `milestone deadlock detection could not resolve ` +
        `${missing.map((n) => `#${n}`).join(", ")} in ${repo} — not in ` +
        `the open listing, the recent closed listing, or a direct issue lookup`,
    );
  }

  return {
    openIssues,
    closedDependencies: [...closedDependencies, ...lookedUpClosed],
    openMilestones: new Set(openMilestones),
    landedDependencies,
    deployedDependencies,
  };
}

/** A `GET /repos/{owner}/{repo}/issues/{n}` body. Pull requests carry `pull_request`. */
interface DirectIssueLookup {
  state: "open" | "closed";
  pullRequest: boolean;
  /** True when `pull_request.merged_at` is a timestamp. */
  merged: boolean;
  milestone: string | null;
}

function lookupFailure(repo: string, number: number, detail: string): Error {
  return new Error(
    `milestone deadlock detection: direct lookup of #${number} in ${repo} ${detail}`,
  );
}

/** True when this issue-number lookup 404s. Any other failure must be thrown. */
function isMissingIssue(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return message.includes("404") || message.includes("Not Found");
}

function isLandedPullRequest(looked: DirectIssueLookup): boolean {
  return looked.pullRequest && (looked.state === "closed" || looked.merged);
}

function parseDirectIssueLookup(
  raw: string,
  repo: string,
  number: number,
): DirectIssueLookup {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw lookupFailure(repo, number, `returned invalid JSON: ${message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw lookupFailure(
      repo,
      number,
      "returned a payload that was not an object",
    );
  }
  const record = parsed as Record<string, unknown>;
  if (record.number !== number) {
    throw lookupFailure(
      repo,
      number,
      `returned number ${JSON.stringify(record.number)}, expected ${number}`,
    );
  }
  if (!Object.hasOwn(record, "state")) {
    throw lookupFailure(repo, number, "returned no 'state' field");
  }
  const state = record.state;
  if (state !== "open" && state !== "closed") {
    throw lookupFailure(
      repo,
      number,
      `returned state ${JSON.stringify(state)}`,
    );
  }
  if (!Object.hasOwn(record, "milestone")) {
    throw lookupFailure(repo, number, "returned no 'milestone' field");
  }
  const pullRequest = Object.hasOwn(record, "pull_request") &&
    record.pull_request != null;
  let merged = false;
  if (pullRequest) {
    if (
      typeof record.pull_request !== "object" ||
      Array.isArray(record.pull_request)
    ) {
      throw lookupFailure(
        repo,
        number,
        "returned 'pull_request' that was not an object",
      );
    }
    const pull = record.pull_request as Record<string, unknown>;
    if (!Object.hasOwn(pull, "merged_at")) {
      throw lookupFailure(
        repo,
        number,
        "returned no 'pull_request.merged_at' field",
      );
    }
    if (pull.merged_at !== null) {
      if (typeof pull.merged_at !== "string" || pull.merged_at === "") {
        throw lookupFailure(
          repo,
          number,
          "returned 'pull_request.merged_at' that was not a timestamp or null",
        );
      }
      merged = true;
    }
  }
  return {
    state,
    pullRequest,
    merged,
    milestone: milestoneTitle(record.milestone, repo, number),
  };
}

function milestoneTitle(
  milestone: unknown,
  repo: string,
  number: number,
): string | null {
  if (milestone === null) return null;
  if (typeof milestone !== "object" || Array.isArray(milestone)) {
    throw lookupFailure(
      repo,
      number,
      "returned 'milestone' that was not an object or null",
    );
  }
  const title = (milestone as Record<string, unknown>).title;
  if (typeof title !== "string" || title === "") {
    throw lookupFailure(repo, number, "returned a milestone with no title");
  }
  return title;
}

/** Inputs for {@link raiseDeadlockPartialRollups}. */
export interface DeadlockRollupOptions {
  repo: string;
  defaultBranch: string;
  openMilestones: readonly string[];
  ghCommandFn: GhCommandFn;
  log: (m: string) => void;
  cache?: IssueCache;
  authorOptions?: AlertDedupAuthorOptions;
  /** Arm a freshly created partial rollup through the full-rollup arming path. */
  armCreatedPr: (prUrl: string, snapshotBranch: string) => Promise<void>;
  /**
   * The closed children `milestone` delivered, which the partial rollup links
   * with `Part of` lines (Issue #5058). Supplied by the caller, which owns the
   * claim rule; a rejection fails that deadlock's rollup loudly.
   */
  readDeliveredIssues: (milestone: string) => Promise<readonly number[]>;
  /**
   * The label names work selection refuses (`refusedLabelNames(config)`), so
   * the ordering the scan reports agrees with work selection (Issue #5725).
   */
  refusedLabels: readonly string[];
  /**
   * The monitored repositories (the fleet `repos` list). Only a cross-repo
   * dependency on one of these has its state read; any other stays blocking
   * unread (Issue #5725).
   */
  monitoredRepos: readonly string[];
  /** Current repository-specific authors trusted to direct work. */
  trustedAuthors?: readonly string[];
}

/**
 * The warn line for one deadlock. The cross-milestone wording (Issue #2835) is
 * unchanged; a deployment deadlock names its kind (Issue #5725).
 */
function deadlockWarning(repo: string, deadlock: MilestoneDeadlock): string {
  const blocking = deadlock.blockingOpenIssues.map((n) => `#${n}`).join(", ");
  if (deadlock.kind === "deployment") {
    return `Milestone deployment deadlock in ${repo}: #${deadlock.heldIssue} requires ` +
      `deployment of #${deadlock.closedDependency}, merged into ` +
      `'${deadlock.milestone}' but not yet on the default branch; ` +
      `'${deadlock.milestone}' waits on open issue(s) ${blocking} ` +
      `(Issue #5725)`;
  }
  return `Milestone deadlock: '${deadlock.milestone}' in ${repo} holds ` +
    `#${deadlock.heldIssue} behind closed dependency ` +
    `#${deadlock.closedDependency}, blocking open issue(s) ${blocking} ` +
    `(Issue #2835)`;
}

/**
 * Detect every dependency deadlock in `repo` and raise (or report) a partial
 * rollup for each. Graph-build failures propagate; a failure raising
 * one deadlock's rollup is logged as a WARNING and never aborts the rest.
 *
 * Loops of open issues are then handled without editing any issue: a stalled
 * deployment loop gets one owner question, and a pure `Depends on` loop that
 * the ordering rule releases gets one cycle-order record on the loop's
 * lowest member (Issues #4298 and #5725).
 */
export async function raiseDeadlockPartialRollups(
  o: DeadlockRollupOptions,
): Promise<void> {
  // The graph is always built: a deployment loop among milestone-less issues
  // needs its owner question even when no milestone is open. The open listing
  // is the shared cached one, and closed issues are fetched only when a
  // dependency candidate exists.
  const graph = await buildMilestoneDependencyGraph(
    o.repo,
    o.openMilestones,
    o.ghCommandFn,
    o.log,
    o.cache,
    createDependencyLandedLookup(o.repo, o.defaultBranch, o.ghCommandFn, {
      log: o.log,
      rollupLookup: { authorOptions: o.authorOptions, log: o.log },
    }),
    createDependencyLandedLookup(o.repo, o.defaultBranch, o.ghCommandFn, {
      log: o.log,
      requireDeployment: true,
    }),
    o.monitoredRepos,
    o.trustedAuthors,
  );
  // A deadlock is a milestone hold, so none exists without an open milestone.
  const deadlocks = o.openMilestones.length === 0
    ? []
    : detectMilestoneDeadlocks(graph);

  for (const deadlock of deadlocks) {
    try {
      logAt(o.log, "warn", deadlockWarning(o.repo, deadlock));
      const fingerprint = await blockerFingerprint(
        deadlockCanonical(deadlock),
      );
      if (isDetachCandidate(deadlock, graph)) {
        let detach = false;
        try {
          const records = await readRecoveryRecords(
            o.repo,
            deadlock.heldIssue,
            o.ghCommandFn,
            o.authorOptions ?? {},
            o.log,
          );
          if (canDetachVerification(deadlock, graph, records, fingerprint)) {
            // The repo-wide listing is capped, so confirm against the
            // milestone's own listing; a failure here detaches nothing.
            const open = await listOpenMilestoneIssueNumbers(
              o.repo,
              deadlock.milestone,
              o.ghCommandFn,
            );
            if (!open.includes(deadlock.heldIssue)) {
              o.log(
                `#${deadlock.heldIssue} is no longer in ` +
                  `'${deadlock.milestone}' in ${o.repo}; another scan or a ` +
                  `person already moved it (Issue #5725)`,
              );
              continue;
            }
            const others = open.filter((n) => n !== deadlock.heldIssue);
            if (others.length > 0) {
              o.log(
                `Not detaching #${deadlock.heldIssue} from ` +
                  `'${deadlock.milestone}' in ${o.repo}: the milestone still ` +
                  `has open issue(s) ${
                    others.map((n) => "#" + n).join(", ")
                  } (Issue #5725)`,
              );
            }
            detach = open.length === 1 && others.length === 0;
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logAt(
            o.log,
            "warn",
            `could not check whether #${deadlock.heldIssue} can be detached ` +
              `from '${deadlock.milestone}' in ${o.repo}: ${message} ` +
              `(Issue #5725)`,
          );
        }
        if (detach) {
          try {
            const ownsAttempt = await postRecoveryComment(
              o.repo,
              deadlock.heldIssue,
              renderDetachComment(deadlock, fingerprint),
              fingerprint,
              "detach",
              o.ghCommandFn,
              o.authorOptions ?? {},
              o.log,
            );
            if (!ownsAttempt) continue;
            await o.ghCommandFn([
              "issue",
              "edit",
              String(deadlock.heldIssue),
              "--repo",
              o.repo,
              "--remove-milestone",
            ]);
            o.log(
              `Detached #${deadlock.heldIssue} from milestone ` +
                `'${deadlock.milestone}' in ${o.repo}: its only open issue ` +
                `waits on deployment of #${deadlock.closedDependency}; the ` +
                `milestone now completes normally (blocker ${fingerprint}, ` +
                `Issue #5725)`,
            );
            continue;
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            logAt(
              o.log,
              "warn",
              `could not detach #${deadlock.heldIssue} from '${deadlock.milestone}' ` +
                `in ${o.repo}: ${message}; raising the partial rollup instead (Issue #5725)`,
            );
          }
        }
      }
      const milestoneBranch = createMilestoneBranchName(deadlock.milestone);
      const result = await createPartialRollup({
        repo: o.repo,
        milestone: deadlock.milestone,
        milestoneBranch,
        defaultBranch: o.defaultBranch,
        ghFn: o.ghCommandFn,
        readDeliveredIssues: () => o.readDeliveredIssues(deadlock.milestone),
        ...(o.authorOptions !== undefined
          ? { authorOptions: o.authorOptions }
          : {}),
        log: o.log,
      });

      switch (result.outcome) {
        case "created":
          o.log(
            `Partial rollup PR raised for '${deadlock.milestone}' in ` +
              `${o.repo}: ${result.prUrl} (snapshot ${result.snapshotBranch})`,
          );
          await o.armCreatedPr(result.prUrl, result.snapshotBranch);
          break;
        case "exists":
          o.log(
            `Partial rollup for '${deadlock.milestone}' in ${o.repo} ` +
              `already open: PR #${result.prNumber} (snapshot ` +
              `${result.snapshotBranch})`,
          );
          break;
        case "deferred":
          o.log(
            `Partial rollup for '${deadlock.milestone}' in ${o.repo} ` +
              `deferred (${result.reason}): ${result.detail}`,
          );
          break;
        case "failed":
          logAt(
            o.log,
            "warn",
            `partial rollup for '${deadlock.milestone}' in ` +
              `${o.repo} failed: ${result.reason}`,
          );
          break;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logAt(
        o.log,
        "warn",
        `could not raise a partial rollup for milestone ` +
          `'${deadlock.milestone}' in ${o.repo}: ${message} (Issue #2835)`,
      );
    }
  }
  // Re-evaluate with pending external reads and off-loop deployments resolved.
  // If that alone releases a member, no product decision is needed yet.
  const openNumbers = new Set(graph.openIssues.map((i) => i.number));
  const afterPendingWaits: MilestoneDependencyGraph = {
    ...graph,
    openIssues: graph.openIssues.map((i) => ({
      ...i,
      externalDependsOn: [],
    })),
    deployedDependencies: [
      ...new Set([
        ...(graph.deployedDependencies ?? []),
        ...graph.openIssues.flatMap((i) => i.requiresDeploymentOf ?? [])
          .filter((n) => !openNumbers.has(n)),
      ]),
    ],
  };
  const releasableAfterWaits = orderingReleasable(
    afterPendingWaits,
    o.refusedLabels,
  );
  for (const cycle of detectDeploymentCycles(graph, o.refusedLabels)) {
    const loop = cycle.members.map((n) => `#${n}`).join(", ");
    if (cycle.members.some((n) => releasableAfterWaits.has(n))) {
      o.log(
        `Deployment loop <${loop}> in ${o.repo} awaits external dependency or deployment evidence; rechecking next scan`,
      );
      continue;
    }
    try {
      const fingerprint = await blockerFingerprint(cycleCanonical(cycle));
      const askOn = cycle.members[0]!;
      const records = await readRecoveryRecords(
        o.repo,
        askOn,
        o.ghCommandFn,
        o.authorOptions ?? {},
        o.log,
      );
      if (
        records.some((r) =>
          r.action === "owner-question" && r.fingerprint === fingerprint
        )
      ) {
        o.log(
          `Owner question for the deployment loop <${loop}> in ${o.repo} ` +
            `already asked (blocker ${fingerprint}); waiting (Issue #5725)`,
        );
        continue;
      }
      await postRecoveryComment(
        o.repo,
        askOn,
        renderOwnerQuestion(cycle, fingerprint),
        fingerprint,
        "owner-question",
        o.ghCommandFn,
        o.authorOptions ?? {},
        o.log,
      );
      logAt(
        o.log,
        "warn",
        `Deployment loop <${loop}> in ${o.repo} has no eligible next ` +
          `action; asked one owner question on #${askOn} (blocker ` +
          `${fingerprint}, Issue #5725)`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logAt(
        o.log,
        "warn",
        `could not handle the deployment loop <${loop}> in ${o.repo}: ` +
          `${message} (Issue #5725)`,
      );
    }
  }
  for (const cycle of detectOrderedCycles(graph, o.refusedLabels)) {
    const loop = cycle.members.map((n) => `#${n}`).join(", ");
    try {
      const fingerprint = await blockerFingerprint(
        orderedCycleCanonical(cycle),
      );
      const recordOn = Math.min(...cycle.members);
      const records = await readRecoveryRecords(
        o.repo,
        recordOn,
        o.ghCommandFn,
        o.authorOptions ?? {},
        o.log,
      );
      if (
        records.some((r) =>
          r.action === "cycle-order" && r.fingerprint === fingerprint
        )
      ) {
        o.log(
          `Ordering of the loop <${loop}> in ${o.repo} already recorded ` +
            `(blocker ${fingerprint}); no change (Issue #5725)`,
        );
        continue;
      }
      const posted = await postRecoveryComment(
        o.repo,
        recordOn,
        renderCycleOrderRecord(cycle, fingerprint),
        fingerprint,
        "cycle-order",
        o.ghCommandFn,
        o.authorOptions ?? {},
        o.log,
      );
      if (posted) {
        o.log(
          `Recorded the ordering of the loop <${loop}> in ${o.repo}: the ` +
            `ordering rule puts #${cycle.released} first, recorded on ` +
            `#${recordOn} (blocker ${fingerprint}, Issue #5725)`,
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logAt(
        o.log,
        "warn",
        `could not record the ordering of the loop <${loop}> in ${o.repo}: ` +
          `${message} (Issue #5725)`,
      );
    }
  }
}
