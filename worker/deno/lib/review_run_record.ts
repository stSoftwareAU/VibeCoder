/**
 * The attempt log of one review-fleet-prs round (see `review_round.ts`).
 *
 * Kept apart from `review_round.ts`, which pulls in the credential pool, so
 * the skill's own scripts (`post.ts`, `review_cost.ts`) can read the log
 * without importing it.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

/**
 * The round's attempt log, in the round's own directory (beside its
 * `prompt.md`): which provider, model and effort each `claude -p` attempt ran
 * on, the file its stream-json output went to, and — once it ended — its exit
 * status. `post.ts` reads the attempt still running to name the model in the
 * review it posts, and the runner prices each ended attempt from its stream
 * afterwards (`review_cost.ts`). An attempt with no `code` never ended: the
 * runner's alarm killed it, so its stream is not the whole attempt.
 */
export const REVIEW_RUN_FILE = "review-run.json";

/** One `claude -p` attempt of a round, as {@link REVIEW_RUN_FILE} records it. */
export interface ReviewRunAttempt {
  /** 1 for the first attempt, counting up across rotations and fallbacks. */
  attempt: number;
  /** The provider the attempt ran on (`claude`, or the fallback's id). */
  provider: string;
  /** The `--model` the attempt asked for, or null when none was passed. */
  model: string | null;
  /** The `--effort` the attempt asked for, or null when none was passed. */
  effort: string | null;
  /** The attempt's stream-json output, relative to the round directory. */
  stream: string;
  /** The CLI's exit status; absent while the attempt runs. */
  code?: number;
}

/** The whole attempt log of one round. */
export interface ReviewRunRecord {
  /** The round's id: its directory's name (`20261016-101500`). */
  round: string;
  /** Active reviewer build and resolved policy at the most recent heartbeat. */
  deployment?: {
    component: "reviewer";
    /** Optional on legacy records written before per-host reporting. */
    hostId?: string;
    codeRevision: string;
    policyFingerprint: string;
    observedAt: string;
  };
  attempts: ReviewRunAttempt[];
}

/** Read bounded continuation metadata without accepting stream path traversal. */
export function parseReviewRunRecord(text: string): ReviewRunRecord {
  const malformed = () => new Error("Review attempt history is malformed; round retained");
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw malformed(); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw malformed();
  const record = raw as ReviewRunRecord;
  if (typeof record.round !== "string" || !Array.isArray(record.attempts) || record.attempts.length > 64) throw malformed();
  for (const [index, entry] of record.attempts.entries()) {
    if (!entry || typeof entry !== "object" || entry.attempt !== index + 1 ||
      entry.stream !== `stream-${index + 1}.jsonl` || typeof entry.provider !== "string" ||
      (entry.model !== null && typeof entry.model !== "string") ||
      (entry.effort !== null && typeof entry.effort !== "string") ||
      (entry.code !== undefined && (!Number.isInteger(entry.code) || entry.code < 0 || entry.code > 255))) throw malformed();
  }
  return record;
}
