/** Read-only observational review study over completion snapshots. */
import type { PrCompletionInput } from "./pr_completion_report.ts";
import { timestamp } from "./pr_completion_report.ts";
import type { LogRecord } from "./fleet_review_log.ts";
import type { LifecycleEvent } from "./lifecycle_ledger.ts";
import { lifecycleEventsAtCutoff } from "./lifecycle_outcomes.ts";
import {
  observationsFromLog,
  type ShadowRow,
  summariseShadow,
  validateShadowLabel,
} from "./reviewer_shadow.ts";
import {
  buildRegressionLearningReport,
  groupCost,
  type RegressionLearningInput,
} from "./regression_learning_report.ts";
import { wilsonInterval } from "./fleet_experiment_report.ts";

export interface ReviewStudyEvidence {
  logs: LogRecord[];
  events: LifecycleEvent[];
  historyComplete: boolean;
  timeline?: Array<
    {
      repo: string;
      number: number;
      complete: boolean;
      reviews: Array<
        { id: string; at: string; state: string; headSha?: string }
      >;
      commits: Array<{ sha: string; at: string }>;
    }
  >;
  sizes?: Array<{ repo: string; number: number; linesChanged: number | null }>;
}
type Settlement = "fixed" | "disproved" | "blocked" | "unresolved";
type FindingClass =
  | "introduced"
  | "exposed"
  | "unrelated-debt"
  | "invalid"
  | "duplicate"
  | "out-of-scope"
  | "unknown";
export interface ReviewStudy {
  version: 1;
  publicRepos: string[];
  before: { start: string; end: string };
  after: { start: string; end: string };
  cutoff: string;
  prEvidence: Array<{
    repo: string;
    number: number;
    taskType: string;
    linesChanged: number | null;
    reviewer:
      | { model: string; effort: string; revision: string; brief: string }
      | null;
    evidence: string[];
    /** Independently documented actual waste, never a hypothetical filter saving. */
    avoidable?: {
      at: string;
      commits: number;
      reviews: number;
      ciRuns: number;
      independent: boolean;
      evidence: string[];
    };
  }>;
  adjudications: Array<{
    id: string;
    repo: string;
    number: number;
    at: string;
    defect: string;
    class: FindingClass;
    settlement: Settlement;
    independent: boolean;
    evidence: string[];
  }>;
  regression: RegressionLearningInput | null;
  shadow?: ShadowRow[];
}
const key = (repo: string, number: number) => `${repo.toLowerCase()}#${number}`;
const TASKS = new Set([
  "feature",
  "bug",
  "dependency",
  "security",
  "documentation",
  "ci",
  "conflict",
  "milestone",
]);
const SETTLEMENTS = new Set(["fixed", "disproved", "blocked", "unresolved"]);
const CLASSES = [
  "introduced",
  "exposed",
  "unrelated-debt",
  "invalid",
  "duplicate",
  "out-of-scope",
  "unknown",
] as const;
const supported = (e: { independent: boolean; evidence: string[] }) =>
  e.independent === true &&
  e.evidence.some((s) => typeof s === "string" && s.trim().length > 0);
const sizeOf = (n: number | null | undefined) =>
  n == null || !Number.isSafeInteger(n) || n < 0
    ? "unknown"
    : n <= 100
    ? "small"
    : n <= 500
    ? "medium"
    : "large";

