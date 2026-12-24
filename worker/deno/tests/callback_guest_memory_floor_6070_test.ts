/**
 * A run stopped by the guest memory floor after its agent launched reports the
 * provider that served it, and its usage or `usage_not_reported`, never
 * `agent_not_invoked` (Issue #6070).
 *
 * Drives the real path: the real runner stops a stub agent at the floor, the
 * real execute phase releases the run, and the callback document is built from
 * the issue worker's result. The orchestrated cases go through the real
 * manager/executor/reviewer gate, the path the reported run took.
 *
 * Uses Australian English throughout (behaviour, organisation).
 */

import { assert, assertEquals } from "@std/assert";
import {
  type RunClaudeOptions,
  runClaudeWithRetry,
} from "../lib/claude_runner.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import {
  setConfiguredAgentProviderId,
  setConfiguredEnabledAgentProviderIds,
} from "../lib/agent_provider.ts";
import { workOnIssue } from "../lib/issue_worker.ts";
import type { WorkOnIssueResult } from "../lib/issue_worker_types.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import { runOrchestratedIssueRun } from "../lib/orchestration/issue_run_gate.ts";
import {
  resetAutomaticProviderState,
  setAutomaticProviderRoutingActive,
} from "../lib/provider_auto_state.ts";
import {
  buildCallbackContextDocument,
  type TerminalIssueRun,
} from "../lib/run_callbacks.ts";
import { buildIssueRunCallbackContext } from "../lib/run_callback_context.ts";
import { createDefaultRunCoreConfig, runCoreLoop } from "../lib/run_core.ts";
import {
  agentStubGate,
  createAgentStub,
  releaseAgentStub,
} from "./support/agent_stub.ts";
import { envFrom } from "./support/env_lookup.ts";
import { fakeClock } from "./support/fake_clock.ts";
import { createMockRunCoreDeps } from "./support/run_core_fixture.ts";
import {
  NO_HOST_GIT_CONFIG,
  NO_HOST_HOOKS_ARGS,
} from "./support/no_host_git_config.ts";
import { healthyRtkSeam } from "./support/rtk_seam.ts";

const REPO = "org/repo";
const MIB = 1024 * 1024;

/** A Codex turn that finished and reported its usage. */
const CODEX_TURN = {
  requestedModel: "gpt-test",
  servedModels: [],
  wallClockMs: 1,
  provider: "codex",
  tokenUsage: {
    inputTokens: 10,
    outputTokens: 4,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
  },
};

/**
 * Launch a stub agent through the real runner and hold the guest below its
 * memory floor until the runner stops it.
 */
async function runStoppedAtFloor(options: RunClaudeOptions) {
  // The finish deadline is a wall-clock instant, so the clock starts at now.
  const clock = fakeClock(Date.now());
  const ready = Promise.withResolvers<void>();
  const stub = await createAgentStub(
    `printf '%s\\n' '{"type":"thread.started","thread_id":"t"}'\n` +
      agentStubGate() + "exit 0\n",
  );
  try {
    const run = runClaudeWithRetry({
      ...options,
      cwd: stub.dir,
      agentBinaryPath: stub.path,
      clock,
      timeoutSeconds: 3600,
      guestMemoryPollMs: 1_000,
      probeMemoryPressure: () =>
        Promise.resolve({
          level: "high",
          totalBytes: 8192 * MIB,
          availableBytes: 100 * MIB,
        }),
      progressIntervalMs: 86_400_000,
      descendantSnapshotIntervalMs: 86_400_000,
      onActivity: () => ready.resolve(),
    });
    await Promise.race([ready.promise, run]);
    for (let i = 0; i < 3; i++) {
      await clock.advance(1_000);
      await new Promise((r) => setTimeout(r, 20));
    }
    return await run;
  } finally {
    await releaseAgentStub(stub);
    await stub.dispose();
  }
}

