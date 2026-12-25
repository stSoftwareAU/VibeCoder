/**
 * Incident reviews: which failures deserve one, and what a finished one must
 * hold (Issue #5853). The standard is `docs/INCIDENT-REVIEW.md`.
 *
 * Pure and advisory. Nothing that gates, merges or deploys calls it.
 */

/** Failures worth a review, however they were noticed. */
const SIGNIFICANT = [
  "production-failure",
  "near-miss",
  "corrupted-data",
  "security-or-permission",
  "unsafe-automation",
  "lost-work",
  "invalidated-evidence",
] as const;
/** Everyday events. A regression test and the pull request are enough. */
const ROUTINE = ["isolated-bug", "ci-failure", "transient-retry"] as const;
const REACHES = ["direct", "shared", "local"] as const;

export type FailureKind =
  | typeof SIGNIFICANT[number]
  | typeof ROUTINE[number];
/**
 * Where it could do harm: `direct` acts on production or money, `shared` is a
 * library, data, model or delivery path others use, `local` stays put.
 */
export type Reach = typeof REACHES[number];

export interface FailureEvent {
  /** The issue or pull request, as `owner/name#123`. */
  ref: string;
  kind: FailureKind;
  reach: Reach;
  /** A slug for the class of failure, the same each time it happens. */
  cause: string;
  /** The owner asked for a review. */
  requested: boolean;
  /** An old implementation, example, test or setting that misled the change. */
  oldPath: string | null;
  /** The current contract that still needs `oldPath`, if one does. */
  oldPathNeededBy: string | null;
}

export type ReviewDepth = "full" | "short";
/** Where the lasting fix belongs. */
export type NextStep =
  | "remove-old-path"
  | "keep-supported-path"
  | "prevent-class"
  | "fix-and-test";

export interface FailureRoute {
  cause: string;
  refs: string[];
  /** `update-review` when a review of the same cause already exists. */
  action: "review" | "update-review" | "ordinary-fix";
  depth: ReviewDepth | null;
  next: NextStep;
  /** The existing review to update. */
  review: string | null;
  because: string;
}

const REF = /^[\w.-]+\/[\w.-]+#\d+$/;
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const text = (v: unknown): v is string =>
  typeof v === "string" && v.trim() !== "";
const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T =>
  list.some((item) => item === v);

/** Read events from JSON, refusing one that would route on a guess. */
export function parseFailureEvents(json: string): FailureEvent[] {
  const raw: unknown = JSON.parse(json);
  if (!Array.isArray(raw)) throw new Error("events must be a JSON array");
  return raw.map((value, i) => {
    const e = (value ?? {}) as Partial<FailureEvent>;
    const bad = (what: string) => new Error(`event ${i + 1}: ${what}`);
    if (!text(e.ref) || !REF.test(e.ref)) throw bad("ref is not owner/name#n");
    if (!oneOf([...SIGNIFICANT, ...ROUTINE], e.kind)) throw bad("unknown kind");
    if (!oneOf(REACHES, e.reach)) throw bad("unknown reach");
    if (!text(e.cause) || !SLUG.test(e.cause)) throw bad("cause is not a slug");
    if (typeof e.requested !== "boolean") throw bad("requested is not set");
    if (e.oldPath !== null && !text(e.oldPath)) throw bad("oldPath is not set");
    if (e.oldPathNeededBy !== null && !text(e.oldPathNeededBy)) {
      throw bad("oldPathNeededBy is not set");
    }
    return e as FailureEvent;
  });
}

/**
 * Route each cause once, however many events report it. A cause is reviewed
 * when the owner asks, when an event is significant, or when the same bug was
 * fixed in two places. A red check or a retry never adds up to a review.
 */
