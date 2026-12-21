/**
 * container-launch-plan command (Issue #4065).
 *
 * Emits everything `run.sh` (and, from Issue #4066, `run.ps1`) needs to launch
 * the worker container: the runtime executable, the content-derived image
 * reference, the host directories to create, and the exact argument lists for
 * the image-presence check, the build and the run. The launcher executes the
 * plan and does no deciding of its own, so the containment contract lives in
 * one auditable module instead of two shells.
 *
 * Usage:
 *   deno run --allow-env --allow-read --allow-run --allow-write=/tmp/plan \
 *     mod.ts container-launch-plan --base-dir /repo/root \
 *     --container-name vibe-coder-1234 --out /tmp/plan
 *
 * The plan is written to `--out` as a NUL-delimited `key=value` stream, not
 * printed: stdout passes through the console secret redaction (Issue #3661),
 * which would mangle a mount value that looks like a credential. Stdout
 * carries only a one-line human summary. A missing runtime, a missing
 * configuration file, a missing credential directory or a mount the
 * containment contract forbids all exit non-zero with a named, actionable
 * message — there is no host fallback (Issue #3234).
 *
 * Australian English spelling used throughout (behaviour, colour, etc.).
 */

import type { Command, CommandResult } from "../types.ts";
import {
  buildContainerLaunchPlan,
  containerTargetPaths,
  type ContainerLaunchPlan,
  renderContainerLaunchPlan,
  resolveContainerLaunchHostPaths,
  resolveContainerResources,
} from "../lib/container_launch.ts";
import {
  stripContainerfile,
  STRIPPED_CONTAINERFILE_SUFFIX,
} from "../lib/containerfile_strip.ts";
import {
  type ContainerRuntimeProbe,
  detectContainerRuntime,
} from "../lib/container_runtime.ts";
import { resolveBuildCommitStamp } from "../lib/worker_build_info.ts";
import { resolveWatchdogSeconds } from "../lib/container_watchdog.ts";
import { readRunCapPassthrough } from "../lib/run_hard_cap.ts";
import { formatGb, probeDiskReading } from "../lib/host_disk.ts";
import { DEFAULT_MAX_RUN_SECONDS } from "../lib/run_entrypoint.ts";
import {
  commandOutputWithTimeout,
  DEFAULT_SUBPROCESS_TIMEOUT_MS,
} from "../lib/subprocess_timeout.ts";
import { emitSelfHealEventAuto } from "../lib/self_heal_events.ts";
import { parseContainerManifest } from "../lib/container_manifest.ts";
import { resolveContainerImageReference } from "../lib/container_image_hash.ts";
import {
  agentProvidersBuildValue,
  CLAUDE_PROVIDER_ID,
  resolveAgentProvider,
  reviewImageAgentProviders,
} from "../lib/agent_provider.ts";
import {
  createClaudeCredentialPool,
  exhaustedWindowFor,
} from "../lib/claude_credential_pool.ts";
import {
  type ClaudePoolState,
  parseClaudeLabelList,
} from "../lib/claude_pool_state.ts";
import type { ProviderTokenSelector } from "../lib/credential_preflight.ts";
import {
  providerCredentialStageRoot,
  providerCredentialStageDir,
  readHostSpentCredentials,
  removeStagedProviderCredentials,
  stageSelectedProviderCredentials,
  finaliseStagedProviderCredentials,
} from "../lib/provider_credential_stage.ts";
import { stageReviewLaunchState, collectReviewLaunchState } from "../lib/review_launch_state.ts";
import { assertProviderMountIsolation } from "../lib/provider_launch_mounts.ts";
import { selectProviderForLaunch } from "../lib/provider_launch_selection.ts";
import type { AutomaticProviderStatusResolver } from "../lib/provider_auto_runtime.ts";
import { readConfiguredAgentProviderSet } from "../lib/agent_provider_config.ts";
import { resolveEgressAllowlist } from "../lib/egress_allowlist.ts";
import { readImgbbApiKeyFromEnv } from "../lib/imgbb_upload.ts";
import { resolveContainerExtensionLaunch } from "../lib/container_extension_launch.ts";
import { readConfiguredLogDir } from "../lib/log_dir.ts";
import { resolveHostConfigPath } from "../lib/host_config_path.ts";
import { readContainerToolsSelection } from "../lib/container_tools_config.ts";
import { readConfiguredCustomPromptPaths } from "../lib/custom_label_prompts_config.ts";
import { assertCustomPromptSourceResolvable } from "../lib/custom_prompt_mounts.ts";
import {
  readConfiguredDiskFloors,
  resolveDiskFloors,
} from "../lib/host_disk.ts";

