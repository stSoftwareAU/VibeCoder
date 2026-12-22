/**
 * Agent-backed Priority 1.x handlers log the per-minute run pressure line
 * (Issue #6090), the same line an issue run logs (Issue #4815), so a hard-kill
 * report can read a liveness tick taken after the handler started.
 *
 * Uses Australian English spelling throughout (behaviour, colour, etc.).
 */

import { assert, assertEquals } from "@std/assert";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import { createProductionRunCoreDeps } from "../lib/run_core_production_deps.ts";
import { RUN_PRESSURE_MARKER } from "../lib/liveness_guard.ts";
import { createDefaultRunCoreConfig, runCoreLoop } from "../lib/run_core.ts";
import type { RunCoreDeps } from "../lib/run_core.ts";
import type { Logger } from "../types.ts";
import { createMockRunCoreDeps } from "./support/run_core_fixture.ts";

Deno.test("production deps log the run pressure line while an agent-backed handler is in flight (Issue #6090)", async () => {
  const lines: string[] = [];
  const push = (message: string) => lines.push(message);
  const logger = {
    info: push,
    warn: push,
    error: push,
    debug: push,
    timing: () => {},
    workerSummary: () => {},
  } as unknown as Logger;
  const root = await Deno.makeTempDir({ prefix: "run_pressure_6090_" });
  await Deno.mkdir(`${root}/repo`, { recursive: true });
  await Deno.mkdir(`${root}/work`, { recursive: true });
  const configured = await createProductionRunCoreDeps({
    repoDir: `${root}/repo`,
    workDir: `${root}/work`,
    githubUser: "test-user",
    logger,
    workerDeps: createMockDeps(),
  });
  try {
    assert(configured.deps.withRunPressureTicks !== undefined);
    let sawLineInFlight = false;
    const result = await configured.deps.withRunPressureTicks!(async () => {
      for (
        let i = 0;
        i < 500 && !lines.some((l) => l.startsWith(RUN_PRESSURE_MARKER));
        i++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      sawLineInFlight = lines.some((l) => l.startsWith(RUN_PRESSURE_MARKER));
      return "handler-result";
    });
    assertEquals(result, "handler-result");
    assert(sawLineInFlight, lines.join("\n"));
  } finally {
    configured.cleanup();
    await Deno.remove(root, { recursive: true });
  }
});

/** Drive one cycle of the loop, ending it from the Priority 2 scan. */
async function runOneCycle(
  overrides: Partial<RunCoreDeps>,
): Promise<void> {
  let shutdownHandler: (() => void) | null = null;
  const deps = createMockRunCoreDeps({
    addSignalListener: (signal, handler) => {
      if (signal === "SIGTERM") shutdownHandler = handler;
    },
    watchdogDelay: () => new Promise<void>(() => {}),
    findNextIssue: () => {
      if (shutdownHandler) (shutdownHandler as () => void)();
      return Promise.resolve({ ok: true, value: null });
    },
    ...overrides,
  });
  await runCoreLoop(createDefaultRunCoreConfig(), deps);
}

Deno.test("runCoreLoop runs agent-backed handlers inside withRunPressureTicks and leaves the others unwrapped (Issue #6090)", async () => {
  let depth = 0;
  const wrapped: Record<string, boolean | undefined> = {};
  await runOneCycle({
    withRunPressureTicks: async (work) => {
      depth++;
      try {
        return await work();
      } finally {
        depth--;
      }
    },
    findAndProcessPrFeedback: () => {
      wrapped.prFeedback = depth > 0;
      return Promise.resolve({ ok: true, value: { processed: false } });
    },
    findAndProcessCiFailure: () => {
      wrapped.ciFix = depth > 0;
      return Promise.resolve({ ok: true, value: { processed: false } });
    },
    updateOpenPrBranches: () => {
      wrapped.updateBranches = depth > 0;
      return Promise.resolve({ ok: true, value: undefined });
    },
  });
  assertEquals(wrapped, {
    prFeedback: true,
    ciFix: true,
    updateBranches: false,
  });
});

Deno.test("agent-backed handlers run unwrapped, without error, when withRunPressureTicks is absent (Issue #6090)", async () => {
  const calls: string[] = [];
  const errors: string[] = [];
  await runOneCycle({
    logError: (message) => errors.push(message),
    findAndProcessPrFeedback: () => {
      calls.push("prFeedback");
      return Promise.resolve({ ok: true, value: { processed: false } });
    },
    findAndProcessCiFailure: () => {
      calls.push("ciFix");
      return Promise.resolve({ ok: true, value: { processed: false } });
    },
  });
  assertEquals(calls, ["prFeedback", "ciFix"]);
  assertEquals(errors, []);
});
