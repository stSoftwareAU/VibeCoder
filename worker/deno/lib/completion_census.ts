/**
 * What an unattended run finished, and why the rest is not finished (Issue
 * #5989).
 *
 * The completion report already counts merged work. This census sits on the
 * same evidence and names every outstanding issue and pull request with the
 * recorded reasons it is outstanding, so an owner returning from leave can
 * tell a fleet defect from a wait the fleet cannot shorten.
 *
 * Nothing here infers a cause. A class comes only from a record the worker or
 * GitHub already keeps, and an item whose records do not explain it is
 * `unknown`, never quietly "in progress" or "waiting on a person".
 *
 * Uses Australian English throughout (behaviour, organisation, authorised).
 */

import {
  type AdminRepairBlockerKind,
  isAdminOnlyRepoSettingsIssue,
  parseAdminRepairBlocker,
} from "./admin_only_finding.ts";
import { extractDeploymentPrerequisites } from "./deployment_prerequisites.ts";
import { extractDependencyReferencesDetailed } from "./issue_dependencies.ts";
import type { GhJson } from "./pr_completion_snapshot.ts";
import type { PrCompletionInput } from "./pr_completion_report.ts";
import { isTimeDeferred, parseTimeDeferralUntil } from "./time_deferral.ts";

/** Who or what an outstanding item is waiting for. */
export type CensusClass =
  /** The fleet can finish this itself; time spent here is a fleet defect. */
  | "fleet-recoverable"
  /** Waits for another issue, a recorded time or an outside event. */
  | "dependency-external"
  /** A recorded, verified need for an authority the fleet does not hold. */
  | "human-authority"
  /** Eligible work with nothing recorded against it. */
  | "in-progress"
  /** Labelled or observed as stuck, with no record that says why. */
  | "unknown";

export const CENSUS_CLASSES: readonly CensusClass[] = [
  "fleet-recoverable",
  "dependency-external",
  "human-authority",
  "in-progress",
  "unknown",
];

/** The facts recorded about one open, approved issue. */
export interface OutstandingIssue {
  repo: string;
  number: number;
  createdAt: string;
  /** Dependencies still open, as `owner/repo#N`. */
  openDependencies: string[];
  /** Dependencies whose state could not be read, as `owner/repo#N`. */
  unreadDependencies: string[];
  /** Closed issues whose deployment this one waits for, as `owner/repo#N`. */
  unreadDeployments: string[];
  /** Recorded `Deferred until` time still in the future. */
  deferredUntil: string | null;
  /** The issue records a hold for an outside action. */
  externalHold: boolean;
  /** Newest admin-repair blocker the fleet itself recorded. */
  adminBlocker: AdminRepairBlockerKind | null;
  needsHuman: boolean;
  failedOnce: boolean;
}

export interface CensusItem {
  kind: "issue" | "pr";
  repo: string;
  number: number;
  class: CensusClass;
  /** Bounded reason tokens and `owner/repo#N` references; never free text. */
  reasons: string[];
}

export interface CompletionCensus {
  /**
   * Issues confirmed delivered in the window; null when issue evidence was not
   * collected.
   */
  completedIssues: number | null;
  mergedPrs: number;
  /**
   * Outstanding counts. An issue and the pull request delivering it are
   * separate rows, so the two counts must not be added together.
   */
  outstandingIssues: Record<CensusClass, number> | null;
  outstandingPrs: Record<CensusClass, number>;
  items: CensusItem[];
}

export interface OutstandingIssueOptions {
  /** Labels that approve an issue for the fleet, such as `work-on`. */
  approvalLabels: readonly string[];
  needsHumanLabel: string;
  failedOnceLabel: string;
  /** Only these logins' comments can record an admin blocker. */
  fleetLogins: readonly string[];
  observedAt: string;
}

type Row = Record<string, unknown>;

const PAGE = 100;
const MAX_PAGES = 20;

