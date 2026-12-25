/**
 * Why the conflict resolver declined (Issue #5806).
 *
 * A leaf module: the ladder names the cause, the escalation carries it and the
 * ledger reason describes it, so a filed `merge-fallback` issue says what the
 * agent run fell short on.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

/** Why an agent rung that ran left the conflict undecided. */
export type ConflictDeclineCause =
  | "agent-timed-out"
  | "agent-silent"
  | "agent-polling"
  | "agent-turn-limit"
  | "agent-run-failed"
  | "files-unresolved"
  | "markers-left"
  | "resolution-not-staged"
  | "resolution-not-checked";

/**
 * Fixed short phrase for each cause. No path, no tool output and no colon:
 * `mergeFallbackCause` splits at the first colon, and a private source's
 * record must name nothing.
 */
const CONFLICT_DECLINE_CAUSE_PHRASES: Readonly<
  Record<ConflictDeclineCause, string>
> = {
  "agent-timed-out": "the agent timed out",
  "agent-silent": "the agent went silent",
  "agent-polling": "the agent was stopped for polling",
  "agent-turn-limit": "the agent hit its turn limit",
  "agent-run-failed": "the agent run failed",
  "files-unresolved": "the agent left files unresolved",
  "markers-left": "the agent left conflict markers",
  "resolution-not-staged": "the resolution could not be staged",
  "resolution-not-checked": "the resolution could not be checked",
};

/** Whether a value is one of the known decline causes. */
export function isConflictDeclineCause(
  value: unknown,
): value is ConflictDeclineCause {
  return typeof value === "string" &&
    Object.hasOwn(CONFLICT_DECLINE_CAUSE_PHRASES, value);
}

/** The fixed short phrase that describes a cause. */
export function describeConflictDeclineCause(
  cause: ConflictDeclineCause,
): string {
  return CONFLICT_DECLINE_CAUSE_PHRASES[cause];
}
