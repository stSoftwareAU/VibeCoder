/**
 * Suitable-fix selection under the repository's minimum dependency age (Issue #5717).
 *
 * When the candidates are the versions an advisory names as its fix
 * (`advisoryFixes`), a compatible one still inside the minimum age is suitable
 * as a security fix: the quarantine guards routine bumps against supply-chain
 * attacks, not the fix for a known vulnerability. An aged fix is still
 * preferred. Other candidates (for example replacements for a yanked release,
 * where the publisher controls the yank) still wait out the minimum age.
 *
 * Pure: no I/O and no env reads.
 */

import {
  clearsMinimumAge,
  minimumAgeEligibleAtMs,
} from "./tool_release_age.ts";

export interface PatchCandidate {
  version: string;
  publishedAt: string | null;
  compatible: boolean | null;
}

export interface SuitabilityInput {
  dependencyKey: string;
  patchStatus: "patched" | "no-patch" | "unknown";
  candidates: readonly PatchCandidate[];
  /** The repository's own configured minimum; null or 0 means none. */
  minimumAgeHours: number | null;
  now: Date;
  /** True when every candidate is a fixed version an advisory names. */
  advisoryFixes?: boolean;
}

export type FixSuitability =
  | {
    kind: "suitable";
    version: string;
    publishedAt: string | null;
    via: "age-eligible" | "security-fix";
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

/** Newest first by publication time, then higher version; missing dates rank oldest. */
function newestFirst(a: PatchCandidate, b: PatchCandidate): number {
  const rank = (
    c: PatchCandidate,
  ): number => (Number.isNaN(publishedMs(c)) ? -Infinity : publishedMs(c));
  return compareNumbers(rank(b), rank(a)) ||
    b.version.localeCompare(a.version, undefined, { numeric: true });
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
  if (minHours <= 0) return "eligible";
  const ms = publishedMs(c);
  if (Number.isNaN(ms)) return "indeterminate";
  return clearsMinimumAge(ms, nowMs, minHours) ? "eligible" : "young";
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

  // SIMPLE-ON-PURPOSE: newest by publication time stands in for semver order — upgrade when a feed publishes back-ported patches out of order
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
    if (input.advisoryFixes === true) {
      return {
        kind: "suitable",
        version: soonest.version,
        publishedAt: soonest.publishedAt,
        via: "security-fix",
      };
    }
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