async function pages(gh: GhJson, path: string): Promise<Row[]> {
  const rows: Row[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const separator = path.includes("?") ? "&" : "?";
    const batch = await gh(`${path}${separator}per_page=${PAGE}&page=${page}`);
    if (
      !Array.isArray(batch) ||
      batch.some((row) => !row || typeof row !== "object")
    ) throw new Error(`Invalid census response: ${path}`);
    rows.push(...batch);
    if (batch.length < PAGE) return rows;
  }
  throw new Error(`Census pagination bound reached: ${path}`);
}

function labelNames(row: Row): Set<string> {
  const labels = Array.isArray(row.labels) ? row.labels : [];
  return new Set(
    labels.map((label) =>
      String(typeof label === "string" ? label : (label as Row)?.name ?? "")
        .toLowerCase()
    ),
  );
}

/**
 * Read every open, approved issue and the facts recorded on it. GET only. A
 * listing or comment read that fails throws, because a census that silently
 * lost rows would read as good news; one unreadable dependency is recorded on
 * its own issue instead.
 */
export async function collectOutstandingIssues(
  repos: readonly string[],
  gh: GhJson,
  options: OutstandingIssueOptions,
): Promise<OutstandingIssue[]> {
  const approval = new Set(options.approvalLabels.map((l) => l.toLowerCase()));
  const fleet = new Set(options.fleetLogins.map((l) => l.toLowerCase()));
  const observedMs = Date.parse(options.observedAt);
  const states = new Map<string, Promise<"open" | "closed" | "unread">>();
  const stateOf = (repo: string, number: number) => {
    const key = `${repo.toLowerCase()}#${number}`;
    let state = states.get(key);
    if (!state) {
      state = gh(`repos/${repo}/issues/${number}`).then(
        (row) => {
          const value = (row as Row | null)?.state;
          return value === "open" || value === "closed" ? value : "unread";
        },
        () => "unread" as const,
      );
      states.set(key, state);
    }
    return state;
  };

  const out: OutstandingIssue[] = [];
  for (const repo of new Set(repos)) {
    for (const row of await pages(gh, `repos/${repo}/issues?state=open`)) {
      if (row.pull_request) continue;
      const labels = labelNames(row);
      if (![...labels].some((label) => approval.has(label))) continue;
      const number = Number(row.number);
      const body = typeof row.body === "string" ? row.body : "";

      const openDependencies: string[] = [];
      const unreadDependencies: string[] = [];
      const unreadDeployments: string[] = [];
      for (const ref of extractDependencyReferencesDetailed(body)) {
        const target = ref.repo ?? repo;
        const state = await stateOf(target, ref.number);
        const name = `${target}#${ref.number}`;
        if (state === "open") openDependencies.push(name);
        if (state === "unread") unreadDependencies.push(name);
      }

      // A closed prerequisite may still be undeployed, which is not read here.
      for (const n of extractDeploymentPrerequisites(body)) {
        const open = await stateOf(repo, n) === "open";
        (open ? openDependencies : unreadDeployments).push(`${repo}#${n}`);
      }

      let adminBlocker: AdminRepairBlockerKind | null = null;
      if (isAdminOnlyRepoSettingsIssue(body)) {
        const comments = await pages(
          gh,
          `repos/${repo}/issues/${number}/comments`,
        );
        for (const comment of comments) {
          const login = (comment.user as Row | null)?.login;
          if (typeof login !== "string" || !fleet.has(login.toLowerCase())) {
            continue;
          }
          adminBlocker =
            parseAdminRepairBlocker(String(comment.body ?? ""))?.kind ??
              adminBlocker;
        }
      }

      const until = parseTimeDeferralUntil(body);
      const deferred = until !== undefined && observedMs < until;
      out.push({
        repo,
        number,
        createdAt: String(row.created_at),
        openDependencies,
        unreadDependencies,
        unreadDeployments,
        deferredUntil: deferred ? new Date(until).toISOString() : null,
        externalHold: !deferred && isTimeDeferred(body, observedMs),
        adminBlocker,
        needsHuman: labels.has(options.needsHumanLabel.toLowerCase()),
        failedOnce: labels.has(options.failedOnceLabel.toLowerCase()),
      });
    }
  }
  return out;
}

/**
 * Class of one open issue. A verified authority need outranks a dependency,
 * which outranks a recorded failure: the first is what the item waits for
 * even after the others clear.
 */