export function routeFailures(
  events: readonly FailureEvent[],
  reviews: readonly { path: string; review: IncidentReview }[] = [],
): FailureRoute[] {
  return [...Map.groupBy(events, (e) => e.cause)].map(([cause, group]) => {
    const refs = [...new Set(group.map((e) => e.ref))].sort();
    const significant = group.filter((e) => oneOf(SIGNIFICANT, e.kind));
    const repeats = new Set(
      group.filter((e) =>
        e.kind !== "ci-failure" &&
        e.kind !== "transient-retry"
      ).map((e) => e.ref),
    ).size;
    const because = group.some((e) => e.requested)
      ? "the owner asked"
      : significant.length > 0
      ? `significant: ${
        [...new Set(significant.map((e) => e.kind))].join(", ")
      }`
      : repeats > 1
      ? `the same cause was fixed ${repeats} times`
      : null;
    if (because === null) {
      return {
        cause,
        refs,
        action: "ordinary-fix",
        depth: null,
        next: "fix-and-test",
        review: null,
        because: "routine: a regression test and the pull request are enough",
      };
    }
    // One supported use is enough to keep the path.
    const old = group.filter((e) => e.oldPath !== null);
    const next = old.length === 0
      ? "prevent-class"
      : old.some((e) => e.oldPathNeededBy !== null)
      ? "keep-supported-path"
      : "remove-old-path";
    const existing = reviews.find((r) => r.review.cause === cause);
    const harmed = significant.some((e) => e.kind !== "near-miss");
    const full = group.some((e) =>
      e.reach === "direct" || (e.reach === "shared" && harmed)
    );
    return {
      cause,
      refs,
      action: existing ? "update-review" : "review",
      depth: full ? "full" : "short",
      next,
      review: existing?.path ?? null,
      because,
    };
  });
}

// --- A written review -------------------------------------------------------

export interface ReviewAction {
  /** `instruction` alone never closes a review. */
  kind: "remove" | "check" | "fix" | "instruction";
  /** The issue that carries it, as `owner/name#123`. */
  issue: string;
  owner: string;
  /** What showed it works where the failure happened; null until then. */
  evidence: string | null;
}

export interface IncidentReview {
  cause: string;
  refs: string[];
  status: "open" | "closed";
  /** What showed the affected system recovered; null while unknown. */
  recovery: string | null;
  actions: ReviewAction[];
}

export const REVIEW_SECTIONS = [
  "What happened",
  "Timeline",
  "Cause",
  "Why nothing caught it",
  "What is not known",
] as const;

/** The one `json` block under `## Record`. */
export function parseIncidentReview(markdown: string): IncidentReview {
  const record = /^## Record\s*\n+```json\n([\s\S]*?)\n```/m.exec(markdown);
  if (record === null) throw new Error("no json block under ## Record");
  const r = JSON.parse(record[1]!) as Partial<IncidentReview>;
  if (!text(r.cause) || !SLUG.test(r.cause)) {
    throw new Error("cause is not a slug");
  }
  if (!Array.isArray(r.refs) || !r.refs.every((x) => REF.test(x))) {
    throw new Error("refs must be owner/name#n");
  }
  if (!oneOf(["open", "closed"], r.status)) throw new Error("unknown status");
  if (r.recovery !== null && !text(r.recovery)) {
    throw new Error("recovery is not set");
  }
  if (!Array.isArray(r.actions)) throw new Error("actions must be a list");
  for (const a of r.actions as Partial<ReviewAction>[]) {
    if (!oneOf(["remove", "check", "fix", "instruction"], a.kind)) {
      throw new Error("unknown action kind");
    }
    if (a.evidence !== null && !text(a.evidence)) {
      throw new Error("action evidence is not set");
    }
  }
  return r as IncidentReview;
}

/** What still stops a review being useful, or being closed. */
export function reviewGaps(markdown: string): string[] {
  const gaps = REVIEW_SECTIONS.filter((title) => {
    const at = markdown.split(/^## /m).find((s) => s.startsWith(`${title}\n`));
    return at === undefined || at.slice(title.length).trim() === "";
  }).map((title) => `"${title}" is missing or empty`);
  let review: IncidentReview;
  try {
    review = parseIncidentReview(markdown);
  } catch (error) {
    return [
      ...gaps,
      `record: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }
  if (review.refs.length === 0) gaps.push("no issue or pull request is linked");
  if (review.actions.length === 0) gaps.push("no preventive action");
  for (const [i, a] of review.actions.entries()) {
    if (!text(a.issue) || !REF.test(a.issue)) {
      gaps.push(`action ${i + 1} links no issue`);
    }
    if (!text(a.owner)) gaps.push(`action ${i + 1} has no owner`);
  }
  if (
    review.actions.length > 0 &&
    review.actions.every((a) => a.kind === "instruction")
  ) {
    gaps.push("an instruction alone does not prevent this class of failure");
  }
  if (review.status === "closed") {
    if (review.recovery === null) gaps.push("closed without proof of recovery");
    for (const [i, a] of review.actions.entries()) {
      if (a.evidence === null) {
        gaps.push(`closed but action ${i + 1} has no evidence`);
      }
    }
  }
  return gaps;
}