/** A committed checkout, which a read-only Codex role is snapshotted in. */
async function gitCheckout(repo: string): Promise<void> {
  await Deno.mkdir(repo);
  for (
    const args of [
      ["init", "-q"],
      ["config", "user.name", "Test"],
      ["config", "user.email", "test@example.com"],
      ["commit", "-q", "--allow-empty", "-m", "base"],
    ]
  ) {
    const out = await new Deno.Command("git", {
      args: [...NO_HOST_HOOKS_ARGS, ...args],
      cwd: repo,
      env: { ...NO_HOST_GIT_CONFIG },
    }).output();
    assert(out.success, `git ${args.join(" ")}`);
  }
}

type Scenario = {
  /** Go through the manager/executor/reviewer gate. */
  orchestrated?: boolean;
  /** Whether the manager's finished call reported its usage. */
  managerUsage?: boolean;
  /** The executor fails every time with an ordinary error. */
  executorFails?: boolean;
  /** Refuse the claim, so no agent is ever launched. */
  claimRefused?: boolean;
};

/** Work one issue on a Codex host whose guest drops below its memory floor. */
async function workIssue(
  dir: string,
  scenario: Scenario,
): Promise<{ result: WorkOnIssueResult; stopped: number }> {
  const config = buildDefaultWorkerConfig({ workDir: dir });
  config.agentProvider = "codex";
  config.infraRetryBackoffMs = 1;
  let stopped = 0;
  const run = (options: RunClaudeOptions) => {
    if (
      scenario.orchestrated && options.orchestrationRole !== "executor"
    ) {
      const { tokenUsage, ...withoutUsage } = CODEX_TURN;
      return Promise.resolve({
        ok: true as const,
        value: {
          exitCode: 0,
          output: "step output",
          timedOut: false,
          runStats: scenario.managerUsage
            ? { ...withoutUsage, tokenUsage }
            : withoutUsage,
        },
      });
    }
    if (scenario.executorFails) {
      return Promise.resolve({
        ok: false as const,
        error: new Error("the executor broke"),
      });
    }
    stopped++;
    return runStoppedAtFloor(options);
  };
  const deps = createMockDeps({
    claude: {
      env: envFrom({ VIBE_IMAGE_AGENT_PROVIDERS: "codex" }),
      prepareRtkRun: healthyRtkSeam(100, 140).prepare as never,
      runClaudeWithRetry: run as never,
      runOrchestratedIssueRun: (input, gateDeps) =>
        runOrchestratedIssueRun(
          { ...input, workspaceDir: `${dir}/repo` },
          {
            ...gateDeps,
            preflight: async () => {},
            stateDir: `${dir}/state`,
            env: { CODEX_HOME: `${dir}/codex` },
            warn: () => {},
          },
        ),
    },
    ...(scenario.claimRefused
      ? {
        issues: {
          claimIssue: () => Promise.reject(new Error("claim failed")),
        },
      }
      : {}),
    pr: {
      findExistingPrForIssue: () =>
        Promise.resolve({ ok: false, error: new Error("No PR found") }),
    },
  });
  const result = await workOnIssue({
    repo: REPO,
    issueNumber: 6070,
    issueTitle: "Fix a bug",
    issueBody: "Fix the bug in `src/auth/login.ts:45`",
    issueLabels: [],
    issueComments: "",
    githubUser: "testbot",
    config,
  }, deps);
  return { result, stopped };
}

