/**
 * Read-only learning report over confirmed escaped regressions (Issue #5695).
 *
 * Joins each fix PR's escaped-regression record to the lifecycle ledger and
 * reports counts, cost, repeated fixes and candidate systemic patterns. Each
 * systemic pattern is also joined to the review-learning guidance ledger
 * (`guidance.jsonl`), so its tracked guidance issues and review hits show.
 * It files nothing and adds no routine gate; the review-fleet-prs learning
 * step decides what to do with the candidates.
 *
 * Private repositories are pseudonymised, and their issue numbers, PR numbers
 * and free text are withheld. Australian English spelling used throughout.
 */
import type { AssignmentEvent, LifecycleEvent } from "./lifecycle_ledger.ts";
import { lifecycleEventsAtCutoff } from "./lifecycle_outcomes.ts";
import {
  type LifecycleSpend,
  reconcileLifecycleEvents,
} from "./lifecycle_reconcile.ts";
import { sumBuckets } from "./stabilisation_report.ts";
import { privateRepoDigest } from "./private_repo_pseudonym.ts";
import { redactSecrets } from "./secret_redaction.ts";
import {
  classifyEscapedRegression,
  type EscapedRegressionParse,
  type EscapedRegressionRecord,
} from "./escaped_regression.ts";
import type { LedgerRecord } from "../../../.claude/skills/review-fleet-prs/scripts/guidance.ts";

export interface RegressionLearningEvidence {
  start: string;
  end: string;
  source: string;
  historyComplete: boolean;
  privateRepos: string[];
  staleIssues:
    | Array<
      { repo: string; issueNumber: number; closedAt: string }
    >
    | null;
}

export interface RegressionLearningInput {
  evidence: RegressionLearningEvidence;
  summaries: Array<{
    path: string;
    fixIssue: number;
    parse: EscapedRegressionParse;
  }>;
  events: readonly LifecycleEvent[];
  /** The review-learning guidance ledger records, or null when not supplied. */
  guidance: readonly LedgerRecord[] | null;
}

/** Replacement text for free text of a private repository. */
const PRIVATE_TEXT = "[private repository]";

const LIMITATIONS = [
  "Only confirmed regressions and owner-scoped audits are recorded; the absence of a record is not the absence of a regression.",
  "Estimated API-equivalent USD is not a bill; partial spend is a lower bound.",
  "No wall-clock timing or invented metric is reported.",
  "A PR, retry or follow-on event is counted once by eventKey across ledgers.",
  "Attribution is as recorded in the fix PR summary, not re-derived.",
  "The guidance ledger is per machine; supply every reviewing machine's ledger, and review hits are counted once per distinct PR.",
];

/** The lower-cased `repo#issue` key that groups one fix's lifecycle events. */
function groupKey(repo: string, issueNumber: number): string {
  return `${repo.toLowerCase()}#${issueNumber}`;
}

/** Lower-cases ASCII letters only, so every index is the same in the input. */
function asciiLower(value: string): string {
  return value.replace(/[A-Z]+/g, (run) => run.toLowerCase());
}

const NAME_CHAR = /[A-Za-z0-9_-]/;
const NAME_OR_DOT_CHAR = /[A-Za-z0-9_.-]/;
const DIGIT = /[0-9]/;

/**
 * Replaces each mention of a private repository slug (lower-case) with its
 * pseudonym. A mention must not be part of a longer name, and a following
 * `#n` is dropped whatever digits it holds.
 */
function scrubPrivateMention(
  value: string,
  slug: string,
  pseudonym: string,
): string {
  const lowered = asciiLower(value);
  let out = "";
  let cursor = 0;
  let from = 0;
  for (;;) {
    const start = lowered.indexOf(slug, from);
    if (start < 0) break;
    from = start + 1;
    const end = start + slug.length;
    if (start > 0 && NAME_OR_DOT_CHAR.test(lowered[start - 1]!)) continue;
    if (end < lowered.length && NAME_CHAR.test(lowered[end]!)) continue;
    if (
      lowered[end] === "." && end + 1 < lowered.length &&
      NAME_CHAR.test(lowered[end + 1]!)
    ) {
      continue;
    }
    let stop = end;
    if (lowered[stop] === "#") {
      stop++;
      while (stop < lowered.length && DIGIT.test(lowered[stop]!)) stop++;
    }
    out += value.slice(cursor, start) + pseudonym;
    cursor = stop;
    from = stop;
  }
  return out + value.slice(cursor);
}

interface GroupCost {
  spend: LifecycleSpend | null;
  followOns: Record<string, number>;
  invocations: number;
  failedGates: number;
}