/** What the command reports alongside the rendered plan. */
export interface ContainerLaunchPlanResult {
  runtime: string;
  image: string;
  containerName: string;
  mounts: { source: string; target: string; readOnly: boolean }[];
  runArgs: string[];
}

/** Assert a host path the container needs is already present. */
async function assertPresent(
  path: string,
  kind: "file" | "directory",
  remedy: string,
): Promise<void> {
  let info: Deno.FileInfo;
  try {
    info = await Deno.stat(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      throw new Error(`Cannot launch: ${path} does not exist. ${remedy}`);
    }
    throw new Error(
      `Cannot launch: ${path} is unreadable (${(error as Error).message}). ` +
        remedy,
    );
  }

  const matches = kind === "file" ? info.isFile : info.isDirectory;
  if (!matches) {
    throw new Error(`Cannot launch: ${path} is not a ${kind}. ${remedy}`);
  }
}

/** Build the plan for one launch. Separated so the tests can call it. */
export async function buildLaunchPlanForCommand(
  baseDir: string,
  containerName: string,
  options: {
    /**
     * Where to write the comment-stripped Containerfile the build reads
     * (Issue #4393). When set, the plan's `--file` names it; when absent
     * the plan builds from the committed file.
     */
    strippedContainerfile?: string;
    /** Install the review fallback CLIs without adding credential mounts. */
    reviewRound?: boolean;
    /** Review link selected by the host runner, never by the agent. */
    reviewProvider?: string;
    /** One review round's own log and prompt directory. */
    runLogDir?: string;
    /** Host status-probe seam; production uses the provider adapters. */
    resolveProviderStatus?: AutomaticProviderStatusResolver;
    /** Environment reader. Defaults to the process environment. */
    env?: (name: string) => string | undefined;
    /** Clock in epoch-ms. Defaults to `Date.now`. */
    now?: () => number;
    /** Runtime probe. Defaults to the real one; injectable for tests. */
    probe?: ContainerRuntimeProbe;
    /** Host platform the runtime is resolved for. Defaults to `Deno.build.os`; injectable for tests (Issue #5088). */
    platform?: string;
    /**
     * Picks the one token per enabled provider that is staged for the
     * container (Issue #5973). Injectable for tests; the default is the
     * credential-pool start-up selector, the same ranking the
     * worker used inside the container.
     */
    selectProviderToken?: ProviderTokenSelector;
    /**
     * Pooled subscriptions an earlier container of the same review round
     * already tried for the model it is relaunched for (Issue #5973): the
     * default selection stages an untried one while one remains.
     */
    avoidClaudeLabels?: readonly string[];
    /** Told the pool label staged for the container (Issue #5973). */
    onStagedClaudeLabel?: (label: string) => void;
  } = {},
): Promise<ContainerLaunchPlan> {
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  const now = options.now ?? Date.now;
  providerCredentialStageDir("", containerName);
  const [descriptor, manifestText] = await Promise.all([
    // The launch path opts into the service self-heal (Issue #4253): a
    // stopped apiserver kept host-25 dark ~5 h across 21 launcher runs when
    // one bounded `container system start` would have fixed it. Progress
    // lines go to STDERR — stdout carries the JSON plan run.sh consumes.
    detectContainerRuntime({
      ...(options.probe ? { probe: options.probe } : {}),
      ...(options.platform ? { platform: options.platform } : {}),
      selfHeal: true,
      log: (message) => console.error(message),
      emitSelfHealEvent: (event) => emitSelfHealEventAuto(event),
    }),
    Deno.readTextFile(`${baseDir}/container/tools.json`),
  ]);

  const manifest = parseContainerManifest(manifestText);
  // The pinned log directory (Issue #873), read before the paths are resolved
  // because it decides one of them. The configuration file is resolved the
  // same way `resolveContainerLaunchHostPaths` resolves it, so the key is read
  // from the file this plan goes on to stage — and the writable log mount then
  // points where the launcher's own `log-dir` command says it does.
  const configuredLogDir = await readConfiguredLogDir(
    resolveHostConfigPath({ baseDir, env }),
  );
  const hostPaths = resolveContainerLaunchHostPaths(
    baseDir,
    env,
    undefined,
    undefined,
    configuredLogDir,
  );

  hostPaths.configStageDir = `${hostPaths.configStageDir}/${containerName}`;
  const reviewerCodexHome = `${hostPaths.logDir}/review-fleet-prs/codex`;
  hostPaths.logDir = options.runLogDir ?? `${hostPaths.logDir}/launches/${containerName}`;

  // Read before the plan is built: the configuration decides which providers
  // are enabled, and therefore which credential directories are mounted.
  await assertPresent(
    hostPaths.configFile,
    "file",
    "Run ./setup.sh to create it, or set CONFIG_PATH.",
  );
  // One resolution of the enabled set for the whole launch (Issue #729): the
  // credential mounts, the build argument and the image tag all come from this
  // value, so a `.config.json` selection cannot mean one provider set to the
  // mounts and another to the build — which is exactly the reported defect.
  const { providers } = await readConfiguredAgentProviderSet(
    hostPaths.configFile,
    manifest.installedProviders,
    env,
  );

  // Review fallbacks use their own credentials; extra image executables must
  // not change the configured worker credential mounts.
  const imageProviders = options.reviewRound
    ? reviewImageAgentProviders(providers)
    : providers;
  const agentProviders = agentProvidersBuildValue(
    imageProviders.map((provider) => provider.id),
    manifest.installedProviders,
  );

  // The launcher runs on the host, before the worker loads its configuration,
  // so the tool selection is read here (Issue #72). Validation is fail-loud at
  // plan time (#69): a malformed spec stops the launch rather than reaching the
  // image build. The deployer's own spec is carried verbatim (compact), never a
  // re-serialised normalisation, so install-tools.sh (#70) parses exactly what
  // was written.
  const { tools, specJson: containerToolsSpecJson } =
    await readContainerToolsSelection(hostPaths.configFile);

  // The claiming floor, resolved where the deployment's configuration can be
  // read (Issue #732): `.config.json` wins over the environment override,
  // which wins over the default — the same precedence every other knob keeps
  // (Issue #289). `run.sh` had the environment and nothing else, so a floor
  // stated in the file would have been ignored by the launcher's own disk
  // decisions while the worker honoured it.
  const claimFloors = resolveDiskFloors(
    env,
    await readConfiguredDiskFloors(hostPaths.configFile),
  );

  // The operator's own prompt templates live on the host (Issue #850), so the
  // launcher reads the mappings here — before any worker has loaded a
  // configuration — and the plan mounts each containing directory read-only.
  // A malformed block stops the launch rather than starting a container in
  // which every custom label would fail at dispatch.
  const customPromptPaths = await readConfiguredCustomPromptPaths(
    hostPaths.configFile,
  );
  // The mount-source allowlist compares strings, and a configured prompt path
  // is the only mount source an operator writes by hand — so a `..` segment or
  // a symlink would hand the runtime a directory the allowlist never judged.
  // Refused here, naming where it resolves, rather than mounted.
  for (const promptPath of customPromptPaths) {
    assertCustomPromptSourceResolvable(
      promptPath,
      (path) => Deno.realPathSync(path),
    );
  }

  // The operator's private layer (Issues #979, #980, #982, parent #933): the
  // declaration is read, what it names is proved to be on the host, and the
  // layered image's own content-derived tag is resolved — all before either
  // build. A fault throws here, naming the path, so the launch never spends
  // minutes reaching the same conclusion.
  const extension = await resolveContainerExtensionLaunch({
    baseDir,
    configFile: hostPaths.configFile,
    imageOptions: {
      containerTools: tools,
      ...(agentProviders ? { agentProviders } : {}),
    },
  });

  // The selected tools and providers are baked into the image, so they are part
  // of its identity (Issues #73, #729) — the plan must name the tag the build
  // produces, not one another deployment's cache would satisfy. This is the
  // **standard** image: the extension layers on top of it under its own tag
  // (Issue #980), and both are content-derived.
  const image = await resolveContainerImageReference(baseDir, {
    containerTools: tools,
    ...(agentProviders ? { agentProviders } : {}),
  });

  // The review loop's image chain from this same checkout: the reviewer
  // providers make it a different tag, and a worker launch's tag prune keeps
  // only what it is told to. Resolved here, where the review tag is derived,
  // so the worker's prune stops untagging it for every next review round to
  // rebuild. A review round's own plan needs none — it never prunes.
  const siblingImages: string[] = [];
  if (!options.reviewRound) {
    const reviewProviders = agentProvidersBuildValue(
      reviewImageAgentProviders(providers).map((provider) => provider.id),
      manifest.installedProviders,
    );
    const reviewImageOptions = {
      containerTools: tools,
      ...(reviewProviders ? { agentProviders: reviewProviders } : {}),
    };
    siblingImages.push(
      await resolveContainerImageReference(baseDir, reviewImageOptions),
    );
    const reviewExtension = await resolveContainerExtensionLaunch({
      baseDir,
      configFile: hostPaths.configFile,
      imageOptions: reviewImageOptions,
    });
    if (reviewExtension) siblingImages.unshift(reviewExtension.image);
  }

  // Stage the configuration into its own directory for the read-only mount.
  // Apple container cannot mount a single file (a file mount silently
  // empties the other volumes), so the mount is a directory holding a fresh
  // copy — also snapshot semantics: the running worker reads the config as
  // launched, whatever happens to the original mid-run.
  await Deno.mkdir(hostPaths.configStageDir, { recursive: true });
  const stagedConfig = `${hostPaths.configStageDir}/.config.json`;
  await Deno.copyFile(hostPaths.configFile, stagedConfig);
  if (Deno.build.os !== "windows") {
    await Deno.chmod(hostPaths.configStageDir, 0o700);
    await Deno.chmod(stagedConfig, 0o600);
  }

  // Which commit the container is about to run (Issue #1572). Both launchers
  // update this checkout before the plan is built, so its HEAD *is* the code
  // the run executes — and stamping it here means the value reaches both
  // launchers from one place rather than from two shells that could drift.
  // A checkout that cannot be stamped says why and reports `unknown`, which
  // now means a genuinely unstamped build rather than the normal case.
  const buildCommit = await resolveBuildCommitStamp(baseDir, {
    log: (message) => console.error(`container-launch-plan: ${message}`),
  });

  // The host's own name, for fleet telemetry inside the container
  // (VIBE_HOST_ID). Best-effort: an unreadable hostname just omits the env
  // and the worker falls back to its own (container) hostname.
  let hostId: string | undefined;
  try {
    hostId = Deno.hostname().split(".")[0] || undefined;
  } catch {
    hostId = undefined;
  }

  // The host filesystem's free space (Issue #226), measured where the
  // container store lives — VIBE_HOST_STORE_PATH, else the home directory,
  // which on macOS shares the Data volume with the store. Best-effort: an
  // unreadable df just omits the env and the worker does not gate.
  let hostDisk: { availableBytes: number; totalBytes: number } | undefined;
  try {
    const storePath = env("VIBE_HOST_STORE_PATH")?.trim() ||
      env("HOME")?.trim() || ".";
    const reading = await probeDiskReading(storePath);
    if (reading) {
      hostDisk = {
        availableBytes: reading.availableBytes,
        totalBytes: reading.totalBytes,
      };
      console.error(
        `container-launch-plan: host disk ${
          formatGb(reading.availableBytes)
        } free of ${formatGb(reading.totalBytes)} at ${storePath}`,
      );
    }
  } catch {
    hostDisk = undefined;
  }

  // The supervisor's wall-clock cap (Issue #421), forwarded so the worker's
  // progress-extension policy can stop the run before loop.sh's `timeout`
  // does. Absent — run.sh invoked outside loop.sh — means no ceiling inside
  // the container, exactly as before.
  const runCap = readRunCapPassthrough(env);

  // Host-aware VM sizing. systemMemoryInfo needs its --allow-sys entry in
  // the launchers; an unreadable value falls back to the floor (with a
  // stderr note), never to the runtime's 1 GiB default.
  let totalMemoryBytes: number | undefined;
  try {
    totalMemoryBytes = Deno.systemMemoryInfo().total;
  } catch (error) {
    console.error(
      `container-launch-plan: could not read host memory (${
        (error as Error).message
      }) — using the 8g floor`,
    );
  }
  const resources = resolveContainerResources({
    env,
    ...(totalMemoryBytes !== undefined ? { totalMemoryBytes } : {}),
    cpuCount: navigator.hardwareConcurrency,
  });

  // The launcher's outer deadline (Issue #4173): the worker's own maximum run
  // duration plus a margin, so the host only steps in once the container has
  // demonstrably failed to stop itself.
  // Best-effort. A runtime that has no `--format` version (Apple container's
  // spelling differs) records `unknown` rather than failing the launch.
  let runtimeVersion = "unknown";
  try {
    const version = await commandOutputWithTimeout(descriptor.executable, {
      args: ["version", "--format", "{{.Server.Version}}"],
      stdout: "piped",
      stderr: "piped",
      timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    if (version.code === 0) {
      const text = new TextDecoder().decode(version.stdout).trim();
      if (text !== "" && !/\s/.test(text) && !text.includes("=")) {
        runtimeVersion = text;
      }
    }
  } catch {
    runtimeVersion = "unknown";
  }

  // The same allowlist loadConfig validates (Issue #4045), handed to the
  // proxy as one environment value (Issue #4047).
  const configText = await Deno.readTextFile(hostPaths.configFile);
  let configJson: unknown;
  try {
    configJson = JSON.parse(configText);
  } catch {
    throw new Error(
      `Config file ${hostPaths.configFile} contains invalid JSON`,
    );
  }
  if (
    configJson === null || typeof configJson !== "object" ||
    Array.isArray(configJson)
  ) {
    throw new Error(
      `Config file ${hostPaths.configFile} has invalid structure`,
    );
  }
  const configRecord = configJson as {
    egress_allow_hosts?: unknown;
    imgbb_api_key?: unknown;
  };
  const imgbbKey = typeof configRecord.imgbb_api_key === "string"
    ? configRecord.imgbb_api_key.trim()
    : "";
  const egressAllowHosts = resolveEgressAllowlist({
    enabledProviderIds: imageProviders.map((provider) => provider.id),
    imgbbConfigured: imgbbKey !== "" || readImgbbApiKeyFromEnv(env) !== "",
    anthropicBaseUrl: env("ANTHROPIC_BASE_URL"),
    extraHosts: configRecord.egress_allow_hosts,
  });

  const watchdogSeconds = resolveWatchdogSeconds({
    env,
    maxRunSeconds: DEFAULT_MAX_RUN_SECONDS,
  });

  // Build from a comment-stripped copy (Issue #4393): Apple container caps
  // a Dockerfile at 16 KB and the committed file is mostly comments. The
  // copy is written beside the plan file (the launchers grant write access
  // to exactly that path) and removed with it.
  let containerfile: string | undefined;
  if (options.strippedContainerfile) {
    const original = await Deno.readTextFile(
      `${baseDir}/container/Containerfile`,
    );
    await Deno.writeTextFile(
      options.strippedContainerfile,
      stripContainerfile(original),
    );
    containerfile = options.strippedContainerfile;
  }

  // Only the selected token of each enabled provider is mounted (Issue #5973):
  // the host selects now and stages a per-container copy, so the unselected
  // pool files stay on the host.
  const hostClaudePool = createClaudeCredentialPool({
    provider: resolveAgentProvider(CLAUDE_PROVIDER_ID),
    env,
    ...(options.avoidClaudeLabels && options.avoidClaudeLabels.length > 0
      ? { avoidLabels: options.avoidClaudeLabels }
      : {}),
    log: (message) => console.error(`container-launch-plan: ${message}`),
  });
  const stageRoot = providerCredentialStageRoot(hostPaths.homeDir);
  // The last runs' usage-limit signals live in the work volume, which the
  // host cannot read, so the restart-backoff recorded each label a run ended
  // on as spent. Recorded in the pool before ranking, such a label is left out
  // of this selection while another candidate exists, even when every budget
  // probe fails (Issues #2002, #5973). The claim comes from a
  // container-writable marker, so the host's own measurement outranks it:
  // with the default selector the pool is probed first (selectToken reuses
  // those snapshots), and a label the host measured is not recorded as spent
  // from the claim; a genuinely spent one is still left out because its
  // measured snapshot has no budget left. A label the host could not measure
  // (failed probe, single-token pool) or an injected selector keeps the claim.
  // The probe runs inside the selection, which staging calls only after its
  // bounded no-follow token reads and the token-file checks, so a refused
  // pool file is never read by the probe.
  const spentEntries = await readHostSpentCredentials(stageRoot, now());
  const recordSpent = (
    spent: { label: string; resetEpochMs: number },
    measured: readonly { label: string; known: boolean }[] | null,
  ) => {
    if (measured?.some((b) => b.label === spent.label && b.known)) {
      console.error(
        `container-launch-plan: the host measured ${spent.label}'s budget ` +
          `itself, so the last run's spent claim is not used (Issue #5973)`,
      );
      return;
    }
    hostClaudePool.recordExhaustion(spent.label, [
      exhaustedWindowFor(spent.resetEpochMs, now()),
    ]);
    console.error(
      `container-launch-plan: the last run found ${spent.label} spent — ` +
        `leaving it out of this selection (Issue #5973)`,
    );
  };
  let primed = false;
  const defaultSelect: ProviderTokenSelector = async (tokens, provider) => {
    if (provider.id === CLAUDE_PROVIDER_ID && !primed) {
      primed = true;
      const measured = spentEntries.length > 0
        ? await hostClaudePool.readPoolBudgets(now())
        : null;
      for (const spent of spentEntries) recordSpent(spent, measured);
    }
    return await hostClaudePool.selectToken(tokens, provider);
  };
  if (options.selectProviderToken) {
    for (const spent of spentEntries) recordSpent(spent, null);
  }
  const selectToken = options.selectProviderToken ?? defaultSelect;
  // The container holds one token, so it is told the rest of the pool by
  // label and budget only (Issue #5973): the pace gate judges the whole pool,
  // and a spent token ends the launch for reselection rather than falling
  // back while another subscription has budget. The figures are the ones the
  // default selection just measured, so nothing is probed twice; an injected
  // selector measured nothing, so no state is written and nothing is probed.
  const poolState = options.selectProviderToken ? undefined : async (
    provider: { id: string },
    selectedLabel: string,
  ): Promise<ClaudePoolState | null> => {
    if (provider.id !== CLAUDE_PROVIDER_ID) return null;
    const observedAtMs = now();
    const budgets = await hostClaudePool.readPoolBudgets(observedAtMs);
    if (budgets === null) return null;
    if (!budgets.some((budget) => budget.label === selectedLabel)) {
      return null;
    }
    return {
      version: 1,
      held: selectedLabel,
      tokens: budgets.map((budget) => ({ label: budget.label, budget })),
    };
  };
  try {
    const launchProvider = await selectProviderForLaunch({
      config: configJson as Record<string, unknown>,
      providers: options.reviewRound ? imageProviders : providers,
      credentialDir: hostPaths.credentialDir,
      stageRoot, env, now: now(), selectToken,
      ...(options.reviewRound ? { reviewProvider: options.reviewProvider ?? CLAUDE_PROVIDER_ID } : {}),
      ...(options.resolveProviderStatus ? { resolveStatus: options.resolveProviderStatus } : {}),
    });
    const isolatedConfig = {
      ...(configJson as Record<string, unknown>),
      agent_provider: launchProvider.id,
      agent_providers: [launchProvider.id],
      agent_provider_mode: "pinned",
      agent_provider_fallback: [],
    };
    await Deno.writeTextFile(stagedConfig, JSON.stringify(isolatedConfig));
    const providerCredentialSources = await stageSelectedProviderCredentials({
      credentialDir: hostPaths.credentialDir,
      stageRoot,
      containerName,
      providers: [launchProvider],
      selectToken,
      ...(options.reviewRound ? { subscriptionHomes: { codex: reviewerCodexHome } } : {}),
      stateHomes: {
        codex: `${containerTargetPaths(manifest).agentState}/codex`,
        gemini: `${containerTargetPaths(manifest).agentState}/gemini`,
      },
      ...(poolState ? { poolState } : {}),
      onSelected: (provider, label) => {
        if (provider.id === CLAUDE_PROVIDER_ID) {
          options.onStagedClaudeLabel?.(label);
        }
      },
      log: (message) => console.error(`container-launch-plan: ${message}`),
    });

    await Deno.mkdir(`${providerCredentialStageDir(stageRoot, containerName)}/state`, { recursive: true, mode: 0o700 });
    if (options.reviewRound && options.runLogDir) {
      await stageReviewLaunchState(
        providerCredentialStageDir(stageRoot, containerName),
        reviewerCodexHome.slice(0, -"/codex".length),
        options.runLogDir,
      );
    }
    const plan = buildContainerLaunchPlan({
      claimFloors,
      descriptor,
      manifest,
      image,
      containerName,
      watchdogSeconds,
      hostPaths,
      providerCredentialSources,
      agentProviders: [launchProvider],
      agentStateSource: `${providerCredentialStageDir(stageRoot, containerName)}/state`,
      imageAgentProviders: imageProviders,
      buildCommit,
      ...(customPromptPaths.length > 0 ? { customPromptPaths } : {}),
      ...(containerToolsSpecJson ? { containerToolsSpecJson } : {}),
      ...(hostId ? { hostId } : {}),
      ...(hostDisk ? { hostDisk } : {}),
      ...(runCap ? { runCap } : {}),
      planEpochSeconds: Math.floor(now() / 1000),
      resources,
      repoRoot: baseDir,
      runtimeVersion,
      egressAllowHosts,
      ...(containerfile ? { containerfile } : {}),
      ...(extension ? { containerExtension: extension } : {}),
      ...(siblingImages.length > 0 ? { siblingImages } : {}),
    });

    await assertProviderMountIsolation(plan, {
      credentialDir: hostPaths.credentialDir,
      stageRoot,
      providerSources: providerCredentialSources,
      stateSource: `${providerCredentialStageDir(stageRoot, containerName)}/state`,
    });

    // Every read-only mount must exist on the host: a runtime asked to bind a
    // missing path invents an empty root-owned directory, which would surface
    // later as a confusing credential failure inside the container. Driven off
    // the plan itself, so the credential sub-directories the enabled providers
    // need are checked without naming any provider here (Issues #4067, #4108).
    for (const mount of plan.mounts) {
      if (!mount.readOnly) continue;
      await assertPresent(
        mount.source,
        "directory",
        "Run ./setup.sh to provision the Vibe credentials (Issue #4064), or " +
          "set VIBE_CREDENTIAL_DIR.",
      );
    }

    if (!options.reviewRound) {
      await Deno.writeTextFile(`${stageRoot}/.last-worker-launch-v1.json`, JSON.stringify({ name: containerName, provider: launchProvider.id }), { mode: 0o600 });
    }
    return plan;
  } catch (error) {
    await removeStagedProviderCredentials(stageRoot, containerName);
    try { await Deno.remove(hostPaths.configStageDir, { recursive: true }); }
    catch (cleanupError) { if (!(cleanupError instanceof Deno.errors.NotFound)) throw cleanupError; }
    throw error;
  }
}

/** Build a missing review image using the launcher's exact pinned build plan. */
export async function ensureReviewImage(
  plan: Pick<
    ContainerLaunchPlan,
    | "runtime"
    | "image"
    | "imageInspectArgs"
    | "buildArgs"
    | "extensionBuildArgs"
  >,
  run = (args: string[], timeoutMs: number) =>
    commandOutputWithTimeout(plan.runtime, {
      args,
      timeoutMs,
      stdout: args === plan.imageInspectArgs ? "null" : "inherit",
      stderr: "piped",
    }),
): Promise<void> {
  if (
    (await run(plan.imageInspectArgs, DEFAULT_SUBPROCESS_TIMEOUT_MS)).success
  ) return;
  console.error(
    `Building review image ${plan.image} with the required review providers`,
  );
  for (const args of [plan.buildArgs, plan.extensionBuildArgs]) {
    if (args.length === 0) continue;
    const result = await run(args, 30 * 60 * 1000);
    if (!result.success) {
      throw new Error(
        `Review image build failed (exit ${result.code}): ${
          new TextDecoder().decode(result.stderr).trim()
        }`,
      );
    }
  }
  if (
    !(await run(plan.imageInspectArgs, DEFAULT_SUBPROCESS_TIMEOUT_MS)).success
  ) {
    throw new Error(
      `Review image ${plan.image} is still missing after its build`,
    );
  }
}

export const containerLaunchPlanCommand: Command = {
  name: "container-launch-plan",
  description:
    "Emit the least-privilege container launch plan for the launchers " +
    "(Issue #4065)",
  async execute(
    args: Record<string, unknown>,
  ): Promise<CommandResult<ContainerLaunchPlanResult>> {
    const baseDir = typeof args["base-dir"] === "string"
      ? (args["base-dir"] as string)
      : Deno.cwd();
    const containerName = typeof args["container-name"] === "string"
      ? (args["container-name"] as string)
      : "vibe-coder";
    const out = typeof args["out"] === "string"
      ? (args["out"] as string)
      : undefined;

    try {
      if (args["cleanup"] === true) {
        const paths = resolveContainerLaunchHostPaths(baseDir, name => Deno.env.get(name));
        await collectReviewLaunchState(providerCredentialStageDir(providerCredentialStageRoot(paths.homeDir), containerName));
        await finaliseStagedProviderCredentials(providerCredentialStageRoot(paths.homeDir), containerName);
        try { await Deno.remove(providerCredentialStageDir(paths.configStageDir, containerName), { recursive: true }); }
        catch (error) { if (!(error instanceof Deno.errors.NotFound)) throw error; }
        return { success: true, message: "Selected provider launch material finalised" };
      }
      if (!out) {
        throw new Error(
          "container-launch-plan requires --out <path>: the plan is written " +
            "to a file so the console secret redaction cannot mangle it.",
        );
      }

      // Issue #5973: a review round relaunched for another subscription names
      // the ones already tried, and is told which one this plan staged.
      const avoidClaudeLabels = typeof args["exclude-pool-labels"] ===
          "string"
        ? parseClaudeLabelList(args["exclude-pool-labels"] as string)
        : [];
      const labelOut = typeof args["pool-label-out"] === "string"
        ? (args["pool-label-out"] as string)
        : undefined;
      let stagedClaudeLabel = "";
      const plan = await buildLaunchPlanForCommand(baseDir, containerName, {
        strippedContainerfile: `${out}${STRIPPED_CONTAINERFILE_SUFFIX}`,
        reviewRound: args["review-round"] === true,
        ...(typeof args["review-provider"] === "string" ? { reviewProvider: args["review-provider"] } : {}),
        ...(typeof args["run-log-dir"] === "string" ? { runLogDir: args["run-log-dir"] } : {}),
        avoidClaudeLabels,
        onStagedClaudeLabel: (label) => {
          stagedClaudeLabel = label;
        },
      });
      if (args["review-round"] === true) await ensureReviewImage(plan);
      await Deno.writeTextFile(out, renderContainerLaunchPlan(plan));
      if (labelOut !== undefined) {
        await Deno.writeTextFile(labelOut, stagedClaudeLabel);
      }

      return {
        success: true,
        message: `${plan.image} via ${plan.runtime} ` +
          `(${plan.mounts.length} mounts, container ${plan.containerName})`,
        data: {
          runtime: plan.runtime,
          image: plan.image,
          containerName: plan.containerName,
          mounts: plan.mounts.map((mount) => ({
            source: mount.source,
            target: mount.target,
            readOnly: mount.readOnly === true,
          })),
          runArgs: plan.runArgs,
        },
      };
    } catch (error) {
      // Fail loud: the launcher prints this and exits non-zero rather than
      // falling back to running the worker on the host.
      return { success: false, message: (error as Error).message };
    }
  },
};
