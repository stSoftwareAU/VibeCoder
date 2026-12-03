/**
 * Deduplicated advisory tracking-issue lifecycle and merge qualification (Issue #5717).
 *
 * One tracking issue per advisory-and-dependency, found again by its first-line
 * marker, so a repeated or cross-feed scan updates it instead of filing another.
 * Reconciliation is pure: it returns the actions to take and never closes on an
 * unavailable feed. Pure — no I/O.
 */
import type { FixSuitability } from "./advisory_fix_suitability.ts";
import {
  type AdvisoryGroup,
  type AdvisorySeverity,
  normaliseAdvisoryId,
  sharesAdvisory,
} from "./advisory_identity.ts";
import { scrubUntrustedText } from "./prompt_delimiter.ts";

/** Whether a tracked advisory awaits a fix, is ready to act on, or has unknown fix status. */
export type TrackingState = "deferred" | "actionable" | "unknown";

/** A tracking issue read back from its marker, with its issue number. */
export interface TrackedAdvisory {
  issueNumber: number;
  dependencyKey: string;
  aliases: string[];
  state: TrackingState;
  firstSeen: string;
  recheckAt: string | null;
}

/** A feed scan; a failed scan must never drive closures. */
export type ScanOutcome =
  | { kind: "complete"; groups: AdvisoryGroup[]; defaultBranch: boolean }
  | { kind: "failed"; reason: string };

/** A tracking-issue action produced by reconciliation. */
export type ReconcileAction =
  | {
    kind: "create";
    group: AdvisoryGroup;
    state: TrackingState;
    recheckAt: string | null;
    escalate: boolean;
  }
  | {
    kind: "update";
    issueNumber: number;
    group: AdvisoryGroup;
    state: TrackingState;
    recheckAt: string | null;
    escalate: boolean;
  }
  | {
    kind: "promote";
    issueNumber: number;
    group: AdvisoryGroup;
    escalate: boolean;
  }
  | { kind: "close-duplicate"; issueNumber: number; duplicateOf: number }
  | { kind: "close-resolved"; issueNumber: number };

type CloseAction = Extract<
  ReconcileAction,
  { kind: "close-duplicate" | "close-resolved" }
>;

/** One advisory group on a scanned ref, with its fix assessment. */
export interface ExposureFinding {
  group: AdvisoryGroup;
  suitability: FixSuitability;
}

/** A fresh scan of one ref; a failed scan never counts as clean. */
export type QualificationScan =
  | { kind: "complete"; findings: readonly ExposureFinding[] }
  | { kind: "failed"; reason: string };

/** Existing exposure the PR leaves unchanged and that has no suitable fix. */
export interface TrackedRisk {
  dependencyKey: string;
  aliases: string[];
  resolvedVersions: string[];
  inventories: string[];
  suitability: Extract<FixSuitability, { kind: "no-suitable-fix" }>;
}

/** The merge verdict; tracked risks are listed on both outcomes. */
export type MergeQualification =
  | { verdict: "pass"; trackedRisks: TrackedRisk[] }
  | { verdict: "fail"; reasons: string[]; trackedRisks: TrackedRisk[] };

/** Marker on the body's first line; values are quote-free and bounded to avoid backtracking. */
const MARKER_PATTERN =
  /^<!-- vibe-advisory-track key="([^"]{0,200})" aliases="([^"]{0,200})" state="([^"]{0,200})" first-seen="([^"]{0,200})" recheck="([^"]{0,200})" -->$/;
/** Feed-supplied dependency key; bounded and free of quotes, spaces and comment delimiters. */
const DEPENDENCY_KEY = /^[a-z0-9._-]{1,40}:[A-Za-z0-9@/._+-]{1,160}$/;
const TRACKING_STATES: readonly TrackingState[] = [
  "deferred",
  "actionable",
  "unknown",
];
const HOUR_MS = 3_600_000;

/** Render the first-line marker the worker writes into a tracking issue body. */
export function renderTrackingMarker(
  t: Omit<TrackedAdvisory, "issueNumber">,
): string {
  if (!DEPENDENCY_KEY.test(t.dependencyKey)) {
    throw new Error(`rejected dependency key: ${t.dependencyKey}`);
  }
  if (t.aliases.length === 0) {
    throw new Error("tracking marker requires at least one advisory alias");
  }
  return `<!-- vibe-advisory-track key="${t.dependencyKey}" aliases="${
    t.aliases.join(",")
  }" state="${t.state}" first-seen="${t.firstSeen}" recheck="${
    t.recheckAt ?? ""
  }" -->`;
}

