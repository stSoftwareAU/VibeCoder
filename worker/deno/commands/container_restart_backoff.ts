/**
 * container-restart-backoff command (Issue #4072).
 *
 * The host supervisor (`loop.sh`, `loop.ps1`) calls this after every launcher
 * invocation. It records the outcome, delivers a repeatedly failing host to
 * the operator's own `callbacks.host_failure` hook (Issue #2108), and prints
 * the number of seconds the supervisor should wait before re-invoking the
 * launcher — one integer on stdout, so the shell can use it directly.
 *
 * Usage:
 *   deno run --allow-env --allow-read --allow-write --allow-run --allow-net \
 *     mod.ts container-restart-backoff --exit-status 91 \
 *     [--phase-file ~/.vibe-coder/last-launch-phase] \
 *     [--termination-file ~/.vibe-coder/last-launch-termination] \
 *     [--log-dir ~/logs] [--quota-pause-sleep-seconds 3600] \
 *     [--base-sleep-seconds 60] [--work-dir /path]
 *
 * Issue #342: a run that stopped because the host is out of quota declares it
 * — in its exit status and in a marker under the log directory — and that
 * outcome is recorded as a scheduled pause on a fixed re-probe cadence, never
 * as a failure to back off from.
 *
 * Issue #1072: a run that was stopped by a signal declares that too, in a
 * marker under the state directory, because the status it exits with belongs
 * to the runtime client and cannot say so. A stop is counted neither as a
 * failure nor as a recovery.
 *
 * Australian English spelling throughout (behaviour, colour, etc.).
 */

import type { Command, CommandResult, WorkerConfig } from "../types.ts";
import {
  CONTAINER_RESTART_DEFAULTS,
  type ContainerRestartOutcome,
  launchPhaseMarkerPath,
  readLaunchPhaseMarker,
  recordContainerRestartOutcome,
} from "../lib/container_restart_backoff.ts";
import { recordHostProviderOutage } from "../lib/provider_launch_selection.ts";
import { poolHasAnotherTokenWithBudget } from "../lib/claude_pool_budget.ts";
import {
  discoverProviderTokenFiles,
  resolveCredentialDir,
} from "../lib/credential_preflight.ts";
import {
  CLAUDE_PROVIDER_ID,
  resolveAgentProvider,
} from "../lib/agent_provider.ts";
import {
  CRASH_NOTIFICATION_DEFAULTS,
  type CrashNotificationConfig,
} from "../lib/crash_notification.ts";
import { setSelfHealEventsWorkDir } from "../lib/self_heal_events.ts";
import { consumeQuotaPauseMarker } from "../lib/quota_pause.ts";
import {
  consumeLaunchTerminationMarker,
  launchTerminationMarkerPath,
} from "../lib/launcher_termination.ts";
import { resolveRunHostId } from "../lib/run_mode_record.ts";
import { formatLogTail } from "../lib/launcher_failure_evidence.ts";
import { type EnvLookup, processEnvLookup } from "../lib/env_lookup.ts";
import { pathStyleFor } from "../lib/host_path_style.ts";
import { readConfiguredLogDirSync, resolveLogDir } from "../lib/log_dir.ts";
import { resolveHostConfigPath } from "../lib/host_config_path.ts";
import { readHostFailureHook } from "../lib/host_failure_hook.ts";
import { resolveContainerLaunchHostPaths } from "../lib/container_launch.ts";
import {
  providerCredentialStageRoot,
  recordHostSpentCredential,
  readCredentialInput,
  providerCredentialStageDir,
} from "../lib/provider_credential_stage.ts";

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : Number(optionalString(value));
  return Number.isFinite(n) ? Math.floor(n) : undefined;
}

/**
 * Seconds the supervisor waits between quota re-probes (Issue #342).
 *
 * Precedence: the explicit `--quota-pause-sleep-seconds` flag, then the
 * `VIBE_QUOTA_PAUSE_SLEEP_SECONDS` environment variable, then the default.
 *
 * Extracted from `execute` so the environment leg has a seam (Issue #956):
 * a test drives it with a fixed lookup instead of setting the variable on
 * the process, which races every other test under `deno test --parallel`.
 *
 * @param args - The command's parsed arguments.
 * @param env - Environment lookup; defaults to the process environment.
 * @returns The resolved cadence in seconds.
 */
export function resolveQuotaPauseSleepSeconds(
  args: Record<string, unknown>,
  env: EnvLookup = processEnvLookup,
): number {
  return optionalNumber(args["quota-pause-sleep-seconds"]) ??
    optionalNumber(env("VIBE_QUOTA_PAUSE_SLEEP_SECONDS")) ??
    CONTAINER_RESTART_DEFAULTS.quotaPauseSleepSeconds;
}

/** Vibe Coder state directory — the launchers write the phase marker here. */
function stateDir(): string {
  const explicit = Deno.env.get("VIBE_STATE_DIR");
  if (explicit) return explicit;
  const home = Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE") ?? ".";
  return `${home}/.vibe-coder`;
}

