#!/usr/bin/env -S deno run --allow-all

/**
 * CLI entry point for VibeCoder setup.
 *
 * Replaces the orchestration previously done by setup.sh shell modules.
 * Each subcommand corresponds to a former shell script in setup/.
 *
 * Usage:
 *   deno run --allow-all worker/deno/setup/setup_cli.ts <subcommand> [options]
 *
 * Subcommands:
 *   prerequisites      Check all prerequisites
 *   config             Write config from VIBE_* env vars
 *   token-scope-preflight  Check the fleet token has repo, workflow and read:org
 *   agent-providers    Print the configured coding-agent provider ids
 *   launchagent        Setup macOS LaunchAgent
 *   scheduled-task     Register the Windows Task Scheduler entry
 *   screenshot         Setup Playwright MCP for screenshots
 *   label-sync         Synchronise labels across repos (--dry-run plans only)
 *   label-colour-reconcile  Repaint drifted fleet label colours
 *   workflow-sync      Audit workflows, raise issues, and close trusted requests missing root markers
 *   best-practices-sync  Audit workflows for best-practice findings and file follow-ups
 *   best-practices-relabel  Backfill severity + category labels on existing best-practice issues
 *   gitignore-sync     Apply canonical .gitignore + .gitattributes safety blocks to monitored repos
 *   verify-monitored-collaborator  Precheck worker collaborator access on every repo
 *   branch-protection-sync  Apply the default-branch ruleset to every monitored repo
 *   repo-settings-harden  Harden every monitored repo's GitHub settings (drift only)
 *   repos              List monitored repositories; --add / --remove one (Issue #672)
 *   update-mode        Ask for the update mode, pinned ref and tool versions (Issue #626;
 *                      needs --config-existed=true|false, Issue #4119)
 *   copilot-review-mode  Ask whether Copilot code review is on, off or left as is (Issue #2701)
 *   hooks              Install pre-commit hook and git exclude patterns
 *   all                Run full setup (default)
 *
 * Issue #923: Migrate setup scripts to Deno TypeScript.
 */

import { installConsoleRedaction } from "../lib/console_redaction.ts";
import { terminalStyler } from "../lib/console_style.ts";
import { parseAppTokenWorkflows } from "../lib/app_token_workflows.ts";
import { resolveHostConfigPath } from "../lib/host_config_path.ts";
import {
  type AllPrerequisitesResult,
  checkAllPrerequisites,
  type PrerequisiteOptions,
} from "./prerequisites.ts";
import { offerMissingPrerequisites } from "./prerequisite_installer.ts";
import { installHostVibecoder } from "./host_vibecoder_install.ts";
import {
  CONTAINER_RUNTIME_TOOL,
  repairContainerRuntime,
} from "./container_runtime_install.ts";
import {
  installPreCommitHook,
  readCopilotCodeReviewSetting,
  removePrePushHook,
  runConfigSetup,
  updateGitInfoExclude,
} from "./config_writer.ts";
import {
  getLaunchAgentLabel,
  getLaunchAgentStatus,
  hostLogsDir,
  removeLaunchAgent,
  setupLaunchAgent,
} from "./launchagent.ts";
import {
  guardStateDir,
  installGuard,
  removeGuard,
} from "./launchagent_guard.ts";
import {
  isScheduledTaskRegistered,
  removeScheduledTask,
  setupScheduledTask,
} from "./scheduled_task.ts";
import { setupPlaywrightMcp } from "./screenshot.ts";
import {
  addRepoToMonitoredList,
  listMonitoredRepos,
  removeRepoFromMonitoredList,
} from "../lib/add_repo.ts";
import { renderInertRepoSlug } from "../lib/repo_slug.ts";
import { syncLabelsForAllRepos } from "./label_sync.ts";
import { reconcileLabelColoursForAllRepos } from "./label_colour_reconcile.ts";
import { syncWorkflowsForAllRepos } from "./workflow_sync.ts";
import { syncBestPracticesForAllRepos } from "./best_practices_sync.ts";
import { relabelBestPracticesForAllRepos } from "./best_practices_relabel.ts";
import { syncGitignoreForAllRepos } from "./gitignore_sync.ts";
import {
  COLLABORATOR_PRECHECK_REPO,
  statusExplanation,
  verifyMonitoredCollaborators,
} from "./collaborator_precheck.ts";
import {
  createWriteRepoAllowlistContext,
  seedWriteRepoAllowlist,
  withWriteRepoAllowlistContext,
} from "../lib/write_repo_allowlist.ts";
import {
  applyMilestoneSyncOutcomes,
  assessDefaultBranchAutoMerge,
  checkMilestoneRuleset,
  fetchMilestonePrCheckSample,
  type GhJson,
  type MilestoneSyncOutcome,
  type MilestoneSyncResult,
  readRulesetDetails,
  repairMilestoneRulesetCreateBlock,
  type RulesetDetail,
  rulesetReadFailedFinding,
  syncMilestoneRuleset,
} from "../lib/milestone_ruleset_check.ts";
import {
  isRequiredStatusChecksRule,
  type RulesetBody,
} from "../lib/repo_rulesets.ts";
import {
  formatMergeQueueLine,
  syncBranchProtectionForAllRepos,
} from "./branch_protection_sync.ts";
import { runRepoSettingsHarden } from "./repo_settings_harden_sync.ts";
import { closeFixedRepoSettingsFindings } from "./repo_settings_audit_close.ts";
import { explainRulesetFailure } from "../lib/ruleset_failure.ts";
import {
  backfillIdleTaskLabels,
  formatBackfillEvent,
  formatBackfillSummary,
} from "../lib/idle_task_backfill.ts";
import { resolveSetupAgentProviderIds } from "./agent_providers.ts";
import { CLAUDE_PROVIDER_ID } from "../lib/agent_provider.ts";
import { loadExistingConfig, resolveCodeownersOwners } from "./config_setup.ts";
import { syncCodeowners } from "./codeowners_sync.ts";
import {
  runUpdateModeSetup,
  type UpdateModeSetupDeps,
} from "./update_mode_setup.ts";
import { runCopilotReviewSetup } from "./copilot_review_setup.ts";
import {
  DEFAULT_RUN_MODE,
  resolveRunMode,
  type RunMode,
} from "../lib/run_mode.ts";
import { runGhOrThrow } from "../lib/gh_spawn.ts";
import { expandHome, runSetupCommand } from "./setup_command_runner.ts";
import {
  assessFleetTokenScopes,
  FLEET_TOKEN_SCOPES,
  fleetTokenScopeRefreshCommand,
} from "../lib/gh_auth.ts";

// ── Colour helpers ──────────────────────────────────────────────────────

/** Glyphs and colour come from the one shared module (Issue #870). */
const out = terminalStyler();
const err = terminalStyler(Deno.stderr);

function printInfo(msg: string): void {
  console.log(out.info(msg));
}

function printSuccess(msg: string): void {
  console.log(out.success(msg));
}

function printWarning(msg: string): void {
  console.log(out.warning(msg));
}

/**
 * `gh` executor for the read-only milestone-ruleset check (Issue #586).
 *
 * Its own runner rather than the sync's: that one returns a structured
 * `CommandOutput`, while the ruleset reads want raw JSON on stdout and a
 * throw on failure, matching the `GhJson` seam.
 *
 * Routed through `runGhOrThrow` (Issue #1259). It spawned `gh` itself, and
 * `milestone_ruleset_check.ts` hands it `--input` bodies — a request body
 * published through none of the write-repo allowlist, `redactGhBodyArgs` or
 * the audit journal.
 */
/**
 * The `WORK_DIR` the repo-side setup steps read local clones from, defaulting
 * to `$HOME/auto-issue-work` (Issue #134). One place, so every step agrees and
 * the host work-dir guard counts a single construction (Issue #2628).
 */
function setupWorkDir(): string {
  return Deno.env.get("WORK_DIR") ??
    `${Deno.env.get("HOME") ?? ""}/auto-issue-work`;
}

function createSetupGhJson(ghConfigDir?: string) {
  const dir = expandHome(ghConfigDir);
  return (args: string[], stdin?: string): Promise<string> =>
    runGhOrThrow(args, {
      ...(stdin === undefined ? {} : { stdin }),
      ...(dir ? { env: { GH_CONFIG_DIR: dir } } : {}),
    });
}

function printError(msg: string): void {
  console.error(err.error(msg));
}

// ── Subcommand handlers ─────────────────────────────────────────────────

/** Injection points for {@link repairMacOsContainerRuntime} (testing). */
export interface ContainerRepairDeps {
  /** The repair flow. Defaults to the real macOS one. */
  repair?: typeof repairContainerRuntime;
  /** Full re-probe run after a successful repair. */
  recheckAll?: typeof checkAllPrerequisites;
}

/**
 * Offer the macOS container-runtime install before the per-tool offers run
 * (Issue #4136).
 *
 * A report whose runtime already passes — and every non-macOS host, where the
 * runtime is offered inside the driver instead (Issue #4137) — comes back
 * untouched. When the runtime *was* repaired the whole probe is re-run rather than
 * patched: the worker-image check never ran while no runtime answered, so
 * patching would leave a half-checked report (Issue #3234).
 *
 * @param probe - The report `checkAllPrerequisites` just produced
 * @param probeOptions - The options that produced it, reused for the re-run
 * @param deps - Repair and re-probe overrides (testing)
 * @param autoInstall - Consent to the install in advance (`--auto-install`,
 *                      Issue #33)
 * @returns The report to carry forward
 */