export function classifyOutstandingIssue(issue: OutstandingIssue): CensusItem {
  const item = (cls: CensusClass, reasons: string[]): CensusItem => ({
    kind: "issue",
    repo: issue.repo,
    number: issue.number,
    class: cls,
    reasons,
  });
  if (issue.adminBlocker !== null) {
    return item("human-authority", [`admin-repair:${issue.adminBlocker}`]);
  }
  // The label alone says someone or something asked for a person, not why.
  if (issue.needsHuman) return item("unknown", ["needs-human-label"]);
  const waits = [
    ...issue.openDependencies.map((ref) => `depends-on:${ref}`),
    ...(issue.deferredUntil ? [`deferred-until:${issue.deferredUntil}`] : []),
    ...(issue.externalHold ? ["external-action-hold"] : []),
  ];
  if (waits.length > 0) return item("dependency-external", waits);
  const unread = [
    ...issue.unreadDependencies.map((ref) => `dependency-unread:${ref}`),
    ...issue.unreadDeployments.map((ref) => `deployment-unread:${ref}`),
  ];
  if (unread.length > 0) return item("unknown", unread);
  if (issue.failedOnce) return item("fleet-recoverable", ["failed-once"]);
  return item("in-progress", []);
}

const emptyCounts = (): Record<CensusClass, number> => ({
  "fleet-recoverable": 0,
  "dependency-external": 0,
  "human-authority": 0,
  "in-progress": 0,
  "unknown": 0,
});

/** Build the census from the evidence the completion report already holds. */
export function buildCompletionCensus(
  input: PrCompletionInput,
): CompletionCensus {
  const keyOf = (repo: string, number: number) => `${repo}#${number}`;
  const openBlockers = new Map<string, Set<string>>();
  for (const blocker of input.blockers) {
    if (blocker.endedAt !== null) continue;
    const key = keyOf(blocker.repo, blocker.prNumber);
    const names = openBlockers.get(key) ?? new Set<string>();
    openBlockers.set(key, names.add(blocker.blocker));
  }

  // The report has already refused conflicting observations of one PR.
  const prs = [
    ...new Map(input.prs.map((pr) => [keyOf(pr.repo, pr.number), pr])).values(),
  ];
  const items: CensusItem[] = [];
  const outstandingPrs = emptyCounts();
  for (const pr of prs) {
    if (pr.state !== "open") continue;
    const names = openBlockers.get(keyOf(pr.repo, pr.number)) ?? new Set();
    const others = [...names].filter((name) => name !== "needs-human").sort();
    let cls: CensusClass;
    let reasons: string[];
    if (pr.ownerGated === true && pr.ownerGateVerified === true) {
      cls = "human-authority";
      reasons = [`owner-hold:${pr.ownerGateEvidence?.reason ?? "verified"}`];
    } else if (names.has("needs-human")) {
      cls = "unknown";
      reasons = ["needs-human-label", ...others];
    } else {
      cls = others.length > 0 ? "fleet-recoverable" : "in-progress";
      reasons = others;
    }
    outstandingPrs[cls]++;
    items.push({
      kind: "pr",
      repo: pr.repo,
      number: pr.number,
      class: cls,
      reasons,
    });
  }

  let outstandingIssues: CompletionCensus["outstandingIssues"] = null;
  if (input.outstandingIssues !== undefined) {
    outstandingIssues = emptyCounts();
    for (const issue of input.outstandingIssues) {
      const item = classifyOutstandingIssue(issue);
      outstandingIssues[item.class]++;
      items.push(item);
    }
  }
  const rank = (item: CensusItem) => CENSUS_CLASSES.indexOf(item.class);
  items.sort((a, b) =>
    rank(a) - rank(b) || a.repo.localeCompare(b.repo) || a.number - b.number
  );
  return {
    completedIssues: input.issueCompletions
      ? new Set(
        input.issueCompletions.records.map((r) => keyOf(r.repo, r.number)),
      ).size
      : null,
    mergedPrs: prs.filter((pr) => pr.state === "merged").length,
    outstandingIssues,
    outstandingPrs,
    items,
  };
}
