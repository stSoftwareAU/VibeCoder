/**
 * The billed result a result-carrying agent error holds (Issue #5029).
 *
 * A turn-cap stop ({@link AgentTurnLimitError}), a refused split run
 * ({@link UnfinishedIssueExecutorError}) and a protective stop of a running
 * agent ({@link GuestMemoryFloorError}, {@link HostDiskParkError}; Issue #6070)
 * all end an invocation that already ran and was billed, and a failed
 * orchestrated run ({@link OrchestratedRunError}; Issue #6077) follows calls
 * that were. Each error carries
 * that invocation's result, so its provider, served model, token usage and tool tallies can be recorded the way
 * a successful invocation's are. Any other error carries no result, and
 * nothing is invented for it: its usage stays unavailable.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type { ClaudeRunResult } from "./claude_runner.ts";
import { AgentTurnLimitError } from "./claude_turn_limit.ts";
import { GuestMemoryFloorError } from "./guest_memory_floor.ts";
import { HostDiskParkError } from "./heavy_build_gate.ts";
import { UnfinishedIssueExecutorError } from "./issue_executor_enforcement.ts";

/**
 * An orchestrated run that ended without a result, carrying what its finished
 * role calls billed (Issue #6077).
 */
export class OrchestratedRunError extends Error {
  constructor(message: string, readonly executionResult: ClaudeRunResult) {
    super(message);
    this.name = "OrchestratedRunError";
  }
}

/** The billed invocation result `error` carries, or undefined when it has none. */
export function billedResultOfError(
  error: unknown,
): ClaudeRunResult | undefined {
  if (
    error instanceof AgentTurnLimitError ||
    error instanceof UnfinishedIssueExecutorError ||
    error instanceof GuestMemoryFloorError ||
    error instanceof HostDiskParkError ||
    error instanceof OrchestratedRunError
  ) {
    return error.executionResult;
  }
  return undefined;
}