/** Parse the marker from the body's first line only; anything malformed is null. */
export function parseTrackingMarker(
  body: string,
): Omit<TrackedAdvisory, "issueNumber"> | null {
  const [first = ""] = body.split("\n", 1);
  const match = MARKER_PATTERN.exec(first.replace(/\r$/, ""));
  if (!match) return null;
  const [
    ,
    key = "",
    rawAliases = "",
    rawState = "",
    firstSeen = "",
    recheck = "",
  ] = match;
  const aliases: string[] = [];
  for (const raw of rawAliases === "" ? [] : rawAliases.split(",")) {
    const id = normaliseAdvisoryId(raw);
    if (id === null) return null;
    aliases.push(id);
  }
  if (aliases.length === 0) return null;
  const state = TRACKING_STATES.find((s) => s === rawState);
  if (state === undefined) return null;
  if (!DEPENDENCY_KEY.test(key)) return null;
  if (!Number.isFinite(Date.parse(firstSeen))) return null;
  if (recheck !== "" && !Number.isFinite(Date.parse(recheck))) return null;
  return {
    dependencyKey: key,
    aliases,
    state,
    firstSeen,
    recheckAt: recheck === "" ? null : recheck,
  };
}

/** Scrub a free-text value and collapse newlines so it stays on one bullet. */
const inline = (text: string): string =>
  scrubUntrustedText(text).replace(/[\r\n]+/g, " ");

/** A bullet's comma-separated values, or `n/a` when there are none. */
const list = (values: readonly string[]): string =>
  values.length > 0 ? values.map(inline).join(", ") : "n/a";

/** The state a suitability assessment puts an advisory into. */
export function stateFor(s: FixSuitability): TrackingState {
  if (s.kind === "suitable") return "actionable";
  return s.kind === "no-suitable-fix" ? "deferred" : "unknown";
}

/** The verified-fix bullet text for a suitability assessment. */
function fixedVersionText(s: FixSuitability): string {
  if (s.kind === "suitable") return `${inline(s.version)} via ${s.via}`;
  if (s.kind === "unknown") return "unknown";
  if (s.reason === "no-patch") return "none";
  const candidate = s.candidate === null ? "n/a" : inline(s.candidate);
  return `none suitable yet (${s.reason}; candidate ${candidate} published ${
    s.candidatePublishedAt ?? "n/a"
  }, eligible ${s.eligibleAt ?? "n/a"})`;
}

/** When a deferred advisory is next reviewed: the too-young eligibility date, else one interval on. */
function recheckFor(
  s: FixSuitability,
  now: Date,
  hours: number,
): string | null {
  if (s.kind !== "no-suitable-fix") return null;
  const fallback = new Date(now.getTime() + hours * HOUR_MS).toISOString();
  return s.reason === "too-young" ? (s.eligibleAt ?? fallback) : fallback;
}

/** Render the body of a tracking issue: its marker on line one, then a bullet list. */
export function renderTrackingIssueBody(input: {
  group: AdvisoryGroup;
  suitability: FixSuitability;
  state: TrackingState;
  firstSeen: string;
  recheckAt: string | null;
  publicRepository: boolean;
}): string {
  const { group, suitability, state, firstSeen, recheckAt, publicRepository } =
    input;
  const escalate = group.knownExploited ||
    (group.severity === "critical" && state !== "actionable");
  const fixedSince = suitability.kind === "suitable"
    ? (suitability.publishedAt ?? "n/a")
    : "n/a";
  return [
    renderTrackingMarker({
      dependencyKey: group.dependencyKey,
      aliases: group.aliases,
      state,
      firstSeen,
      recheckAt,
    }),
    `- Advisory aliases: ${list(group.aliases)}`,
    `- Dependency: ${inline(group.dependencyKey)}`,
    `- Affected resolved versions: ${list(group.resolvedVersions)}`,
    publicRepository
      ? "- Inventories: withheld in a public repository"
      : `- Inventories: ${list(group.inventories)}`,
    `- Severity: ${group.severity}`,
    `- Sources: ${list(group.sources)}`,
    `- Source URLs: ${list(group.sourceUrls)}`,
    `- First seen: ${firstSeen}`,
    `- Verified fixed version: ${fixedVersionText(suitability)}`,
    `- Fix available since: ${fixedSince}`,
    "- Remediation deadline: per canonical policy — no numerical deadline is defined yet",
    `- Next review: ${recheckAt ?? "next scan"}`,
    ...(escalate
      ? [
        "- Escalation: owner review for mitigation is required even without a suitable fix.",
      ]
      : []),
  ].join("\n");
}

