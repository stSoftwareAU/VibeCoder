/** Read-only accounting for unattended fleet PR completion (Issue #4658). */

import type { AuditEntry } from "./audit_entry.ts";
import {
  buildIssueCompletionMetrics,
  type IssueCompletionEvidence,
} from "./issue_completion_metrics.ts";
import {
  buildCompletionCensus,
  type CompletionCensus,
  type OutstandingIssue,
} from "./completion_census.ts";
import {
  buildProviderPairingReport,
  type ProviderPairingReport,
  type PrProviderEvidence,
} from "./pr_provider_pairing.ts";
import type { WorkerConfig } from "../types.ts";
import { isIssueExecutorSplitEnabled } from "./issue_executor_split.ts";
import { resolveIssueSubAgentTier } from "./issue_sub_agent_tier.ts";

/** Run conclusions that count as failed; a cancellation is not a failure. */
export const FAILED_RUN_CONCLUSIONS: ReadonlySet<string> = new Set([
  "failure",
  "timed_out",
  "action_required",
]);

export type PrState = "open" | "merged" | "closed";
export type PrActionKind =
  | "implementation"
  | "repair"
  | "milestone"
  | "branch-update"
  | "review"
  | "dismissal"
  | "merge-arm"
  | "merge"
  | "unknown";

export interface PrCompletionRecord {
  repo: string;
  number: number;
  createdAt: string;
  baseRef: string;
  defaultBranch: string;
  headRef: string;
  headSha: string;
  state: PrState;
  mergedAt: string | null;
  closedAt?: string | null;
  observedAt?: string;
  milestone?: boolean;
  rollupRoot?: string;
  ownerGated?: boolean;
  ownerGateVerified?: boolean;
  /** Current reviewer hold verified against a fleet audit action. */
  ownerGateEvidence?: {
    reviewId: string;
    actionId: string;
    headSha: string;
    timestamp: string;
    reason: "product-contract" | "repository-policy";
    detail: string;
  };
  eligible?: boolean;
  actionsComplete: boolean;
}

export interface TrustedPrAction {
  actionId: string;
  runId: string;
  component: string;
  repo: string;
  prNumber: number;
  headSha?: string;
  deliveredCommits?: string[];
  /** GitHub events this verified audit action was matched to. */
  githubEvents?: Array<{ kind: PrActionKind; id: string; headSha?: string }>;
  kind: PrActionKind;
  timestamp: string;
  outcome: "confirmed" | "failed" | "unknown";
  actor: "fleet" | "human" | "unknown";
  verified: boolean;
}

export interface PrCompletionInput {
  /** Optional additive study evidence; absent in legacy snapshots. */
  reviewStudyEvidence?:
    import("./scoped_review_measurement.ts").ReviewStudyEvidence;
  issueCompletions?: IssueCompletionEvidence;
  /** Open, approved issues at observation; absent when not collected. */
  outstandingIssues?: OutstandingIssue[];
  cohort: { start: string; end: string; observedAt: string };
  prs: PrCompletionRecord[];
  actions: TrustedPrAction[];
  /** Recorded provider per piece of work; absent on older snapshots. */
  providerEvidence?: PrProviderEvidence[];
  /** Repositories whose cohort exceeded the collection cap; absent means none. */
  truncatedRepos?: string[];
  /** PRs still open that were created before `cohort.start`. */
  openPrsBeforeCohort?: number;
  blockers: Array<{
    repo: string;
    prNumber: number;
    blocker: string;
    startedAt: string;
    endedAt: string | null;
  }>;
  ciRuns: Array<{
    repo: string;
    prNumber: number;
    runId: string;
    durationMinutes: number | null;
    /** Additive fields; older snapshots contain check runs only. */
    kind?: "check_run" | "workflow_run" | "job";
    headSha?: string;
    attempt?: number;
    workflowRunId?: string;
    workflowId?: string;
    workflowName?: string;
    outcome?: string | null;
    durationSeconds?: number | null;
    startedAt?: string | null;
    completedAt?: string | null;
  }>;
  /** PRs whose CI history was truncated during collection. */
  ciIncompletePrs?: Array<{ repo: string; prNumber: number }>;
  regressions: Array<{
    repo: string;
    prNumber: number;
    detectedAt: string;
    resolved: boolean;
    source?: "revert" | "post_merge_ci";
  }>;
  deployments: Array<{
    component: string;
    hostId?: string;
    revision?: string;
    policyFingerprint?: string;
    observedAt: string;
  }>;
  expectedDeployment: {
    components: string[];
    inventory?: Array<{ hostId: string; component: string }>;
    inventoryComplete?: boolean;
    revision: string;
    policyFingerprint: string;
    maxHeartbeatAgeHours: number;
  };
  rollout?: {
    verifiedAt: string;
    discoveryEvidenceComplete?: boolean;
    strandedPrs: Array<{
      repo: string;
      prNumber: number;
      eligible: boolean;
      discovered?: boolean;
      eligibilityConfirmed?: boolean;
      processed?: boolean;
    }>;
  };
}

