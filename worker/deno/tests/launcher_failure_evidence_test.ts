/**
 * Tests for launcher_failure_evidence.ts (Issues #633, #638).
 *
 * Issue #633 is an alert the fleet filed about itself that carried nothing a
 * reader could act on: no host, no log, no hypothesis. These cover the three
 * things it should have said. The log tail it should have quoted is the host
 * program's since Issue #6666; its tests are that program's own.
 *
 * Australian English spelling throughout (behaviour, recognise).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import { explainExitStatus } from "../lib/launcher_failure_evidence.ts";
import { askRestartProgram } from "../lib/container_restart_program.ts";
import { QUOTA_PAUSE_EXIT_STATUS } from "../lib/quota_pause.ts";
import { BUILD_NOT_HEALABLE_EXIT } from "../commands/container_build_heal.ts";
import { ANOTHER_WORKER_RUNNING_EXIT } from "../commands/container_reap.ts";
import { EXTENSION_START_ABORT_EXIT_STATUS } from "../lib/container_extension_start.ts";
import { HOST_EGRESS_BLOCKED_EXIT_STATUS } from "../lib/container_egress_probe.ts";
import { TOOLCHAIN_SELFCHECK_EXIT_STATUS } from "../lib/toolchain_selfcheck.ts";
import { EGRESS_SELFCHECK_EXIT_STATUS } from "../lib/egress_selfcheck.ts";
import { ROOT_FS_FAULT_EXIT_STATUS } from "../lib/root_filesystem_fault.ts";

// ---------------------------------------------------------------------------
// The status the alert could not explain
// ---------------------------------------------------------------------------

Deno.test("explainExitStatus - 255 is named as NOT the worker's, which is the whole point", async () => {
  // The real alert reported "Last launcher exit status: 255" and stopped.
  // Establishing that 255 cannot come from worker code took a manual trace
  // through run.sh, entrypoint.sh, run_entrypoint.ts and run_worker.ts.
  const explanation = await explainExitStatus(255);

  assertStringIncludes(explanation, "NOT one the worker produces");
  assertStringIncludes(explanation, "container runtime client");
  // It must point somewhere, not merely rule out.
  assertStringIncludes(explanation, "not at the worker's error handling");
});

Deno.test("explainExitStatus - a status the worker does produce is named as such", async () => {
  const explanation = await explainExitStatus(1);
  assertStringIncludes(explanation, "produces deliberately");
  // And must NOT send the reader to the runtime, which would be the wrong
  // half of the search space.
  assertEquals(explanation.includes("container runtime client"), false);
});

Deno.test("explainExitStatus - the quota pause is recognised, not called a fault", async () => {
  const explanation = await explainExitStatus(QUOTA_PAUSE_EXIT_STATUS);
  assertStringIncludes(explanation, "deliberate quota pause");
});

Deno.test("knownWorkerStatuses - the program's table matches the real exit constants", async () => {
  // The host program (Issue #6675) names these as literals, as the library
  // did before it. This is the guard that says so out loud: if a constant
  // moves, this fails here rather than making an alert quietly wrong.
  assertEquals(QUOTA_PAUSE_EXIT_STATUS, 75);
  assertEquals(BUILD_NOT_HEALABLE_EXIT, 3);
  assertEquals(ANOTHER_WORKER_RUNNING_EXIT, 4);
  // The entrypoint's abort status (Issue #981) is the container's own, and it
  // must collide with none of the others — 75 in particular, which resets the
  // failure streak as a scheduled pause.
  assertEquals(EXTENSION_START_ABORT_EXIT_STATUS, 76);
  // The park (Issue #997) is the launcher's own status and belongs in the
  // table beside them; the milestone merge kept only the extension abort of
  // the two, and an alert then blamed 88 on the runtime client.
  assertEquals(HOST_EGRESS_BLOCKED_EXIT_STATUS, 88);
  // The refused claim of Issue #1956 is the worker's own status too: the
  // image failed its toolchain self-check, and an alert that blamed 89 on the
  // runtime client would send the reader to the wrong half of the search
  // space.
  assertEquals(TOOLCHAIN_SELFCHECK_EXIT_STATUS, 89);
  // The egress self-check (Issue #4048) is the worker's own status too: the
  // network policy was not proved, and an alert that blamed 90 on the runtime
  // client would send the reader to the wrong half of the search space.
  assertEquals(EGRESS_SELFCHECK_EXIT_STATUS, 90);
  // The read-only root of Issue #3179 is the worker's own status as well.
  assertEquals(ROOT_FS_FAULT_EXIT_STATUS, 74);
  const { knownWorkerStatuses } = await askRestartProgram("defaults", {}) as {
    knownWorkerStatuses: number[];
  };
  assertEquals([...knownWorkerStatuses].sort((a, b) => a - b), [
    0,
    1,
    3,
    4,
    74,
    75,
    76,
    88,
    89,
    90,
  ]);
});

Deno.test("explainExitStatus - a read-only root filesystem is named as a host fault (Issue #3179)", async () => {
  const explanation = await explainExitStatus(ROOT_FS_FAULT_EXIT_STATUS);
  assertStringIncludes(explanation, "root filesystem");
  assertEquals(explanation.includes("container runtime client"), false);
});

Deno.test("explainExitStatus - a failed toolchain self-check is named, not blamed on the runtime (Issue #1956)", async () => {
  const explanation = await explainExitStatus(TOOLCHAIN_SELFCHECK_EXIT_STATUS);
  assertStringIncludes(explanation, "toolchain self-check");
  assertEquals(explanation.includes("container runtime client"), false);
});

Deno.test("explainExitStatus - a failed egress self-check is named, not blamed on the runtime (Issue #4048)", async () => {
  const explanation = await explainExitStatus(EGRESS_SELFCHECK_EXIT_STATUS);
  assertStringIncludes(explanation, "egress self-check");
  assertEquals(explanation.includes("container runtime client"), false);
});

Deno.test("explainExitStatus - an aborted extension start is named, not blamed on the runtime (Issue #981)", async () => {
  const explanation = await explainExitStatus(
    EXTENSION_START_ABORT_EXIT_STATUS,
  );
  assertStringIncludes(explanation, "extension start script");
  assertEquals(explanation.includes("container runtime client"), false);
});