export async function repairMacOsContainerRuntime(
  probe: AllPrerequisitesResult,
  probeOptions: PrerequisiteOptions,
  deps: ContainerRepairDeps = {},
  autoInstall = false,
): Promise<AllPrerequisitesResult> {
  const runtimeFailed = probe.results.some((r) =>
    r.tool === CONTAINER_RUNTIME_TOOL && !r.ok
  );
  if (!runtimeFailed) return probe;

  const repair = deps.repair ?? repairContainerRuntime;
  const recheckAll = deps.recheckAll ?? checkAllPrerequisites;

  const repaired = await repair(probe, { log: printInfo, autoInstall });
  const runtimeOk = repaired.results.some((r) =>
    r.tool === CONTAINER_RUNTIME_TOOL && r.ok
  );
  return runtimeOk ? await recheckAll(probeOptions) : repaired;
}

/**
 * The closing lines of the prerequisite report (Issue #4149).
 *
 * Every line names the run mode the probe classified for — container, the
 * only one (Issue #4) — so the report is explicit about what it demanded.
 *
 * @param ok - Whether the probe passed
 * @param runMode - The mode the probe ran for
 * @returns The headline first, then any follow-up detail lines
 */
export function prerequisiteSummaryLines(
  ok: boolean,
  runMode: RunMode,
  agentProviders: readonly string[] = [CLAUDE_PROVIDER_ID],
): string[] {
  if (ok) {
    return [`All host prerequisites satisfied (run mode: ${runMode})`];
  }
  // The claude CLI is only demanded of a host that runs Claude (Issue #730),
  // so the report must not tell a Codex-only operator to install it.
  const claudeNeed = agentProviders.includes(CLAUDE_PROVIDER_ID)
    ? "the claude CLI (setup mints the worker's OAuth token with it) and "
    : "";
  const needs = `Container mode needs git, an authenticated gh, deno, ` +
    `Python 3.11+, rustup or the pinned Rust, a C linker, ` +
    `${claudeNeed}a working container runtime on the host; the image ` +
    `provides jq and timeout. Configured coding-agent providers: ` +
    `${agentProviders.join(", ")}.`;
  return [
    `Some host prerequisites are missing or not configured ` +
    `(run mode: ${runMode}).`,
    needs,
    "VIBE_SKIP_PREREQ_CHECK=true skips the whole probe (CI only — it hides " +
    "real gaps).",
  ];
}

async function runPrerequisites(
  scriptDir: string,
  configPath: string,
  autoInstall = false,
): Promise<boolean> {
  const skipPrereq = Deno.env.get("VIBE_SKIP_PREREQ_CHECK") === "true";
  const skipAuth = Deno.env.get("VIBE_SKIP_AUTH_CHECK") === "true";

  // The mode decides which tools are host-fatal (Issue #4149). Container is
  // the only one (Issue #4), and the host program that resolves the setting
  // is built only once the probe below has the tools for it, so the probe
  // runs for container and the configured value is checked after the install
  // (Issue #6367): a removed or unknown mode still stops setup.
  const runMode: RunMode = DEFAULT_RUN_MODE;

  // Which coding agents this host runs decides whose tooling is host-fatal
  // (Issue #730). Resolved from the same seam `setup.sh` uses, and a broken
  // or unusable selection stops the run rather than silently probing for the
  // default provider's CLI.
  let agentProviders: string[];
  try {
    agentProviders = await resolveSetupAgentProviderIds(configPath);
  } catch (error) {
    printError((error as Error).message);
    return false;
  }
  printInfo(`Configured coding-agent providers: ${agentProviders.join(", ")}`);

  // Load gh_config_dir from existing config so the auth check uses the right identity
  let ghConfigDir: string | undefined;
  try {
    const config = await loadExistingConfig(configPath);
    if (config.gh_config_dir) {
      ghConfigDir = config.gh_config_dir.replace(
        /^~/,
        Deno.env.get("HOME") ?? "~",
      );
    }
  } catch (error) {
    // A missing config is not an error — `loadExistingConfig` returns `{}` for
    // one. Anything that throws is a rejected config (e.g. an invalid repo
    // slug, Issue #1291) and must stop setup rather than silently probing with
    // the wrong `gh` identity.
    printError((error as Error).message);
    return false;
  }

  const probeOptions: PrerequisiteOptions = {
    skipPrereqCheck: skipPrereq,
    skipAuthCheck: skipAuth,
    ghConfigDir,
    repoRoot: scriptDir,
    runMode,
    agentProviders,
  };
  const probe = await repairMacOsContainerRuntime(
    await checkAllPrerequisites(probeOptions),
    probeOptions,
    {},
    autoInstall,
  );

  // Interactive hosts are offered the installs, one prompt per tool
  // (Issue #4135). With no TTY — or VIBE_NO_AUTO_INSTALL=true — the offer is
  // withheld and the report says so (Issue #33); --auto-install consents to
  // every offer in advance, so a scripted run can still install.
  const result = await offerMissingPrerequisites(probe, {
    probeOptions: { ...probeOptions, skipPrereqCheck: false },
    autoInstall,
    reporter: {
      info: printInfo,
      success: printSuccess,
      error: printError,
    },
  });

  for (const r of result.results) {
    if (r.ok) {
      printSuccess(r.message);
    } else if (r.informational) {
      // A tool this run mode does not need on the host — never fatal.
      printInfo(r.message);
      if (r.hint) printInfo(r.hint);
    } else {
      printError(r.message);
      if (r.hint) printInfo(r.hint);
    }
  }

  const [headline, ...detail] = prerequisiteSummaryLines(
    result.ok,
    runMode,
    agentProviders,
  );
  if (result.ok) printSuccess(headline!);
  else printError(headline!);
  for (const line of detail) printInfo(line);
  if (!result.ok) return false;

  // Build the host Rust program now, so the first launch has nothing to build
  // (Issue #6364). A skipped probe has not shown the build tools are there.
  if (skipPrereq) return true;
  printInfo("Installing the host vibecoder executable...");
  const installed = await installHostVibecoder(scriptDir);
  if (!installed.ok) {
    printError(installed.message);
    return false;
  }
  printSuccess(`Host vibecoder executable installed: ${installed.path}`);

  // The configured mode, from the program just installed (Issue #6367). A
  // value that is not a mode stops setup rather than leaving it for the
  // launcher to find (Issue #3234).
  try {
    await resolveRunMode({ configFile: configPath, binary: installed.path });
  } catch (error) {
    printError((error as Error).message);
    return false;
  }
  return true;
}

/**
 * `agent-providers`: print the configured coding-agent provider ids, one per
 * line (Issue #730).
 *
 * `setup.sh` captures this to decide which credential flows to run, so stdout
 * carries the ids and nothing else — the same contract `run-mode` gives the
 * launchers. A selection that cannot be resolved exits non-zero with the
 * reason on stderr and an empty stdout, so the caller stops rather than
 * prompting for the wrong vendor's credential.
 *
 * @param configPath - Host path of the worker configuration file
 * @returns True when the selection resolved
 */
async function runAgentProviders(configPath: string): Promise<boolean> {
  let providers: string[];
  try {
    providers = await resolveSetupAgentProviderIds(configPath);
  } catch (error) {
    printError((error as Error).message);
    return false;
  }
  for (const id of providers) console.log(id);
  return true;
}

async function runConfig(configPath: string): Promise<boolean> {
  const result = await runConfigSetup(configPath);
  if (result.ok) {
    printSuccess(result.message);
  } else {
    printError(result.message);
  }
  // Issue #4033: a prune must never be silent.
  for (const warning of result.warnings ?? []) {
    printWarning(warning);
  }
  return result.ok;
}

/**
 * `copilot-review-mode`: ask whether `repo-settings-harden` turns Copilot
 * code review on, off, or leaves it, and record the answer in `.config.json`
 * (Issue #2701). `setup.sh` and `setup.ps1` run it before the hardening step
 * that applies it.
 */
async function runCopilotReviewMode(configPath: string): Promise<boolean> {
  const result = await runCopilotReviewSetup({ configPath });
  if (!result.ok) {
    printError(result.error.message);
    return false;
  }
  const { mode, changed, prompted } = result.value;
  if (!prompted) {
    printInfo(`Copilot code review left at ${mode} (no terminal to ask at).`);
  } else if (changed) {
    printSuccess(`Recorded copilot_code_review: ${mode} in ${configPath}.`);
  }
  return true;
}

/**
 * Read `--config-existed=true|false` from the argv (Issue #4119): whether
 * `.config.json` existed before `setup.sh` ran. Returns `undefined` when the
 * flag is absent or carries any other value, so `update-mode` refuses to guess
 * which default a host should get.
 */
export function parseConfigExistedFlag(
  args: readonly string[],
): boolean | undefined {
  const flag = args.find((arg) => arg.startsWith("--config-existed="));
  if (flag === "--config-existed=true") return true;
  if (flag === "--config-existed=false") return false;
  return undefined;
}

/**
 * `update-mode`: ask whether this host follows the tip or is frozen at a pin,
 * and record the answer in `.config.json` (Issue #626).
 *
 * `setup.sh` delegates the whole conversation here and keeps no mode logic of
 * its own, in the same shape as `run.sh` → `worker-checkout-update`. The caller
 * states whether the config existed before this run (`--config-existed`), since
 * only a config this run creates defaults to `frozen` (Issue #4119).
 */