export interface PrCompletionReport {
  issueThroughput?: ReturnType<typeof buildIssueCompletionMetrics>;
  cohort: {
    start: string;
    end: string;
    observedAt: string;
    prCount: number;
    duplicateObservations: number;
    mergedPrs: number;
    openPrs: number;
    ageingOpenPrs: number;
    closedUnmergedPrs: number;
    ownerGatedPrs: number;
    unverifiedOwnerGateLabels: number;
  };
  completion: {
    eligiblePrs: number;
    unattendedWithin24Hours: number | null;
    unattendedMerged: number;
    humanAssistedMerged: number;
    unknownMerged: number;
  };
  timings: {
    medianMergeHours: number | null;
    p90MergeHours: number | null;
  };
  delivery: {
    defaultBranchChanges: number;
    milestonePrs: number;
    intermediateRollupPrs: number;
    reviewRounds: number;
    fixRounds: number;
    ciRuns: number;
    ciMinutes: number | null;
    ciWorkflowRuns: number;
    ciChecks: number;
    ciJobs: number;
    ciJobMinutes: number | null;
    ciRunsPerDeliveredChange: number | null;
    ciMinutesPerDeliveredChange: number | null;
  };
  waiting: {
    observedAt: string;
    intervals: Record<string, { count: number; seconds: number }>;
    openIntervals: number;
    ciFailureComplete: boolean;
  };
  /** What is finished, and why the rest is not (Issue #5989). */
  census: CompletionCensus;
  /** Which provider wrote and which reviewed each PR (Issue #5846). */
  providerPairing: ProviderPairingReport;
  ownerOnlyExceptions: Array<{
    repo: string;
    prNumber: number;
    state: PrState;
    /** Absent on legacy snapshots that only recorded the verified boolean. */
    evidence?: PrCompletionRecord["ownerGateEvidence"];
  }>;
  regressions: {
    postMergeCiComplete: boolean;
    observed: number;
    unresolved: number;
    attributed: number;
    unattributed: number;
  };
  deployment: {
    status: "verified" | "degraded";
    observedAt: string;
    expectedComponents: string[];
    missingComponents: string[];
    staleComponents: string[];
    mismatchedComponents: string[];
    mixedRevisions: string[];
    mixedPolicies: string[];
    expectedHostComponents: string[];
    missingHostComponents: string[];
    staleHostComponents: string[];
    mismatchedHostComponents: string[];
  };
  rollout: {
    eligibleStrandedPrs: number;
    discoveredPrs: number;
    eligibleEventPrs: number;
    rediscoveredPrs: number;
    processedPrs: number;
    notRediscoveredPrs: number;
    unknownDiscoveryPrs: number;
  };
  targetEvaluation: {
    status: "pending" | "met" | "not_met" | "unavailable";
    target: 0.9;
    windowStart: string | null;
    windowEnd: string | null;
    eligiblePrs: number;
    unattendedWithin24Hours: number | null;
  };
  coverage: {
    unknownPrHistory: number;
    unlinkedActions: number;
    unknownCiDurations: number;
    deliveredChangesWithoutCiData: number;
    excludedPrs: number;
    incompleteObservationWindow: boolean;
    /** Repositories whose cohort was cut at the collection cap. */
    truncatedRepos: string[];
    /** PRs still open at observation that predate the cohort window. */
    openPrsBeforeCohort: number;
  };
}

/** The repository pattern every PR observation must satisfy. */
export const PR_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** Numeric GitHub user ids configured as affirmative human-action evidence. */
export const ACTOR_ID_PATTERN = /^\d{1,20}$/;

const keyOf = (repo: string, number: number) => `${repo}#${number}`;

/** Convert only PR-linked journal entries; the caller supplies chain integrity. */
export function prActionsFromAuditJournal(
  entries: readonly AuditEntry[],
  chainVerified: boolean,
): TrustedPrAction[] {
  return entries.flatMap((entry) => {
    if (
      !entry.actionId || !entry.repo || !entry.prNumber || !entry.actionKind
    ) return [];
    return [{
      actionId: entry.actionId,
      runId: entry.runId,
      component: entry.component ?? "unknown",
      repo: entry.repo,
      prNumber: entry.prNumber,
      ...(entry.headSha ? { headSha: entry.headSha } : {}),
      ...(entry.deliveredCommits !== undefined
        ? { deliveredCommits: entry.deliveredCommits }
        : {}),
      kind: entry.actionKind,
      timestamp: entry.timestamp,
      outcome: entry.outcome === "success" ? "confirmed" : "failed",
      actor: chainVerified && entry.component !== undefined &&
          entry.component !== "unknown"
        ? "fleet"
        : "unknown",
      verified: chainVerified && entry.component !== undefined &&
        entry.component !== "unknown",
    }];
  });
}

/** A UTC (Z) ISO timestamp as epoch milliseconds; throws naming `field`. */
export function timestamp(value: string, field: string): number {
  const time = Date.parse(value);
  if (!Number.isFinite(time) || !/^\d{4}-\d\d-\d\dT.*Z$/.test(value)) {
    throw new Error(`${field} must be an ISO timestamp in UTC (Z)`);
  }
  return time;
}