/** Public projection is an allowlist: no raw log, source quote, path or private row. */
export async function buildScopedReviewMeasurement(
  input: PrCompletionInput,
  study: ReviewStudy,
) {
  if (study.version !== 1) throw new Error("unsupported study version");
  const bs = timestamp(study.before.start, "before.start"),
    be = timestamp(study.before.end, "before.end");
  const as = timestamp(study.after.start, "after.start"),
    ae = timestamp(study.after.end, "after.end");
  const cutoff = timestamp(study.cutoff, "cutoff");
  if (!(bs < be && be <= as && as < ae)) {
    throw new Error("study windows must be ordered and non-overlapping");
  }
  if (
    cutoff < ae || cutoff > timestamp(input.cohort.observedAt, "observation")
  ) {
    throw new Error(
      "study cutoff must cover windows and not exceed observation",
    );
  }
  if (
    bs < timestamp(input.cohort.start, "cohort.start") ||
    ae > timestamp(input.cohort.end, "cohort.end")
  ) throw new Error("snapshot must cover study windows");
  const publicRepos = new Set(study.publicRepos.map((s) => s.toLowerCase()));
  const evidence = input.reviewStudyEvidence;
  const events = lifecycleEventsAtCutoff(evidence?.events ?? [], study.cutoff);
  const logs = (evidence?.logs ?? []).filter((r) =>
    publicRepos.has(r.repo.toLowerCase()) &&
    timestamp(r.at, "review.at") <= cutoff
  );
  const { observations } = await observationsFromLog(logs, {
    percent: 100,
    limit: Number.MAX_SAFE_INTEGER,
  }, () => Promise.resolve(null));
  let nonPublic = 0, outsideWindows = 0, duplicatePrs = 0;
  const seen = new Set<string>();
  const rows = [];
  for (const pr of input.prs) {
    if (!publicRepos.has(pr.repo.toLowerCase())) {
      nonPublic++;
      continue;
    }
    const created = timestamp(pr.createdAt, "createdAt");
    if (created < bs || created >= ae) {
      outsideWindows++;
      continue;
    }
    const identity = key(pr.repo, pr.number);
    if (seen.has(identity)) {
      duplicatePrs++;
      continue;
    }
    seen.add(identity);
    const period = created < be
      ? "before"
      : created < as
      ? "transition"
      : "after";
    const meta = study.prEvidence.find((r) =>
      key(r.repo, r.number) === identity
    );
    const knownMeta = meta && meta.evidence.length > 0 ? meta : undefined;
    const reviewer = knownMeta?.reviewer;
    const safeReviewer = reviewer && /^[a-f0-9]{40}$/.test(reviewer.revision) &&
        /^[a-f0-9]{64}$/.test(reviewer.brief) &&
        /^(claude-(?:opus|sonnet|haiku|fable)-[0-9.-]+|gpt-[0-9.]+)$/.test(
          reviewer.model,
        ) && ["low", "medium", "high", "xhigh", "max"].includes(reviewer.effort)
      ? {
        model: reviewer.model,
        effort: reviewer.effort,
        revision: reviewer.revision,
        brief: reviewer.brief,
      }
      : null;
    const ownLogs = logs.filter((r) =>
      key(r.repo, r.number) === identity &&
      timestamp(r.at, "review.at") >= created
    );
    const timeline = evidence?.timeline?.find((r) =>
      key(r.repo, r.number) === identity
    );
    const timelineReviews = new Map(
      (timeline?.reviews ?? []).filter((r) =>
        Date.parse(r.at) >= created && Date.parse(r.at) <= cutoff
      ).map((r) => [r.id, r]),
    );
    const rounds = new Map(ownLogs.map((r) => [`${r.headSha}:${r.at}`, r]));
    const findings = observations.filter((o) =>
      key(o.repo, o.number) === identity &&
      ownLogs.some((r) => r.headSha === o.headSha)
    ).map((o) => {
      const label = study.adjudications.filter((a) =>
        a.id === o.id && key(a.repo, a.number) === identity &&
        timestamp(a.at, "adjudication.at") <= cutoff && supported(a)
      ).sort((a, b) =>
        Date.parse(b.at) - Date.parse(a.at)
      )[0];
      return {
        id: o.id,
        class: label && CLASSES.includes(label.class) ? label.class : "unknown",
        settlement: label && SETTLEMENTS.has(label.settlement)
          ? label.settlement
          : "unresolved",
        defect: label?.defect ?? null,
      };
    });
    const classes = Object.fromEntries(
      CLASSES.map((c) => [c, findings.filter((f) => f.class === c).length]),
    );
    // Defect labels are grouping keys, not public text.
    const distinctDefects = new Set(
      findings.filter((f) =>
        ["introduced", "exposed"].includes(f.class) && f.defect
      ).map((f) => f.defect),
    ).size;
    const linked = events.filter((e) =>
      e.repo.toLowerCase() === pr.repo.toLowerCase() && "prNumber" in e &&
      e.prNumber === pr.number
    );
    const assignments = new Set(linked.map((e) => e.assignmentId));
    const invocations = events.filter((e) =>
      e.kind === "invocation" &&
      e.repo.toLowerCase() === pr.repo.toLowerCase() &&
      assignments.has(e.assignmentId)
    );
    const durations = invocations.flatMap((e) =>
      e.kind === "invocation" && e.durationSeconds !== undefined
        ? [e.durationSeconds]
        : []
    );
    const cost = groupCost(
      events.filter((e) =>
        e.repo.toLowerCase() === pr.repo.toLowerCase() &&
        assignments.has(e.assignmentId)
      ),
      evidence?.historyComplete === true,
    );
    const merged = pr.mergedAt !== null &&
      timestamp(pr.mergedAt, "mergedAt") <= cutoff;
    const closed = pr.closedAt != null &&
      timestamp(pr.closedAt, "closedAt") <= cutoff;
    const runs = new Map(
      input.ciRuns.filter((r) =>
        key(r.repo, r.prNumber) === identity && r.kind === "workflow_run" &&
        r.startedAt && Date.parse(r.startedAt) <= cutoff
      ).map((r) => [`${r.runId}:${r.attempt ?? 1}`, r]),
    );
    const completedRuns = [...runs.values()].filter((r) =>
      r.completedAt && Date.parse(r.completedAt) <= cutoff && r.outcome != null
    );
    // The first pass the worker observed: an upper bound on when CI went green.
    const green = linked.filter((e) =>
      e.kind === "gate" && e.gate === "quality" && e.result === "pass"
    ).map((e) =>
      Date.parse(e.recordedAt)
    ).sort((a, b) => a - b)[0];
    const avoidable = meta?.avoidable;
    rows.push({
      repo: pr.repo,
      number: pr.number,
      period,
      taskType: knownMeta && TASKS.has(knownMeta.taskType)
        ? knownMeta.taskType
        : "unknown",
      size: sizeOf(
        knownMeta?.linesChanged ??
          evidence?.sizes?.find((r) => key(r.repo, r.number) === identity)
            ?.linesChanged,
      ),
      reviewer: safeReviewer,
      censored: !merged && !closed,
      observationHours: (cutoff - created) / 3_600_000,
      postMergeHours: merged
        ? (cutoff - Date.parse(pr.mergedAt!)) / 3_600_000
        : null,
      mergeHours: merged
        ? (Date.parse(pr.mergedAt!) - created) / 3_600_000
        : null,
      greenHours: green !== undefined && green >= created
        ? (green - created) / 3_600_000
        : null,
      reviewRounds: timeline?.complete
        ? timelineReviews.size
        : ownLogs.length
        ? rounds.size
        : null,
      observedCommits: timeline?.complete
        ? new Set(
          timeline.commits.filter((r) => Date.parse(r.at) <= cutoff).map((r) =>
            r.sha
          ),
        ).size
        : null,
      dismissedReviews: [...timelineReviews.values()].filter((r) =>
        r.state === "DISMISSED"
      ).length,
      sendBacks:
        timeline?.complete && ![...timelineReviews.values()].some((r) =>
            r.state === "DISMISSED"
          )
          ? [...timelineReviews.values()].filter((r) =>
            r.state === "CHANGES_REQUESTED"
          ).length
          : ownLogs.length
          ? [...rounds.values()].filter((r) =>
            r.outcome === "changes_requested"
          )
            .length
          : null,
      findingCoverage: ownLogs.length ? "observed-log-only" : "unknown",
      findings: findings.map(({ defect: _defect, ...f }) => f),
      classes,
      distinctDefects:
        ownLogs.length && !findings.some((f) => f.class === "unknown")
          ? distinctDefects
          : null,
      verifiedRebuttals: ownLogs.length
        ? findings.filter((f) => f.settlement === "disproved").length
        : null,
      cleanControl: ownLogs.length
        ? findings.length === 0 &&
          [...rounds.values()].every((r) => r.outcome === "approved")
        : null,
      workflowRuns: runs.size || null,
      infrastructureFailures: input.blockers.filter((b) =>
        key(b.repo, b.prNumber) === identity &&
        b.blocker === "infrastructure" && Date.parse(b.startedAt) <= cutoff
      ).length || null,
      followUpFixes: linked.some((e) => e.kind === "follow_on")
        ? linked.filter((e) =>
          e.kind === "follow_on" && e.followOn === "repair_pr"
        ).length
        : null,
      followOns: linked.some((e) => e.kind === "follow_on")
        ? Object.fromEntries(
          ["retry", "ci_fix", "pr_feedback", "merge_conflict", "repair_pr"].map(
            (kind) => [
              kind,
              linked.filter((e) =>
                e.kind === "follow_on" && e.followOn === kind
              ).length,
            ],
          ),
        )
        : null,
      ciFailureSignals: completedRuns.length
        ? completedRuns.filter((r) => r.outcome === "failure").length
        : null,
      invocationHours:
        invocations.length > 0 && durations.length === invocations.length
          ? durations.reduce((a, b) => a + b, 0) / 3600
          : null,
      apiEquivalentUsd: cost.spend?.estimatedApiEquivalentUsd ?? null,
      costPartial: cost.spend?.partial ?? null,
      avoidable: avoidable && supported(avoidable) &&
          timestamp(avoidable.at, "avoidable.at") <= cutoff &&
          [avoidable.commits, avoidable.reviews, avoidable.ciRuns].every((n) =>
            Number.isSafeInteger(n) && n >= 0
          )
        ? {
          commits: avoidable.commits,
          reviews: avoidable.reviews,
          ciRuns: avoidable.ciRuns,
        }
        : null,
    });
  }
  const strata = [
    ...Map.groupBy(
      rows,
      (r) => JSON.stringify([r.period, r.repo, r.taskType, r.size, r.reviewer]),
    )
      .values(),
  ].map((g) => {
    const r = g[0]!;
    const known = g.filter((r) => r.sendBacks !== null);
    const sent = known.filter((r) => r.sendBacks! > 0).length;
    return {
      period: r.period,
      repo: r.repo,
      taskType: r.taskType,
      size: r.size,
      reviewer: r.reviewer,
      prs: g.length,
      openCensored: g.filter((r) => r.censored).length,
      sentBack: {
        numerator: sent,
        denominator: known.length,
        rate: known.length ? sent / known.length : null,
        interval99: wilsonInterval(sent, known.length),
      },
      unknownReviewHistory: g.length - known.length,
    };
  });
  const cohortRefs = new Set(rows.map((p) => key(p.repo, p.number)));
  for (const row of study.shadow ?? []) {
    if (
      row.label !== null && publicRepos.has(row.observation.repo.toLowerCase())
    ) validateShadowLabel(row.observation.id, row.label);
  }
  const shadow = study.shadow
    ? summariseShadow(
      study.shadow.filter((r) =>
        publicRepos.has(r.observation.repo.toLowerCase())
      ),
    )
    : null;
  const shadowArm = (arm: NonNullable<typeof shadow>["baseline"]) => ({
    precision: arm.precision,
    recall: arm.recall,
    falseBlocks: arm.falseBlocks,
    criticalMisses: arm.criticalMisses.length,
  });
  const regression = study.regression
    ? await buildRegressionLearningReport({
      ...study.regression,
      evidence: {
        ...study.regression.evidence,
        start: study.before.start,
        end: study.cutoff,
      },
    })
    : null;
  return {
    version: 1,
    inference: "observational",
    windows: {
      before: study.before,
      transition: { start: study.before.end, end: study.after.start },
      after: study.after,
      cutoff: study.cutoff,
    },
    exclusions: { nonPublic, outsideWindows, duplicatePrs },
    rows: rows.map((r) => ({
      ...r,
      recordedEscapes: regression
        ? regression.incidents.filter((e) =>
          e.kind === "escaped-regression" &&
          e.introducedBy?.toLowerCase() === key(r.repo, r.number)
        ).length
        : null,
    })),
    strata,
    coverage: {
      snapshotTruncated: (input.truncatedRepos?.length ?? 0) > 0,
      ciIncompletePrs:
        input.ciIncompletePrs?.filter((r) =>
          publicRepos.has(r.repo.toLowerCase())
        ).length ?? null,
      lifecycleHistoryComplete: evidence?.historyComplete === true,
      rollout: "unknown",
      actualReviewerKnown: rows.filter((r) => r.reviewer !== null).length,
    },
    regressions: regression
      ? {
        counts: regression.counts,
        attributedToCohort: regression.incidents.filter((r) =>
          r.kind === "escaped-regression" && r.introducedBy !== null &&
          cohortRefs.has(r.introducedBy.toLowerCase())
        ).length,
      }
      : null,
    shadow: shadow
      ? {
        findings: shadow.findings,
        adjudicated: shadow.adjudicated,
        unadjudicated: shadow.unadjudicated,
        baseline: shadowArm(shadow.baseline),
        candidate: shadowArm(shadow.candidate),
        measuredSavings: null,
      }
      : null,
    limitations: [
      "Observational association, not a causal estimate; merge dates do not establish deployment.",
      "No fleet archive supplied unless the operator explicitly combines host exports; local evidence is single-host.",
      "Missing history, adjudication, cost, actual reviewer or brief stays unknown. Dismissal and merge do not disprove findings.",
      "Invocation hours are recorded agent time, not total fleet-hours; shared assignment cost may span several PRs.",
      "Dismissed GitHub reviews obscure their original state; without log evidence send-backs are unknown for those PRs. Workflow runs are observed activity, not avoidable work. No savings are inferred from shadow filtering.",
      "Absence of a confirmed regression record does not establish no escaped defects; post-merge horizons vary.",
      "Time to green is the first passing quality gate a lifecycle ledger recorded, on any head, so it is an upper bound and is unknown where no ledger observed a pass.",
    ],
  };
}
