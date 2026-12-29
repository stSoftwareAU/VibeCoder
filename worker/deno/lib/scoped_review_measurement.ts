/** Read-only observational review study over completion snapshots. */
import type { PrCompletionInput } from "./pr_completion_report.ts";
import { FAILED_RUN_CONCLUSIONS, timestamp } from "./pr_completion_report.ts";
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
import { median, wilsonInterval } from "./fleet_experiment_report.ts";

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
  sizes?: Array<{
    repo: string;
    number: number;
    linesChanged: number | null;
    /** The account that opened the PR, not proof of which worker made it. */
    fleetAuthored?: boolean | null;
  }>;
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
    /** An independent check that the PR had nothing for review to find. */
    cleanControl?: { at: string; independent: boolean; evidence: string[] };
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
/** How many PRs have a value, and their total; unknown is never zero. */
const tally = (values: Array<number | boolean | null>) => {
  const known = values.filter((v) => v !== null);
  return {
    known: known.length,
    total: known.length
      ? known.reduce<number>((sum, v) => sum + Number(v), 0)
      : null,
  };
};
const spread = (values: Array<number | null>) => {
  const known = values.filter((v) => v !== null).sort((a, b) => a - b);
  return {
    known: known.length,
    median: median(known),
    min: known[0] ?? null,
    max: known.at(-1) ?? null,
  };
};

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
  let nonPublic = 0, outsideWindows = 0, duplicatePrs = 0;
  const seen = new Set<string>();
  const ciIncomplete = new Set(
    (input.ciIncompletePrs ?? []).map((r) => key(r.repo, r.prNumber)),
  );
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
    // Do the logs account for every GitHub review the timeline shows?
    const loggedHeads = new Set(ownLogs.map((r) => r.headSha));
    // A missing or truncated timeline may hide reviews, so it is never covered.
    const logsCover = ownLogs.length > 0 && timeline?.complete === true &&
      rounds.size >= timelineReviews.size &&
      // A change request the logs do not show means they miss what it found.
      [...rounds.values()].filter((r) => r.outcome === "changes_requested")
          .length >=
        [...timelineReviews.values()].filter((r) =>
          r.state === "CHANGES_REQUESTED"
        ).length &&
      [...timelineReviews.values()].every((r) =>
        !r.headSha || loggedHeads.has(r.headSha)
      );
    const findings = observations.filter((o) =>
      key(o.repo, o.number) === identity &&
      ownLogs.some((r) => r.headSha === o.headSha)
    ).map((o) => {
      const label = study.adjudications.filter((a) =>
        a.id === o.id && key(a.repo, a.number) === identity &&
        timestamp(a.at, "adjudication.at") <= cutoff && supported(a) &&
        CLASSES.includes(a.class) && SETTLEMENTS.has(a.settlement) &&
        // A disproved finding cannot also be a real defect.
        !(a.settlement === "disproved" &&
          (a.class === "introduced" || a.class === "exposed"))
      ).sort((a, b) =>
        Date.parse(b.at) - Date.parse(a.at)
      )[0];
      return {
        id: o.id,
        class: label?.class ?? "unknown",
        settlement: label?.settlement ?? "unresolved",
        adjudicated: label !== undefined,
        // One defect seen at several heads shares its label.
        defect: typeof label?.defect === "string" && label.defect.trim()
          ? `label:${label.defect.trim()}`
          : `id:${o.id}`,
      };
    });
    const classes = Object.fromEntries(
      CLASSES.map((c) => [c, findings.filter((f) => f.class === c).length]),
    );
    // A change request with no recorded finding lost what it found.
    const adjudicated = logsCover &&
      ![...rounds.values()].some((r) =>
        r.outcome === "changes_requested" && r.findings.length === 0
      ) &&
      findings.every((f) => f.adjudicated);
    // Defect labels are grouping keys, not public text.
    const distinct = (match: (f: typeof findings[number]) => boolean) =>
      new Set(findings.filter(match).map((f) => f.defect)).size;
    const escapes = regression?.incidents.filter((e) =>
      e.kind === "escaped-regression" &&
      e.introducedBy?.toLowerCase() === identity
    ).length ?? 0;
    // Only complete, readable, PR-attributed history can say nothing escaped.
    const unattributed = regression?.incidents.some((e) =>
      // A null or `commit:` attribution names no PR.
      e.kind === "escaped-regression" && !e.introducedBy?.includes("#")
    );
    const recordedEscapes = regression &&
        (escapes > 0 ||
          (study.regression?.evidence.historyComplete === true &&
            !unattributed && regression.counts.invalidRecords === 0))
      ? escapes
      : null;
    const linked = events.filter((e) =>
      e.repo.toLowerCase() === pr.repo.toLowerCase() && "prNumber" in e &&
      e.prNumber === pr.number
    );
    const assignments = new Set(linked.map((e) =>
      e.assignmentId
    ));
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
    // Partial CI history is not a count.
    const ciPartial = ciIncomplete.has(identity);
    const completedRuns = [...runs.values()].filter((r) =>
      r.completedAt && Date.parse(r.completedAt) <= cutoff && r.outcome != null
    );
    // The first pass the worker observed: an upper bound on when CI went green.
    const green = linked.filter((e) =>
      e.kind === "gate" && e.gate === "quality" && e.result === "pass"
    ).map((e) => Date.parse(e.recordedAt)).sort((a, b) => a - b)[0];
    const avoidable = meta?.avoidable;
    const reverts = input.regressions.filter((r) =>
      r.source === "revert" && key(r.repo, r.prNumber) === identity &&
      Date.parse(r.detectedAt) <= cutoff
    ).length;
    const dismissed = [...timelineReviews.values()].filter((r) =>
      r.state === "DISMISSED"
    ).length;
    const followOns = (kind: string) =>
      linked.filter((e) =>
        e.kind === "follow_on" && e.followOn === kind
      )
        .length;
    // Nothing writes `repair_pr` yet, so its absence is not evidence.
    const repairs = followOns("repair_pr") || null;
    // The reviews each count is taken from; null where history is unknown.
    const roundList = timeline?.complete ? [...timelineReviews.values()] : null;
    const sendBackList = timeline?.complete && !dismissed
      ? [...timelineReviews.values()].filter((r) =>
        r.state === "CHANGES_REQUESTED"
      )
      : logsCover
      ? [...rounds.values()].filter((r) => r.outcome === "changes_requested")
      : null;
    const periodEnd = period === "before"
      ? be
      : period === "transition"
      ? as
      : ae;
    const inPeriod = (list: Array<{ at: string }> | null) =>
      list?.filter((r) => Date.parse(r.at) < periodEnd).length ?? null;
    const sizeEntry = evidence?.sizes?.find((r) =>
      key(r.repo, r.number) === identity
    );
    rows.push({
      repo: pr.repo,
      number: pr.number,
      period,
      taskType: knownMeta && TASKS.has(knownMeta.taskType)
        ? knownMeta.taskType
        : "unknown",
      size: sizeOf(knownMeta?.linesChanged ?? sizeEntry?.linesChanged),
      fleetAuthored: sizeEntry?.fleetAuthored ?? null,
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
      reviewRounds: roundList?.length ?? null,
      observedCommits: timeline?.complete
        ? new Set(
          timeline.commits.filter((r) => Date.parse(r.at) <= cutoff).map((r) =>
            r.sha
          ),
        ).size
        : null,
      // A truncated timeline may hide dismissals, so it cannot show none.
      dismissedReviews: timeline?.complete ? dismissed : dismissed || null,
      sendBacks: sendBackList?.length ?? null,
      inPeriod: {
        reviewRounds: inPeriod(roundList),
        sendBacks: inPeriod(sendBackList),
      },
      findingCoverage: ownLogs.length ? "observed-log-only" : "unknown",
      findings: findings.map((
        { defect: _defect, adjudicated: _adjudicated, ...f },
      ) => f),
      classes,
      distinctFindings: adjudicated
        ? Object.fromEntries(
          CLASSES.map((c) => [c, distinct((f) => f.class === c)]),
        )
        : null,
      // An "unknown" class cannot say whether there was a defect.
      distinctDefects: adjudicated && !findings.some((f) =>
          f.class === "unknown"
        )
        ? distinct((f) => ["introduced", "exposed"].includes(f.class))
        : null,
      verifiedRebuttals: adjudicated
        ? distinct((f) => f.settlement === "disproved")
        : null,
      // A disproved or invalid finding does not spoil a clean control.
      cleanControl:
        findings.some((f) =>
            f.class === "introduced" || f.class === "exposed"
          ) || (recordedEscapes ?? 0) > 0
          ? false
          // A hold asks the owner a question, so it alone decides nothing.
          : adjudicated && !findings.some((f) => f.class === "unknown") &&
              [...rounds.values()].some((r) =>
                r.outcome === "approved" || r.outcome === "changes_requested"
              ) &&
              meta?.cleanControl && supported(meta.cleanControl) &&
              timestamp(meta.cleanControl.at, "cleanControl.at") <= cutoff
          ? true
          : null,
      recordedEscapes,
      // Absence of an observed revert is not proof that none happened.
      recordedReverts: reverts || null,
      workflowRuns: ciPartial ? null : runs.size || null,
      infrastructureFailures:
        input.blockers.filter((b) =>
          key(b.repo, b.prNumber) === identity &&
          b.blocker === "infrastructure" && Date.parse(b.startedAt) <= cutoff
        ).length || null,
      followUpFixes: repairs,
      followOns: linked.some((e) => e.kind === "follow_on")
        ? {
          retry: followOns("retry"),
          ci_fix: followOns("ci_fix"),
          pr_feedback: followOns("pr_feedback"),
          merge_conflict: followOns("merge_conflict"),
          repair_pr: repairs,
        }
        : null,
      ciFailureSignals: !ciPartial && completedRuns.length
        ? completedRuns.filter((r) => FAILED_RUN_CONCLUSIONS.has(r.outcome!))
          .length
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
  // Read once the loop has filled it, so the row type is settled.
  const measured = rows;
  const aggregate = (g: typeof measured) => {
    const sentBackKnown = g.filter((r) => r.sendBacks !== null);
    const sent = sentBackKnown.filter((r) => r.sendBacks! > 0).length;
    const total = (
      value: (r: typeof measured[number]) => number | boolean | null,
    ) => tally(g.map(value));
    // Cost and hours are not summed: one assignment can span several PRs.
    const range = (value: (r: typeof measured[number]) => number | null) =>
      spread(g.map(value));
    return {
      prs: g.length,
      openCensored: g.filter((r) => r.censored).length,
      sentBack: {
        numerator: sent,
        denominator: sentBackKnown.length,
        rate: sentBackKnown.length ? sent / sentBackKnown.length : null,
        interval99: wilsonInterval(sent, sentBackKnown.length),
      },
      unknownReviewHistory: g.length - sentBackKnown.length,
      merged: g.filter((r) => r.mergeHours !== null).length,
      changeRequestRounds: total((r) => r.sendBacks),
      reviewRounds: total((r) => r.reviewRounds),
      inPeriod: {
        reviewRounds: total((r) => r.inPeriod.reviewRounds),
        changeRequestRounds: total((r) => r.inPeriod.sendBacks),
        prsSentBack: total((r) =>
          r.inPeriod.sendBacks === null ? null : r.inPeriod.sendBacks > 0
        ),
      },
      observedCommits: total((r) => r.observedCommits),
      workflowRuns: total((r) => r.workflowRuns),
      ciFailureSignals: total((r) => r.ciFailureSignals),
      infrastructureFailures: total((r) => r.infrastructureFailures),
      followUpFixes: total((r) => r.followUpFixes),
      distinctFindings: Object.fromEntries(
        CLASSES.map((c) => [c, total((r) => r.distinctFindings?.[c] ?? null)]),
      ),
      avoidable: {
        commits: total((r) => r.avoidable?.commits ?? null),
        reviews: total((r) => r.avoidable?.reviews ?? null),
        ciRuns: total((r) => r.avoidable?.ciRuns ?? null),
      },
      distinctDefects: total((r) => r.distinctDefects),
      verifiedRebuttals: total((r) => r.verifiedRebuttals),
      recordedEscapes: total((r) => r.recordedEscapes),
      recordedReverts: total((r) => r.recordedReverts),
      cleanControls: total((r) => r.cleanControl),
      mergeHours: range((r) => r.mergeHours),
      greenHours: range((r) => r.greenHours),
      postMergeHours: range((r) => r.postMergeHours),
      invocationHours: range((r) => r.invocationHours),
      apiEquivalentUsd: range((r) => r.apiEquivalentUsd),
    };
  };
  const strata = [
    ...Map.groupBy(
      rows,
      (r) => JSON.stringify([r.period, r.repo, r.taskType, r.size, r.reviewer]),
    )
      .values(),
  ].map((g) => {
    const r = g[0]!;
    return {
      period: r.period,
      repo: r.repo,
      taskType: r.taskType,
      size: r.size,
      reviewer: r.reviewer,
      ...aggregate(g),
    };
  });
  const periodsOf = (g: typeof measured) =>
    ["before", "transition", "after"].map((period) => ({
      period,
      ...aggregate(g.filter((r) => r.period === period)),
    }));
  const periods = periodsOf(measured);
  const fleetAuthorKnown = measured.filter((r) => r.fleetAuthored !== null)
    .length;
  const fleetPeriods = fleetAuthorKnown
    ? periodsOf(measured.filter((r) => r.fleetAuthored === true))
    : null;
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
    rows,
    strata,
    periods,
    fleetPeriods,
    coverage: {
      snapshotTruncated: (input.truncatedRepos?.length ?? 0) > 0,
      ciIncompletePrs:
        input.ciIncompletePrs?.filter((r) =>
          publicRepos.has(r.repo.toLowerCase())
        ).length ?? null,
      lifecycleHistoryComplete: evidence?.historyComplete === true,
      rollout: "unknown",
      reviewerHeartbeats: input.deployments.filter((d) =>
        d.component === "reviewer" &&
        /^[a-f0-9]{40}$/.test(d.revision ?? "") &&
        timestamp(d.observedAt, "deployment.observedAt") <= cutoff
      ).map((d) => ({ revision: d.revision!, observedAt: d.observedAt })),
      actualReviewerKnown: rows.filter((r) => r.reviewer !== null).length,
      fleetAuthorKnown,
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
      "PR creation selects the period, but reviews run to the cutoff; `inPeriod` counts only reviews made before the period ended.",
      "A reviewer heartbeat shows the revision running at that instant, not when it rolled out.",
      "No fleet archive supplied unless the operator explicitly combines host exports; local evidence is single-host.",
      "Missing history, adjudication, cost, actual reviewer or brief stays unknown. Dismissal and merge do not disprove findings.",
      "Invocation hours are recorded agent time, not total fleet-hours; shared assignment cost may span several PRs.",
      "Dismissed GitHub reviews obscure their original state; unless logs cover every review on the timeline, send-backs are unknown for those PRs. Workflow runs are observed activity, not avoidable work. No savings are inferred from shadow filtering.",
      "Absence of a confirmed regression record does not establish no escaped defects; post-merge horizons vary. A zero escape count needs complete regression history.",
      "A recorded revert is not a confirmed regression, and none recorded is unknown, not zero.",
      "The worker does not yet record follow-up repair PRs, so none recorded is unknown, not zero.",
      "Time to green is the first passing quality gate a lifecycle ledger recorded, on any head, so it is an upper bound and is unknown where no ledger observed a pass.",
    ],
  };
}