function requireBoolean(value: unknown, field: string): void {
  if (typeof value !== "boolean") throw new Error(`${field} must be a boolean`);
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2
    ? values[mid]!
    : (values[mid - 1]! + values[mid]!) / 2;
}

function percentile90(values: number[]): number | null {
  if (values.length === 0) return null;
  values.sort((a, b) => a - b);
  return values[Math.ceil(values.length * 0.9) - 1]!;
}

function deploymentReport(
  input: PrCompletionInput,
): PrCompletionReport["deployment"] {
  const { expectedDeployment: expected, cohort } = input;
  if (!/^[0-9a-f]{64}$/.test(expected.policyFingerprint)) {
    throw new Error(
      "expectedDeployment.policyFingerprint must be a SHA-256 fingerprint",
    );
  }
  if (
    expected.components.length === 0 ||
    new Set(expected.components).size !== expected.components.length ||
    expected.components.some((component) =>
      !/^[a-z][a-z0-9_-]{0,31}$/.test(component)
    )
  ) {
    throw new Error(
      "expectedDeployment.components must be unique component identifiers",
    );
  }
  if (
    !Number.isFinite(expected.maxHeartbeatAgeHours) ||
    expected.maxHeartbeatAgeHours <= 0
  ) {
    throw new Error("expectedDeployment.maxHeartbeatAgeHours must be positive");
  }
  const observedAt = timestamp(cohort.observedAt, "cohort.observedAt");
  const byComponent = new Map<string, typeof input.deployments>();
  for (const deployment of input.deployments) {
    timestamp(deployment.observedAt, "deployment.observedAt");
    if (
      deployment.hostId !== undefined &&
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(deployment.hostId)
    ) throw new Error("deployment.hostId must be a host identifier");
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(deployment.component)) {
      throw new Error("deployment.component must be a component identifier");
    }
    if (
      deployment.policyFingerprint !== undefined &&
      !/^[0-9a-f]{64}$/.test(deployment.policyFingerprint)
    ) {
      throw new Error(
        "deployment.policyFingerprint must be a SHA-256 fingerprint",
      );
    }
    const rows = byComponent.get(deployment.component) ?? [];
    rows.push(deployment);
    byComponent.set(deployment.component, rows);
  }
  const missingComponents = expected.components.filter((component) =>
    !byComponent.has(component)
  ).sort();
  const staleComponents: string[] = [];
  const mismatchedComponents: string[] = [];
  const mixedRevisions: string[] = [];
  const mixedPolicies: string[] = [];
  for (const component of expected.components) {
    const rows = byComponent.get(component) ?? [];
    if (!rows.length) continue;
    const latest = rows.reduce((a, b) =>
      timestamp(a.observedAt, "deployment.observedAt") >
          timestamp(b.observedAt, "deployment.observedAt")
        ? a
        : b
    );
    if (
      observedAt - timestamp(latest.observedAt, "deployment.observedAt") >
        expected.maxHeartbeatAgeHours * 3_600_000
    ) staleComponents.push(component);
    if (
      latest.revision !== expected.revision ||
      latest.policyFingerprint !== expected.policyFingerprint
    ) mismatchedComponents.push(component);
    if (new Set(rows.map((row) => row.revision)).size > 1) {
      mixedRevisions.push(component);
    }
    if (new Set(rows.map((row) => row.policyFingerprint)).size > 1) {
      mixedPolicies.push(component);
    }
  }
  const expectedHostComponents = (expected.inventory ?? []).map((item) =>
    `${item.hostId}/${item.component}`
  ).sort();
  const missingHostComponents: string[] = [];
  const staleHostComponents: string[] = [];
  const mismatchedHostComponents: string[] = [];
  if (expected.inventory !== undefined) {
    const seen = new Set<string>();
    for (const item of expected.inventory) {
      if (
        !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(item.hostId) ||
        !expected.components.includes(item.component)
      ) {
        throw new Error(
          "expectedDeployment.inventory has an invalid host/component",
        );
      }
      const key = `${item.hostId}/${item.component}`;
      if (seen.has(key)) {
        throw new Error("expectedDeployment.inventory entries must be unique");
      }
      seen.add(key);
      const rows = input.deployments.filter((row) =>
        row.hostId === item.hostId && row.component === item.component
      );
      if (rows.length === 0) {
        missingHostComponents.push(key);
        continue;
      }
      const latest = rows.reduce((a, b) =>
        timestamp(a.observedAt, "deployment.observedAt") >
            timestamp(b.observedAt, "deployment.observedAt")
          ? a
          : b
      );
      if (
        observedAt - timestamp(latest.observedAt, "deployment.observedAt") >
          expected.maxHeartbeatAgeHours * 3_600_000
      ) staleHostComponents.push(key);
      if (
        latest.revision !== expected.revision ||
        latest.policyFingerprint !== expected.policyFingerprint
      ) mismatchedHostComponents.push(key);
    }
  }
  if (
    expected.inventoryComplete === false || expected.inventory === undefined
  ) {
    missingHostComponents.push("inventory");
  }
  return {
    status: missingComponents.length || staleComponents.length ||
        mismatchedComponents.length || mixedRevisions.length ||
        mixedPolicies.length || missingHostComponents.length ||
        staleHostComponents.length || mismatchedHostComponents.length
      ? "degraded"
      : "verified",
    observedAt: cohort.observedAt,
    expectedComponents: [...expected.components].sort(),
    missingComponents,
    staleComponents: staleComponents.sort(),
    mismatchedComponents: mismatchedComponents.sort(),
    mixedRevisions: mixedRevisions.sort(),
    mixedPolicies: mixedPolicies.sort(),
    expectedHostComponents,
    missingHostComponents: missingHostComponents.sort(),
    staleHostComponents: staleHostComponents.sort(),
    mismatchedHostComponents: mismatchedHostComponents.sort(),
  };
}