/** Run one scenario through the scan loop and return the published document. */
async function publishedDocument(scenario: Scenario) {
  setConfiguredAgentProviderId("codex");
  setConfiguredEnabledAgentProviderIds(["codex"]);
  setAutomaticProviderRoutingActive(scenario.orchestrated === true);
  const dir = await Deno.makeTempDir({ prefix: "floor-callback-6070-" });
  try {
    await gitCheckout(`${dir}/repo`);
    // The gate refuses a Codex role with no subscription sign-in.
    await Deno.mkdir(`${dir}/codex`);
    await Deno.writeTextFile(
      `${dir}/codex/auth.json`,
      JSON.stringify({ auth_mode: "chatgpt" }),
    );
    const runs: TerminalIssueRun[] = [];
    let worked: Awaited<ReturnType<typeof workIssue>> | undefined;
    let now = Date.now();
    const config = createDefaultRunCoreConfig();
    await runCoreLoop(
      { ...config, maxConcurrentIssues: 1 },
      createMockRunCoreDeps({
        now: () => now,
        sleep: (ms?: number) => {
          now += ms ?? 30_000;
          return Promise.resolve();
        },
        findNextIssue: () =>
          Promise.resolve({
            ok: true,
            value: worked ? null : {
              repo: REPO,
              issueNumber: 6070,
              issueTitle: "Fix a bug",
              milestoneTitle: "",
            },
          }),
        processIssue: async () => {
          worked = await workIssue(dir, scenario);
          now += config.runDurationSeconds * 400;
          return { ok: true, value: worked.result };
        },
        runIssueCallbacks: (run) => {
          runs.push(run);
          return Promise.resolve();
        },
      }),
    );
    assert(worked, "the issue must be worked");
    assertEquals(runs.length, 1);
    assertEquals(runs[0]!.result, "failure");
    const document = buildCallbackContextDocument(
      buildIssueRunCallbackContext(runs[0]!, { runId: "r", host: "h" }, {
        transcriptEnabled: () => false,
        exists: () => false,
      }),
      "always",
    );
    return { ...worked, document };
  } finally {
    resetAutomaticProviderState();
    setConfiguredAgentProviderId(undefined);
    setConfiguredEnabledAgentProviderIds(undefined);
    await Deno.remove(dir, { recursive: true });
  }
}

const options = { sanitizeOps: false, sanitizeResources: false };

for (const orchestrated of [false, true]) {
  Deno.test({
    name: `guest memory floor callback - ${
      orchestrated ? "an orchestrated" : "a direct"
    } run reports its provider and usage_not_reported (Issue #6070)`,
    ...options,
    fn: async () => {
      const { result, stopped, document } = await publishedDocument({
        orchestrated,
      });
      assertEquals(stopped, 1, `one stopped agent: ${result.reason}`);
      assert(result.reason?.startsWith("[GUEST_MEMORY_FLOOR]"), result.reason);
      assertEquals(document.telemetryAbsentReason, "usage_not_reported");
      assertEquals(document.provider, "codex");
    },
  });
}

Deno.test({
  name:
    "guest memory floor callback - an orchestrated run reports the usage its finished calls billed (Issue #6070)",
  ...options,
  fn: async () => {
    const { result, stopped, document } = await publishedDocument({
      orchestrated: true,
      managerUsage: true,
    });
    assertEquals(stopped, 1, `one stopped agent: ${result.reason}`);
    assertEquals(document.provider, "codex");
    assertEquals(document.telemetryAbsentReason, undefined);
    const telemetry = document.telemetry as Record<string, unknown>;
    assertEquals(telemetry.inputTokens, 10);
    assertEquals(telemetry.outputTokens, 4);
  },
});

Deno.test({
  name:
    "orchestrated run callback - a run whose executor keeps failing reports the usage its finished calls billed (Issue #6077)",
  ...options,
  fn: async () => {
    const { result, document } = await publishedDocument({
      orchestrated: true,
      managerUsage: true,
      executorFails: true,
    });
    assert(!result.success);
    assertEquals(result.category, "internal_error");
    assert(result.reason?.includes("the executor broke"), result.reason);
    assertEquals(document.telemetryAbsentReason, undefined);
    // The phase tries the run twice, and the manager billed each time.
    const telemetry = document.telemetry as Record<string, unknown>;
    assertEquals(telemetry.inputTokens, 20);
    assertEquals(telemetry.outputTokens, 8);
  },
});

Deno.test({
  name:
    "guest memory floor callback - a run that launched no agent still reports agent_not_invoked (Issue #6070)",
  ...options,
  fn: async () => {
    const { stopped, document } = await publishedDocument({
      claimRefused: true,
    });
    assertEquals(stopped, 0);
    assertEquals(document.telemetryAbsentReason, "agent_not_invoked");
  },
});
