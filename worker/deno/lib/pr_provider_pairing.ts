/**
 * Which provider wrote each pull request and which one reviewed it
 * (Issue #5846).
 *
 * Reads two records the fleet already keeps: the lifecycle ledger, whose
 * invocation events name the provider that served each run, and the reviewer's
 * round directories, whose attempt log names the provider each posted review
 * ran on. Nothing here is inferred from a configured default, a model name or a
 * GitHub login. What the records do not say is reported as unknown.
 *
 * Observation only: no review, approval, routing or merge decision reads it.
 *
 * Uses Australian English throughout (behaviour, organisation, etc.).
 */

import type { LifecycleEvent } from "./lifecycle_ledger.ts";
import {
  type PostedReview,
  type ReviewRunRecord,
} from "./review_run_record.ts";

/** One piece of recorded work on a PR; `provider` is null when unrecorded. */
export interface PrProviderEvidence {
  repo: string;
  prNumber: number;
  role: "implementation" | "repair" | "review";
  provider: string | null;
}

export type ProviderPairing = "different" | "same" | "mixed" | "unknown";

/** Why a pairing is unknown. */
export type ProviderPairingGap =
  | "implementation-provider-not-recorded"
  | "repair-provider-not-recorded"
  | "review-provider-not-recorded"
  | "no-review-recorded";

export interface ProviderPairingRow {
  repo: string;
  prNumber: number;
  pairing: ProviderPairing;
  /** Known providers that wrote or repaired the PR, sorted. */
  implementers: string[];
  /** Known providers that reviewed the PR, sorted. */
  reviewers: string[];
  /** Empty unless the pairing is unknown. */
  gaps: ProviderPairingGap[];
}

export interface ProviderPairingReport {
  counts: Record<ProviderPairing, number>;
  /** PRs of known pairing by `implementer -> reviewer`; mixed sides join on `+`. */
  pairs: Record<string, number>;
  /** PRs of unknown pairing by reason; one PR may have several. */
  gaps: Partial<Record<ProviderPairingGap, number>>;
  prs: ProviderPairingRow[];
}

/** A provider id the ledger or the round log records, or null for its absence. */
function knownProvider(id: unknown): string | null {
  return typeof id === "string" && /^[a-z][a-z0-9._-]{0,63}$/.test(id) &&
      id !== "unknown"
    ? id
    : null;
}

/**
 * Implementation and repair evidence from lifecycle events, all hosts together:
 * the run and the observation that opened its PR can be in different ledgers.
 *
 * - The pre-PR reviewer's own invocations are not implementation.
 * - A failed launch that reported no tokens did no recorded work, so a fallback
 *   is credited to the provider that then served the run.
 * - An assignment that opened several PRs on several providers cannot be split
 *   between them, so each is unrecorded.
 * - A repair run's event names no provider, so a repair is always unrecorded.
 */
export function providerEvidenceFromLifecycle(
  events: readonly LifecycleEvent[],
): PrProviderEvidence[] {
  const prsByAssignment = new Map<string, Map<string, [string, number]>>();
  const providers = new Map<string, Set<string | null>>();
  const evidence: PrProviderEvidence[] = [];
  for (const event of events) {
    if (event.kind === "outcome" && event.prNumber !== undefined) {
      const prs = prsByAssignment.get(event.assignmentId) ?? new Map();
      prs.set(`${event.repo}#${event.prNumber}`, [event.repo, event.prNumber]);
      prsByAssignment.set(event.assignmentId, prs);
    } else if (
      event.kind === "invocation" && event.role !== "reviewer" &&
      (event.result === "success" || event.usage === "known")
    ) {
      const seen = providers.get(event.assignmentId) ?? new Set();
      providers.set(
        event.assignmentId,
        seen.add(knownProvider(event.provider)),
      );
    } else if (event.kind === "follow_on" && event.prNumber !== undefined) {
      evidence.push({
        repo: event.repo,
        prNumber: event.prNumber,
        role: "repair",
        provider: null,
      });
    }
  }
  for (const [assignmentId, prs] of prsByAssignment) {
    const seen = [...providers.get(assignmentId) ?? []];
    const recorded = prs.size > 1 && seen.length > 1 ? [null] : seen;
    for (const [repo, prNumber] of prs.values()) {
      for (const provider of recorded) {
        evidence.push({ repo, prNumber, role: "implementation", provider });
      }
    }
  }
  return evidence;
}