/** Build a dated report. Actor logins are deliberately never consulted. */
export function buildPrCompletionReport(
  input: PrCompletionInput,
): PrCompletionReport {
  const start = timestamp(input.cohort.start, "cohort.start");
  const end = timestamp(input.cohort.end, "cohort.end");
  const observedAt = timestamp(input.cohort.observedAt, "cohort.observedAt");
  if (start >= end || observedAt < start) {
    throw new Error(
      "cohort timestamps must satisfy start < end and observedAt >= start",
    );
  }
  const truncatedRepos = input.truncatedRepos ?? [];
  if (
    !Array.isArray(truncatedRepos) ||
    truncatedRepos.some((repo) => typeof repo !== "string")
  ) {
    throw new Error("truncatedRepos must be a list of repositories");
  }

  const openPrsBeforeCohort = input.openPrsBeforeCohort ?? 0;
  if (!Number.isSafeInteger(openPrsBeforeCohort) || openPrsBeforeCohort < 0) {
    throw new Error("openPrsBeforeCohort must be a non-negative integer");
  }

  const unique = new Map<string, PrCompletionRecord>();
  let duplicateObservations = 0;
  for (const pr of input.prs) {
    if (!PR_REPO_PATTERN.test(pr.repo)) {
      throw new Error("PR repo must be owner/name");
    }
    if (!Number.isSafeInteger(pr.number) || pr.number < 1) {
      throw new Error(`PR ${pr.repo} number must be positive`);
    }
    requireBoolean(
      pr.actionsComplete,
      `PR ${pr.repo}#${pr.number}.actionsComplete`,
    );
    if (pr.eligible !== undefined) requireBoolean(pr.eligible, "PR eligible");
    if (pr.ownerGated !== undefined) {
      requireBoolean(pr.ownerGated, "PR ownerGated");
    }
    if (pr.ownerGateVerified !== undefined) {
      requireBoolean(pr.ownerGateVerified, "PR ownerGateVerified");
    }
    const createdAt = timestamp(
      pr.createdAt,
      `PR ${pr.repo}#${pr.number}.createdAt`,
    );
    if (createdAt < start || createdAt >= end) continue;
    if (!["open", "merged", "closed"].includes(pr.state)) {
      throw new Error(`PR ${pr.repo}#${pr.number} has an unsupported state`);
    }
    const key = keyOf(pr.repo, pr.number);
    const previous = unique.get(key);
    if (previous) {
      duplicateObservations++;
      const previousAt = timestamp(
        previous.observedAt ?? previous.createdAt,
        `PR ${key}.observedAt`,
      );
      const currentAt = timestamp(
        pr.observedAt ?? pr.createdAt,
        `PR ${key}.observedAt`,
      );
      if (currentAt > previousAt) unique.set(key, pr);
      continue;
    }
    unique.set(key, pr);
  }
  const prs = [...unique.values()];
  const excludedPrs = prs.filter((pr) => pr.eligible === false).length;
  const prMap = new Map(prs.map((pr) => [keyOf(pr.repo, pr.number), pr]));
  const actionIds = new Set<string>();
  let unlinkedActions = 0;
  const actionsByPr = new Map<string, TrustedPrAction[]>();
  for (const action of input.actions) {
    if (
      !action.actionId || !action.runId || !action.repo || !action.component
    ) {
      throw new Error("PR action requires actionId, runId, repo and component");
    }
    if (!Number.isSafeInteger(action.prNumber) || action.prNumber < 1) {
      throw new Error("PR action number must be positive");
    }
    if (
      !([
        "implementation",
        "repair",
        "milestone",
        "branch-update",
        "review",
        "dismissal",
        "merge-arm",
        "merge",
        "unknown",
      ] as const).includes(action.kind)
    ) {
      throw new Error(`PR action ${action.actionId} has an unsupported kind`);
    }
    if (!(["fleet", "human", "unknown"] as const).includes(action.actor)) {
      throw new Error(`PR action ${action.actionId} has an unsupported actor`);
    }
    if (
      !(["confirmed", "failed", "unknown"] as const).includes(action.outcome)
    ) {
      throw new Error(
        `PR action ${action.actionId} has an unsupported outcome`,
      );
    }
    requireBoolean(action.verified, `PR action ${action.actionId}.verified`);
    timestamp(action.timestamp, `PR action ${action.actionId}.timestamp`);
    if (actionIds.has(action.actionId)) continue;
    actionIds.add(action.actionId);
    const key = keyOf(action.repo, action.prNumber);
    // Linked by repository and number alone: an action recorded at an earlier
    // head is part of the PR's history, so its head SHA never drops it.
    if (!prMap.has(key)) {
      unlinkedActions++;
      continue;
    }
    const rows = actionsByPr.get(key) ?? [];
    rows.push(action);
    actionsByPr.set(key, rows);
  }

  const mergeHours: number[] = [];
  let mergedPrs = 0,
    openPrs = 0,
    ageingOpenPrs = 0,
    closedUnmergedPrs = 0,
    ownerGatedPrs = 0,
    unverifiedOwnerGateLabels = 0;
  let unattendedMerged = 0,
    humanAssistedMerged = 0,
    unknownMerged = 0,
    eligiblePrs = 0,
    within24 = 0;
  let milestonePrs = 0,
    defaultBranchChanges = 0,
    intermediateRollupPrs = 0,
    reviewRounds = 0,
    fixRounds = 0;
  const deliveredKeys = new Set<string>();
  const issueAttribution = new Map<
    string,
    "unattended" | "human" | "unknown"
  >();
  const pRsByKey = new Map(prs.map((pr) => [keyOf(pr.repo, pr.number), pr]));
  for (const pr of prs) {
    const key = keyOf(pr.repo, pr.number);
    const age = (observedAt - timestamp(pr.createdAt, "PR createdAt")) /
      3_600_000;
    if (pr.state === "merged") {
      mergedPrs++;
      if (!pr.mergedAt) throw new Error(`merged PR ${key} is missing mergedAt`);
      const hours = (timestamp(pr.mergedAt, `PR ${key}.mergedAt`) -
        timestamp(pr.createdAt, `PR ${key}.createdAt`)) / 3_600_000;
      if (hours < 0) throw new Error(`merged PR ${key} merged before creation`);
      mergeHours.push(hours);
    } else if (pr.state === "open") {
      openPrs++;
      if (age >= 24) ageingOpenPrs++;
    } else closedUnmergedPrs++;
    const ownerGated = pr.ownerGated === true && pr.ownerGateVerified === true;
    if (ownerGated) ownerGatedPrs++;
    else if (pr.ownerGated === true) unverifiedOwnerGateLabels++;
    if (pr.eligible !== false && !ownerGated) eligiblePrs++;

    const actions = actionsByPr.get(key) ?? [];
    for (const action of actions) {
      if (action.outcome !== "confirmed") continue;
      if (action.kind === "review") reviewRounds++;
      if (action.kind === "repair") fixRounds++;
    }
    if (pr.state === "merged") {
      const verifiedHuman = actions.some((action) =>
        action.verified && action.outcome === "confirmed" &&
        action.actor === "human"
      );
      const historyVerified = pr.actionsComplete &&
        actions.every((action) =>
          action.verified && action.actor !== "unknown" &&
          (action.outcome === "confirmed" ||
            (action.actor === "fleet" && action.outcome === "failed"))
        );
      const hasVerifiedMerge = actions.some((action) =>
        action.kind === "merge" && action.verified &&
        action.actor === "fleet" && action.outcome === "confirmed"
      );
      const hasVerifiedImplementation = actions.some((action) =>
        (action.kind === "implementation" || action.kind === "repair" ||
          action.kind === "milestone") &&
        action.verified && action.actor === "fleet" &&
        action.outcome === "confirmed"
      );
      const verifiedUnattended = historyVerified && hasVerifiedImplementation &&
        hasVerifiedMerge && !verifiedHuman && actions.every((action) =>
          action.actor === "fleet"
        );
      issueAttribution.set(
        key,
        verifiedHuman ? "human" : verifiedUnattended ? "unattended" : "unknown",
      );
      if (verifiedHuman) humanAssistedMerged++;
      else if (!historyVerified) unknownMerged++;
      else if (verifiedUnattended) {
        unattendedMerged++;
        if (
          pr.eligible !== false && !ownerGated &&
          mergeHours[mergeHours.length - 1]! <= 24
        ) within24++;
      } else unknownMerged++;
    }

    if (pr.milestone === true || pr.baseRef.startsWith("milestone/")) {
      milestonePrs++;
    }
    if (
      pr.state === "merged" && pr.rollupRoot && pr.rollupRoot !== key &&
      pRsByKey.has(pr.rollupRoot)
    ) intermediateRollupPrs++;
    if (
      pr.state === "merged" && pr.baseRef === pr.defaultBranch &&
      pr.milestone !== true
    ) {
      if (
        pr.rollupRoot && pr.rollupRoot !== key && pRsByKey.has(pr.rollupRoot)
      ) {
        // Intermediate syncs are activity, not another delivered change.
      } else {
        const root = pr.rollupRoot ?? key;
        const rootPr = pRsByKey.get(root);
        if (
          !rootPr ||
          rootPr.state === "merged" && rootPr.baseRef === rootPr.defaultBranch
        ) deliveredKeys.add(root);
      }
    }
  }
  for (const pr of prs) {
    if (
      pr.state === "merged" && pr.baseRef === pr.defaultBranch &&
      pr.milestone !== true && pr.rollupRoot &&
      pr.rollupRoot !== keyOf(pr.repo, pr.number)
    ) {
      const root = pRsByKey.get(pr.rollupRoot);
      if (root?.state === "merged" && root.baseRef === root.defaultBranch) {
        deliveredKeys.add(pr.rollupRoot);
      }
    }
  }
  defaultBranchChanges = deliveredKeys.size;
  const incompleteCi = new Set(
    (input.ciIncompletePrs ?? []).map((pr) => keyOf(pr.repo, pr.prNumber)),
  );
  const incompleteDelivered = new Set(
    prs.filter((pr) =>
      incompleteCi.has(keyOf(pr.repo, pr.number)) && pr.state === "merged" &&
      pr.baseRef === pr.defaultBranch && pr.milestone !== true
    ).map((pr) => pr.rollupRoot ?? keyOf(pr.repo, pr.number)),
  );
  const incompleteMerged = prs.some((pr) =>
    pr.state === "merged" && incompleteCi.has(keyOf(pr.repo, pr.number))
  );

  for (const run of input.ciRuns) {
    if (!run.runId || !Number.isSafeInteger(run.prNumber) || run.prNumber < 1) {
      throw new Error("CI run requires a run id and positive PR number");
    }
    if (
      run.durationMinutes !== null &&
      (!Number.isFinite(run.durationMinutes) || run.durationMinutes < 0)
    ) {
      throw new Error(`CI run ${run.runId} has an invalid duration`);
    }
    if (
      run.durationSeconds !== undefined && run.durationSeconds !== null &&
      (!Number.isFinite(run.durationSeconds) || run.durationSeconds < 0)
    ) {
      throw new Error(`CI run ${run.runId} has an invalid durationSeconds`);
    }
  }
  const ciById = new Map<string, (typeof input.ciRuns)[number]>();
  for (const run of input.ciRuns) {
    if (!deliveredKeys.has(keyOf(run.repo, run.prNumber))) continue;
    const kind = run.kind ?? "check_run";
    const identity = `${run.repo}:${kind}:${run.runId}:${run.attempt ?? 1}`;
    if (!ciById.has(identity)) ciById.set(identity, run);
  }
  const ciRows = [...ciById.values()];
  const workflowRows = ciRows.filter((run) => run.kind === "workflow_run");
  const checkRows = ciRows.filter((run) =>
    run.kind === undefined || run.kind === "check_run"
  );
  const jobRows = ciRows.filter((run) => run.kind === "job");
  // Workflow checks/jobs describe the same work. Retain check-only heads even
  // when another delivered PR (or an earlier head) has workflow evidence.
  const workflowHeads = new Set(
    workflowRows.map((run) =>
      `${keyOf(run.repo, run.prNumber)}:${run.headSha ?? ""}`
    ),
  );
  const primaryCiRows = [
    ...workflowRows,
    ...checkRows.filter((run) =>
      !workflowHeads.has(
        `${keyOf(run.repo, run.prNumber)}:${run.headSha ?? ""}`,
      )
    ),
  ];
  const durationMinutes = (run: (typeof input.ciRuns)[number]) =>
    run.durationSeconds !== undefined
      ? run.durationSeconds === null ? null : run.durationSeconds / 60
      : run.durationMinutes;
  const knownCi = primaryCiRows.flatMap((run) => {
    const duration = durationMinutes(run);
    return duration !== null && Number.isFinite(duration) && duration >= 0
      ? [duration]
      : [];
  });
  const knownJobMinutes = jobRows.flatMap((run) => {
    const duration = durationMinutes(run);
    return duration !== null && Number.isFinite(duration) && duration >= 0
      ? [duration]
      : [];
  });
  const waiting: PrCompletionReport["waiting"] = {
    observedAt: input.cohort.observedAt,
    intervals: {},
    openIntervals: 0,
    ciFailureComplete: incompleteCi.size === 0,
  };
  for (const blocker of input.blockers) {
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(blocker.blocker)) {
      throw new Error("blocker must be a bounded lowercase identifier");
    }
    const began = timestamp(blocker.startedAt, "blocker.startedAt");
    const ended = blocker.endedAt === null
      ? observedAt
      : timestamp(blocker.endedAt, "blocker.endedAt");
    if (ended < began) throw new Error("blocker ended before it started");
    if (blocker.endedAt === null) waiting.openIntervals++;
    const aggregate = waiting.intervals[blocker.blocker] ??
      { count: 0, seconds: 0 };
    aggregate.count++;
    aggregate.seconds += (ended - began) / 1000;
    waiting.intervals[blocker.blocker] = aggregate;
  }
  const regressionRows = input.regressions.filter((regression) =>
    timestamp(regression.detectedAt, "regression.detectedAt") >= start &&
    timestamp(regression.detectedAt, "regression.detectedAt") < observedAt
  );
  for (const regression of input.regressions) {
    requireBoolean(regression.resolved, "regression.resolved");
  }
  const attributed =
    regressionRows.filter((row) => prMap.has(keyOf(row.repo, row.prNumber)))
      .length;
  const deployment = deploymentReport(input);
  const incompleteObservationWindow = observedAt < end;
  const stranded = input.rollout?.strandedPrs ?? [];
  const discoveryComplete = input.rollout?.discoveryEvidenceComplete === true;
  const discoveredPrs = discoveryComplete
    ? stranded.filter((pr) => pr.eligible && pr.discovered).length
    : 0;
  const rollout = {
    eligibleStrandedPrs: stranded.filter((pr) => pr.eligible).length,
    discoveredPrs,
    rediscoveredPrs: discoveredPrs,
    eligibleEventPrs: discoveryComplete
      ? stranded.filter((pr) => pr.eligible && pr.eligibilityConfirmed).length
      : 0,
    processedPrs: discoveryComplete
      ? stranded.filter((pr) => pr.eligible && pr.processed).length
      : 0,
    notRediscoveredPrs: discoveryComplete
      ? stranded.filter((pr) => pr.eligible && !pr.discovered).length
      : 0,
    unknownDiscoveryPrs: discoveryComplete
      ? 0
      : stranded.filter((pr) => pr.eligible).length,
  };
  let targetEvaluation: PrCompletionReport["targetEvaluation"] = {
    status: "pending",
    target: 0.9,
    windowStart: null,
    windowEnd: null,
    eligiblePrs: 0,
    unattendedWithin24Hours: null,
  };
  if (input.rollout) {
    const rolloutStart = timestamp(
      input.rollout.verifiedAt,
      "rollout.verifiedAt",
    );
    const rolloutEnd = rolloutStart + 14 * 86_400_000;
    const startText = new Date(rolloutStart).toISOString();
    const endText = new Date(rolloutEnd).toISOString();
    const evaluationPrs = prs.filter((pr) => {
      const createdAt = timestamp(pr.createdAt, "PR createdAt");
      return createdAt >= rolloutStart && createdAt < rolloutEnd &&
        pr.eligible !== false &&
        !(pr.ownerGated === true && pr.ownerGateVerified === true);
    });
    const successful = evaluationPrs.filter((pr) => {
      if (pr.state !== "merged" || !pr.mergedAt || !pr.actionsComplete) {
        return false;
      }
      const actions = actionsByPr.get(keyOf(pr.repo, pr.number)) ?? [];
      const human = actions.some((action) =>
        action.verified && action.outcome === "confirmed" &&
        action.actor === "human"
      );
      const implementation = actions.some((action) =>
        (action.kind === "implementation" || action.kind === "repair" ||
          action.kind === "milestone") &&
        action.verified && action.actor === "fleet" &&
        action.outcome === "confirmed"
      );
      const merge = actions.some((action) =>
        action.kind === "merge" &&
        action.verified && action.actor === "fleet" &&
        action.outcome === "confirmed"
      );
      const verified = actions.length > 0 &&
        actions.every((action) =>
          action.verified && action.actor === "fleet" &&
          (action.outcome === "confirmed" || action.outcome === "failed")
        );
      return !human && verified && implementation && merge &&
        timestamp(pr.mergedAt, "PR mergedAt") -
              timestamp(pr.createdAt, "PR createdAt") <= 86_400_000;
    }).length;
    const windowClosed = observedAt >= rolloutEnd;
    const ready = deployment.status === "verified" && discoveryComplete;
    targetEvaluation = {
      status: !windowClosed
        ? "pending"
        : !ready
        ? "unavailable"
        : evaluationPrs.length === 0
        ? "unavailable"
        : successful / evaluationPrs.length >= 0.9
        ? "met"
        : "not_met",
      target: 0.9,
      windowStart: startText,
      windowEnd: endText,
      eligiblePrs: evaluationPrs.length,
      unattendedWithin24Hours: evaluationPrs.length
        ? successful / evaluationPrs.length
        : null,
    };
  }
  return {
    ...(input.issueCompletions
      ? {
        issueThroughput: buildIssueCompletionMetrics(input, issueAttribution),
      }
      : {}),
    cohort: {
      ...input.cohort,
      prCount: prs.length,
      duplicateObservations,
      mergedPrs,
      openPrs,
      ageingOpenPrs,
      closedUnmergedPrs,
      ownerGatedPrs,
      unverifiedOwnerGateLabels,
    },
    completion: {
      eligiblePrs,
      unattendedWithin24Hours: eligiblePrs ? within24 / eligiblePrs : null,
      unattendedMerged,
      humanAssistedMerged,
      unknownMerged,
    },
    timings: {
      medianMergeHours: median([...mergeHours]),
      p90MergeHours: percentile90([...mergeHours]),
    },
    delivery: {
      defaultBranchChanges,
      milestonePrs,
      intermediateRollupPrs,
      reviewRounds,
      fixRounds,
      ciRuns: primaryCiRows.length,
      ciMinutes: knownCi.length === primaryCiRows.length &&
          (primaryCiRows.length > 0 || defaultBranchChanges === 0)
        ? knownCi.reduce((sum, value) => sum + value, 0)
        : null,
      ciWorkflowRuns: workflowRows.length,
      ciChecks: checkRows.length,
      ciJobs: jobRows.length,
      ciJobMinutes: knownJobMinutes.length === jobRows.length &&
          (jobRows.length > 0 || defaultBranchChanges === 0)
        ? knownJobMinutes.reduce((sum, value) => sum + value, 0)
        : null,
      ciRunsPerDeliveredChange:
        incompleteDelivered.size === 0 && defaultBranchChanges &&
          primaryCiRows.length
          ? primaryCiRows.length / defaultBranchChanges
          : null,
      ciMinutesPerDeliveredChange:
        incompleteDelivered.size === 0 && defaultBranchChanges &&
          primaryCiRows.length && knownCi.length === primaryCiRows.length
          ? knownCi.reduce((sum, value) => sum + value, 0) /
            defaultBranchChanges
          : null,
    },
    waiting,
    census: buildCompletionCensus({ ...input, prs }),
    providerPairing: buildProviderPairingReport(
      prs.map((pr) => {
        const done = (kind: PrActionKind) =>
          (actionsByPr.get(keyOf(pr.repo, pr.number)) ?? []).filter((action) =>
            action.kind === kind && action.verified &&
            action.actor === "fleet" && action.outcome === "confirmed"
          ).length;
        return {
          repo: pr.repo,
          prNumber: pr.number,
          repairs: done("repair"),
          reviews: done("review"),
        };
      }),
      input.providerEvidence ?? [],
    ),
    ownerOnlyExceptions: prs.filter((pr) =>
      pr.ownerGated === true && pr.ownerGateVerified === true
    ).map((pr) => ({
      repo: pr.repo,
      prNumber: pr.number,
      state: pr.state,
      ...(pr.ownerGateEvidence !== undefined
        ? { evidence: pr.ownerGateEvidence }
        : {}),
    })),
    regressions: {
      postMergeCiComplete: !incompleteMerged,
      observed: regressionRows.length,
      unresolved: regressionRows.filter((row) => !row.resolved).length,
      attributed,
      unattributed: regressionRows.length - attributed,
    },
    deployment,
    rollout,
    targetEvaluation,
    coverage: {
      unknownPrHistory: prs.filter((pr) =>
        !pr.actionsComplete ||
        !(actionsByPr.get(keyOf(pr.repo, pr.number)) ?? []).length
      ).length,
      unlinkedActions,
      unknownCiDurations: primaryCiRows.length - knownCi.length,
      deliveredChangesWithoutCiData: primaryCiRows.length === 0
        ? defaultBranchChanges
        : [...incompleteDelivered].filter((key) => deliveredKeys.has(key))
          .length,
      excludedPrs,
      incompleteObservationWindow,
      truncatedRepos: [...truncatedRepos],
      openPrsBeforeCohort,
    },
  };
}