/**
 * Cost of one fix's deduplicated events; null spend when no invocation or
 * follow-on was observed, since gate and outcome events carry no cost.
 */
function groupCost(
  group: readonly LifecycleEvent[],
  historyComplete: boolean,
): GroupCost {
  const followOns: Record<string, number> = {};
  let invocations = 0;
  let failedGates = 0;
  for (const event of group) {
    if (event.kind === "follow_on") {
      followOns[event.followOn] = (followOns[event.followOn] ?? 0) + 1;
    } else if (event.kind === "invocation") {
      invocations++;
    } else if (event.kind === "gate" && event.result === "fail") {
      failedGates++;
    }
  }
  const costed = invocations > 0 || Object.keys(followOns).length > 0;
  return {
    spend: !costed ? null : sumBuckets(
      reconcileLifecycleEvents(group).assignments.map((row) => row.totals),
      historyComplete,
    ),
    followOns,
    invocations,
    failedGates,
  };
}

/** The stored identity of a private contract, pseudonymised by repo and key. */
async function privateContractKey(
  repo: string,
  contractKey: string,
): Promise<string> {
  return `private:${await privateRepoDigest(
    `${repo.toLowerCase()}:${contractKey}`,
  )}`;
}

/**
 * The guidance issues tracked for one pattern, which of them are retired, and
 * the distinct PRs (lower-cased refs, counted only) that hit it in the window.
 * Tracking is not windowed; only the review hits are.
 */
function guidanceFor(
  guidance: readonly LedgerRecord[],
  pattern: string,
  start: number,
  end: number,
): { issues: number[]; retiredIssues: number[]; reviewHits: number } {
  const issues = [
    ...new Set(
      guidance.flatMap((record) =>
        record.kind === "track" && record.pattern === pattern
          ? [record.issue]
          : []
      ),
    ),
  ].sort((a, b) => a - b);
  const retired = new Set(
    guidance.flatMap((record) =>
      record.kind === "retire" ? [record.issue] : []
    ),
  );
  const reviewPrs = new Set(
    guidance.flatMap((record) => {
      if (record.kind !== "hit" || record.pattern !== pattern) return [];
      const at = Date.parse(record.at);
      return at >= start && at <= end ? [record.pr.toLowerCase()] : [];
    }),
  );
  return {
    issues,
    retiredIssues: issues.filter((issue) => retired.has(issue)),
    reviewHits: reviewPrs.size,
  };
}

/**
 * Build the regression learning report from fix-PR summaries and ledger events.
 *
 * @param input - Evidence, parsed summaries and lifecycle events.
 * @returns The JSON-ready report.
 * @throws {Error} When the observation window is invalid.
 */
