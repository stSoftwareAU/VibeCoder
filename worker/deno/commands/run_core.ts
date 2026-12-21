/**
 * Command wrapper for run_core — main event loop.
 *
 * Exposes the run_core module as a Deno command for the command registry.
 *
 * Issue #968: Part of the Deno worker orchestration migration (#918).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type { Command, CommandResult, WorkerConfig } from "../types.ts";
import { setRunProviderOverride } from "../lib/agent_provider.ts";
import { createDefaultRunCoreConfig, runCoreLoop } from "../lib/run_core.ts";
import { createProductionRunCoreDeps } from "../lib/run_core_production_deps.ts";
import { armGuestMemoryFloor } from "../lib/guest_memory_floor.ts";
import {
  productionWorkerMemoryGuardDeps,
  startWorkerMemoryGuard,
} from "../lib/worker_memory_guard.ts";
import { enableInFlightHostDiskGate } from "../lib/heavy_build_gate.ts";
import type { RootFilesystemFault } from "../lib/root_filesystem_fault.ts";
import { formatStartupBuildLines } from "../lib/repair_base_merge_4943.ts";
import { resolveWorkerBuildInfo } from "../lib/worker_build_info.ts";
import {
  formatFleetConfigValidation,
  validateFleetConfig,
} from "../lib/fleet_config_validation.ts";

/** Command result data for run-core. */
interface RunCoreCommandData {
  plannedShutdown: boolean;
  issuesProcessed: number;
  durationSeconds: number;
  exitReason: string;
  /** The run stopped because the host is out of quota (Issue #342). */
  quotaPaused: boolean;
  /** When that quota window reopens, in epoch milliseconds, when known. */
  quotaResetEpochMs?: number;
  /** The spent pool credential the run ended to relaunch past (Issue #5973). */
  spentCredential?: { label: string; resetEpochMs: number };
  providerRelaunch?: string;
  /** The root filesystem stopped being writable (Issue #3179). */
  rootFilesystemFault?: RootFilesystemFault;
}

/**
 * run-core command — starts the main worker event loop.
 *
 * This command is the top-level entry point for the Deno worker.
 * In practice, it is called from the shell orchestration layer
 * (run.sh → run_core.sh) which provides the full dependency wiring.
 *
 * When invoked via the command registry (e.g. for testing or dry-run),
 * it returns the default configuration without running the actual loop,
 * since the full dependency wiring requires the production environment.
 */