export async function runUpdateMode(
  scriptDir: string,
  configPath: string,
  configExisted: boolean | undefined,
  deps?: Partial<UpdateModeSetupDeps>,
): Promise<boolean> {
  if (configExisted === undefined) {
    printError(
      "update-mode needs --config-existed=true or --config-existed=false " +
        "(whether .config.json existed before this run).",
    );
    return false;
  }
  const result = await runUpdateModeSetup({
    repoDir: scriptDir,
    configPath,
    configExisted,
    deps,
  });
  if (!result.ok) {
    printError(result.error.message);
    return false;
  }

  const { settings, changed, prompted } = result.value;
  const mode = settings.update_mode ?? "dynamic";
  if (!prompted) {
    // A non-interactive fresh config is pinned to the latest release when one
    // resolves (Issue #692), so the line has to name the ref it landed on.
    const at = mode === "frozen" && settings.pinned_ref
      ? ` at ${settings.pinned_ref}`
      : "";
    printInfo(
      changed
        ? `Update mode defaulted to ${mode}${at} (no terminal to ask at).`
        : `Update mode left at ${mode}${at} (no terminal to ask at).`,
    );
    return true;
  }

  if (mode === "frozen") {
    const versions = settings.pinned_tool_versions ?? {};
    printSuccess(
      `Update mode: frozen at ${settings.pinned_ref} — claude ` +
        `${versions.claude}, gh ${versions.gh}, deno ${versions.deno}.`,
    );
  } else {
    printSuccess(
      "Update mode: dynamic — this host follows the tip and the latest tools.",
    );
  }
  if (!changed) printInfo(`${configPath} already said this — left untouched.`);
  return true;
}

async function runHooks(scriptDir: string): Promise<boolean> {
  const hookResult = await installPreCommitHook(scriptDir);
  if (hookResult.ok) printSuccess(hookResult.message);
  else printError(hookResult.message);

  const pushResult = await removePrePushHook(scriptDir);
  if (pushResult.ok) printInfo(pushResult.message);

  const excludeResult = await updateGitInfoExclude(scriptDir);
  if (excludeResult.ok) printSuccess(excludeResult.message);

  return hookResult.ok;
}

/**
 * `launchagent --status`: print one word — `installed`, `plist-not-loaded` or
 * `not-installed` — and nothing else, so setup.sh can read the answer
 * (Issues #26, #1369).
 *
 * launchd is asked, not just the filesystem: a plist left behind by an agent
 * that was booted out used to print `installed` while nothing ran the worker.
 */
async function runLaunchAgentStatus(): Promise<boolean> {
  console.log(
    await getLaunchAgentStatus(Deno.env.get("VIBE_LAUNCHAGENT_DIR")),
  );
  return true;
}

/** `launchagent --uninstall`: unload the agent and delete its plist. */
async function runLaunchAgentRemoval(): Promise<boolean> {
  printInfo("Removing the macOS LaunchAgent...");
  const skipLaunchctl = Deno.env.get("VIBE_SKIP_LAUNCHCTL") === "true";
  // The guard goes first, or it would bring the agent back.
  if (Deno.build.os === "darwin" && !skipLaunchctl) {
    const guard = await removeGuard(guardStateDir(Deno.env.get("HOME") ?? "~"));
    if (guard.ok) printInfo(guard.message);
    else printWarning(guard.message);
  }
  const result = await removeLaunchAgent({
    launchAgentDir: Deno.env.get("VIBE_LAUNCHAGENT_DIR"),
    skipLaunchctl,
  });
  if (result.ok) printSuccess(result.message);
  else printError(result.message);
  return result.ok;
}

/** `scheduled-task --status`: `registered` or `not-registered`, nothing else. */
async function runScheduledTaskStatus(): Promise<boolean> {
  console.log(
    (await isScheduledTaskRegistered()) ? "registered" : "not-registered",
  );
  return true;
}

/** `scheduled-task --uninstall`: unregister the task. */
async function runScheduledTaskRemoval(): Promise<boolean> {
  printInfo("Unregistering the Windows scheduled task...");
  const result = await removeScheduledTask({
    skipSchtasks: Deno.env.get("VIBE_SKIP_SCHTASKS") === "true",
  });
  if (result.ok) printSuccess(result.message);
  else printError(result.message);
  return result.ok;
}

async function runLaunchAgentSetup(scriptDir: string): Promise<boolean> {
  const config = {
    scriptDir,
    logsDir: Deno.env.get("VIBE_LOGS_DIR"),
    launchAgentDir: Deno.env.get("VIBE_LAUNCHAGENT_DIR"),
    ghToken: Deno.env.get("VIBE_LAUNCHAGENT_GH_TOKEN"),
    anthropicApiKey: Deno.env.get("VIBE_LAUNCHAGENT_ANTHROPIC_API_KEY"),
    fallbackPaths: Deno.env.get("VIBE_LAUNCHAGENT_FALLBACK_PATHS"),
    skipLaunchctl: Deno.env.get("VIBE_SKIP_LAUNCHCTL") === "true",
  };

  printInfo("Setting up macOS LaunchAgent...");
  const result = await setupLaunchAgent(config);
  if (result.ok) {
    printSuccess(result.message);
    if (Deno.build.os === "darwin" && !config.skipLaunchctl) {
      const home = Deno.env.get("HOME") ?? "~";
      const agentDir = config.launchAgentDir ?? `${home}/Library/LaunchAgents`;
      printInfo(
        "Scheduling the LaunchAgent guard in cron (macOS may ask permission)...",
      );
      const guard = await installGuard({
        scriptDir,
        stateDir: guardStateDir(home),
        plistPath: `${agentDir}/${getLaunchAgentLabel()}.plist`,
        logsDir: config.logsDir ?? await hostLogsDir(),
      });
      // The worker is installed either way; only its safety net is missing.
      if (guard.ok) printSuccess(guard.message);
      else printWarning(guard.message);
    }
  } else {
    printError(result.message);
  }
  return result.ok;
}

/**
 * Register the Windows scheduled task — the LaunchAgent's twin (Issue #4185).
 *
 * `--powershell` lets setup.ps1 name the PowerShell host it is itself running
 * under, so the task runs the same one rather than a guess.
 */
async function runScheduledTaskSetup(
  scriptDir: string,
  powershell: string,
): Promise<boolean> {
  printInfo("Registering the Windows scheduled task...");
  const result = await setupScheduledTask({
    scriptDir,
    ...(powershell ? { powershell } : {}),
    ...(Deno.env.get("VIBE_TASK_USER")
      ? { userId: Deno.env.get("VIBE_TASK_USER")! }
      : {}),
    ...(Deno.env.get("VIBE_TASK_XML_PATH")
      ? { taskXmlPath: Deno.env.get("VIBE_TASK_XML_PATH")! }
      : {}),
    skipSchtasks: Deno.env.get("VIBE_SKIP_SCHTASKS") === "true",
  });
  if (result.ok) {
    printSuccess(result.message);
  } else {
    printError(result.message);
  }
  return result.ok;
}

async function runScreenshotSetup(scriptDir: string): Promise<boolean> {
  printInfo("Setting up Playwright MCP for screenshot support...");
  const config = {
    scriptDir,
    mcpConfigDir: Deno.env.get("VIBE_MCP_CONFIG_DIR"),
    screenshotDir: Deno.env.get("VIBE_SCREENSHOT_DIR"),
    skipInstall: Deno.env.get("VIBE_SKIP_SCREENSHOT_INSTALL") === "true",
  };

  const result = await setupPlaywrightMcp(config);
  if (result.ok) {
    printSuccess(result.message);
  } else {
    printWarning(result.message);
  }
  return result.ok;
}