/**
 * The one `.config.json` this host is configured by (Issue #750).
 *
 * Both reads below — `log_dir` and `callbacks.host_failure` — resolve it the
 * same way, so the two halves of this command can never read different files.
 */
function hostConfigPath(): string {
  return resolveHostConfigPath({ baseDir: Deno.cwd(), env: processEnvLookup });
}

/**
 * Log directory the run writes its quota-pause marker to (Issue #342).
 *
 * This command runs on the **host**, called by the supervisor between launcher
 * runs, so it resolves the host's log directory — the one host mount both
 * sides share, because the work directory rides a named volume the host cannot
 * read. One resolution with the launcher and the shell (Issues #872, #873,
 * #1388): the `.config.json` `log_dir` key, then the platform's own location.
 */
function logDir(): string {
  const home = Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE") ?? ".";
  return resolveLogDir(
    home,
    processEnvLookup,
    pathStyleFor(home),
    undefined,
    readConfiguredLogDirSync(hostConfigPath()),
  );
}

/**
 * How much of the failing run's log to quote (Issue #633).
 *
 * Enough to show what the run was doing when it stopped, short enough that
 * the alert stays readable in a GitHub comment.
 */
const LAUNCH_LOG_TAIL_LINES = 40;

/** The env lookup is the seam the host home is resolved through (Issue #5973). */
export function createContainerRestartBackoffCommand(
  env: EnvLookup = processEnvLookup,
): Command {
  return {
    name: "container-restart-backoff",
    description:
      "Record a launcher outcome, back off, and escalate repeated container " +
      "failures (Issue #4072)",

    async execute(
      args: Record<string, unknown>,
      config: WorkerConfig,
    ): Promise<CommandResult<ContainerRestartOutcome>> {
      const exitStatus = optionalNumber(args["exit-status"]);
      if (exitStatus === undefined) {
        // Fail loud: a supervisor that cannot say what happened must not be
        // handed a backoff that looks like a healthy one.
        return {
          success: false,
          message: "container-restart-backoff requires --exit-status <integer>",
        };
      }

      // This command is its own host-side process (run.sh invokes it after a
      // launcher exit), so it supplies the sink's wiring itself — the same
      // WORK_DIR-then-HOME resolution the worker driver applies (Issue #4250:
      // the sink no longer falls back to the environment on its own).
      const workDir = optionalString(args["work-dir"]) ??
        Deno.env.get("WORK_DIR") ?? Deno.env.get("HOME") ?? "";
      setSelfHealEventsWorkDir(workDir || undefined);
      const phaseFile = optionalString(args["phase-file"]) ??
        Deno.env.get("VIBE_LAUNCH_PHASE_FILE") ??
        launchPhaseMarkerPath(stateDir());

      const crashConfig: CrashNotificationConfig = {
        workerName: optionalString(args["worker-name"]) ??
          Deno.env.get("WORKER_NAME") ?? "unknown",
        cooldownSeconds: optionalNumber(args["cooldown-seconds"]) ??
          CRASH_NOTIFICATION_DEFAULTS.cooldownSeconds,
        logTailMaxBytes: CRASH_NOTIFICATION_DEFAULTS.logTailMaxBytes,
        stateDir: optionalString(args["state-dir"]) ??
          Deno.env.get("CRASH_NOTIFICATION_STATE_DIR") ?? stateDir(),
        webhookUrl: optionalString(args["webhook-url"]) ??
          Deno.env.get("CRASH_WEBHOOK_URL"),
      };

      // Consumed here, so exactly one launcher outcome is ever classified from
      // a given declaration (Issue #342).
      let launchLogs = optionalString(args["log-dir"]) ?? logDir();
      const stageRoot = providerCredentialStageRoot(resolveContainerLaunchHostPaths(Deno.cwd(), env).homeDir);
      const launchRecord = `${stageRoot}/.last-worker-launch-v1.json`;
      const savedLaunch = await readCredentialInput(launchRecord);
      let launchedProvider: string | undefined;
      if (savedLaunch !== null) {
        const launched = JSON.parse(savedLaunch) as { name?: unknown; provider?: unknown };
        if (typeof launched.name !== "string" || typeof launched.provider !== "string") throw new Error("Malformed host launch record");
        providerCredentialStageDir(stageRoot, launched.name);
        launchedProvider = resolveAgentProvider(launched.provider).id;
        if (!optionalString(args["log-dir"])) launchLogs = `${launchLogs}/launches/${launched.name}`;
        await Deno.remove(launchRecord);
      }
      const quotaPause = await consumeQuotaPauseMarker(launchLogs);
      // Issue #5973: a run that ended so the host selects another pool token
      // named the one it found spent. Its usage-limit signal lives in the work
      // volume, which the next launch plan cannot read, so the label is kept on
      // the host, outside every container mount, for that plan's selection.
      if (quotaPause?.providerRelaunch && quotaPause.providerRelaunch === launchedProvider) {
        await recordHostProviderOutage(
          providerCredentialStageRoot(resolveContainerLaunchHostPaths(Deno.cwd(), env).homeDir),
          quotaPause.providerRelaunch,
          Date.now(),
        );
      }
      if (quotaPause?.spentCredential) {
        try {
          await recordHostSpentCredential(
            // The launch plan's own home resolution, so both name one root.
            providerCredentialStageRoot(
              resolveContainerLaunchHostPaths(Deno.cwd(), env).homeDir,
            ),
            quotaPause.spentCredential,
          );
        } catch (error: unknown) {
          console.error(
            `[container-restart] could not record the spent credential ` +
              `${quotaPause.spentCredential.label} for the next launch ` +
              `(Issue #5973): ${
                error instanceof Error ? error.message : String(error)
              }`,
          );
        }
      }

      // Consumed for the same reason (Issue #1072): the launcher declares that
      // it forwarded a termination signal, because the exit status it reports is
      // the runtime client's — 255 when its container is stopped under it, which
      // is indistinguishable from a crash. A stop is not a failure of this host.
      const terminated = await consumeLaunchTerminationMarker(
        optionalString(args["termination-file"]) ??
          Deno.env.get("VIBE_LAUNCH_TERMINATION_FILE") ??
          launchTerminationMarkerPath(stateDir()),
      );

      // Issue #2108: the host's own escalation channel, read once here. A
      // missing key means no hook and is not a fault; a malformed `callbacks`
      // block is reported as `config_invalid` in the self-heal event rather
      // than silently answered as "nothing configured".
      const hostFailureHook = await readHostFailureHook(hostConfigPath());

      // Issue #633: the alert named `unknown-host` and quoted no log, so it
      // carried nothing that was not already in the state file. Both were
      // knowable.
      //
      // The host comes from the same resolver the run's own log line uses
      // (Issue #4189), so the alert and the log agree on the machine's name.
      const hostId = resolveRunHostId();

      // The log tail is the launcher's own per-cycle worker log, in $HOME/logs
      // — the one directory the host and the container share, because the work
      // directory rides a named volume the host cannot read. When the worker
      // dies early that file holds only its header line, and saying so is
      // itself the finding: it means the run died before reaching anything
      // that logs.
      const launchLog = optionalString(args["launch-log"]);
      const logTail = launchLog
        ? await formatLogTail({
          path: launchLog,
          maxLines: LAUNCH_LOG_TAIL_LINES,
        }, {
          readTextFile: (path: string) => Deno.readTextFile(path),
        })
        : undefined;

      const outcome = await recordContainerRestartOutcome({
        workDir,
        hostId,
        // Issue #997: the capacity a parked host can no longer offer is the
        // concurrency it was configured for, so the report says how much the
        // fleet lost rather than only that it lost something.
        slots: config.maxConcurrentIssues,
        ...(logTail !== undefined ? { logTail } : {}),
        exitStatus,
        phaseMarker: await readLaunchPhaseMarker(phaseFile),
        quotaPause,
        terminated,
        // Issue #919 follow-up: asked ONLY when the outcome is a quota pause,
        // and only ever answers "is another subscription worth restarting for".
        // It chooses nothing — the host launch plan selects the pool token at
        // each launch, so a run's environment still carries exactly one
        // subscription's credential.
        poolHasAnotherTokenWithBudget: async () => {
          try {
            // Claude is the only provider with a token pool (Issue #919), so
            // the question is asked of it by name rather than of whichever
            // provider this run happened to use.
            const provider = resolveAgentProvider(CLAUDE_PROVIDER_ID);
            const dir = resolveCredentialDir();
            const tokens = await discoverProviderTokenFiles(dir, provider);
            return await poolHasAnotherTokenWithBudget(tokens, undefined, {
              log: (message) => console.error(message),
            });
          } catch {
            // Never let this question fail a launcher outcome: an unshortened
            // pause is the behaviour this host has always had.
            return false;
          }
        },
        config: {
          baseSleepSeconds: optionalNumber(args["base-sleep-seconds"]) ??
            CONTAINER_RESTART_DEFAULTS.baseSleepSeconds,
          maxBackoffSeconds: optionalNumber(args["max-backoff-seconds"]) ??
            CONTAINER_RESTART_DEFAULTS.maxBackoffSeconds,
          escalationThreshold: optionalNumber(args["escalation-threshold"]) ??
            CONTAINER_RESTART_DEFAULTS.escalationThreshold,
          imageBuildEscalationThreshold: CONTAINER_RESTART_DEFAULTS
            .imageBuildEscalationThreshold,
          quotaPauseSleepSeconds: resolveQuotaPauseSleepSeconds(args),
        },
        crashConfig,
        repo: optionalString(args["repo"]),
        issueNumber: optionalNumber(args["issue-number"]),
        // Issue #2108: the escalation channel is the host's own
        // `callbacks.host_failure` hook. Read from the same `.config.json` the
        // `log_dir` read above resolves, so both halves of this command agree
        // on which file the host is configured by.
        hostFailureHook,
      });

      // The message is the supervisor's sleep interval and nothing else.
      return {
        success: true,
        message: String(outcome.backoffSeconds),
        data: outcome,
      };
    },
  };
}

export const containerRestartBackoffCommand: Command =
  createContainerRestartBackoffCommand();
