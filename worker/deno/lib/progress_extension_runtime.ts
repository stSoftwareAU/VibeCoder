/**
 * Wiring for the re-armable hard deadline (Issue #4296, part of #4290).
 *
 * The policy (`progress_extension.ts`) is pure and the runner
 * (`claude_runner.ts`) takes an injected probe, so this module is the one
 * place that joins them to the real working tree and the worker config. Only
 * issue work calls it; every other phase passes no option and keeps its
 * unconditional timeout.
 *
 * The probe is stateful by necessity: "advanced" means *since the previous
 * check*, so a baseline fingerprint is taken before the agent starts and each
 * check compares against the fingerprint taken at the check before it.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  type CallStormPolicy,
  DEFAULT_CALL_STORM_NOVEL_SHARE,
} from "./call_storm.ts";
import {
  compareDescendantCpu,
  type DescendantCpuSnapshot,
  type DescendantProbeOptions,
  probeDescendantCpu,
} from "./descendant_progress.ts";
import type {
  ExternalProgressState,
  ProgressExtensionOptions,
  TreeProgressState,
} from "./progress_extension.ts";
import { createLogger } from "./logger.ts";
import type { RunDeadlineReporter } from "./run_deadline.ts";
import {
  clearWindDownNotice,
  type RunBudgetNotice,
  writeWindDownNotice,
} from "./wind_down_notice.ts";
import {
  compareWorktreeFingerprints,
  probeWorktreeFingerprint,
  RETRY_PROBE_TIMEOUT_MS,
  type WorktreeFingerprint,
} from "./worktree_progress.ts";

/** The slice of `WorkerConfig` this wiring reads. */
export interface ProgressExtensionConfig {
  progressExtensionEnabled?: boolean;
  progressExtensionGrantSeconds?: number;
  progressExtensionStallSeconds?: number;
  progressExtensionCheckSeconds?: number;
  /** Call-storm stall guard (Issue #2230). */
  callStormEnabled?: boolean;
  callStormCalls?: number;
  callStormWindowSeconds?: number;
  /** Novel share below which a busy window is a storm (Issue #2773). */
  callStormNovelShare?: number;
}

/**
 * Build the call-storm policy from config (Issue #2230).
 *
 * The guard rides the interim check, so it is wired here beside the probes
 * that check runs. Returns `undefined` when the operator turned it off or
 * left a tunable at a value that cannot be measured — in which case nothing
 * is evaluated and a polling run keeps the budget it had before #2230.
 *
 * @param config - Worker config (or the subset above).
 * @returns The policy, or `undefined` when the guard is off.
 */
export function buildCallStormPolicy(
  config: ProgressExtensionConfig,
): CallStormPolicy | undefined {
  if (!config.callStormEnabled) return undefined;
  const callThreshold = config.callStormCalls ?? 0;
  const windowSeconds = config.callStormWindowSeconds ?? 0;
  // Config validation rejects these, so reaching here means a caller built
  // the config by hand. Refuse to guard rather than stop every run.
  const novelShare = config.callStormNovelShare ??
    DEFAULT_CALL_STORM_NOVEL_SHARE;
  if (callThreshold <= 0 || windowSeconds <= 0) return undefined;
  if (novelShare <= 0 || novelShare > 1) return undefined;
  return { enabled: true, windowSeconds, callThreshold, novelShare };
}

/**
 * Build a rolling working-tree probe over `repoDir`.
 *
 * Each call fingerprints the tree and compares it with the fingerprint from
 * the previous call, so the verdict always describes the window since the
 * last check. A failed probe yields `unknown` and leaves the baseline alone,
 * so one transient git failure does not fabricate an `advanced` verdict on
 * the next check.
 *
 * A failed probe is tried once more with {@link RETRY_PROBE_TIMEOUT_MS}, and
 * every failed try is reported with its cause: the verdict can end a run, and
 * `unknown` alone never said which git read failed or why.
 *
 * @param repoDir - Absolute path to the checkout the agent is working in.
 * @param baseline - Fingerprint taken before the run started.
 * @param deps - Probe and failure report, injected by tests.
 * @returns A probe suitable for `RunClaudeOptions.progressExtension`.
 */
export function createRollingTreeProbe(
  repoDir: string,
  baseline: WorktreeFingerprint,
  deps: {
    probe?: typeof probeWorktreeFingerprint;
    onFailure?: (message: string) => void;
  } = {},
): () => Promise<TreeProgressState> {
  const probe = deps.probe ?? probeWorktreeFingerprint;
  const report = deps.onFailure ??
    ((message: string) => createLogger().warn(message));
  let previous = baseline;
  return async () => {
    let current = await probe(repoDir);
    if (!current.ok) {
      report(
        `[progress-extension] working-tree probe failed: ${current.reason} — ` +
          `retrying with a ${RETRY_PROBE_TIMEOUT_MS / 1000}s limit`,
      );
      current = await probe(repoDir, { timeoutMs: RETRY_PROBE_TIMEOUT_MS });
      if (!current.ok) {
        report(
          `[progress-extension] working-tree probe failed again: ` +
            `${current.reason} — treating as unknown`,
        );
      }
    }
    const comparison = compareWorktreeFingerprints(previous, current);
    if (current.ok) previous = current;
    return comparison.outcome;
  };
}

