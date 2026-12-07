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
  compareStrings,
  dependabotDependencyKey,
  groupByAdvisory,
  mergeGroupFields,
  normaliseAdvisoryId,
  sharesAdvisory,
  uniqSorted,
} from "./advisory_identity.ts";
import {
  alertFingerprintMarker,
  extractAlertFingerprints,
} from "./alert_feeds/alert_fingerprint.ts";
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
  /** Digests of every scanned inventory path; absent on legacy markers. */
  coverage?: string[];
  /** Labels absent before this writer added them; only these may be removed. */
  ownedLabels?: string[];
  /** Current GitHub labels, populated by the trusted listing, never persisted. */
  labels?: string[];
}

/** A feed scan; a failed scan must never drive closures. */
export type ScanOutcome =
  | {
    kind: "complete";
    groups: AdvisoryGroup[];
    defaultBranch: boolean;
    coverage?: string[];
  }
  | { kind: "failed"; reason: string };

/** A tracking-issue action produced by reconciliation. */
export type ReconcileAction =
  | {
    kind: "create";
    group: AdvisoryGroup;
    state: TrackingState;
    recheckAt: string | null;
  }
  | {
    kind: "update";
    issueNumber: number;
    group: AdvisoryGroup;
    state: TrackingState;
    recheckAt: string | null;
  }
  | {
    kind: "promote";
    issueNumber: number;
    group: AdvisoryGroup;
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
  /** Resolved instances, integrity and upstream path edges, if scanned. */
  exposure?: readonly string[];
}

/** A fresh scan of one ref; a failed scan never counts as clean. */
export type QualificationScan =
  | { kind: "complete"; findings: readonly ExposureFinding[] }
  | { kind: "failed"; reason: string };

/**
 * Existing exposure the PR leaves unchanged: either no suitable fix exists, or a
 * suitable fix exists but policy defines no remediation deadline, so it is not due.
 */
export interface TrackedRisk {
  dependencyKey: string;
  aliases: string[];
  resolvedVersions: string[];
  inventories: string[];
  suitability: Extract<
    FixSuitability,
    { kind: "no-suitable-fix" | "suitable" }
  >;
}

/** The merge verdict; tracked risks are listed on both outcomes. */
export type MergeQualification =
  | { verdict: "pass"; trackedRisks: TrackedRisk[] }
  | { verdict: "fail"; reasons: string[]; trackedRisks: TrackedRisk[] };

/** Marker on the body's first line; values are quote-free and bounded to avoid backtracking. */
const MARKER_PATTERN =
  /^<!-- vibe-advisory-track key="([^"]{0,200})" aliases="([^"]{0,200})" state="([^"]{0,200})" first-seen="([^"]{0,200})" recheck="([^"]{0,200})"(?: coverage="([a-f0-9,]{1,16384})")?(?: owned-labels="([^"]{0,200})")? -->$/;
const MANAGED_LABELS = new Set([
  "security",
  "severity:low",
  "severity:medium",
  "severity:high",
  "severity:critical",
  "idle-task",
  "escalated",
]);
/** Feed-supplied dependency key; bounded and free of quotes, spaces and comment delimiters. */
const DEPENDENCY_KEY = /^[a-z0-9._-]{1,40}:[A-Za-z0-9@/._+-]{1,160}$/;
const TRACKING_STATES: readonly TrackingState[] = [
  "deferred",
  "actionable",
  "unknown",
];
const HOUR_MS = 3_600_000;

/** How long a deferred advisory waits before its next review, when nothing sooner is known. */
export const DEFAULT_REVIEW_INTERVAL_HOURS = 168;

/** Render the first-line marker the worker writes into a tracking issue body. */
export function renderTrackingMarker(
  t: Omit<TrackedAdvisory, "issueNumber">,
): string {
  if (!DEPENDENCY_KEY.test(t.dependencyKey)) {
    throw new Error(`rejected dependency key: ${t.dependencyKey}`);
  }
  if (
    t.coverage !== undefined &&
    (t.coverage.length === 0 ||
      t.coverage.some((value) =>
        value.length !== 64 ||
        ![...value].every((c) => "0123456789abcdef".includes(c))
      ))
  ) {
    throw new Error("tracking coverage must contain SHA-256 inventory digests");
  }
  if (t.aliases.length === 0) {
    throw new Error("tracking marker requires at least one advisory alias");
  }
  if (t.ownedLabels?.some((label) => !MANAGED_LABELS.has(label))) {
    throw new Error("tracking marker contains an unmanaged owned label");
  }
  const marker = `<!-- vibe-advisory-track key="${t.dependencyKey}" aliases="${
    t.aliases.join(",")
  }" state="${t.state}" first-seen="${t.firstSeen}" recheck="${
    t.recheckAt ?? ""
  }"${t.coverage === undefined ? "" : ` coverage="${t.coverage.join(",")}"`}${
    t.ownedLabels === undefined
      ? ""
      : ` owned-labels="${uniqSorted(t.ownedLabels).join(",")}"`
  } -->`;
  if (parseTrackingMarker(marker) === null) {
    throw new Error("tracking marker contains invalid or oversized fields");
  }
  return marker;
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
    rawCoverage,
    rawOwnedLabels,
  ] = match;
  const coverage = rawCoverage?.split(",");
  const ownedLabels = rawOwnedLabels === undefined
    ? undefined
    : rawOwnedLabels === ""
    ? []
    : rawOwnedLabels.split(",");
  if (ownedLabels?.some((label) => !MANAGED_LABELS.has(label))) return null;
  if (coverage?.some((value) => value.length !== 64)) return null;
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
    ...(coverage === undefined ? {} : { coverage }),
    ...(ownedLabels === undefined ? {} : { ownedLabels }),
  };
}

