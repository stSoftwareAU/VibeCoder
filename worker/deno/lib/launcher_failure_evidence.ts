/**
 * Evidence for a launcher self-heal alert (Issues #633, #638).
 *
 * Issue #633 is the alert the fleet filed about itself, in full:
 *
 *   The launcher on `unknown-host` has failed 3 consecutive runs and has no
 *   issue in flight to report on, so this is the report.
 *   Failure phase: worker_run (worker run)
 *   Consecutive launcher failures: 3 (escalation threshold 3)
 *   Last launcher exit status: 255
 *   Next attempt after a 240s backoff
 *
 * The escalation worked — it noticed, counted, and reported without a human
 * asking. What it reported was the problem: every field was already in
 * `.container_restart_state.json`, and none of it helps find a cause.
 *
 * Two things were knowable and went unsaid:
 *
 * 1. The host. The same run writes `run mode: container host=GRQ-23` to its
 *    own log, and `resolveRunHostId()` has resolved it since Issue #4189.
 *    An alert that cannot name the machine is close to useless in a fleet
 *    reporting into one shared repository.
 *
 * 2. Whether the status can have come from the worker at all. `run_worker.ts`
 *    returns 0, 1, or the quota-pause status; `container_build_heal` and
 *    `container_reap` name their own. A status outside that set is BY
 *    CONSTRUCTION from the container runtime client, not from worker code —
 *    which rules out half the search space in one line, and took a manual
 *    trace through four files to establish the first time. Since Issue
 *    #6675 the host program words that line (`explainExitStatus`).
 *
 * Australian English spelling throughout (behaviour, recognise).
 */

import { askRestartProgram } from "./container_restart_program.ts";

/**
 * One line naming where an exit status must have come from (Issue #633).
 *
 * The point is to rule things out: a status the worker never produces did
 * not come from worker code, so the search starts at the runtime client and
 * the container, not in the worker's own error handling. Since Issue #6675
 * the table of statuses the worker and its launchers produce deliberately is
 * the host program's, which words the line; a test holds the table equal to
 * the constants the worker exits with.
 *
 * @throws When the program cannot be started, or refuses the request
 */
export async function explainExitStatus(status: number): Promise<string> {
  return await askRestartProgram("explain-exit", {
    exitStatus: status,
  }) as string;
}