/**
 * Build a rolling descendant-CPU probe (Issue #508).
 *
 * The twin of {@link createRollingTreeProbe} for work that happens outside
 * the checkout: each call reads the agent's descendant subtree and compares
 * it with the previous read, so the verdict describes the window since the
 * last check.
 *
 * The first call has nothing to compare against, so it answers `unknown` and
 * records the baseline: no comparison window has been observed yet, and an
 * unmeasured signal never earns an extension (Issue #4294's direction).
 * A failed read leaves the baseline alone, so one transient `ps` failure
 * cannot fabricate an `active` verdict on the next check.
 *
 * @param options - Probe overrides, injected by tests.
 * @returns A probe suitable for `ProgressExtensionOptions.externalProbe`.
 */
export function createRollingDescendantProbe(
  options?: DescendantProbeOptions,
): (agentPid: number) => Promise<ExternalProgressState> {
  let previous: DescendantCpuSnapshot | undefined;
  return async (agentPid: number) => {
    const current = await probeDescendantCpu(agentPid, options);
    const outcome: ExternalProgressState = previous === undefined
      ? "unknown"
      : compareDescendantCpu(previous, current).outcome;
    if (current.ok) previous = current;
    return outcome;
  };
}

/**
 * Build the runner's opt-in progress-extension option from config.
 *
 * @param config - Worker config (or the subset above).
 * @param repoDir - Checkout the agent will work in.
 * @param onExtension - Optional sink for each granted extension (Issue
 *   #4297), so the shutdown drain can account for an extended run.
 * @param ceilingMs - Absolute epoch-ms past which no grant may be issued
 *   (Issue #421), from `run_hard_cap.ts`. Omitted means uncapped, exactly as
 *   before the supervisor published its cap.
 * @param typicalGateSeconds - What the quality gate took on this repository
 *   this run (Issue #1138), so the budget notice reaches the agent while the
 *   gate still needs more runway than is left. Omitted, the fleet-wide
 *   assumption applies.
 * @returns The option, or `undefined` when the feature is off — in which
 *   case the caller passes nothing and the hard timeout is unchanged.
 */
export async function buildProgressExtension(
  config: ProgressExtensionConfig,
  repoDir: string,
  onExtension?: RunDeadlineReporter,
  ceilingMs?: number,
  typicalGateSeconds?: number,
  ceilingLabel?: "the finish deadline" | "the run hard cap",
): Promise<ProgressExtensionOptions | undefined> {
  if (!config.progressExtensionEnabled) return undefined;

  const grantSeconds = config.progressExtensionGrantSeconds ?? 0;
  const activityStallSeconds = config.progressExtensionStallSeconds ?? 0;
  if (grantSeconds <= 0 || activityStallSeconds <= 0) {
    // Config validation rejects these, so reaching here means a caller built
    // the config by hand. Refuse to extend rather than re-arm on nonsense.
    return undefined;
  }

  // The check interval is optional at this seam (Issue #4295): omitted or
  // nonsensical, the tree is sampled only when the deadline expires, which is
  // the behaviour #4296 shipped.
  const checkSeconds = config.progressExtensionCheckSeconds ?? 0;

  // A checkout is reused between runs, so a notice from the last one would
  // have this agent winding down before it has read the issue (Issue #508).
  await clearWindDownNotice(repoDir);

  const baseline = await probeWorktreeFingerprint(repoDir);
  // The call-storm guard (Issue #2230) rides the same interim check: a run
  // polling a background job turn by turn is stopped there rather than at a
  // deadline an hour away.
  const callStorm = buildCallStormPolicy(config);
  return {
    policy: {
      enabled: true,
      grantSeconds,
      activityStallSeconds,
      ...(checkSeconds > 0 ? { checkSeconds } : {}),
    },
    treeProbe: createRollingTreeProbe(repoDir, baseline),
    // Work outside the checkout counts too (Issue #508): an agent supervising
    // a job it started is progressing, not spinning.
    externalProbe: createRollingDescendantProbe(),
    // The one channel a live agent has for its remaining budget: a file it
    // can read between polls of a long-running job (Issue #508).
    onWindDown: (notice: RunBudgetNotice) =>
      writeWindDownNotice(repoDir, notice),
    ...(callStorm ? { callStorm } : {}),
    ...(onExtension ? { onExtension } : {}),
    ...(ceilingMs !== undefined ? { ceilingMs } : {}),
    ...(ceilingLabel !== undefined ? { ceilingLabel } : {}),
    ...(typicalGateSeconds !== undefined ? { typicalGateSeconds } : {}),
  };
}