/** Read the alert-feed producer's legacy header, never its fenced advisory text. */
export function parseLegacyAlertTracking(
  repo: string,
  body: string,
  createdAt: unknown,
): Omit<TrackedAdvisory, "issueNumber"> | null {
  const [first = "", details = ""] = body.split("\n\n", 2);
  const [fingerprint] = extractAlertFingerprints(first);
  const prefix = `dependabot:${repo}:`;
  if (
    fingerprint === undefined || !fingerprint.startsWith(prefix) ||
    first !== alertFingerprintMarker(fingerprint)
  ) return null;
  const alias = normaliseAdvisoryId(fingerprint.slice(prefix.length));
  if (alias === null) return null;
  const packages = details.split("\n").filter((line) =>
    line.startsWith("**Package:** ")
  );
  if (packages.length !== 1) return null;
  const value = packages[0]!.slice("**Package:** ".length);
  const ecosystemAt = value.lastIndexOf(" (");
  if (ecosystemAt < 0 || !value.endsWith(")")) return null;
  const key = dependabotDependencyKey(
    value.slice(ecosystemAt + 2, -1),
    value.slice(0, ecosystemAt),
  );
  if (key === null || !DEPENDENCY_KEY.test(key)) return null;
  if (
    typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt))
  ) {
    throw new Error("legacy alert createdAt is missing or invalid");
  }
  return {
    dependencyKey: key,
    aliases: [alias],
    state: "unknown",
    firstSeen: createdAt,
    recheckAt: null,
  };
}

/** Scrub a free-text value and collapse newlines so it stays on one bullet. */
export const inline = (text: string): string =>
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
export function recheckFor(
  s: FixSuitability,
  now: Date,
  hours: number,
): string | null {
  if (s.kind !== "no-suitable-fix") return null;
  const fallback = new Date(now.getTime() + hours * HOUR_MS).toISOString();
  return s.reason === "too-young" ? (s.eligibleAt ?? fallback) : fallback;
}

/** Owner review is required for a known-exploited advisory, or a critical one not yet actionable. */
function needsEscalation(
  group: AdvisoryGroup,
  state: TrackingState,
): boolean {
  return group.knownExploited ||
    (group.severity === "critical" && state !== "actionable");
}

/** Permitted severity, repair pickup and mitigation signals; reserved priorities are never applied. */
export function trackingLabels(
  group: AdvisoryGroup,
  state: TrackingState,
): string[] {
  return [
    "security",
    ...(group.severity === "unknown" ? [] : [
      `severity:${group.severity === "moderate" ? "medium" : group.severity}`,
    ]),
    ...(state === "actionable" ? ["idle-task"] : []),
    ...(needsEscalation(group, state) ? ["escalated"] : []),
  ];
}

