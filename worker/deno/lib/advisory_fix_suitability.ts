/**
 * Suitable-fix selection under the repository's minimum dependency age (Issue #5717).
 *
 * Pure: no I/O and no env reads.
 */

import {
  clearsMinimumAge,
  minimumAgeEligibleAtMs,
} from "./tool_release_age.ts";

export interface Semver {
  major: number;
  minor: number;
  patch: number;
  pre: string[];
}

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** Strict `MAJOR.MINOR.PATCH[-pre][+build]`; anything else is null. */
export function parseSemver(text: string): Semver | null {
  const m = SEMVER.exec(text);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] === undefined ? [] : m[4].split("."),
  };
}

const cmp = <T extends number | string>(a: T, b: T): number =>
  a < b ? -1 : a > b ? 1 : 0;

/** Semver precedence (build metadata ignored). */
export function compareSemver(a: Semver, b: Semver): number {
  const core = cmp(a.major, b.major) || cmp(a.minor, b.minor) ||
    cmp(a.patch, b.patch);
  if (core !== 0) return core;
  if (a.pre.length === 0 || b.pre.length === 0) {
    // A release outranks any prerelease of the same core version.
    return a.pre.length === b.pre.length ? 0 : a.pre.length === 0 ? 1 : -1;
  }
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    const c = xNum && yNum
      ? cmp(Number(x), Number(y))
      : xNum
      ? -1
      : yNum
      ? 1
      : cmp(x, y);
    if (c !== 0) return c;
  }
  return 0;
}

export interface PatchCandidate {
  version: string;
  publishedAt: string | null;
  compatible: boolean | null;
}

export interface SecurityException {
  scope: string;
  /** Exact release authorised by the maintainer; never a package-wide waiver. */
  version: string;
  authorisedBy: string;
  evidenceUrl: string;
}

export interface SuitabilityInput {
  dependencyKey: string;
  patchStatus: "patched" | "no-patch" | "unknown";
  candidates: readonly PatchCandidate[];
  /** The repository's own configured minimum; null or 0 means none. */
  minimumAgeHours: number | null;
  now: Date;
  exception?: SecurityException | null;
}

export type FixSuitability =
  | {
    kind: "suitable";
    version: string;
    publishedAt: string | null;
    via: "age-eligible" | "authorised-exception";
  }
  | {
    kind: "no-suitable-fix";
    reason: "no-patch" | "too-young" | "incompatible";
    candidate: string | null;
    candidatePublishedAt: string | null;
    eligibleAt: string | null;
  }
  | { kind: "unknown"; reason: string };

type Verdict = "eligible" | "young" | "indeterminate" | "incompatible";

/** Parsed publication time in ms, or NaN when missing. */
const publishedMs = (
  c: PatchCandidate,
): number => (c.publishedAt === null ? NaN : Date.parse(c.publishedAt));

const compareNumbers = (
  x: number,
  y: number,
): number => (x < y ? -1 : x > y ? 1 : 0);

/** Highest semantic version first; publication time breaks equal-version ties. */
function newestFirst(a: PatchCandidate, b: PatchCandidate): number {
  const av = parseSemver(a.version);
  const bv = parseSemver(b.version);
  return (av !== null && bv !== null ? compareSemver(bv, av) : 0) ||
    compareNumbers(publishedMs(b), publishedMs(a));
}

function newest(list: readonly PatchCandidate[]): PatchCandidate {
  return list.reduce((best, c) => (newestFirst(c, best) < 0 ? c : best));
}

function verdictFor(
  c: PatchCandidate,
  minHours: number,
  nowMs: number,
): Verdict {
  if (c.compatible === false) return "incompatible";
  if (c.compatible === null) return "indeterminate";
  const ms = publishedMs(c);
  if (!Number.isFinite(ms) || ms > nowMs || parseSemver(c.version) === null) {
    return "indeterminate";
  }
  return clearsMinimumAge(ms, nowMs, minHours) ? "eligible" : "young";
}

function validException(input: SuitabilityInput): boolean {
  const e = input.exception;
  return !!e &&
    typeof e.version === "string" && parseSemver(e.version) !== null &&
    [e.scope, e.authorisedBy, e.evidenceUrl].every((v) => v.trim() !== "") &&
    e.evidenceUrl.startsWith("https://") && e.scope === input.dependencyKey;
}

/** Picks the fix the repository's minimum dependency age allows, or explains why none is suitable. */
export function assessFixSuitability(input: SuitabilityInput): FixSuitability {
  const { patchStatus, candidates, minimumAgeHours, now } = input;
  if (
    minimumAgeHours !== null &&
    (!Number.isFinite(minimumAgeHours) || minimumAgeHours < 0)
  ) {
    throw new Error(
      `minimumAgeHours must be a finite non-negative number, got ${minimumAgeHours}`,
    );
  }
  if (patchStatus === "unknown") {
    return { kind: "unknown", reason: "patch status unknown" };
  }
  if (patchStatus === "no-patch") {
    return candidates.length > 0
      ? { kind: "unknown", reason: "feed says no-patch but lists candidates" }
      : {
        kind: "no-suitable-fix",
        reason: "no-patch",
        candidate: null,
        candidatePublishedAt: null,
        eligibleAt: null,
      };
  }
  if (candidates.length === 0) {
    return { kind: "unknown", reason: "patched but no candidate versions" };
  }

  const minHours = minimumAgeHours ?? 0;
  const nowMs = now.getTime();
  const pick = (verdict: Verdict): PatchCandidate[] =>
    candidates.filter((c) => verdictFor(c, minHours, nowMs) === verdict);

  const eligible = pick("eligible");
  if (eligible.length > 0) {
    const c = newest(eligible);
    return {
      kind: "suitable",
      version: c.version,
      publishedAt: c.publishedAt,
      via: "age-eligible",
    };
  }

  const dated = candidates.filter((c) =>
    verdictFor(c, 0, nowMs) === "eligible" &&
    c.version === input.exception?.version
  );
  if (validException(input) && dated.length > 0) {
    const c = newest(dated);
    return {
      kind: "suitable",
      version: c.version,
      publishedAt: c.publishedAt,
      via: "authorised-exception",
    };
  }

  const indeterminate = pick("indeterminate");
  if (indeterminate.length > 0) {
    return {
      kind: "unknown",
      reason: `compatibility or publication date unknown for ${
        indeterminate[0]?.version
      }`,
    };
  }

  const young = pick("young");
  if (young.length > 0) {
    const soonest = young.reduce((
      a,
      b,
    ) => (publishedMs(b) < publishedMs(a) ? b : a));
    return {
      kind: "no-suitable-fix",
      reason: "too-young",
      candidate: soonest.version,
      candidatePublishedAt: soonest.publishedAt,
      eligibleAt: new Date(
        minimumAgeEligibleAtMs(publishedMs(soonest), minHours),
      )
        .toISOString(),
    };
  }

  const c = newest(pick("incompatible"));
  return {
    kind: "no-suitable-fix",
    reason: "incompatible",
    candidate: c.version,
    candidatePublishedAt: c.publishedAt,
    eligibleAt: null,
  };
}