/**
 * Decide the tracking-issue actions for a scan. A failed scan returns ok:false
 * with no actions; closes-as-resolved only happen on a complete default-branch scan.
 */
export function reconcileAdvisories(input: {
  scan: ScanOutcome;
  tracked: readonly TrackedAdvisory[];
  suitabilityOf: (g: AdvisoryGroup) => FixSuitability;
  now: Date;
  reviewIntervalHours: number;
}): { ok: true; actions: ReconcileAction[] } | { ok: false; reason: string } {
  const { scan, tracked, suitabilityOf, now, reviewIntervalHours } = input;
  if (!Number.isFinite(reviewIntervalHours) || reviewIntervalHours <= 0) {
    throw new RangeError(
      `reviewIntervalHours must be a finite number > 0, got ${reviewIntervalHours}`,
    );
  }
  if (scan.kind === "failed") return { ok: false, reason: scan.reason };

  const claimed = new Set<number>(); // issues already matched to a group or closed
  const actions: ReconcileAction[] = [];
  const closes: CloseAction[] = [];
  for (const group of scan.groups) {
    const suitability = suitabilityOf(group);
    const state = stateFor(suitability);
    const recheckAt = recheckFor(suitability, now, reviewIntervalHours);
    const escalate = group.knownExploited ||
      (group.severity === "critical" && state !== "actionable");
    const matches = tracked
      .filter((t) =>
        !claimed.has(t.issueNumber) &&
        t.dependencyKey === group.dependencyKey &&
        sharesAdvisory(t.aliases, group.aliases)
      )
      .sort((a, b) => a.issueNumber - b.issueNumber);
    const [keep, ...duplicates] = matches;
    if (keep === undefined) {
      actions.push({ kind: "create", group, state, recheckAt, escalate });
      continue;
    }
    claimed.add(keep.issueNumber);
    for (const d of duplicates) {
      claimed.add(d.issueNumber);
      closes.push({
        kind: "close-duplicate",
        issueNumber: d.issueNumber,
        duplicateOf: keep.issueNumber,
      });
    }
    if (state === "actionable" && keep.state !== "actionable") {
      actions.push({
        kind: "promote",
        issueNumber: keep.issueNumber,
        group,
        escalate,
      });
    } else {
      actions.push({
        kind: "update",
        issueNumber: keep.issueNumber,
        group,
        state,
        recheckAt,
        escalate,
      });
    }
  }
  // Only a complete default-branch scan may close a record it no longer sees.
  if (scan.defaultBranch) {
    for (const t of tracked) {
      if (!claimed.has(t.issueNumber)) {
        closes.push({ kind: "close-resolved", issueNumber: t.issueNumber });
      }
    }
  }
  closes.sort((a, b) => a.issueNumber - b.issueNumber);
  return { ok: true, actions: [...actions, ...closes] };
}

/**
 * Qualify a merge candidate against the base branch. Existing exposure that the
 * PR leaves exactly as it was, and that has no suitable fix, passes and is
 * reported as a tracked risk. New or increased exposure, an unknown fix status,
 * a suitable fix not applied, or a failed scan on either side fails.
 */