export async function buildRegressionLearningReport(
  input: RegressionLearningInput,
) {
  const { evidence } = input;
  const start = Date.parse(evidence.start), end = Date.parse(evidence.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) {
    throw new Error("Invalid regression learning observation window");
  }

  const gaps = new Set<string>();
  const privateSlugs = new Map<string, string>();
  for (const repo of evidence.privateRepos) {
    const slug = repo.toLowerCase();
    privateSlugs.set(slug, `private:${await privateRepoDigest(slug)}`);
  }
  const scrub = (value: string): string =>
    redactSecrets(
      [...privateSlugs].reduce(
        (text, [slug, pseudonym]) => scrubPrivateMention(text, slug, pseudonym),
        value,
      ),
    );
  const isPrivate = (repo: string) => privateSlugs.has(repo.toLowerCase());
  const pseudonymOf = (repo: string) => privateSlugs.get(repo.toLowerCase())!;

  // Follow-on and invocation producers may omit the issue; the assignment supplies it.
  const atCutoff = lifecycleEventsAtCutoff(input.events, evidence.end);
  const assignmentIssues = new Map(
    atCutoff.filter((event): event is AssignmentEvent =>
      event.kind === "assignment"
    ).map((event) => [
      `${event.repo.toLowerCase()}:${event.assignmentId}`,
      event.issueNumber,
    ]),
  );
  const bounded: LifecycleEvent[] = atCutoff.map((event) => ({
    ...event,
    issueNumber: event.issueNumber ??
      assignmentIssues.get(`${event.repo.toLowerCase()}:${event.assignmentId}`),
  }));
  const groups = new Map<string, LifecycleEvent[]>();
  for (const event of bounded) {
    if (event.issueNumber === undefined) continue;
    const key = groupKey(event.repo, event.issueNumber);
    groups.set(key, [...(groups.get(key) ?? []), event]);
  }
  const costs = new Map<string, GroupCost>();
  const costOf = (key: string): GroupCost => {
    const known = costs.get(key);
    if (known) return known;
    const row = groupCost(groups.get(key) ?? [], evidence.historyComplete);
    costs.set(key, row);
    return row;
  };

  // Records are read in path order, so the first record of an identity wins.
  let records = 0, outOfWindow = 0, duplicatesIgnored = 0, invalidRecords = 0;
  const seen = new Set<string>();
  const used: Array<{ record: EscapedRegressionRecord; fixIssue: number }> = [];
  const summaries = [...input.summaries].sort((a, b) =>
    a.path.localeCompare(b.path)
  );
  for (const summary of summaries) {
    const parse = summary.parse;
    if (parse.kind === "absent") continue;
    if (parse.kind === "invalid") {
      invalidRecords++;
      // The record failed validation, so its repository cannot be checked.
      const where = evidence.privateRepos.length > 0
        ? "an unattributed summary"
        : summary.path;
      gaps.add(
        scrub(`invalid escaped regression record in ${where}: ${parse.reason}`),
      );
      continue;
    }
    records++;
    const confirmed = Date.parse(parse.record.confirmedAt);
    if (confirmed < start || confirmed > end) {
      outOfWindow++;
      continue;
    }
    const identity = `${
      groupKey(parse.record.repo, summary.fixIssue)
    }:${parse.record.contractKey}`;
    if (seen.has(identity)) {
      duplicatesIgnored++;
      continue;
    }
    seen.add(identity);
    used.push({ record: parse.record, fixIssue: summary.fixIssue });
  }
  used.sort((a, b) =>
    a.record.repo.toLowerCase().localeCompare(b.record.repo.toLowerCase()) ||
    a.fixIssue - b.fixIssue ||
    a.record.contractKey.localeCompare(b.record.contractKey)
  );

  const incidents = [];
  for (const { record, fixIssue } of used) {
    const key = groupKey(record.repo, fixIssue);
    const group = groups.get(key) ?? [];
    const priv = isPrivate(record.repo);
    const fixPrs = [
      ...new Set(
        group.flatMap((event) =>
          event.kind === "outcome" && event.outcome === "merged" &&
            event.prNumber !== undefined
            ? [event.prNumber]
            : []
        ),
      ),
    ].sort((a, b) => a - b);
    const { kind, attribution } = classifyEscapedRegression(record);
    const ref = `${record.repo}#${fixIssue}`;
    if (costOf(key).spend === null) {
      gaps.add(
        scrub(
          `no agent invocation or follow-on recorded for ${ref}; repair/CI/agent cost unmeasured`,
        ),
      );
    }
    if (fixPrs.length === 0) {
      gaps.add(
        scrub(`fix PR not observed in the supplied ledgers for ${ref}`),
      );
    }
    if (kind === "escaped-regression" && attribution === "unknown") {
      const reason = priv
        ? PRIVATE_TEXT
        : record.attributionGap ?? "no reason recorded";
      gaps.add(scrub(`introducing change unknown for ${ref}: ${reason}`));
    }
    const text = (value: string): string => priv ? PRIVATE_TEXT : scrub(value);
    const nullableText = (value: string | null): string | null =>
      value === null ? null : text(value);
    incidents.push({
      repo: priv ? pseudonymOf(record.repo) : scrub(record.repo),
      fixIssue: priv ? null : fixIssue,
      fixPrs: priv ? null : fixPrs,
      contractKey: priv
        ? await privateContractKey(record.repo, record.contractKey)
        : record.contractKey,
      contract: text(record.contract),
      classification: record.classification,
      scope: record.scope,
      kind,
      attribution,
      introducedBy: priv ? null : nullableText(record.introducedBy),
      attributionGap: nullableText(record.attributionGap),
      detectedBy: priv ? null : scrub(record.detectedBy),
      missed: {
        tests: nullableText(record.missed.tests),
        review: nullableText(record.missed.review),
        merge: nullableText(record.missed.merge),
      },
      pattern: record.pattern,
      prevention: text(record.prevention),
      confirmedAt: record.confirmedAt,
      cost: costOf(key),
    });
  }

  const escaped = incidents.filter((row) => row.kind === "escaped-regression");
  const counts = {
    records,
    escapedRegressions: escaped.length,
    preExisting: incidents.filter((row) => row.kind === "pre-existing").length,
    authorisedBehaviour:
      incidents.filter((row) => row.kind === "authorised-behaviour").length,
    unknownAttribution:
      escaped.filter((row) => row.attribution === "unknown").length,
    ownerAudits: incidents.filter((row) => row.scope === "owner-audit").length,
    missedBy: {
      tests: escaped.filter((row) => row.missed.tests !== null).length,
      review: escaped.filter((row) => row.missed.review !== null).length,
      merge: escaped.filter((row) => row.missed.merge !== null).length,
    },
    duplicatesIgnored,
    invalidRecords,
    outOfWindow,
  };

  // Repeated fixes are judged on the contract key, whatever the classification.
  const contracts = new Map<
    string,
    { repo: string; contractKey: string; fixes: Set<number> }
  >();
  for (const { record, fixIssue } of used) {
    const contractId = `${record.repo.toLowerCase()}:${record.contractKey}`;
    const row = contracts.get(contractId) ??
      { repo: record.repo, contractKey: record.contractKey, fixes: new Set() };
    row.fixes.add(fixIssue);
    contracts.set(contractId, row);
  }
  const repeatedFixes = [];
  for (
    const row of [...contracts.values()].filter((item) => item.fixes.size >= 2)
      .sort((a, b) =>
        a.repo.toLowerCase().localeCompare(b.repo.toLowerCase()) ||
        a.contractKey.localeCompare(b.contractKey)
      )
  ) {
    repeatedFixes.push(
      isPrivate(row.repo)
        ? {
          repo: pseudonymOf(row.repo),
          contractKey: await privateContractKey(row.repo, row.contractKey),
          fixIssues: null,
        }
        : {
          repo: scrub(row.repo),
          contractKey: row.contractKey,
          fixIssues: [...row.fixes].sort((a, b) => a - b),
        },
    );
  }

  // A pattern is systemic only across two or more distinct fix issues.
  const systemic = new Map<
    string,
    { incidents: Set<string>; evidence: Set<string> }
  >();
  for (const { record, fixIssue } of used) {
    if (record.classification !== "regression" || record.pattern === null) {
      continue;
    }
    const row = systemic.get(record.pattern) ??
      { incidents: new Set<string>(), evidence: new Set<string>() };
    row.incidents.add(groupKey(record.repo, fixIssue));
    row.evidence.add(scrub(`${record.repo}#${fixIssue}`));
    systemic.set(record.pattern, row);
  }
  const systemicPatterns = [...systemic]
    .filter(([, row]) => row.incidents.size >= 2)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([pattern, row]) => ({
      pattern,
      incidents: row.incidents.size,
      evidence: [...row.evidence].sort(),
      guidance: input.guidance === null
        ? null
        : guidanceFor(input.guidance, pattern, start, end),
    }));
  if (input.guidance === null) {
    if (systemicPatterns.length > 0) {
      gaps.add(
        "review-learning guidance ledger was not supplied; systemic patterns are not matched to guidance issues",
      );
    }
  } else {
    for (const row of systemicPatterns) {
      if (row.guidance !== null && row.guidance.issues.length === 0) {
        gaps.add(
          scrub(
            `systemic pattern ${row.pattern} has no tracked guidance issue; route it through review-fleet-prs step 3`,
          ),
        );
      }
    }
  }

  let staleIssuesCaught: number | null = null;
  if (evidence.staleIssues === null) {
    gaps.add(
      "stale issues caught pre-implementation were not supplied; the lifecycle ledger does not record them",
    );
  } else {
    staleIssuesCaught = new Set(
      evidence.staleIssues
        .filter((row) => {
          const closed = Date.parse(row.closedAt);
          return closed >= start && closed <= end;
        })
        .map((row) => groupKey(row.repo, row.issueNumber)),
    ).size;
  }

  // Each fix's events are counted once, even when two records share the fix.
  const rows = [
    ...new Set(
      used.map(({ record, fixIssue }) => groupKey(record.repo, fixIssue)),
    ),
  ].map(costOf);
  const measured = rows.flatMap((row) => row.spend ? [row.spend] : []);
  const followOns: Record<string, number> = {};
  for (const row of rows) {
    for (const [kind, count] of Object.entries(row.followOns)) {
      followOns[kind] = (followOns[kind] ?? 0) + count;
    }
  }
  if (!evidence.historyComplete) {
    gaps.add(
      "Ledger history/host coverage is incomplete; cost is a lower bound.",
    );
  }

  return {
    window: { start: evidence.start, end: evidence.end },
    source: scrub(evidence.source),
    historyComplete: evidence.historyComplete,
    counts,
    incidents,
    repeatedFixes,
    systemicPatterns,
    staleIssuesCaught,
    cost: {
      spend: sumBuckets(
        measured,
        evidence.historyComplete && measured.length === rows.length &&
          rows.length > 0,
      ),
      followOns,
      invocations: rows.reduce((sum, row) => sum + row.invocations, 0),
      failedGates: rows.reduce((sum, row) => sum + row.failedGates, 0),
    },
    evidenceGaps: [...gaps].sort(),
    limitations: LIMITATIONS,
  };
}