async function runLabelSync(
  configPath: string,
  dryRun = false,
): Promise<boolean> {
  printInfo(
    dryRun
      ? "Planning label sync across monitored repositories (dry run — nothing is changed)..."
      : "Synchronising labels across monitored repositories...",
  );

  try {
    const config = await loadExistingConfig(configPath);
    const repos = config.repos ?? [];
    if (repos.length === 0) {
      printWarning("No repos configured — skipping label sync");
      return true;
    }

    const ghConfigDir = config.gh_config_dir
      ? config.gh_config_dir.replace(/^~/, Deno.env.get("HOME") ?? "~")
      : undefined;
    const results = await syncLabelsForAllRepos(repos, { ghConfigDir, dryRun });
    let anyFailure = false;
    for (const r of results) {
      if (r.ok) {
        printInfo(
          r.dryRun
            ? `Label sync plan for ${r.repo}: ${r.created} would be created, ${r.updated} would be updated (colour + description overwritten), ${r.deprecated_removed} deprecated would be deleted, ${r.skipped} skipped`
            : `Labels synced for ${r.repo}: ${r.created} created, ${r.updated} updated, ${r.skipped} skipped`,
        );
      } else {
        printWarning(
          `Label sync for ${r.repo} had ${r.failures} failure(s)${
            r.error ? `: ${r.error}` : ""
          }`,
        );
        anyFailure = true;
      }
    }
    return !anyFailure;
  } catch (error) {
    printWarning(
      `Label sync failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}

/**
 * Repaint fleet-managed labels whose colour drifted from the canonical
 * table (Issue #368).
 *
 * Only labels the table names are touched, and none are created — a label
 * a human added to their own repo is left exactly as they set it.
 */
async function runLabelColourReconcile(
  configPath: string,
  dryRun: boolean,
): Promise<boolean> {
  printInfo(
    dryRun
      ? "Checking fleet label colours (dry run — nothing will be changed)..."
      : "Reconciling fleet label colours across monitored repositories...",
  );

  try {
    const config = await loadExistingConfig(configPath);
    const repos = config.repos ?? [];
    if (repos.length === 0) {
      printWarning("No repos configured — skipping label colour reconcile");
      return true;
    }

    const ghConfigDir = config.gh_config_dir
      ? config.gh_config_dir.replace(/^~/, Deno.env.get("HOME") ?? "~")
      : undefined;
    const results = await reconcileLabelColoursForAllRepos(repos, {
      ghConfigDir,
      dryRun,
    });

    let anyFailure = false;
    for (const r of results) {
      if (r.error) {
        printWarning(
          `Label colours for ${r.repo} could not be read: ${r.error}`,
        );
        anyFailure = true;
        continue;
      }
      for (const c of r.changes) {
        const suffix = c.applied
          ? ""
          : c.error
          ? ` — FAILED: ${c.error}`
          : " (dry run)";
        printInfo(`  ${r.repo}: ${c.label} ${c.from} → ${c.to}${suffix}`);
      }
      printInfo(
        `Label colours for ${r.repo}: ${r.inspected} fleet labels, ` +
          `${r.drifted} drifted, ${r.changed} repainted`,
      );
      if (!r.ok) anyFailure = true;
    }
    return !anyFailure;
  } catch (error) {
    printWarning(
      `Label colour reconcile failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}

async function runWorkflowSync(configPath: string): Promise<boolean> {
  printInfo("Synchronising workflows across monitored repositories...");

  try {
    const config = await loadExistingConfig(configPath);
    const repos = config.repos ?? [];
    if (repos.length === 0) {
      printWarning("No repos configured — skipping workflow sync");
      return true;
    }

    const ghConfigDir = config.gh_config_dir
      ? config.gh_config_dir.replace(/^~/, Deno.env.get("HOME") ?? "~")
      : undefined;
    // Pass `workDir` so the auditor reads workflow files from the local
    // clone where one exists (Issue #1811). Falls back to `gh api` for
    // repos that have not been cloned yet.
    const workDir = setupWorkDir();
    const results = await syncWorkflowsForAllRepos(repos, {
      ghConfigDir,
      workDir,
      appTokenWorkflows: parseAppTokenWorkflows(config.app_token_workflows),
    });
    let anyFailure = false;
    for (const r of results) {
      if (r.ok) {
        printInfo(
          `Workflow sync for ${r.repo}: ${r.present} present, ${r.issuesRaised} issues raised, ${r.issuesSkipped} skipped; ${r.partial} partial (${r.partialIssuesRaised} partial issues raised, ${r.partialIssuesSkipped} skipped)`,
        );
      } else {
        printWarning(
          `Workflow sync for ${r.repo} failed: ${r.error ?? "unknown error"}`,
        );
        anyFailure = true;
      }
    }
    return !anyFailure;
  } catch (error) {
    printWarning(
      `Workflow sync failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}

async function runBestPracticesSync(configPath: string): Promise<boolean> {
  printInfo("Auditing workflows for best-practice findings...");

  try {
    const config = await loadExistingConfig(configPath);
    const repos = config.repos ?? [];
    if (repos.length === 0) {
      printWarning("No repos configured — skipping best-practices sync");
      return true;
    }

    const ghConfigDir = config.gh_config_dir
      ? config.gh_config_dir.replace(/^~/, Deno.env.get("HOME") ?? "~")
      : undefined;
    const workDir = setupWorkDir();

    const results = await syncBestPracticesForAllRepos({
      repos,
      workDir,
      ghConfigDir,
      appTokenWorkflows: parseAppTokenWorkflows(config.app_token_workflows),
    });

    let anyFailure = false;
    let totalCreated = 0;
    let totalUpdated = 0;
    for (const r of results) {
      if (r.ok) {
        if (r.issueCreated) totalCreated++;
        if (r.issueUpdated) totalUpdated++;
        printInfo(
          `Best-practices sync for ${r.repo}: ${r.findings} finding(s), ${
            r.issueCreated
              ? "issue filed"
              : r.issueUpdated
              ? "existing issue updated"
              : "no action"
          }`,
        );
      } else {
        printWarning(
          `Best-practices sync for ${r.repo} failed: ${
            r.error ?? "unknown error"
          }`,
        );
        anyFailure = true;
      }
    }
    printInfo(
      `Best-practices sync summary: ${totalCreated} issue(s) filed, ${totalUpdated} updated (of ${results.length} repo(s))`,
    );
    return !anyFailure;
  } catch (error) {
    printWarning(
      `Best-practices sync failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}

async function runBestPracticesRelabel(
  configPath: string,
  dryRun: boolean,
): Promise<boolean> {
  printInfo(
    `Backfilling severity + category labels on existing best-practice issues${
      dryRun ? " (dry-run)" : ""
    }...`,
  );

  try {
    const config = await loadExistingConfig(configPath);
    const repos = config.repos ?? [];
    if (repos.length === 0) {
      printWarning("No repos configured — skipping best-practices relabel");
      return true;
    }

    const ghConfigDir = config.gh_config_dir
      ? config.gh_config_dir.replace(/^~/, Deno.env.get("HOME") ?? "~")
      : undefined;

    const results = await relabelBestPracticesForAllRepos({
      repos,
      ghConfigDir,
      dryRun,
    });

    let anyFailure = false;
    let totalRelabelled = 0;
    let totalSkipped = 0;
    for (const r of results) {
      if (r.ok) {
        totalRelabelled += r.relabelled;
        totalSkipped += r.skipped;
        printInfo(
          `Best-practices relabel for ${r.repo}: ${r.scanned} issue(s) scanned, ${r.relabelled} relabelled, ${r.skipped} already labelled`,
        );
      } else {
        printWarning(
          `Best-practices relabel for ${r.repo} failed: ${
            r.error ?? "unknown error"
          }`,
        );
        anyFailure = true;
      }
    }
    printInfo(
      `Best-practices relabel summary: ${totalRelabelled} relabelled, ${totalSkipped} already labelled (of ${results.length} repo(s))`,
    );
    return !anyFailure;
  } catch (error) {
    printWarning(
      `Best-practices relabel failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}

async function runGitignoreSync(configPath: string): Promise<boolean> {
  printInfo(
    "Applying canonical .gitignore and .gitattributes safety blocks to monitored repositories...",
  );

  try {
    const config = await loadExistingConfig(configPath);
    const repos = config.repos ?? [];
    if (repos.length === 0) {
      printWarning("No repos configured — skipping gitignore sync");
      return true;
    }

    const workDir = setupWorkDir();

    const summary = await syncGitignoreForAllRepos(repos, workDir);
    for (const r of summary.results) {
      // Both enforcers may have produced an error; surface them
      // independently so the operator can see which file failed.
      if (r.error || r.gitattributesError) {
        const parts: string[] = [];
        if (r.error) parts.push(`gitignore: ${r.error}`);
        if (r.gitattributesError) {
          parts.push(`gitattributes: ${r.gitattributesError}`);
        }
        printWarning(
          `gitignore sync for ${r.repo} failed: ${parts.join("; ")}`,
        );
        continue;
      }
      if (r.skippedReason) {
        printInfo(`${r.repo}: skipped (${r.skippedReason})`);
        continue;
      }
      // Compose a per-repo line. Only mention `.gitattributes` when
      // something changed there to keep the no-op output quiet, but
      // always mention `.gitignore` so the operator sees the per-repo
      // status at a glance.
      const gitignorePart = r.added.length === 0
        ? `gitignore already protected (${r.existed.length} patterns)`
        : `gitignore ${r.added.length} added (${r.existed.length} existed)`;
      const gitattributesPart = r.gitattributesAdded.length === 0
        ? ""
        : `; gitattributes ${r.gitattributesAdded.length} added (${r.gitattributesExisted.length} existed)`;
      printSuccess(`${r.repo}: ${gitignorePart}${gitattributesPart}`);
    }
    printInfo(
      `gitignore + gitattributes sync: ${summary.applied} applied, ${summary.skipped} skipped, ${summary.failed} failed (of ${summary.total})`,
    );
    return summary.failed === 0;
  } catch (error) {
    printWarning(
      `Gitignore sync failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}

async function runVerifyCollaborator(configPath: string): Promise<boolean> {
  printInfo(
    "Verifying worker is a collaborator on every monitored repository...",
  );

  try {
    const config = await loadExistingConfig(configPath);
    const repos = config.repos ?? [];
    if (repos.length === 0) {
      printWarning("No repos configured — skipping collaborator precheck");
      return true;
    }

    const ghConfigDir = config.gh_config_dir
      ? config.gh_config_dir.replace(/^~/, Deno.env.get("HOME") ?? "~")
      : undefined;

    // Issue #4030: report an inactive worker identity guard here too, so an
    // empty `service_accounts` is a filed issue rather than one log line.
    const result = await verifyMonitoredCollaborators({
      repos,
      ghConfigDir,
      serviceAccounts: config.service_accounts ?? [],
    });

    if (result.identityGuardInactive) {
      printWarning(
        "[SECURITY] service_accounts is empty — the worker identity guard " +
          "cannot enforce on this host. Re-run setup with VIBE_SERVICE_ACCOUNTS.",
      );
    }

    if (result.error) {
      // A network/auth failure is non-fatal — setup must still complete.
      printWarning(`Collaborator precheck could not complete: ${result.error}`);
      return true;
    }

    if (result.misses.length === 0 && !result.identityGuardInactive) {
      printSuccess(
        `Collaborator precheck passed: ${result.workerUser} has push access on all ${repos.length} repo(s)`,
      );
      return true;
    }

    // The split on the console, in words (Issue #1455): a filed issue is
    // easy to miss on a host someone is standing at.
    for (const miss of result.misses) {
      printWarning(
        `${miss.repo}: ${miss.status} — ${statusExplanation(miss.status)}`,
      );
    }
    printWarning(
      `Grant push: gh api -X PUT repos/<owner>/<repo>/collaborators/${result.workerUser} -f permission=push`,
    );
    if (result.issueFiled) {
      printWarning(
        `Filed a setup-precheck issue against stSoftwareAU/VibeCoder for ${result.misses.length} repo(s)`,
      );
    } else if (result.issueUpdated) {
      printWarning(
        `Updated the existing setup-precheck issue for ${result.misses.length} repo(s)`,
      );
    }
    // Misconfigured repos and an inactive identity guard are reported via the
    // filed issue — non-fatal so the rest of setup completes. Signal failure
    // so setup.sh prints its warning line.
    return false;
  } catch (error) {
    printWarning(
      `Collaborator precheck failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return true;
  }
}

/**
 * Which credentials a `gh` call runs under.
 *
 * The two are NOT interchangeable (Issue #595). `service-account` points gh at
 * the worker's own configuration, which holds `write`; `operator` uses the
 * ambient credentials of the human running setup, which is the only identity
 * that can hold the `admin` a ruleset write needs.
 */
export type SetupIdentity = "service-account" | "operator";

/** The severities {@link reportMilestoneRuleset} prints at. */
export type ReportSeverity = "info" | "success" | "warning" | "error";

/** The side-effecting edges of {@link reportMilestoneRuleset}, injectable. */
export interface MilestoneReportSeams {
  /** A `gh` runner for the given identity. */
  ghFor: (identity: SetupIdentity) => GhJson;
  /** Emit one line. */
  print: (severity: ReportSeverity, message: string) => void;
}

/** The production seams: real `gh`, a real prompt, real printing. */
function liveMilestoneSeams(ghConfigDir?: string): MilestoneReportSeams {
  return {
    ghFor: (identity) =>
      identity === "operator"
        ? createSetupGhJson()
        : createSetupGhJson(ghConfigDir),
    print: (severity, message) => {
      if (severity === "error") printError(message);
      else if (severity === "warning") printWarning(message);
      else if (severity === "success") printSuccess(message);
      else printInfo(message);
    },
  };
}

/** What a sync learned about the checks, for the lines it prints. */
type MilestoneCheckEvidence = Pick<
  MilestoneSyncResult & { ok: true },
  "mirrored" | "dropped" | "sampled" | "substituted"
>;

/** Print the one line each sync outcome earns (Issue #2623). */
function printMilestoneSyncOutcome(
  repo: string,
  outcome: MilestoneSyncOutcome,
  evidence: MilestoneCheckEvidence,
  print: MilestoneReportSeams["print"],
): void {
  switch (outcome.kind) {
    case "created":
      print(
        "success",
        `${repo}: created the '${outcome.ruleset}' ruleset on ` +
          `\`milestone/**\` ${describeTemplateChecks(outcome.body, evidence)}`,
      );
      return;
    case "aligned":
      print(
        "success",
        `${repo}: aligned ruleset '${outcome.previousName}' to the ` +
          `'${outcome.ruleset}' template ` +
          `${describeTemplateChecks(outcome.body, evidence)}`,
      );
      return;
    case "failed":
      print(
        "warning",
        `${repo}: could not ${outcome.action} the milestone ruleset ` +
          `'${outcome.ruleset}': ${outcome.error.message}`,
      );
      return;
    case "skipped":
      print(
        "warning",
        `${repo}: left milestone ruleset '${outcome.ruleset}' as it is — ` +
          `${outcome.reason}`,
      );
      return;
  }
}

/** The clause naming the default-branch checks `milestone/**` leaves off. */
function droppedChecksClause(dropped: readonly string[]): string {
  return `not requiring ${dropped.join(", ")} — no merged milestone PR ` +
    `reports them, so requiring them would hold every milestone PR BLOCKED ` +
    `(Issue #2684)`;
}

/** "requiring N check(s)", what was left off, or why it requires none. */
function describeTemplateChecks(
  body: RulesetBody,
  evidence: MilestoneCheckEvidence,
): string {
  const count = body.rules.find(isRequiredStatusChecksRule)?.parameters
    .required_status_checks.length ?? 0;
  const dropped = evidence.dropped.length > 0
    ? `; ${droppedChecksClause(evidence.dropped)}`
    : "";
  if (count > 0 && evidence.substituted.length > 0) {
    return `requiring ${count} check(s) every merged milestone PR reports ` +
      `(${evidence.substituted.join(", ")}) in place of the default ` +
      `branch's, none of which a milestone PR runs${dropped}`;
  }
  if (count > 0) {
    return `requiring ${count} check(s) mirrored from the default branch` +
      dropped;
  }
  if (evidence.mirrored.length === 0) {
    return `with deletion and force-push protection only — the default ` +
      `branch requires no checks to mirror`;
  }
  if (!evidence.sampled) {
    return `with deletion and force-push protection only — no merged ` +
      `milestone PR has reported checks yet, so none of the default ` +
      `branch's are required until one has (a later setup run adds them)`;
  }
  return `with deletion and force-push protection only${dropped}`;
}

/**
 * Report one repository's milestone-branch and auto-merge configuration,
 * after creating or aligning its `milestone/**` ruleset to the template
 * (Issues #586, #553, #678, #2623).
 *
 * The create-or-align runs first, with no prompt, under the `operator`
 * identity: it is the only one holding the `admin` a ruleset write needs, and
 * it re-reads the rulesets so the write is decided from what THAT identity
 * can see (Issue #595). The findings are then assessed against the caller's
 * rulesets with the successful writes applied, so setup reports the
 * repository it leaves behind rather than the one it found.
 *
 * @param result - The repo and its resolved default branch
 * @param login - The service account the worker runs as
 * @param rulesets - Every ruleset on the repository, already read
 * @param seams - The `gh` and print edges
 * @returns The number of `error`-severity findings printed
 */
export async function reportMilestoneRuleset(
  result: { repo: string; branch?: string },
  login: string,
  rulesets: readonly RulesetDetail[],
  seams: MilestoneReportSeams,
): Promise<number> {
  const { repo, branch } = result;

  // One sample of what merged milestone PRs report, shared by the sync and
  // the check, so the ruleset setup writes and the findings it prints are
  // judged against the same evidence (Issue #2684).
  const sample = await fetchMilestonePrCheckSample(
    repo,
    seams.ghFor("service-account"),
  );

  let current: readonly RulesetDetail[] = rulesets;
  const sync = await syncMilestoneRuleset(
    repo,
    seams.ghFor("operator"),
    { ...(branch ? { defaultBranch: branch } : {}), sample },
  );
  if (!sync.ok) {
    seams.print(
      "warning",
      `${repo}: could not create or align the milestone ruleset: ` +
        `${sync.error.message}`,
    );
  } else {
    let named = false;
    for (const outcome of sync.outcomes) {
      printMilestoneSyncOutcome(repo, outcome, sync, seams.print);
      named ||= outcome.kind === "created" || outcome.kind === "aligned";
    }
    // No write this run, but the checks left off are still worth one line:
    // they are why `milestone/**` requires less than the default branch.
    if (!named && sync.dropped.length > 0) {
      seams.print(
        "info",
        `${repo}: \`milestone/**\` is ${droppedChecksClause(sync.dropped)}`,
      );
    }
    current = applyMilestoneSyncOutcomes(rulesets, sync.outcomes);
  }

  const findings = await checkMilestoneRuleset(
    repo,
    login,
    seams.ghFor("service-account"),
    { rulesets: current, reportedChecks: sample.union },
  );

  // Issue #2067: a `milestone/**` ruleset that enforces its required checks
  // on branch CREATION refuses the very push that would open the branch, so
  // every run on that repository dies inside a minute in `setup`
  // ("push declined due to repository rule violations"). The fleet wrote that
  // ruleset itself before the builder set `do_not_enforce_on_create`, and the
  // worker cannot clear it: a ruleset write needs `admin` and the service
  // account holds `write`. Setup, running as the operator, can — so it does,
  // rather than leaving a repository stranded behind a flag nobody flips.
  // After the sync above this is reached only for a milestone-only ruleset
  // the sync does not own, or one whose alignment failed.
  let repairedCreateBlock = false;
  if (findings.some((finding) => finding.code === "create-blocked")) {
    // Re-read under the operator identity for the Issue #595 reason the
    // sync re-reads: only that identity holds `admin`, so what it can see is
    // what the write must be decided from.
    const repair = await repairMilestoneRulesetCreateBlock(
      repo,
      seams.ghFor("operator"),
    );
    if (!repair.ok) {
      seams.print(
        "warning",
        `${repo}: could not exempt the milestone ruleset from branch ` +
          `creation: ${repair.error.message}`,
      );
    } else if (repair.repaired) {
      repairedCreateBlock = true;
      seams.print(
        "success",
        `${repo}: ruleset '${repair.ruleset}' no longer enforces its ` +
          `required checks on branch creation — milestone branches can be ` +
          `created again, and the checks still gate every merge`,
      );
    }
  }

  // Issue #553: the same question for the DEFAULT branch. Auto-merge being
  // "set at random" was deterministic all along — GitHub refuses to arm it on
  // a PR nothing blocks, so a branch requiring neither checks nor reviews can
  // never carry it. `ensureDefaultBranchRuleset` defers to a human-managed
  // ruleset and will not add checks to one that exists, so without this
  // nothing says so. A repo whose default branch could not be resolved is
  // already reported by the caller; there is nothing to assess against.
  const autoMergeFinding = branch
    ? assessDefaultBranchAutoMerge(current, branch)
    : null;
  if (autoMergeFinding) {
    seams.print("warning", `${repo}: ${autoMergeFinding.message}`);
  }

  let errors = 0;
  for (const finding of findings) {
    // Already fixed above — a repaired repository is a clean one, not one
    // reported as broken (Issue #2067).
    if (repairedCreateBlock && finding.code === "create-blocked") continue;
    const line = `${repo}: ${finding.message}`;
    if (finding.severity === "error") {
      seams.print("error", line);
      errors++;
    } else if (finding.severity === "warning") {
      seams.print("warning", line);
    }
    // `info` is the healthy case — reported only in the caller's summary.
  }
  return errors;
}

async function runBranchProtectionSync(configPath: string): Promise<boolean> {
  printInfo(
    "Applying default-branch rulesets to monitored repositories...",
  );

  try {
    const config = await loadExistingConfig(configPath);
    const repos = config.repos ?? [];
    if (repos.length === 0) {
      printWarning("No repos configured — skipping ruleset sync");
      return true;
    }

    const ghConfigDir = config.gh_config_dir
      ? config.gh_config_dir.replace(/^~/, Deno.env.get("HOME") ?? "~")
      : undefined;

    const summary = await syncBranchProtectionForAllRepos({
      repos,
      ghConfigDir,
    });
    let milestoneRulesetErrors = 0;
    for (const r of summary.results) {
      if (!r.ok) {
        // Why it failed decides what an operator does next: a private
        // repository on a free plan needs GitHub Pro, which no token scope
        // or organisation policy will fix (Issue #733). Every case stays
        // non-fatal — setup finishes and the remaining checks still run.
        printWarning(
          explainRulesetFailure({
            repo: r.repo,
            error: r.error ?? "unknown error",
            ...(r.visibility ? { visibility: r.visibility } : {}),
          }).message,
        );
        continue;
      }
      if (r.changed) {
        // Name the other rules carried through, so a run that touches an
        // admin-hardened ruleset shows what survived the PUT (Issue #1290).
        const keptRules = r.preservedRules?.length
          ? `, rules kept: ${r.preservedRules.join(", ")}`
          : "";
        printSuccess(
          `${r.repo} (${r.visibility}, ${r.branch}): ruleset updated (+${r.added.length} contexts, ${r.preserved.length} pre-existing kept${keptRules})`,
        );
      } else if (r.skipped === "no-reported-checks") {
        printInfo(
          `${r.repo} (${r.visibility}, ${r.branch}): no reported check matches the catalogue — nothing required`,
        );
      } else if (
        r.skipped === "direct-push-branch" || r.skipped === "opted-out"
      ) {
        // A required-status-checks ruleset would refuse every direct push
        // (Issue #4356); the worker's own stale ruleset is removed instead.
        const why = r.skipped === "opted-out"
          ? "opted out of the default-branch ruleset"
          : "default branch takes direct pushes";
        const detail = r.detail ? ` (${r.detail})` : "";
        const removal = r.deleted
          ? ` — deleted the stale "Vibe Coder default branch" ruleset`
          : "";
        printInfo(
          `${r.repo} (${r.visibility}, ${r.branch}): ${why}${detail} — no ruleset required${removal}`,
        );
      } else {
        printInfo(
          `${r.repo} (${r.visibility}, ${r.branch}): already covered by a ruleset (no change)`,
        );
      }
      if (r.mergeQueue) {
        // Say whether the merge queue is on and, when it is not, why the
        // strict up-to-date policy was kept instead (Issue #4424).
        const line = formatMergeQueueLine(r.mergeQueue);
        const text = `${r.repo} (${r.visibility}, ${r.branch}): ${line.text}`;
        if (line.level === "success") printSuccess(text);
        else printInfo(text);
      }
      // Issue #586: the worker never writes the milestone ruleset — setup,
      // running as the operator, creates or aligns it to the template with no
      // prompt (Issue #2623), then says what is still wrong, so a
      // misconfiguration is caught here rather than by a milestone sync
      // failing on the hour.
      const milestoneLogin = (config.service_accounts ?? [])[0];
      if (milestoneLogin) {
        // Read the rulesets ONCE, and treat a read that failed as a failure:
        // turning it into an empty list said "no ruleset covers
        // `milestone/**`", so setup offered to create a ruleset that was
        // already there and asked again on every run (Issue #678).
        const read = await readRulesetDetails(
          r.repo,
          createSetupGhJson(ghConfigDir),
        );
        if (!read.ok) {
          printWarning(
            `${r.repo}: ${rulesetReadFailedFinding(read.error).message}`,
          );
        } else {
          milestoneRulesetErrors += await reportMilestoneRuleset(
            r,
            milestoneLogin,
            read.rulesets,
            liveMilestoneSeams(ghConfigDir),
          );
        }
      }
      // Classic protection is never written or deleted by the worker; a
      // leftover rule is surfaced so an operator can clear it (Issue #4163).
      if (r.legacyClassicProtection) {
        printWarning(
          `${r.repo}: legacy classic branch protection is still present on ${r.branch} — ` +
            `it can demand status contexts nothing reports. Remove it with: ` +
            `gh api -X DELETE repos/${r.repo}/branches/${r.branch}/protection`,
        );
      }
    }
    printInfo(
      `Ruleset sync: ${summary.configured} configured (${summary.changed} changed), ${summary.failed} failed (of ${summary.total})`,
    );
    if (milestoneRulesetErrors > 0) {
      printWarning(
        `${milestoneRulesetErrors} error(s) in the \`milestone/**\` ` +
          `configuration above — each names what to change.`,
      );
    }
    // Per-repo failures are non-fatal but signalled so setup.sh prints its
    // warning line.
    return summary.failed === 0;
  } catch (error) {
    printWarning(
      `Ruleset sync failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}

async function runBackfillIdleTaskLabels(configPath: string): Promise<boolean> {
  printInfo(
    "Back-filling `idle-task` label on existing security-scan wrappers...",
  );

  try {
    const config = await loadExistingConfig(configPath);
    const repos = config.repos ?? [];
    if (repos.length === 0) {
      printWarning("No repos configured — skipping idle-task back-fill");
      return true;
    }

    const summary = await backfillIdleTaskLabels({
      repos,
      log: (event) => console.log(formatBackfillEvent(event)),
    });
    console.log(formatBackfillSummary(summary));

    for (const err of summary.errors) {
      printWarning(`idle-task back-fill ${err.repo}: ${err.message}`);
    }
    printInfo(
      `idle-task back-fill: ${summary.labelled.length} labelled, ${summary.alreadyLabelled} already labelled, ${summary.deliberatelyUnlabelled.length} deliberately unlabelled, ${summary.errors.length} errors`,
    );
    // Per-repo failures are non-fatal — return true unless every repo failed.
    return summary.errors.length < repos.length;
  } catch (error) {
    printWarning(
      `idle-task back-fill failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}

/** Seams for {@link reportFleetTokenScopes}. */
export interface TokenScopeDeps {
  /** Runs `gh` with `GH_CONFIG_DIR` set to `ghConfigDir` when given. */
  runGh(
    args: string[],
    ghConfigDir?: string,
  ): Promise<{ success: boolean; output: string }>;
  log(line: string): void;
  warn(line: string): void;
}

/**
 * Check the fleet token on this host has the scopes the fleet needs
 * (Issue #2690) and print the exact command that adds any it lacks. Read
 * only: `gh auth status` prints a masked token, and only its prefix is read.
 * `false` when a scope is missing or the token cannot be read.
 */
export async function reportFleetTokenScopes(
  ghConfigDir: string | undefined,
  deps: TokenScopeDeps,
): Promise<boolean> {
  const where = ghConfigDir ? `the token in ${ghConfigDir}` : "the gh token";
  const status = await deps.runGh(
    ["auth", "status", "-h", "github.com"],
    ghConfigDir,
  );
  if (!status.success) {
    deps.warn(
      `Could not read ${where}: gh auth status failed. Log it in with ` +
        `${
          ghConfigDir ? `GH_CONFIG_DIR="${ghConfigDir}" ` : ""
        }gh auth login -h github.com -s ${FLEET_TOKEN_SCOPES.join(",")}`,
    );
    return false;
  }
  const assessment = assessFleetTokenScopes(status.output);
  if (assessment.kind === "fine-grained") {
    deps.log(
      `${where} is fine-grained or an app token, with no scope list: make ` +
        "sure it grants Contents, Pull requests, Issues and Workflows " +
        "(read and write) on every monitored repository, and Members (read) " +
        "on the organisation.",
    );
    return true;
  }
  if (assessment.kind === "unknown") {
    deps.log(`gh printed no scope list for ${where}; scopes not checked.`);
    return true;
  }
  if (assessment.missing.length === 0) {
    deps.log(`${where} has the ${FLEET_TOKEN_SCOPES.join(", ")} scopes.`);
    return true;
  }
  deps.warn(
    `${where} lacks the ${assessment.missing.join(", ")} scope(s)` +
      (assessment.missing.includes("workflow")
        ? ": pushes that create or update .github/workflows/ are rejected " +
          "and the worker skips workflow issues"
        : "") +
      `. Fix: ${
        fleetTokenScopeRefreshCommand(assessment.missing, ghConfigDir)
      } (then re-run setup so gh/hosts.yml is re-provisioned).`,
  );
  return false;
}

/** The `token-scope-preflight` subcommand (Issue #2690). */
async function runTokenScopePreflight(configPath: string): Promise<boolean> {
  try {
    const config = await loadExistingConfig(configPath);
    return await reportFleetTokenScopes(expandHome(config.gh_config_dir), {
      runGh: async (args, dir) => {
        const r = await runSetupCommand(["gh", ...args], dir);
        return { success: r.success, output: `${r.stdout}\n${r.stderr}` };
      },
      log: printSuccess,
      warn: printWarning,
    });
  } catch (error) {
    printWarning(
      `Token-scope preflight failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}

/**
 * Harden every monitored repo's GitHub settings, writing only what drifted
 * (Issue #2628). Non-fatal: `false` when a repo failed.
 *
 * Runs as the `operator` identity (Issue #2685): the operator's own `gh`
 * login, which is the only one that can hold the admin these writes need.
 * The fleet account in `gh_config_dir` holds `write` by design, so it was
 * refused on every repository. `dryRun` is required, not defaulted, so a
 * caller cannot drop it on the floor again: `--dry-run` once applied 34 real
 * changes because this step never received it.
 */
async function runRepoSettingsHardenStep(
  configPath: string,
  dryRun: boolean,
): Promise<boolean> {
  printInfo(
    `Hardening repository settings on monitored repositories${
      dryRun ? " (dry run — nothing is written)" : ""
    }...`,
  );

  try {
    const config = await loadExistingConfig(configPath);
    const repos = config.repos ?? [];
    if (repos.length === 0) {
      printWarning("No repos configured — skipping repo-settings hardening");
      return true;
    }
    const workDir = setupWorkDir();
    // Fail loud on a value that is not on/off/leave (Issue #2701): read as
    // `leave`, a typo would keep billing a host that asked for `off`.
    const copilot = await readCopilotCodeReviewSetting(configPath);
    if (!copilot.ok) {
      printWarning(`Repo-settings hardening skipped: ${copilot.error.message}`);
      return false;
    }

    return await runRepoSettingsHarden({
      ...config,
      copilot_code_review: copilot.value,
    }, {
      // No `gh_config_dir`: the operator's own login (Issue #2685).
      ghCommandFn: createSetupGhJson(),
      dryRun,
      workDir,
      owners: resolveCodeownersOwners(config, configPath),
      syncCodeowners,
      closeFixedFindings: closeFixedRepoSettingsFindings,
      runLabel: `setup run ${new Date().toISOString()}`,
      log: printSuccess,
      warn: printWarning,
    });
  } catch (error) {
    printWarning(
      `Repo-settings hardening failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}

/**
 * The non-fatal repo-side steps `runAll` runs, in order (Issue #2628). One
 * table, so the order is a fact a test can read rather than a comment.
 */
export const RUN_ALL_REPO_STEPS: ReadonlyArray<{
  name: string;
  run(configPath: string): Promise<boolean>;
}> = [
  // Label sync, workflow sync, best-practices sync (Issue #2102) and the
  // gitignore + gitattributes sync (Issues #1774, #2340).
  { name: "label-sync", run: (p) => runLabelSync(p) },
  { name: "workflow-sync", run: runWorkflowSync },
  { name: "best-practices-sync", run: runBestPracticesSync },
  { name: "gitignore-sync", run: runGitignoreSync },
  // Collaborator precheck (Issue #2326). Setup-time only; never in the
  // per-iteration loop (rate-limit budget).
  { name: "verify-monitored-collaborator", run: runVerifyCollaborator },
  // Default-branch ruleset sync (Issue #2588), after the precheck that
  // validates access. Setup-time only.
  { name: "branch-protection-sync", run: runBranchProtectionSync },
  // Repo-settings hardening (Issue #2628), once the ruleset sync above has
  // run, so the rulesets it reads are current. Setup-time only.
  {
    name: "repo-settings-harden",
    run: (p) => runRepoSettingsHardenStep(p, false),
  },
  // Back-fill the `idle-task` label on security-scan wrappers (Issue #2131).
  { name: "backfill-idle-task-labels", run: runBackfillIdleTaskLabels },
];

/**
 * The subcommands that write to the monitored repos, and so run inside
 * {@link withSetupWriteScope} (Issue #2684). `setup.sh` and `setup.ps1` run
 * each repo-side step as its own subcommand, so the scope is applied at
 * dispatch rather than inside `runAll` alone.
 */
export const SETUP_WRITE_SUBCOMMANDS: ReadonlySet<string> = new Set([
  ...RUN_ALL_REPO_STEPS.map((step) => step.name),
  "label-colour-reconcile",
  "best-practices-relabel",
]);

/**
 * Run `fn` with the write-repo allowlist seeded from the configured repos
 * (Issue #2684).
 *
 * Setup is its own process, and nothing in it seeded the allowlist, so every
 * write it made logged `[SECURITY] [WRITE_REPO_UNSEEDED]` (Issue #1425).
 * Setup writes to the monitored repos by design, and to VibeCoder for its
 * collaborator-precheck issue, so those are what it may write to; anything
 * else is refused at the `spawnGh` chokepoint.
 *
 * The seed lives in a fresh context, so the process default — and the
 * fail-open accounting every other caller relies on — is untouched. With no
 * configured repos (or a config that cannot be read, which the step itself
 * reports) there is nothing to seed and `fn` runs as before.
 */
export async function withSetupWriteScope<T>(
  configPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  let repos: string[] = [];
  try {
    repos = (await loadExistingConfig(configPath)).repos ?? [];
  } catch {
    // The step loads the same file and reports why it could not.
  }
  if (repos.length === 0) return await fn();
  return await withWriteRepoAllowlistContext(
    createWriteRepoAllowlistContext(),
    () => {
      seedWriteRepoAllowlist(COLLABORATOR_PRECHECK_REPO, ...repos);
      return fn();
    },
  );
}

/**
 * Run the repo-side steps in order, each inside {@link withSetupWriteScope}.
 *
 * Scoped per step because a step reads the config afresh, and `runAll` writes
 * the config before the first of them.
 */
export async function runRepoSteps(
  configPath: string,
  steps: ReadonlyArray<{
    name: string;
    run(configPath: string): Promise<boolean>;
  }> = RUN_ALL_REPO_STEPS,
): Promise<void> {
  for (const step of steps) {
    await withSetupWriteScope(configPath, () => step.run(configPath));
  }
}

async function runAll(
  scriptDir: string,
  configPath: string,
  autoInstall = false,
): Promise<boolean> {
  // 1. Prerequisites
  const prereqOk = await runPrerequisites(scriptDir, configPath, autoInstall);
  if (!prereqOk) return false;

  // 2. Config
  await runConfig(configPath);

  // 3–7. Repository sync phases, each non-fatal, in RUN_ALL_REPO_STEPS order,
  // each with setup's writes scoped to the configured repos (Issue #2684).
  await runRepoSteps(configPath);

  // 8. Hooks
  await runHooks(scriptDir);

  // 7. LaunchAgent (if requested)
  if (Deno.env.get("VIBE_SETUP_LAUNCHAGENT") === "true") {
    await runLaunchAgentSetup(scriptDir);
  }

  // 8. Screenshot support (if requested)
  if (Deno.env.get("VIBE_SETUP_SCREENSHOT_SUPPORT") === "true") {
    await runScreenshotSetup(scriptDir);
  }

  return true;
}

// ── Main ────────────────────────────────────────────────────────────────

/**
 * Add, remove or list monitored repositories (Issue #672).
 *
 * The operator-facing half of a flow that was only ever automated for the
 * `add-repo:` issue path. Adding a repository by hand meant editing
 * `.config.json` — and removing one had no path at all — so the list drifted
 * and a mistyped slug was found by the next run rather than at the keyboard.
 *
 * `--add` validates the slug's shape before anything is written. It does NOT
 * probe GitHub: that needs credentials this command should not require to
 * tell you what is in a local file, and `process-add-repo` already does the
 * full validation for the issue-driven path.
 */
async function runRepos(
  configPath: string,
  addRepo: string,
  removeRepo: string,
): Promise<boolean> {
  if (addRepo) {
    const result = await addRepoToMonitoredList(addRepo, configPath);
    if (!result.ok) {
      printError(result.error.message);
      return false;
    }
    if (result.value.added) {
      printSuccess(`Added ${addRepo} to the monitored repositories.`);
      printInfo(
        "It is picked up on the next cycle. Seed its idle-task wrappers with: " +
          `deno run --allow-all worker/deno/mod.ts raise-all-idle-tasks --monitored-repos ${addRepo}`,
      );
    } else if (result.value.existingSpelling) {
      // Issue #1546: GitHub repository names are case-insensitive, so this
      // is the same repository under a different spelling. Appending it
      // would run its every scan twice and let the worker's two slots race
      // each other for its issues.
      printInfo(
        `${addRepo} is already monitored as ${
          renderInertRepoSlug(result.value.existingSpelling)
        } — GitHub repository names are case-insensitive, so nothing changed.`,
      );
    } else {
      printInfo(`${addRepo} is already monitored — nothing changed.`);
    }
    return true;
  }

  if (removeRepo) {
    const result = await removeRepoFromMonitoredList(removeRepo, configPath);
    if (!result.ok) {
      printError(result.error.message);
      return false;
    }
    if (result.value.removed) {
      printSuccess(`Removed ${removeRepo} from the monitored repositories.`);
      if (result.value.repoConfigRemoved) {
        printInfo(`Its repo_config entry was removed too.`);
      }
      printInfo(
        "Open PRs and branches in that repository are left alone — this only " +
          "stops the worker looking at it.",
      );
    } else {
      printInfo(`${removeRepo} was not in the list — nothing changed.`);
    }
    return true;
  }

  // Neither flag: list. Seeing the list is the step the old flow skipped.
  const listed = await listMonitoredRepos(configPath);
  if (!listed.ok) {
    printError(listed.error.message);
    return false;
  }
  if (listed.value.length === 0) {
    printInfo("No repositories are monitored yet.");
    return true;
  }
  printInfo(`${listed.value.length} monitored repositories:`);
  for (const repo of listed.value) console.log(`  ${repo}`);
  return true;
}

/**
 * The subcommands that honour `--dry-run` (Issue #2685). Every other one
 * would write for real, so it refuses the flag rather than ignore it.
 */
export const DRY_RUN_SUBCOMMANDS: readonly string[] = [
  // Read only: it writes nothing, dry run or not (Issue #2690).
  "token-scope-preflight",
  "label-sync",
  "label-colour-reconcile",
  "best-practices-relabel",
  "repo-settings-harden",
];

/**
 * Why `subcommand` refuses `--dry-run`, or `undefined` when it honours it
 * (Issue #2685). A dry run that writes is worse than no dry run: the
 * operator believes nothing changed.
 */
export function dryRunRefusal(subcommand: string): string | undefined {
  if (DRY_RUN_SUBCOMMANDS.includes(subcommand)) return undefined;
  return `--dry-run is not supported by '${subcommand}' — it would write ` +
    `for real, so nothing was run. Subcommands with a dry run: ` +
    `${DRY_RUN_SUBCOMMANDS.join(", ")}.`;
}

/** The `--help` text: every subcommand and the flags each one takes. */
export const SETUP_CLI_USAGE =
  `Usage: setup_cli.ts <subcommand> [--script-dir DIR] [--config-path PATH] [--dry-run] [--auto-install]

Subcommands:
  prerequisites   Check all prerequisites (--auto-install consents in advance
                  to every offered install — Issue #33)
  config          Write config from VIBE_* env vars
  token-scope-preflight  Check the fleet token (gh_config_dir) has the repo,
                  workflow and read:org scopes, printing the gh auth refresh
                  command for any it lacks (read only — Issue #2690)
  agent-providers Print the configured coding-agent provider ids, one per line
                  (Issue #730 — setup.sh runs each one's credential flow)
  launchagent     Setup macOS LaunchAgent (--status / --uninstall to query or remove it)
  screenshot      Setup Playwright MCP for screenshots
  label-sync      Synchronise labels across repos (supports --dry-run, which
                  reports what would change without touching a label)
  label-colour-reconcile  Repaint drifted fleet label colours to the canonical
                  table (supports --dry-run)
  workflow-sync   Audit workflows, raise issues, and close trusted requests missing root markers
  best-practices-sync  Audit workflows for best-practice findings and file follow-ups
  best-practices-relabel  Backfill severity + category labels on existing best-practice issues (supports --dry-run)
  gitignore-sync  Apply canonical .gitignore + .gitattributes safety blocks to monitored repos
  verify-monitored-collaborator  Precheck worker collaborator access on every repo
  branch-protection-sync  Apply the default-branch ruleset to every monitored repo
  repo-settings-harden  Harden every monitored repo's GitHub settings, writing only drift
                  (runs as your own gh login, which needs repository admin;
                  supports --dry-run)
  backfill-idle-task-labels  Apply idle-task label to existing security-scan wrappers
  repos           List monitored repositories (--add owner/repo, --remove owner/repo)
  update-mode     Ask for the update mode (dynamic/frozen) and, when frozen,
                  the pinned ref and the exact Claude CLI / gh / Deno versions.
                  Needs --config-existed=true|false: whether .config.json
                  existed before this run (only a new config defaults to frozen)
  copilot-review-mode  Ask whether repo-settings-harden turns Copilot code
                  review on, off, or leaves it (billed per review — Issue #2701)
  hooks           Install pre-commit hook and git exclude patterns
  scheduled-task  Register the Windows Task Scheduler entry (--status / --uninstall to query or remove it)
  all             Run full setup (default)

--dry-run is refused by every subcommand that does not support it: it would
write for real.`;

/** Print the `--help` text on stdout. */
export function usage(): void {
  console.log(SETUP_CLI_USAGE);
}

if (import.meta.main) {
  // Issue #1280 (SEC-1217-12): setup runs as its own process, so it installs
  // its own console patch — setup prints config paths, prerequisite install
  // output and `gh` error text straight to the terminal.
  installConsoleRedaction();

  const args = Deno.args;
  const subcommand = args[0] ?? "all";

  // Parse --script-dir, --config-path and --dry-run
  let scriptDir = Deno.cwd();
  let configPath = "";
  let dryRun = false;
  let powershell = "";
  let uninstall = false;
  let status = false;
  let autoInstall = false;
  let addRepo = "";
  let removeRepo = "";

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--script-dir" && args[i + 1]) {
      scriptDir = args[i + 1]!;
      i++;
    } else if (args[i] === "--config-path" && args[i + 1]) {
      configPath = args[i + 1]!;
      i++;
    } else if (args[i] === "--powershell" && args[i + 1]) {
      powershell = args[i + 1]!;
      i++;
    } else if (args[i] === "--dry-run") {
      dryRun = true;
    } else if (args[i] === "--uninstall") {
      uninstall = true;
    } else if (args[i] === "--status") {
      status = true;
    } else if (args[i] === "--auto-install") {
      autoInstall = true;
    } else if (args[i] === "--add" && args[i + 1]) {
      addRepo = args[++i]!;
    } else if (args[i] === "--remove" && args[i + 1]) {
      removeRepo = args[++i]!;
    }
  }

  if (!configPath) {
    // CONFIG_FILE, with CONFIG_PATH as its alias, resolved by the same rule
    // the launcher uses — setup must not write one file while `./run.sh`
    // stages another (Issue #750).
    configPath = resolveHostConfigPath({
      baseDir: scriptDir,
      env: (name) => Deno.env.get(name),
    });
  }

  let ok = true;

  const refusal = dryRun ? dryRunRefusal(subcommand) : undefined;
  if (refusal) {
    printError(refusal);
    Deno.exit(1);
  }

  const dispatch = async (): Promise<void> => {
    switch (subcommand) {
      case "prerequisites":
        ok = await runPrerequisites(scriptDir, configPath, autoInstall);
        break;
      case "config":
        ok = await runConfig(configPath);
        break;
      case "agent-providers":
        ok = await runAgentProviders(configPath);
        break;
      case "token-scope-preflight":
        ok = await runTokenScopePreflight(configPath);
        break;
      case "launchagent":
        ok = status
          ? await runLaunchAgentStatus()
          : uninstall
          ? await runLaunchAgentRemoval()
          : await runLaunchAgentSetup(scriptDir);
        break;
      case "scheduled-task":
        ok = status
          ? await runScheduledTaskStatus()
          : uninstall
          ? await runScheduledTaskRemoval()
          : await runScheduledTaskSetup(scriptDir, powershell);
        break;
      case "screenshot":
        ok = await runScreenshotSetup(scriptDir);
        break;
      case "label-sync":
        ok = await runLabelSync(configPath, dryRun);
        break;
      case "label-colour-reconcile":
        ok = await runLabelColourReconcile(configPath, dryRun);
        break;
      case "workflow-sync":
        ok = await runWorkflowSync(configPath);
        break;
      case "best-practices-sync":
        ok = await runBestPracticesSync(configPath);
        break;
      case "best-practices-relabel":
        ok = await runBestPracticesRelabel(configPath, dryRun);
        break;
      case "gitignore-sync":
        ok = await runGitignoreSync(configPath);
        break;
      case "verify-monitored-collaborator":
        ok = await runVerifyCollaborator(configPath);
        break;
      case "branch-protection-sync":
        ok = await runBranchProtectionSync(configPath);
        break;
      case "repo-settings-harden":
        ok = await runRepoSettingsHardenStep(configPath, dryRun);
        break;
      case "backfill-idle-task-labels":
        ok = await runBackfillIdleTaskLabels(configPath);
        break;
      case "repos":
        ok = await runRepos(configPath, addRepo, removeRepo);
        break;
      case "update-mode":
        ok = await runUpdateMode(
          scriptDir,
          configPath,
          parseConfigExistedFlag(args),
        );
        break;
      case "copilot-review-mode":
        ok = await runCopilotReviewMode(configPath);
        break;
      case "hooks":
        ok = await runHooks(scriptDir);
        break;
      case "all":
        ok = await runAll(scriptDir, configPath, autoInstall);
        break;
      case "--help":
      case "-h":
        usage();
        break;
      default:
        printError(`Unknown subcommand: ${subcommand}`);
        usage();
        ok = false;
    }
  };

  // Issue #2684: a subcommand that writes to the monitored repos does so with
  // the write-repo allowlist seeded from them.
  if (SETUP_WRITE_SUBCOMMANDS.has(subcommand)) {
    await withSetupWriteScope(configPath, dispatch);
  } else {
    await dispatch();
  }

  if (!ok) Deno.exit(1);
}