export function qualifyMergeCandidate(input: {
  base: QualificationScan;
  candidate: QualificationScan;
}): MergeQualification {
  const { base, candidate } = input;
  const reasons: string[] = [];
  const trackedRisks: TrackedRisk[] = [];
  if (base.kind === "failed") {
    reasons.push(`base advisory scan failed: ${inline(base.reason)}`);
  }
  if (candidate.kind === "failed") {
    reasons.push(`candidate advisory scan failed: ${inline(candidate.reason)}`);
  }
  if (base.kind === "complete" && candidate.kind === "complete") {
    for (const { group, suitability } of candidate.findings) {
      const label = `${inline(group.dependencyKey)} (${list(group.aliases)})`;
      if (suitability.kind === "unknown") {
        reasons.push(
          `unknown fix status for ${label}: ${inline(suitability.reason)}`,
        );
      } else if (suitability.kind === "suitable") {
        reasons.push(
          `suitable fix available for ${label}: ${
            inline(suitability.version)
          } — remediate before merge`,
        );
      } else if (isUnchangedExposure(group, base.findings)) {
        trackedRisks.push({
          dependencyKey: group.dependencyKey,
          aliases: group.aliases,
          resolvedVersions: group.resolvedVersions,
          inventories: group.inventories,
          suitability,
        });
      } else {
        reasons.push(
          `new or increased exposure for ${label}: ${
            list(group.resolvedVersions)
          } not on the base`,
        );
      }
    }
  }
  return reasons.length > 0
    ? { verdict: "fail", reasons, trackedRisks }
    : { verdict: "pass", trackedRisks };
}

/** True when a base finding covers the same dependency and advisory, versions and inventories. */
function isUnchangedExposure(
  group: AdvisoryGroup,
  baseFindings: readonly ExposureFinding[],
): boolean {
  return baseFindings.some(({ group: b }) =>
    b.dependencyKey === group.dependencyKey &&
    sharesAdvisory(b.aliases, group.aliases) &&
    group.resolvedVersions.every((v) => b.resolvedVersions.includes(v)) &&
    group.inventories.every((i) => b.inventories.includes(i))
  );
}

/** Unknown member wins, then a suitable one, else the first no-suitable-fix; undefined when empty. */
export function worstSuitability(
  members: readonly FixSuitability[],
): FixSuitability | undefined {
  return members.find((s) => s.kind === "unknown") ??
    members.find((s) => s.kind === "suitable") ?? members[0];
}

const SEVERITY_ORDER: readonly AdvisorySeverity[] = [
  "unknown",
  "low",
  "moderate",
  "high",
  "critical",
];

const uniqSorted = (values: Iterable<string>): string[] =>
  [...new Set(values)].sort();

/**
 * Merge findings from several inventories into one per dependency key and
 * shared advisory (transitively), so one advisory yields one tracking record.
 */
export function mergeExposureFindings(
  findings: readonly ExposureFinding[],
): ExposureFinding[] {
  const parent = findings.map((_, i) => i);
  const find = (i: number): number =>
    parent[i] === i ? i : (parent[i] = find(parent[i]!));
  for (let i = 0; i < findings.length; i++) {
    for (let j = i + 1; j < findings.length; j++) {
      const a = findings[i]!.group;
      const b = findings[j]!.group;
      if (
        a.dependencyKey === b.dependencyKey &&
        sharesAdvisory(a.aliases, b.aliases)
      ) {
        parent[find(i)] = find(j);
      }
    }
  }
  const buckets = new Map<number, ExposureFinding[]>();
  findings.forEach((f, i) => {
    const root = find(i);
    buckets.set(root, [...(buckets.get(root) ?? []), f]);
  });
  const merged: ExposureFinding[] = [];
  for (const members of buckets.values()) {
    const groups = members.map((m) => m.group);
    const severity = groups.reduce<AdvisorySeverity>(
      (top, g) =>
        SEVERITY_ORDER.indexOf(g.severity) > SEVERITY_ORDER.indexOf(top)
          ? g.severity
          : top,
      "unknown",
    );
    merged.push({
      group: {
        dependencyKey: groups[0]!.dependencyKey,
        aliases: uniqSorted(groups.flatMap((g) => g.aliases)),
        resolvedVersions: uniqSorted(groups.flatMap((g) => g.resolvedVersions)),
        inventories: uniqSorted(groups.flatMap((g) => g.inventories)),
        severity,
        sourceUrls: uniqSorted(groups.flatMap((g) => g.sourceUrls)),
        sources: uniqSorted(groups.flatMap((g) => g.sources)),
        knownExploited: groups.some((g) => g.knownExploited),
      },
      suitability: worstSuitability(members.map((m) => m.suitability))!,
    });
  }
  return merged.sort((a, b) =>
    a.group.dependencyKey < b.group.dependencyKey
      ? -1
      : a.group.dependencyKey > b.group.dependencyKey
      ? 1
      : (a.group.aliases[0] ?? "") < (b.group.aliases[0] ?? "")
      ? -1
      : 1
  );
}
