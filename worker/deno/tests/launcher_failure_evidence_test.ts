/**
 * Tests for launcher_failure_evidence.ts (Issues #633, #638).
 *
 * Issue #633 is an alert the fleet filed about itself that carried nothing a
 * reader could act on: no host, no log, no hypothesis. These cover the three
 * things it should have said.
 *
 * Australian English spelling throughout (behaviour, recognise).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  explainExitStatus,
  formatLogTail,
  knownWorkerStatuses,
} from "../lib/launcher_failure_evidence.ts";
import { QUOTA_PAUSE_EXIT_STATUS } from "../lib/quota_pause.ts";
import { BUILD_NOT_HEALABLE_EXIT } from "../commands/container_build_heal.ts";
import { ANOTHER_WORKER_RUNNING_EXIT } from "../commands/container_reap.ts";
import { EXTENSION_START_ABORT_EXIT_STATUS } from "../lib/container_extension_start.ts";
import { HOST_EGRESS_BLOCKED_EXIT_STATUS } from "../lib/container_egress_probe.ts";
import { TOOLCHAIN_SELFCHECK_EXIT_STATUS } from "../lib/toolchain_selfcheck.ts";
import { EGRESS_SELFCHECK_EXIT_STATUS } from "../lib/egress_selfcheck.ts";
import { ROOT_FS_FAULT_EXIT_STATUS } from "../lib/root_filesystem_fault.ts";

const KNOWN = knownWorkerStatuses(
  QUOTA_PAUSE_EXIT_STATUS,
  BUILD_NOT_HEALABLE_EXIT,
  ANOTHER_WORKER_RUNNING_EXIT,
  EXTENSION_START_ABORT_EXIT_STATUS,
  HOST_EGRESS_BLOCKED_EXIT_STATUS,
  TOOLCHAIN_SELFCHECK_EXIT_STATUS,
  ROOT_FS_FAULT_EXIT_STATUS,
  EGRESS_SELFCHECK_EXIT_STATUS,
);

// ---------------------------------------------------------------------------
// The status the alert could not explain
// ---------------------------------------------------------------------------

Deno.test("explainExitStatus - 255 is named as NOT the worker's, which is the whole point", () => {
  // The real alert reported "Last launcher exit status: 255" and stopped.
  // Establishing that 255 cannot come from worker code took a manual trace
  // through run.sh, entrypoint.sh, run_entrypoint.ts and run_worker.ts.
  const explanation = explainExitStatus(255, KNOWN);

  assertStringIncludes(explanation, "NOT one the worker produces");
  assertStringIncludes(explanation, "container runtime client");
  // It must point somewhere, not merely rule out.
  assertStringIncludes(explanation, "not at the worker's error handling");
});

Deno.test("explainExitStatus - a status the worker does produce is named as such", () => {
  const explanation = explainExitStatus(1, KNOWN);
  assertStringIncludes(explanation, "produces deliberately");
  // And must NOT send the reader to the runtime, which would be the wrong
  // half of the search space.
  assertEquals(explanation.includes("container runtime client"), false);
});

Deno.test("explainExitStatus - the quota pause is recognised, not called a fault", () => {
  const explanation = explainExitStatus(QUOTA_PAUSE_EXIT_STATUS, KNOWN);
  assertStringIncludes(explanation, "deliberate quota pause");
});

Deno.test("knownWorkerStatuses - the table matches the real exit constants", () => {
  // The library duplicates these as literals to avoid an import cycle with
  // the command modules. This is the guard that says so out loud: if a
  // constant moves, this fails here rather than making an alert quietly wrong.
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
  assertEquals([...KNOWN.statuses].sort((a, b) => a - b), [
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

Deno.test("explainExitStatus - a read-only root filesystem is named as a host fault (Issue #3179)", () => {
  const explanation = explainExitStatus(ROOT_FS_FAULT_EXIT_STATUS, KNOWN);
  assertStringIncludes(explanation, "root filesystem");
  assertEquals(explanation.includes("container runtime client"), false);
});

Deno.test("explainExitStatus - a failed toolchain self-check is named, not blamed on the runtime (Issue #1956)", () => {
  const explanation = explainExitStatus(TOOLCHAIN_SELFCHECK_EXIT_STATUS, KNOWN);
  assertStringIncludes(explanation, "toolchain self-check");
  assertEquals(explanation.includes("container runtime client"), false);
});

Deno.test("explainExitStatus - a failed egress self-check is named, not blamed on the runtime (Issue #4048)", () => {
  const explanation = explainExitStatus(EGRESS_SELFCHECK_EXIT_STATUS, KNOWN);
  assertStringIncludes(explanation, "egress self-check");
  assertEquals(explanation.includes("container runtime client"), false);
});

Deno.test("explainExitStatus - an aborted extension start is named, not blamed on the runtime (Issue #981)", () => {
  const explanation = explainExitStatus(
    EXTENSION_START_ABORT_EXIT_STATUS,
    KNOWN,
  );
  assertStringIncludes(explanation, "extension start script");
  assertEquals(explanation.includes("container runtime client"), false);
});

// ---------------------------------------------------------------------------
// The log the alert did not quote
// ---------------------------------------------------------------------------

/**
 * Run `body` with a log holding `text` (or none, for `undefined`). The host
 * program reads the file since Issue #6666, so the log is a real file.
 */
async function withLog(
  text: string | undefined,
  body: (path: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "vibe_log_tail_" });
  try {
    const path = `${dir}/x.log`;
    if (text !== undefined) await Deno.writeTextFile(path, text);
    await body(path);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("formatLogTail - quotes the tail and says how much it left out", async () => {
  const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
  await withLog(lines.join("\n"), async (path) => {
    const out = await formatLogTail({ path, maxLines: 10 });

    assertStringIncludes(out, "Last 10 of 100 lines");
    assertStringIncludes(out, "line 100");
    // The middle is not quoted, so a reader is not misled about completeness.
    assertEquals(out.includes("line 50"), false);
  });
});

Deno.test("formatLogTail - an EMPTY log is reported as the finding it is (Issue #633)", async () => {
  // Both failing cycles wrote only their header line before dying. That
  // emptiness is the strongest evidence available — it says the run died
  // before reaching anything that logs — and a silently omitted section
  // would have thrown it away.
  await withLog("", async (path) => {
    const out = await formatLogTail({ path, maxLines: 40 });

    assertStringIncludes(out, "is empty");
    assertStringIncludes(out, "died before reaching anything that logs");
  });
});

Deno.test("formatLogTail - an unreadable log says why, rather than going silent", async () => {
  // An alert that omits the log silently is indistinguishable from one whose
  // log was empty, and those need different responses.
  await withLog(undefined, async (path) => {
    const out = await formatLogTail({ path, maxLines: 40 });

    assertStringIncludes(out, "could not read");
    assertStringIncludes(out, "No such file or directory");
  });
});

Deno.test("formatLogTail - a short log is quoted whole, without a misleading 'last N'", async () => {
  await withLog("only line\n", async (path) => {
    const out = await formatLogTail({ path, maxLines: 40 });

    assertStringIncludes(out, "All 1 line(s)");
    assertEquals(out.includes("Last "), false);
  });
});