/** Keep pre-existing labels; release only labels this writer recorded adding. */
export function reconcileTrackingLabels(
  tracked: Pick<TrackedAdvisory, "labels" | "ownedLabels">,
  desired: readonly string[],
) {
  const present = tracked.labels ?? [];
  const owned = tracked.ownedLabels ?? [];
  return {
    add: desired.filter((label) => !present.includes(label)),
    remove: owned.filter((label) =>
      present.includes(label) && !desired.includes(label)
    ),
    ownedLabels: desired.filter((label) =>
      owned.includes(label) || !present.includes(label)
    ),
  };
}

/** Render the body of a tracking issue: its marker on line one, then a bullet list. */
export function renderTrackingIssueBody(input: {
  group: AdvisoryGroup;
  suitability: FixSuitability;
  state: TrackingState;
  firstSeen: string;
  recheckAt: string | null;
  publicRepository: boolean;
  coverage?: string[];
  exposure?: readonly string[];
  revision?: string;
  ownedLabels?: string[];
}): string {
  const { group, suitability, state, firstSeen, recheckAt, publicRepository } =
    input;
  const escalate = needsEscalation(group, state);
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
      ...(input.coverage === undefined ? {} : { coverage: input.coverage }),
      ...(input.ownedLabels === undefined
        ? {}
        : { ownedLabels: input.ownedLabels }),
    }),
    `- Advisory aliases: ${list(group.aliases)}`,
    `- Dependency: ${inline(group.dependencyKey)}`,
    `- Affected resolved versions: ${list(group.resolvedVersions)}`,
    publicRepository
      ? "- Inventories: withheld in a public repository"
      : `- Inventories: ${list(group.inventories)}`,
    ...(input.exposure === undefined ? [] : [
      publicRepository
        ? "- Exposure: withheld in a public repository"
        : `- Exposure: ${list(input.exposure)}`,
    ]),
    ...(input.revision === undefined
      ? []
      : [`- Assessed default-branch revision: ${input.revision}`]),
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
 * with no actions; resolution needs a complete default-branch scan covering
 * the issue's recorded inventory scope. Legacy markers cannot prove that scope.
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
  // Historical aliases bridge feeds even when a later feed omits an old id.
  const linked = groupByAdvisory<AdvisoryGroup | TrackedAdvisory>(
    [...scan.groups, ...tracked],
    (item) => ({ key: item.dependencyKey, aliases: item.aliases }),
  );
  for (const members of linked) {
    const current = members.filter((m): m is AdvisoryGroup =>
      "inventories" in m
    );
    if (current.length === 0) continue;
    const group: AdvisoryGroup = {
      dependencyKey: current[0]!.dependencyKey,
      ...mergeGroupFields(current),
      aliases: uniqSorted(members.flatMap((m) => m.aliases)),
    };
    const suitability = suitabilityOf(group);
    const state = stateFor(suitability);
    const recheckAt = recheckFor(suitability, now, reviewIntervalHours);
    const matches = tracked
      .filter((t) =>
        !claimed.has(t.issueNumber) &&
        t.dependencyKey === group.dependencyKey &&
        sharesAdvisory(t.aliases, group.aliases)
      )
      .sort((a, b) => a.issueNumber - b.issueNumber);
    const [keep, ...duplicates] = matches;
    if (keep === undefined) {
      actions.push({ kind: "create", group, state, recheckAt });
      continue;
    }
    for (const match of matches) claimed.add(match.issueNumber);
    // A narrower scan cannot overwrite or de-duplicate a broader record.
    if (
      matches.some((match) =>
        match.coverage?.some((v) => !scan.coverage?.includes(v))
      )
    ) continue;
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
      });
    } else {
      actions.push({
        kind: "update",
        issueNumber: keep.issueNumber,
        group,
        state,
        recheckAt,
      });
    }
  }
  // Only a complete default-branch scan may close a record it no longer sees.
  if (scan.defaultBranch) {
    for (const t of tracked) {
      if (
        !claimed.has(t.issueNumber) && scan.coverage !== undefined &&
        t.coverage !== undefined && t.coverage.every((v) =>
          scan.coverage!.includes(v)
        )
      ) {
        closes.push({ kind: "close-resolved", issueNumber: t.issueNumber });
      }
    }
  }
  closes.sort((a, b) => a.issueNumber - b.issueNumber);
  return { ok: true, actions: [...actions, ...closes] };
}