export const runCoreCommand: Command = {
  name: "run-core",
  description:
    "Main worker event loop with priority dispatch and signal handling (Issue #968)",

  async execute(
    args: Record<string, unknown>,
    _config: WorkerConfig,
  ): Promise<CommandResult<RunCoreCommandData>> {
    const operation = args["operation"] as string | undefined;

    if (operation === "default-config") {
      const config = createDefaultRunCoreConfig();
      return {
        success: true,
        message: "Default run-core configuration",
        data: {
          plannedShutdown: false,
          issuesProcessed: 0,
          durationSeconds: config.runDurationSeconds,
          exitReason: "not started",
          quotaPaused: false,
        },
      };
    }

    if (operation === "run") {
      const repoDir = (args["repo-dir"] as string) ??
        (args["repoDir"] as string) ??
        Deno.env.get("REPO_DIR") ?? Deno.cwd();
      const workDir = (args["work-dir"] as string) ??
        (args["workDir"] as string) ??
        Deno.env.get("WORK_DIR") ??
        `${Deno.env.get("HOME") ?? "~"}/.vibe-coder`;
      const githubUser = (args["github-user"] as string) ??
        (args["githubUser"] as string) ??
        Deno.env.get("GITHUB_USER") ?? "";

      if (!githubUser) {
        return {
          success: false,
          message: "Missing --github-user or GITHUB_USER environment variable",
          data: {
            plannedShutdown: false,
            issuesProcessed: 0,
            durationSeconds: 0,
            exitReason: "missing github-user",
            quotaPaused: false,
          },
        };
      }

      // Issue #3138: stamp the worker build at startup so an outdated host
      // (running a build from before a guard fix merged) is detectable from
      // the logs, and fail loud on an incomplete fleet configuration that
      // would blind the open-PR duplicate guard to a sibling's PRs.
      // Issue #4943: the base-refresh policy line follows the build banner.
      for (const line of formatStartupBuildLines(resolveWorkerBuildInfo())) {
        console.log(line);
      }
      // Issue #256, #1066: state the trust model this run used, next to the
      // build banner. Reading a worker log later, "who did this host trust?"
      // must be answerable from the log alone — the answer changes what every
      // claim, comment classification and PR guard decision meant.
      console.log(
        `[trust-source] who may direct work is resolved each cycle from the ` +
          `write/maintain/admin collaborators of the ` +
          `${(_config.repos ?? []).length} monitored repo(s), minus the ` +
          `Vibe Coder logins and bots; a resolve failure skips the cycle ` +
          `rather than falling back to the local allowed_authors array, ` +
          `which grants nothing. Input (test results, reviews, PR comments) ` +
          `is additionally accepted from the Vibe Coders and the ` +
          `${_config.authorisedCommenters.length} known ` +
          `authorized_commenters login(s).`,
      );

      const fleetValidation = validateFleetConfig({
        githubUser,
        allowedAuthors: _config.allowedAuthors,
        fleetPrAuthors: _config.fleetPrAuthors ?? [],
        // Issue #209: siblings listed only under `service_accounts` are
        // fleet accounts too — the effective set the log names must say so.
        serviceAccounts: _config.serviceAccounts ?? [],
      });
      for (const line of formatFleetConfigValidation(fleetValidation)) {
        if (fleetValidation.level === "ok") {
          console.log(line);
        } else {
          console.error(line);
        }
      }

      // (Issue #2062) Each run re-evaluates the configured preferred
      // provider before the health gate may record a fresh switch; the
      // previous run's override must not outlive it. Cleared BEFORE the
      // deps build, whose config load would otherwise apply the stale
      // override to the module state.
      setRunProviderOverride(undefined);

      const { deps, config: coreConfig } = await createProductionRunCoreDeps({
        repoDir,
        workDir,
        githubUser,
        config: _config,
      });
      // Armed here, not inside the deps factory: unit tests build those deps
      // and must not park every other test's agent (Issue #4360). The guest
      // memory floor is armed the same way (Issue #4815). So is the worker-wide
      // memory guard, which watches the worker's whole process tree and is
      // stopped when the loop ends (Issue #5634).
      enableInFlightHostDiskGate(true);
      armGuestMemoryFloor(true);
      const stopWorkerMemoryGuard = startWorkerMemoryGuard(
        productionWorkerMemoryGuardDeps(deps.logWarn ?? deps.log),
      );

      let result: Awaited<ReturnType<typeof runCoreLoop>>;
      try {
        result = await runCoreLoop(coreConfig, deps);
      } finally {
        stopWorkerMemoryGuard();
      }

      return {
        // Issue #563: a fatal error is a failed run whatever else is true of
        // it. Without this the launcher read `COMPLETED` and exit 0 for a run
        // that died in its main loop, so nothing backed off or escalated.
        success: !result.fatalError &&
          (result.plannedShutdown || !result.exitedOnFailures),
        message:
          `Run complete: ${result.exitReason} (${result.issuesProcessed} issues processed in ${result.durationSeconds}s)`,
        data: {
          plannedShutdown: result.plannedShutdown,
          issuesProcessed: result.issuesProcessed,
          durationSeconds: result.durationSeconds,
          exitReason: result.exitReason,
          quotaPaused: result.quotaPaused,
          ...(result.quotaResetEpochMs !== undefined
            ? { quotaResetEpochMs: result.quotaResetEpochMs }
            : {}),
          ...(result.providerRelaunch ? { providerRelaunch: result.providerRelaunch } : {}),
          ...(result.spentCredential
            ? { spentCredential: result.spentCredential }
            : {}),
          ...(result.rootFilesystemFault
            ? { rootFilesystemFault: result.rootFilesystemFault }
            : {}),
        },
      };
    }

    // Default: return info about the command
    return {
      success: true,
      message:
        "run-core command available. Use --operation run to start the main loop, " +
        "--operation default-config to get defaults.",
      data: {
        plannedShutdown: false,
        issuesProcessed: 0,
        durationSeconds: 0,
        exitReason: "not started — command registry invocation",
        quotaPaused: false,
      },
    };
  },
};