/** Review evidence from one round: each posted review and the attempt it ran in. */
export function providerEvidenceFromReviewRound(
  record: Pick<ReviewRunRecord, "attempts">,
  posted: readonly PostedReview[],
): PrProviderEvidence[] {
  return posted.map(({ repo, number, attempt }) => ({
    repo,
    prNumber: number,
    role: "review",
    provider: knownProvider(
      record.attempts.find((a) => a?.attempt === attempt)?.provider,
    ),
  }));
}

/** What the audit journal proves happened to a PR, with no provider named. */
export interface PrWorkCounts {
  repo: string;
  prNumber: number;
  /** Confirmed fleet repairs. */
  repairs: number;
  /** Confirmed fleet reviews. */
  reviews: number;
}

const sorted = (providers: Set<string>) => [...providers].sort();

/** Classify every PR; a side with any unrecorded work is unknown, never guessed. */
export function buildProviderPairingReport(
  prs: readonly PrWorkCounts[],
  evidence: readonly PrProviderEvidence[],
): ProviderPairingReport {
  const byPr = new Map<string, PrProviderEvidence[]>();
  const keyOf = (repo: string, number: number) =>
    `${repo.toLowerCase()}#${number}`;
  for (const item of evidence) {
    const key = keyOf(item.repo, item.prNumber);
    byPr.set(key, [...byPr.get(key) ?? [], item]);
  }
  const report: ProviderPairingReport = {
    counts: { different: 0, same: 0, mixed: 0, unknown: 0 },
    pairs: {},
    gaps: {},
    prs: [],
  };
  for (const pr of prs) {
    const rows = byPr.get(keyOf(pr.repo, pr.prNumber)) ?? [];
    const implementations = rows.filter((r) => r.role === "implementation");
    const repairs = rows.filter((r) => r.role === "repair");
    const reviews = rows.filter((r) => r.role === "review");
    const unnamed = (items: PrProviderEvidence[]) =>
      items.some((item) => item.provider === null);
    const gaps: ProviderPairingGap[] = [];
    if (implementations.length === 0 || unnamed(implementations)) {
      gaps.push("implementation-provider-not-recorded");
    }
    if (unnamed(repairs) || pr.repairs > repairs.length) {
      gaps.push("repair-provider-not-recorded");
    }
    if (reviews.length === 0 && pr.reviews === 0) {
      gaps.push("no-review-recorded");
    } else if (unnamed(reviews) || pr.reviews > reviews.length) {
      gaps.push("review-provider-not-recorded");
    }
    const known = (items: PrProviderEvidence[]) =>
      sorted(
        new Set(items.flatMap((i) => i.provider === null ? [] : [i.provider])),
      );
    const implementers = known([...implementations, ...repairs]);
    const reviewers = known(reviews);
    const pairing: ProviderPairing = gaps.length > 0
      ? "unknown"
      : implementers.length > 1 || reviewers.length > 1
      ? "mixed"
      : implementers[0] === reviewers[0]
      ? "same"
      : "different";
    report.counts[pairing]++;
    for (const gap of gaps) report.gaps[gap] = (report.gaps[gap] ?? 0) + 1;
    if (pairing !== "unknown") {
      const pair = `${implementers.join("+")} -> ${reviewers.join("+")}`;
      report.pairs[pair] = (report.pairs[pair] ?? 0) + 1;
    }
    report.prs.push({
      repo: pr.repo,
      prNumber: pr.prNumber,
      pairing,
      implementers,
      reviewers,
      gaps,
    });
  }
  return report;
}