/**
 * Qualify a merge candidate against the base branch. Existing exposure that the
 * PR leaves exactly as it was passes and is reported as a tracked risk, whether
 * it has no suitable fix or a suitable one: policy defines no remediation
 * deadline, so a suitable fix is not yet due (the tracking issue is promoted to
 * actionable instead). New or increased exposure (suitable fix or not), an
 * unknown fix status, or a failed scan on either side fails.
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
    for (const { group, suitability, exposure } of candidate.findings) {
      const label = `${inline(group.dependencyKey)} (${list(group.aliases)})`;
      if (suitability.kind === "unknown") {
        reasons.push(
          `unknown fix status for ${label}: ${inline(suitability.reason)}`,
        );
      } else if (isUnchangedExposure(group, exposure, base.findings)) {
        trackedRisks.push({
          dependencyKey: group.dependencyKey,
          aliases: group.aliases,
          resolvedVersions: group.resolvedVersions,
          inventories: group.inventories,
          suitability,
        });
      } else {
        const detail = isUnchangedExposure(group, undefined, base.findings)
          ? "dependency paths/instances not on the base"
          : `${list(group.resolvedVersions)} not on the base`;
        reasons.push(`new or increased exposure for ${label}: ${detail}`);
      }
    }
  }
  return reasons.length > 0
    ? { verdict: "fail", reasons, trackedRisks }
    : { verdict: "pass", trackedRisks };
}

/** True when every candidate exposure token (dependency path or resolved instance) is already on the base: the exposure is not new or increased. */
export function exposureNotIncreased(
  candidate: readonly string[],
  base: readonly string[],
): boolean {
  return candidate.every((token) => base.includes(token));
}

/** True when a base finding covers the same dependency and advisory, versions and inventories. */
function isUnchangedExposure(
  group: AdvisoryGroup,
  exposure: readonly string[] | undefined,
  baseFindings: readonly ExposureFinding[],
): boolean {
  return baseFindings.some(({ group: b, exposure: baseExposure }) =>
    b.dependencyKey === group.dependencyKey &&
    sharesAdvisory(b.aliases, group.aliases) &&
    group.resolvedVersions.every((v) => b.resolvedVersions.includes(v)) &&
    group.inventories.every((i) => b.inventories.includes(i)) &&
    (exposure === undefined ||
      (baseExposure !== undefined &&
        exposureNotIncreased(exposure, baseExposure)))
  );
}

/** Unknown member wins, then a suitable one, else the first no-suitable-fix; undefined when empty. */
export function worstSuitability(
  members: readonly FixSuitability[],
): FixSuitability | undefined {
  return members.find((s) => s.kind === "unknown") ??
    members.find((s) => s.kind === "suitable") ?? members[0];
}

/**
 * Merge findings from several inventories into one per dependency key and
 * shared advisory (transitively), so one advisory yields one tracking record.
 */
export function mergeExposureFindings(
  findings: readonly ExposureFinding[],
): ExposureFinding[] {
  const merged: ExposureFinding[] = [];
  for (
    const members of groupByAdvisory(findings, (f) => ({
      key: f.group.dependencyKey,
      aliases: f.group.aliases,
    }))
  ) {
    const groups = members.map((m) => m.group);
    merged.push({
      group: {
        dependencyKey: groups[0]!.dependencyKey,
        ...mergeGroupFields(groups),
      },
      suitability: worstSuitability(members.map((m) => m.suitability))!,
      ...(members.some((m) => m.exposure !== undefined)
        ? {
          exposure: uniqSorted(members.flatMap((m) => [...(m.exposure ?? [])])),
        }
        : {}),
    });
  }
  return merged.sort((a, b) =>
    compareStrings(a.group.dependencyKey, b.group.dependencyKey) ||
    compareStrings(a.group.aliases[0] ?? "", b.group.aliases[0] ?? "")
  );
}