/** Format the report as stable, machine-readable JSON. */
export function formatPrCompletionReport(report: PrCompletionReport): string {
  return JSON.stringify(report, null, 2);
}

/**
 * The resolved policy settings that feed the fingerprint. Each key names a
 * `WorkerConfig` setting, except `resolved_repo_policies`, which carries the
 * per-repository resolution (including `skipAutoMerge`). Any other setting is
 * ignored, so raw configuration and credentials never enter the fingerprint.
 */
const REVIEW_POLICY_KEYS = new Set([
  "issue_executor_split",
  "issue_sub_agent_tier",
  "issue_reviewer_agents",
  "resolved_repo_policies",
  "external_orchestration",
]);

/**
 * SHA-256 (lower-case hex) over the allowlisted entries of `settings`, sorted
 * by key. Keys outside {@link REVIEW_POLICY_KEYS} do not change the result.
 */
async function fingerprintReviewPolicy(
  settings: Record<string, string | number | boolean>,
): Promise<string> {
  const allowed = Object.entries(settings)
    .filter(([key]) => REVIEW_POLICY_KEYS.has(key))
    .sort(([a], [b]) => a.localeCompare(b));
  const bytes = new TextEncoder().encode(JSON.stringify(allowed));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** Fingerprint the same effective host and per-repository policy on each component. */
export function fingerprintWorkerReviewPolicy(
  config: WorkerConfig,
): Promise<string> {
  const repos = [
    ...new Set([
      ...config.repos,
      ...Object.keys(config.repoConfig ?? {}),
    ]),
  ].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  const resolvedRepoPolicies = repos.map((repo) => [
    repo.toLowerCase(),
    isIssueExecutorSplitEnabled("issue", config.repoConfig?.[repo], config),
    resolveIssueSubAgentTier(config, config.repoConfig?.[repo]),
    config.repoConfig?.[repo]?.skipAutoMerge === true,
    config.repoConfig?.[repo]?.completionAdmission ?? null,
  ]);
  return fingerprintReviewPolicy({
    issue_executor_split: config.issueExecutorSplit,
    issue_sub_agent_tier: config.issueSubAgentTier,
    issue_reviewer_agents: config.issueReviewerAgents,
    external_orchestration: config.externalOrchestration,
    resolved_repo_policies: JSON.stringify(resolvedRepoPolicies),
  });
}
