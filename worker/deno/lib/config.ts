/**
 * Configuration loader for the Vibe Coder worker.
 *
 * Issue #266: All configuration is now loaded from .config.json only.
 * Issue #277: Operational settings (timeouts, intervals) are also loaded
 * from .config.json. Only overrides are stored — defaults flow from code.
 *
 * Environment variable overrides are no longer supported at runtime.
 * Use setup.sh to configure via .config.json.
 */

import {
  DEFAULT_CLAUDE_MAX_TURNS,
  validateClaudeMaxTurns,
} from "./claude_turn_limit.ts";
import { parseAllocationPolicy } from "./subscription_allocation.ts";
import { parseCompletionPolicy } from "./completion_admission.ts";
import { registerAgentPreFlightConfigs } from "./agent_pre_flight.ts";
import type { ConfigFile, RepoConfig, WorkerConfig } from "../types.ts";
import { type EnvLookup, processEnvLookup } from "./env_lookup.ts";
import { modelTierOverrides } from "./phase_routing.ts";
import {
  EXCLUSION_TEAM_PATTERN,
  validateConfigFileJson,
} from "./validation.ts";
import {
  isSubscriptionCapable,
  resolveAgentProviderId,
  resolveEnabledAgentProviderIds,
  setConfiguredAgentProviderId,
  setConfiguredEnabledAgentProviderIds,
} from "./agent_provider.ts";
import { isAutomaticProviderRoutingActive } from "./provider_auto_state.ts";
import {
  resolveProviderFallbackPolicy,
  setConfiguredProviderFallbackPolicy,
} from "./provider_fallback_policy.ts";
import { DEFAULT_LONG_JOB_LABELS } from "./claim_runway_evidence.ts";
import { DEFAULT_RUN_TARGET_SECONDS } from "./run_timeline.ts";
import { resolveRunMode } from "./run_mode.ts";
import { resolveEffectiveFleetPrAuthors } from "./fleet_authors.ts";
import { parsePreFlightCommands } from "./repo_config.ts";
import { parseIdleTaskCadence } from "./idle_task_cadence_config.ts";
import {
  TOOL_CALL_HISTORY_MAX,
  TOOL_CALL_HISTORY_MS,
} from "./agent_progress.ts";
import { parseContainerTools } from "./container_tools_config.ts";
import { parseContainerExtension } from "./container_extension_config.ts";
import { parseCodegraphContext } from "./codegraph_context_config.ts";
import { parseRtkOutput } from "./rtk_output_config.ts";
import { parseTokenEconomizer } from "./token_economizer_config.ts";
import { assertCallbacksConfig } from "./run_callbacks_config.ts";
import { assertGraftContextConfig } from "./graft_context_config.ts";
import { assertCustomLabelPrompts } from "./custom_label_prompts_config.ts";
import {
  parseOrchestrationSettings,
  validateRoleProviders,
} from "./orchestration/role_config.ts";
import { resolveHostIssueSubAgentTier } from "./issue_sub_agent_tier.ts";
import {
  CUSTOM_PROMPT_PATH_MAP_ENV,
  customPromptPathResolver,
} from "./custom_prompt_mounts.ts";
import {
  parseCopilotCodeReview,
  validateUpdateModeSettings,
} from "./config_validator.ts";
import {
  detectRetiredRepoConfigKeys,
  detectUnknownConfigKeys,
  formatUnknownKeyWarnings,
  RETIRED_REPO_CONFIG_KEYS,
} from "./config_unknown_keys.ts";
import { resolveEgressAllowlist } from "./egress_allowlist.ts";
import { readImgbbApiKeyFromEnv } from "./imgbb_upload.ts";
import {
  FLEET_LOGIN_CONFIG_KEYS,
  resolveVibeCoderLogins,
} from "./trust_exclusions.ts";
import {
  DEFAULT_BEST_PLANNING_MODEL,
  DEFAULT_SHUFFLE_REPOS,
  DEFAULT_TRUSTED_INPUT_BOTS,
  DEFAULT_TRUSTED_REVIEW_BOTS,
  DEFAULT_UPDATE_MODE,
  DEFAULT_VERBOSITY,
  DEFAULT_WORKER_NAME,
  defaultQuorumJudge,
  defaultQuorumPlanners,
  LABEL_DEFAULTS,
  OPERATIONAL_DEFAULTS,
  PHASE_MODEL_DEFAULTS,
  PROVIDER_MODEL_TIERS,
} from "./config_defaults.ts";
import type { VerbosityLevel } from "../types.ts";
import type { DuplicateRepoSlug } from "./repo_slug.ts";
import {
  dedupeRepoSlugs,
  duplicateRepoSlugWarnings,
  REPO_SLUG_PATTERN,
} from "./repo_slug.ts";

/**
 * Pattern matching a valid GitHub `owner/repo` slug.
 *
 * Defined once in `lib/repo_slug.ts` and re-exported here so the existing
 * importers (`validateConfig`, the add-repo flow in `add_repo.ts` —
 * Issue #2575) are unchanged, while the setup CLI can apply the same guard
 * without pulling in this module's whole graph (Issue #1291).
 */
export { REPO_SLUG_PATTERN } from "./repo_slug.ts";

/**
 * Get an environment variable or return a default value.
 *
 * @param name - Environment variable name
 * @param defaultValue - Default value if env var is not set
 * @param env - Environment lookup (Issue #956). Defaults to the process
 *   environment, so every existing caller is unchanged; a test injects a
 *   fixed map instead of mutating `Deno.env`, which races under
 *   `deno test --parallel`.
 * @returns The environment variable value or default
 */
export function getEnvOrDefault(
  name: string,
  defaultValue: string,
  env: EnvLookup = processEnvLookup,
): string {
  return env(name) ?? defaultValue;
}

/**
 * Get an environment variable as a number or return a default value.
 *
 * @param name - Environment variable name
 * @param defaultValue - Default value if env var is not set
 * @param env - Environment lookup (Issue #956); defaults to the process
 *   environment.
 * @returns The environment variable value as number or default
 */
export function getEnvNumberOrDefault(
  name: string,
  defaultValue: number,
  env: EnvLookup = processEnvLookup,
): number {
  const value = env(name);
  if (value === undefined) {
    return defaultValue;
  }
  const parsed = parseInt(value, 10);
  return isNaN(parsed) ? defaultValue : parsed;
}

/**
 * Read a non-negative number from the environment, or `undefined` when the
 * variable is unset, empty, or not a finite non-negative number (Issue #289).
 *
 * Distinct from {@link getEnvNumberOrDefault}: the caller needs to tell "the
 * operator set nothing" from "the operator set a value", so that a
 * `.config.json` key can take precedence over the environment without a
 * sentinel default standing in for an absent variable.
 *
 * @param name - Environment variable name
 * @param env - Environment lookup (Issue #956); defaults to the process
 *   environment.
 * @returns The parsed value, or `undefined` when there is no usable one
 */
export function readNonNegativeNumberEnv(
  name: string,
  env: EnvLookup = processEnvLookup,
): number | undefined {
  const raw = env(name);
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/**
 * Get an environment variable as a comma-separated array or return a default value.
 *
 * @param name - Environment variable name
 * @param defaultValue - Default value if env var is not set
 * @param env - Environment lookup (Issue #956); defaults to the process
 *   environment.
 * @returns The environment variable value as array or default
 */
export function getEnvArrayOrDefault(
  name: string,
  defaultValue: string[],
  env: EnvLookup = processEnvLookup,
): string[] {
  const value = env(name);
  if (value === undefined || value === "") {
    return defaultValue;
  }
  return value.split(",").map((s) => s.trim()).filter((s) => s !== "");
}

/**
 * Load configuration from a JSON file.
 *
 * @param configPath - Path to the .config.json file
 * @returns Parsed config file or empty object if file doesn't exist
 */
/**
 * Map of snake_case JSON keys to camelCase RepoConfig field names.
 *
 * The `.config.json` documentation uses snake_case for repo_config fields
 * (e.g., `skip_screenshot_check`), but the TypeScript `RepoConfig` interface
 * uses camelCase (e.g., `skipScreenshotCheck`). This map normalises the
 * JSON-parsed keys so both formats are accepted (Issue #1296).
 */
const REPO_CONFIG_KEY_MAP: Record<string, keyof RepoConfig> = {
  pre_setup_command: "preSetupCommand",
  skip_quality_check: "skipQualityCheck",
  quality_command: "qualityCommand",
  custom_instructions: "customInstructions",
  skip_auto_merge: "skipAutoMerge",
  skip_reviewer_request: "skipReviewerRequest",
  skip_screenshot_check: "skipScreenshotCheck",
  skip_security_fix_check: "skipSecurityFixCheck",
  // Credentials this repository's checks need (Issues #573, #574).
  quality_credentials: "qualityCredentials",
  docker_image: "dockerImage",
  quality_check_timeout: "qualityCheckTimeout",
  // Per-repo nice value — lower = sooner (Issue #2772). Key is identical
  // in snake_case and camelCase; mapped explicitly for documentation parity.
  nice: "nice",
  // Per-repo model/effort routing (Issue #2625).
  claude_model: "claudeModel",
  // Per-repo best planning model for degraded-model detection (Issue #2654).
  best_planning_model: "bestPlanningModel",
  phase_model_overrides: "phaseModelOverrides",
  phase_effort_overrides: "phaseEffortOverrides",
  // Per-repo issue-executor split override (Issue #2341).
  issue_executor_split: "issueExecutorSplit",
  // Per-repo issue sub-agent tier override (Issue #3401).
  issue_sub_agent_tier: "issueSubAgentTier",
  // Per-repo Codex model/effort routing (Issue #363).
  codex_model: "codexModel",
  codex_phase_model_overrides: "codexPhaseModelOverrides",
  codex_phase_effort_overrides: "codexPhaseEffortOverrides",
  // Per-repo Gemini model routing (Issue #364). Model only — the Gemini CLI
  // has no reasoning-effort option to override.
  gemini_model: "geminiModel",
  gemini_phase_model_overrides: "geminiPhaseModelOverrides",
  // Per-repo DeepSeek model routing (Issue #413). Model only — DeepSeek's
  // Anthropic-compatible endpoint has no effort control to override.
  deepseek_model: "deepseekModel",
  deepseek_phase_model_overrides: "deepseekPhaseModelOverrides",
  // Per-repo coding-agent provider pin (Issue #2048).
  agent_provider: "agentProvider",
  external_orchestration: "externalOrchestration",
  external_orchestration_settings: "externalOrchestrationSettings",
  // Pre-flight enforcement gate (Issue #3577). Accept the kebab-case form
  // shown in the issue/docs example (`"pre-flight"`) and the snake_case form
  // (`pre_flight`); camelCase (`preFlight`) passes through unchanged.
  "pre-flight": "preFlight",
  pre_flight: "preFlight",
  // Issue-mode CI-failure log auto-fetch (Issue #3581).
  ci_failure_labels: "ciFailureLabels",
  ci_failure_job_path: "ciFailureJobPath",
  // Per-repo auto-fix attempt cap (Issue #3582).
  max_auto_fix_attempts: "maxAutoFixAttempts",
  // Per-repo blocking-PR stall threshold (Issue #4025).
  blocking_pr_stall_threshold_seconds: "blockingPrStallThresholdSeconds",
  // Per-repo fleet PR cap on the default-branch stream (Issue #2663).
  fleet_pr_slots: "fleetPrSlots",
  completion_admission: "completionAdmission",
};

/**
 * Normalise a single RepoConfig object from snake_case to camelCase keys.
 *
 * Accepts both snake_case and camelCase — snake_case keys are converted,
 * camelCase keys are kept as-is. Unknown keys are dropped.
 */
function normaliseRepoConfig(raw: Record<string, unknown>): RepoConfig {
  const normalised: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(raw)) {
    // Issues #5095 and #5247: retired keys still load but are not surfaced on RepoConfig.
    if (RETIRED_REPO_CONFIG_KEYS.has(key)) continue;
    const mappedKey = REPO_CONFIG_KEY_MAP[key];
    if (mappedKey) {
      // Snake_case key — map to camelCase
      normalised[mappedKey] = value;
    } else {
      // Already camelCase or unknown — keep as-is
      normalised[key] = value;
    }
  }

  if (
    normalised.externalOrchestration !== undefined &&
    typeof normalised.externalOrchestration !== "boolean"
  ) {
    throw new Error("repo external_orchestration must be boolean");
  }
  if (normalised.externalOrchestrationSettings !== undefined) {
    normalised.externalOrchestrationSettings = parseOrchestrationSettings(
      normalised.externalOrchestrationSettings,
    );
  }
  if (normalised.completionAdmission !== undefined) {
    normalised.completionAdmission = parseCompletionPolicy(
      normalised.completionAdmission,
    );
  }
  return normalised as RepoConfig;
}

/**
 * Normalise all repo configs in a repo_config map.
 *
 * Each repo's config object gets its snake_case keys converted to camelCase
 * so that `getRepoConfig()` can find them by their TypeScript field names.
 */
function normaliseRepoConfigs(
  raw: Record<string, RepoConfig> | undefined,
): Record<string, RepoConfig> | undefined {
  if (!raw) return undefined;

  const result: Record<string, RepoConfig> = {};
  for (const [repo, config] of Object.entries(raw)) {
    result[repo] = normaliseRepoConfig(
      config as unknown as Record<string, unknown>,
    );
  }
  return result;
}

/**
 * Read, validate and return the raw `.config.json`.
 *
 * @param configPath - Path to the config file
 * @param env - Environment lookup the validators read through (Issue #956);
 *   the `container_extension` containment rule needs the host home directory.
 * @returns The validated config file contents (empty when the file is absent)
 */
async function loadConfigFile(
  configPath: string,
  env: EnvLookup = processEnvLookup,
): Promise<ConfigFile> {
  let content: string;
  try {
    content = await Deno.readTextFile(configPath);
  } catch {
    // File doesn't exist - return empty config
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error(
      `Config file ${configPath} contains invalid JSON`,
    );
  }

  const validated = validateConfigFileJson(parsed);
  if (!validated.ok) {
    throw new Error(
      `Config file ${configPath} has invalid structure: ${validated.error.field} - ${validated.error.message}`,
    );
  }

  // Issue #1334: Detect unknown keys and warn about typos / camelCase mistakes
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    const warnings = detectUnknownConfigKeys(
      parsed as Record<string, unknown>,
    );
    if (warnings.length > 0) {
      const formatted = formatUnknownKeyWarnings(warnings);
      console.error(formatted);
    }
    // Issues #5095 and #5247: keys inside repo_config are not checked above; a
    // retired key there is warned about by name, then ignored.
    for (
      const retired of detectRetiredRepoConfigKeys(
        (parsed as Record<string, unknown>).repo_config,
      )
    ) {
      console.error(`⚠️  ${retired.message}`);
    }
  }

  // Issue #69 (parent #5): deployer-supplied container tool specs are the
  // trust boundary for an unverified download — a malformed spec fails the
  // config load loudly rather than reaching the image build.
  const tools = parseContainerTools(
    (validated.value as ConfigFile).container_tools,
  );
  if (!tools.ok) {
    throw new Error(`Config file ${configPath} is invalid: ${tools.error}`);
  }

  // Issue #978 (parent #933): the private environment extension is the trust
  // boundary for what the operator's own layer builds and runs — a malformed
  // declaration fails the config load loudly, naming the field, rather than
  // reaching the build. An absent key declares no extension and changes
  // nothing.
  const extension = parseContainerExtension(
    (validated.value as ConfigFile).container_extension,
    { env },
  );
  if (!extension.ok) {
    throw new Error(`Config file ${configPath} is invalid: ${extension.error}`);
  }

  // Issue #622 (part of #583): the pinned ref and tool versions are meant to
  // be hand-edited without re-running setup, so a bad edit fails here —
  // naming the offending field — rather than checking out the wrong thing or
  // installing a version nobody asked for.
  const file = validated.value as ConfigFile;
  const updateModeErrors = validateUpdateModeSettings({
    updateMode: file.update_mode,
    pinnedRef: file.pinned_ref,
    pinnedToolVersions: file.pinned_tool_versions,
  });
  if (updateModeErrors.length > 0) {
    throw new Error(
      `Config file ${configPath} is invalid: ${updateModeErrors.join(" ")}`,
    );
  }

  // Issue #2701: only setup acts on it, but a hand-edited typo fails here,
  // naming the field, rather than reading as "leave" and billing on.
  const copilotCodeReview = parseCopilotCodeReview(file.copilot_code_review);
  if (!copilotCodeReview.ok) {
    throw new Error(
      `Config file ${configPath} is invalid: ${copilotCodeReview.error}`,
    );
  }

  return file;
}

/**
 * Options for loadConfig behaviour.
 */
export interface LoadConfigOptions {
  /** When true, validates required fields at load time (Issue #630) */
  validate?: boolean;
  /**
   * Environment lookup for the handful of variables that still override the
   * file (Issue #956). Defaults to the process environment, so production
   * behaviour is unchanged; a test injects a fixed map and needs no
   * `Deno.env.set`.
   */
  env?: EnvLookup;
}

/**
 * Load worker configuration from config file only (Issue #266, #277).
 *
 * All values come from the config file, with hardcoded defaults as fallback.
 * Environment variable overrides are no longer supported at runtime.
 * Only values that differ from defaults need to be stored in .config.json.
 *
 * @param configPath - Path to the .config.json file
 * @param options - Optional behaviour overrides
 * @returns Complete worker configuration
 */
export async function loadConfig(
  configPath: string,
  options?: LoadConfigOptions,
): Promise<WorkerConfig> {
  // The one environment seam this loader reads through (Issue #956).
  const env = options?.env ?? processEnvLookup;
  const file = await loadConfigFile(configPath, env);
  warnRemovedTrustKeys(file);

  // Issue #1066: `allowed_authors` no longer grants anything. Who may direct
  // work is derived from repository collaborators every cycle, so trust
  // starts **closed** here and is opened only by a successful resolve. The
  // file's array survives for one non-trust purpose: the default PR reviewer
  // and assignee when `pr_reviewers` is unset.
  const allowedAuthors: string[] = [];
  const configuredAuthors = file.allowed_authors ?? [];
  const allowedAuthor: string = configuredAuthors[0] ?? "";

  // Load PR reviewers array (Issue #141)
  const prReviewers = file.pr_reviewers ?? [];
  const prReviewer = prReviewers[0] ?? allowedAuthor ?? "";

  // Issue #1546: GitHub repository names are case-insensitive, so two
  // spellings of one repository are one repository. Left alone, the second
  // entry ran every per-repository scan a second time and let the worker's
  // own slots race each other for its issues.
  const { repos, duplicates } = dedupeRepoSlugs(file.repos ?? []);
  warnDuplicateRepos(duplicates, Object.keys(file.repo_config ?? {}));

  // Issue #1834: the three discovery labels (top-priority, work-on,
  // low-priority) are hardwired and NOT configurable. issueLabels is the
  // configured-label tier that the label-based collector iterates; only
  // top-priority belongs here, since work-on and low-priority have
  // dedicated, author-checked collectors with stricter authorisation
  // checks. Routing them through the label collector would bypass those
  // checks.
  const issueLabels = [LABEL_DEFAULTS.topPriorityLabel];

  // Issue #1066, axis 2: the *known* logins whose input the worker acts on —
  // Copilot, Actions, and any other bot the operator names. A GitHub App is
  // never a repository collaborator, so this cannot be derived; it is an
  // explicit allowlist by necessity. It grants input only, never the right to
  // direct work. An operator who sets the key keeps exactly what they wrote.
  const authorisedCommenters = file.authorized_commenters ??
    [...DEFAULT_TRUSTED_INPUT_BOTS];

  const exclusionTeam = file.exclusion_team;

  // Issue #3528: allowlist of service-account logins the identity guard
  // validates the resolved `gh` login against. Empty leaves the guard
  // inactive (loudly warned), never silently permissive.
  const serviceAccounts = file.service_accounts ?? [];

  // Issue #3530: service-account auth env sources. Kept raw (no ~ expansion)
  // — applyServiceAccountEnv expands when it sets GH_CONFIG_DIR /
  // GIT_SSH_COMMAND on the shared command path.
  const ghConfigDir = file.gh_config_dir ?? "";
  const sshKeyPath = file.ssh_key_path ?? "";

  // Trusted review bots (Issue #1856). Precedence: TRUSTED_REVIEW_BOTS
  // env var > .config.json (`trusted_review_bots`) > built-in defaults.
  const trustedReviewBots: string[] = getEnvArrayOrDefault(
    "TRUSTED_REVIEW_BOTS",
    file.trusted_review_bots ?? [...DEFAULT_TRUSTED_REVIEW_BOTS],
    env,
  );

  // Sibling fleet PR authors (fleet-aware PR maintenance). Precedence:
  // FLEET_PR_AUTHORS env var > .config.json (`fleet_pr_authors`) > [].
  const configuredFleetPrAuthors: string[] = getEnvArrayOrDefault(
    "FLEET_PR_AUTHORS",
    file.fleet_pr_authors ?? [],
    env,
  );

  // Issue #209: `service_accounts` names fleet accounts too, so the two
  // keys resolve to one effective sibling list here. A fleet that listed
  // its siblings only under `service_accounts` had an empty
  // `fleet_pr_authors`, which left every sibling outside the PR guards:
  // their open PRs did not block a claim and their merged PRs did not
  // close one, so two hosts worked the same issue minutes apart. Unioning
  // once at load means no consumer — including the ones that build their
  // own author list from `fleetPrAuthors` — can see one key without the
  // other.
  const fleetPrAuthors = resolveEffectiveFleetPrAuthors(
    configuredFleetPrAuthors,
    serviceAccounts,
  );

  // Label configuration — all from LABEL_DEFAULTS. Issue #1834 hardwires
  // workOnLabel and lowPriorityLabel; the remaining labels still load
  // from .config.json so admins can rename workflow labels (failed,
  // needs-clarification, etc.) when integrating with existing repos.
  const workOnLabel = LABEL_DEFAULTS.workOnLabel;
  const failedOnceLabel = file.failed_once_label ??
    LABEL_DEFAULTS.failedOnceLabel;
  const failedLabel = file.failed_label ?? LABEL_DEFAULTS.failedLabel;
  const refineIssueLabel = file.refine_issue_label ??
    LABEL_DEFAULTS.refineIssueLabel;
  const planningLabel = file.planning_label ?? LABEL_DEFAULTS.planningLabel;
  const questionLabel = file.question_label ?? LABEL_DEFAULTS.questionLabel;
  const needsRevisionLabel = file.needs_revision_label ??
    LABEL_DEFAULTS.needsRevisionLabel;
  const needsHumanLabel = file.needs_human_label ??
    LABEL_DEFAULTS.needsHumanLabel;
  const grillMeLabel = file.grill_me_label ?? LABEL_DEFAULTS.grillMeLabel;
  const quorumLabel = file.quorum_label ?? LABEL_DEFAULTS.quorumLabel;
  // Issue #1834: lowPriorityLabel is hardwired — `.config.json` may not override.
  const lowPriorityLabel = LABEL_DEFAULTS.lowPriorityLabel;

  const home = env("HOME") ?? "/tmp";
  const workDir = `${home}/auto-issue-work`;

  // Where this host runs the worker (Issue #4146). Container by default;
  // `native` is an explicit opt-in, and an unrecognised value fails loudly
  // here rather than quietly launching in the mode nobody asked for.
  // `env` goes through: `VIBE_RUN_MODE` beats the file, and a loader given an
  // explicit lookup must not have that override answered by the process
  // instead (Issue #969 — the seam #956 added stopped one call short here).
  const runMode = resolveRunMode({ configured: file.run_mode, env });

  // How this host tracks releases (Issue #622, part of #583). Absent means
  // `dynamic`, so a host with no update-mode keys behaves exactly as before.
  // The pins are carried through in either mode — nothing acts on them under
  // `dynamic`, but keeping them lets a host flip back without re-editing.
  const updateMode = file.update_mode ?? DEFAULT_UPDATE_MODE;
  const pinnedRef = file.pinned_ref;
  const pinnedToolVersions = file.pinned_tool_versions;

  // Coding-agent provider selection (Issue #4067). Resolved here so an
  // unsupported id fails loudly at startup, naming the supported providers,
  // rather than surfacing as a missing binary mid-run. Outside automatic
  // routing the selection is also recorded on the seam, because the low-level
  // modules that spawn the agent hold no configuration handle. While routing
  // is active, the router owns that seam between its refreshes (Issue #4024).
  // The resolver consults the per-run provider override (Issue #2062)
  // before the file's value: the health gate's fallback switch therefore
  // survives every in-process config reload, which would otherwise reset
  // the choice to the file's preferred id (Issue #2065).
  // `env` goes through for the same reason it does below (Issue #2086): the
  // `VIBE_AGENT_PROVIDER` fallback and the running image's installed-provider
  // stamp decide this id, so a loader given an explicit lookup must not have
  // them answered by the process environment instead — the seam #956 added
  // stopped one call short here, exactly as it did at `resolveRunMode`
  // (Issue #969).
  const agentProvider = resolveAgentProviderId({
    configured: file.agent_provider,
    env,
  });
  // (Issue #4024) Automatic routing owns the active provider between its
  // refreshes: a best-effort config reload — the allowlist and
  // trusted-author readers call this full loader for one small field — must
  // not reset the seam to the file's preferred id, or every maintenance
  // phase after the reload runs the provider the router just deselected
  // (GRQ-23: PR feedback ran Codex while the router had switched to Claude).
  // The run override is already immune (Issue #2062), so only the
  // auto-router's selection needs this guard; a pinned-mode host — routing
  // inactive — keeps the historical reload behaviour.
  if (!isAutomaticProviderRoutingActive()) {
    setConfiguredAgentProviderId(agentProvider);
  }

  // The providers enabled for this run (Issue #4108). Each one is provisioned,
  // preflighted and mounted separately; a provider outside the set has no
  // credential mount at all. Resolved here so an unusable set — an unknown id,
  // a duplicate, or one that excludes the active provider — fails loudly at
  // startup, and recorded on the seam for the modules that hold no
  // configuration handle.
  // Cleared first so a selection recorded by an earlier load cannot leak into
  // this one: the file in hand decides the set on its own.
  setConfiguredEnabledAgentProviderIds(undefined);
  const enabledAgentProviderIds = resolveEnabledAgentProviderIds({
    // The same lookup the rest of the load reads through (Issue #962): the
    // VIBE_AGENT_PROVIDER(S) fallbacks and the running image's stamp decide
    // which agent this run dispatches to when the file states none, so they
    // must not come from a different environment to everything else here.
    env,
    configured: file.agent_provider,
    configuredProviders: file.agent_providers,
  });
  setConfiguredEnabledAgentProviderIds(enabledAgentProviderIds);

  // Egress allowlist (Issue #4045): invalid hosts fail the load. The launch
  // plan (Issue #4047) resolves the same list and hands it to the proxy.
  try {
    resolveEgressAllowlist({
      enabledProviderIds: enabledAgentProviderIds,
      imgbbConfigured: (file.imgbb_api_key ?? "").trim() !== "" ||
        readImgbbApiKeyFromEnv(env) !== "",
      anthropicBaseUrl: env("ANTHROPIC_BASE_URL"),
      extraHosts: file.egress_allow_hosts,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Config file ${configPath} is invalid: ${message}`);
  }

  // Opt-in ordered fallback (Issue #1700). Validated here so an unconfigured
  // alternative fails at startup, not mid-run. The empty default is pinned.
  // Recorded on the seam for the agent runner, which moves a phase whose
  // model the provider refused onto these alternatives (Issue #4034).
  const providerFallbackPolicy = resolveProviderFallbackPolicy({
    preferred: agentProvider,
    enabled: enabledAgentProviderIds,
    fallback: file.agent_provider_fallback,
    // Issue #5079: subscriptions before the pay-per-call alternatives.
    subscriptions: enabledAgentProviderIds.filter(isSubscriptionCapable),
  });
  setConfiguredProviderFallbackPolicy(providerFallbackPolicy);
  const agentProviderFallback = providerFallbackPolicy.alternatives;

  // Claude model selection (Issue #260). Empty when the host sets no
  // `claude_model`: call sites pass `config.claudeModel || undefined` as an
  // explicit `--model`, which beats phase routing, so defaulting it to Opus
  // put every issue manager on Opus instead of the Sonnet `issue` default
  // (Issue #4117).
  const claudeModel = file.claude_model ?? "";

  // Configured best planning model for degraded-model detection (Issue #2654).
  // Empty default → expected model derived from the planning routing chain.
  const bestPlanningModel = file.best_planning_model ??
    DEFAULT_BEST_PLANNING_MODEL;

  // Operational settings — all from .config.json with defaults (Issue #277)
  const claudeMaxTurns = validateClaudeMaxTurns(
    file.claude_max_turns ?? DEFAULT_CLAUDE_MAX_TURNS,
  );
  const claudeTimeout = file.claude_timeout ??
    OPERATIONAL_DEFAULTS.claudeTimeout;
  // Claim-runway floor (Issue #289). Config first, then the legacy
  // environment variables, then the default. The env vars are never
  // forwarded into the worker container (`container_launch.ts` passes only
  // the five it sets itself), so on a containerised host the config key is
  // the only interface that works — hence the key, and hence config winning.
  const minClaimRunwaySeconds = file.min_claim_runway_seconds ??
    readNonNegativeNumberEnv("MIN_CLAIM_RUNWAY_SECONDS", env) ??
    OPERATIONAL_DEFAULTS.minClaimRunwaySeconds;
  // Run finish deadline (Issue #4242): seconds from run start. Validated
  // here and published by the run timeline. Agent sessions, extension
  // grants, the claim floor and the drain read it (Issues #4244, #4245,
  // #4246). A finish at or before the one-hour run target leaves no time
  // to finish, so it is refused loudly rather than logged as a live deadline.
  const runFinishSeconds = file.run_finish_seconds ??
    OPERATIONAL_DEFAULTS.runFinishSeconds;
  if (!Number.isFinite(runFinishSeconds)) {
    throw new Error(
      `run_finish_seconds must be a finite number, got ` +
        `${String(runFinishSeconds)}.`,
    );
  }
  if (runFinishSeconds <= DEFAULT_RUN_TARGET_SECONDS) {
    throw new Error(
      `run_finish_seconds must be greater than the run duration target ` +
        `(${DEFAULT_RUN_TARGET_SECONDS}), got ${runFinishSeconds}. The finish ` +
        `deadline is measured from run start, so a value at or below the ` +
        `target leaves the run no time to finish after it.`,
    );
  }
  // Adaptive claim floor (Issue #245): labels that mark an issue as a long
  // job, alongside the preserved-WIP and prior-execute-timeout evidence.
  const claimLongJobLabels = file.claim_long_job_labels ??
    [...DEFAULT_LONG_JOB_LABELS];
  // Re-armable issue-work deadline (Issue #4296, part of #4290). Off by
  // default; only issue work consults it. Non-positive tunables are rejected
  // loudly rather than silently disabling or extending forever (#3234).
  const progressExtensionEnabled = file.progress_extension_enabled ??
    OPERATIONAL_DEFAULTS.progressExtensionEnabled;
  // Agent transcript tee (Issue #1141). `.config.json` is the only operator
  // switch: every one of the twenty fleet run records archived on 2026-09-05
  // carried "agent transcript tee not enabled for this run" because nothing
  // set the environment variable and there was no key that could. Off by
  // default — the transcript is the raw agent stream, so a deployment opts in.
  const agentTranscriptEnabled = file.agent_transcript_enabled ??
    OPERATIONAL_DEFAULTS.agentTranscriptEnabled;
  const progressExtensionGrantSeconds = file.progress_extension_grant_seconds ??
    OPERATIONAL_DEFAULTS.progressExtensionGrantSeconds;
  const progressExtensionStallSeconds = file.progress_extension_stall_seconds ??
    OPERATIONAL_DEFAULTS.progressExtensionStallSeconds;
  if (progressExtensionGrantSeconds <= 0) {
    throw new Error(
      `progress_extension_grant_seconds must be positive, got ` +
        `${progressExtensionGrantSeconds}. A non-positive grant would re-arm ` +
        `the deadline in the past and spin the watchdog.`,
    );
  }
  if (progressExtensionStallSeconds <= 0) {
    throw new Error(
      `progress_extension_stall_seconds must be positive, got ` +
        `${progressExtensionStallSeconds}. A non-positive stall window would ` +
        `treat every run as inactive and kill it on schedule.`,
    );
  }
  const progressExtensionCheckSeconds = file.progress_extension_check_seconds ??
    OPERATIONAL_DEFAULTS.progressExtensionCheckSeconds;
  if (progressExtensionCheckSeconds <= 0) {
    throw new Error(
      `progress_extension_check_seconds must be positive, got ` +
        `${progressExtensionCheckSeconds}. A non-positive interval would ` +
        `spin the watchdog instead of sampling the working tree.`,
    );
  }
  // Issue #2960: timeout for the screenshot gate's one extra in-run agent
  // turn. Rejected loudly rather than silently hanging or firing instantly.
  const screenshotRetryTimeoutSeconds = file.screenshot_retry_timeout_seconds ??
    OPERATIONAL_DEFAULTS.screenshotRetryTimeoutSeconds;
  if (
    typeof screenshotRetryTimeoutSeconds !== "number" ||
    !Number.isFinite(screenshotRetryTimeoutSeconds) ||
    screenshotRetryTimeoutSeconds <= 0
  ) {
    throw new Error(
      `screenshot_retry_timeout_seconds must be a positive finite number, ` +
        `got ${JSON.stringify(file.screenshot_retry_timeout_seconds)}`,
    );
  }
  // Issue #4128: timeout for the pre-push gate's one extra in-run agent turn.
  // Rejected loudly rather than silently hanging or firing instantly.
  const prePushRetryTimeoutSeconds = file.pre_push_retry_timeout_seconds ??
    OPERATIONAL_DEFAULTS.prePushRetryTimeoutSeconds;
  if (
    typeof prePushRetryTimeoutSeconds !== "number" ||
    !Number.isFinite(prePushRetryTimeoutSeconds) ||
    prePushRetryTimeoutSeconds <= 0
  ) {
    throw new Error(
      `pre_push_retry_timeout_seconds must be a positive finite number, ` +
        `got ${JSON.stringify(file.pre_push_retry_timeout_seconds)}`,
    );
  }
  if (progressExtensionStallSeconds < progressExtensionCheckSeconds) {
    // The deadline decision reads tree evidence up to one check interval old,
    // so a shorter activity window kills runs that demonstrably progressed
    // inside that same window (Issue #4295).
    throw new Error(
      `progress_extension_stall_seconds must be at least ` +
        `progress_extension_check_seconds, got ` +
        `${progressExtensionStallSeconds} < ${progressExtensionCheckSeconds}. ` +
        `A stall window shorter than the check interval would kill a healthy ` +
        `run whose tool activity landed between checks.`,
    );
  }
  // Call-storm stall guard (Issue #2230). On by default; the tunables are
  // refused loudly rather than silently disabling the guard or stopping every
  // run, exactly as the progress-extension tunables above are.
  const callStormEnabled = file.call_storm_enabled ??
    OPERATIONAL_DEFAULTS.callStormEnabled;
  const callStormCalls = file.call_storm_calls ??
    OPERATIONAL_DEFAULTS.callStormCalls;
  const callStormWindowSeconds = file.call_storm_window_seconds ??
    OPERATIONAL_DEFAULTS.callStormWindowSeconds;
  const callStormNovelShare = file.call_storm_novel_share ??
    OPERATIONAL_DEFAULTS.callStormNovelShare;
  // A share of 0 or less can never be undercut, so the guard would never
  // fire; above 1 is not a share at all (Issue #2773).
  if (
    !Number.isFinite(callStormNovelShare) || callStormNovelShare <= 0 ||
    callStormNovelShare > 1
  ) {
    throw new Error(
      `call_storm_novel_share must be above 0 and at most 1, got ` +
        `${callStormNovelShare}. A share of 0 or less would never stop a ` +
        `run. Set call_storm_enabled: false to turn the guard off instead.`,
    );
  }
  if (callStormCalls <= 0) {
    throw new Error(
      `call_storm_calls must be positive, got ${callStormCalls}. A ` +
        `non-positive threshold would stop every run that reached a check. ` +
        `Set call_storm_enabled: false to turn the guard off instead.`,
    );
  }
  if (callStormWindowSeconds <= 0) {
    throw new Error(
      `call_storm_window_seconds must be positive, got ` +
        `${callStormWindowSeconds}. A non-positive window has no rate to ` +
        `measure. Set call_storm_enabled: false to turn the guard off instead.`,
    );
  }
  // The tracker's history is what the guard can see (Issue #2230). A window
  // or a threshold beyond it would be accepted and then quietly under-count
  // or never fire, which is the silent failure this codebase refuses.
  const callStormHistorySeconds = TOOL_CALL_HISTORY_MS / 1000;
  if (callStormWindowSeconds > callStormHistorySeconds) {
    throw new Error(
      `call_storm_window_seconds must not exceed the ` +
        `${callStormHistorySeconds}s of tool-call history the progress ` +
        `tracker retains, got ${callStormWindowSeconds}. A wider window ` +
        `would count only the part of itself the tracker still remembers.`,
    );
  }
  if (callStormCalls > TOOL_CALL_HISTORY_MAX) {
    throw new Error(
      `call_storm_calls must not exceed the ${TOOL_CALL_HISTORY_MAX} tool ` +
        `calls the progress tracker retains, got ${callStormCalls}. A higher ` +
        `threshold could never be reached, so the guard would never fire.`,
    );
  }
  // Quota-aware polling gate (Issue #3628). On by default; the floors are
  // refused loudly rather than silently disabling a tier — a non-integer or
  // negative floor is not a number of points, and an idle floor above the
  // park floor would never be reached so the idle tier could never defer.
  const quotaPollParkFloor = file.quota_poll_park_floor ??
    OPERATIONAL_DEFAULTS.quotaPollParkFloor;
  const quotaPollParkNice = file.quota_poll_park_nice ??
    OPERATIONAL_DEFAULTS.quotaPollParkNice;
  const quotaPollIdleFloor = file.quota_poll_idle_floor ??
    OPERATIONAL_DEFAULTS.quotaPollIdleFloor;
  if (!Number.isInteger(quotaPollParkFloor) || quotaPollParkFloor < 0) {
    throw new Error(
      `quota_poll_park_floor must be a whole number of points at or above ` +
        `0, got ${quotaPollParkFloor}. Set it to 0 to turn the park tier off.`,
    );
  }
  if (!Number.isInteger(quotaPollParkNice)) {
    throw new Error(
      `quota_poll_park_nice must be a whole number (it is a nice ` +
        `comparison), got ${quotaPollParkNice}.`,
    );
  }
  if (!Number.isInteger(quotaPollIdleFloor) || quotaPollIdleFloor < 0) {
    throw new Error(
      `quota_poll_idle_floor must be a whole number of points at or above ` +
        `0, got ${quotaPollIdleFloor}. Set it to 0 to turn the idle tier off.`,
    );
  }
  if (quotaPollIdleFloor > quotaPollParkFloor) {
    throw new Error(
      `quota_poll_idle_floor must not exceed quota_poll_park_floor, got ` +
        `${quotaPollIdleFloor} above ${quotaPollParkFloor}. The idle tier ` +
        `could then never defer, because the park floor is crossed first. ` +
        `Set both floors to 0 to turn the polling gate off.`,
    );
  }
  // Nice-derived poll cadence (Issue #3667). On by default; a cadence that
  // is not a whole number of cycles of at least 1 is refused loudly — 1 is
  // "every cycle", the way to turn a tier's cadence off.
  const pollCadenceLowCycles = file.poll_cadence_low_cycles ??
    OPERATIONAL_DEFAULTS.pollCadenceLowCycles;
  const pollCadenceParkCycles = file.poll_cadence_park_cycles ??
    OPERATIONAL_DEFAULTS.pollCadenceParkCycles;
  for (
    const [key, value] of [
      ["poll_cadence_low_cycles", pollCadenceLowCycles],
      ["poll_cadence_park_cycles", pollCadenceParkCycles],
    ] as const
  ) {
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(
        `${key} must be a whole number of cycles at or above 1, got ` +
          `${value}. Set it to 1 to poll that tier every cycle.`,
      );
    }
  }
  // Self-scheduling for auto-filed worker diagnostics (Issue #505). On by
  // default; `false` restores the wait-for-a-human behaviour exactly. The
  // in-flight cap is refused loudly when it is not a whole number — a
  // fractional or negative cap would silently disable a feature the operator
  // believes is on.
  const selfScheduleDiagnosticsEnabled =
    file.self_schedule_diagnostics_enabled ??
      OPERATIONAL_DEFAULTS.selfScheduleDiagnosticsEnabled;
  const selfScheduleVerificationsEnabled =
    file.self_schedule_verifications_enabled ??
      OPERATIONAL_DEFAULTS.selfScheduleVerificationsEnabled;
  const selfScheduleDiagnosticsMaxInFlight =
    file.self_schedule_diagnostics_max_in_flight ??
      OPERATIONAL_DEFAULTS.selfScheduleDiagnosticsMaxInFlight;
  if (
    !Number.isInteger(selfScheduleDiagnosticsMaxInFlight) ||
    selfScheduleDiagnosticsMaxInFlight < 0
  ) {
    throw new Error(
      `self_schedule_diagnostics_max_in_flight must be a non-negative ` +
        `integer, got ${selfScheduleDiagnosticsMaxInFlight}. Use 0 to refuse ` +
        `every self-scheduled diagnostic, or ` +
        `self_schedule_diagnostics_enabled: false to turn the path off.`,
    );
  }

  // Issue #1824: distinct hard timeouts for reactive phases — PR feedback
  // and CI fix should not inherit the larger issue-work budget. Falls back
  // to claude_timeout if explicitly set in config (back-compat), then to
  // the phase-specific operational default.
  const prFeedbackTimeout = file.pr_feedback_timeout ??
    file.claude_timeout ??
    OPERATIONAL_DEFAULTS.prFeedbackTimeout;
  const ciFixTimeout = file.ci_fix_timeout ??
    file.claude_timeout ??
    OPERATIONAL_DEFAULTS.ciFixTimeout;
  const claudeKillAfter = file.claude_kill_after ??
    OPERATIONAL_DEFAULTS.claudeKillAfter;
  const maxClarificationRounds = file.max_clarification_rounds ??
    OPERATIONAL_DEFAULTS.maxClarificationRounds;
  const sleepInterval = file.sleep_interval ??
    OPERATIONAL_DEFAULTS.sleepInterval;
  if (
    file.pr_scanning_enabled !== undefined &&
    typeof file.pr_scanning_enabled !== "boolean"
  ) {
    throw new Error("pr_scanning_enabled must be a boolean");
  }
  const prScanningEnabled = file.pr_scanning_enabled ?? true;
  const maxConcurrentIssues = file.max_concurrent_issues ??
    OPERATIONAL_DEFAULTS.maxConcurrentIssues;
  const creditWaitInterval = file.credit_wait_interval ??
    OPERATIONAL_DEFAULTS.creditWaitInterval;
  const refinementTimeout = file.refinement_timeout ??
    OPERATIONAL_DEFAULTS.refinementTimeout;
  const refinementKillAfter = file.refinement_kill_after ??
    OPERATIONAL_DEFAULTS.refinementKillAfter;
  const planningTimeout = file.planning_timeout ??
    OPERATIONAL_DEFAULTS.planningTimeout;
  const planningKillAfter = file.planning_kill_after ??
    OPERATIONAL_DEFAULTS.planningKillAfter;
  const questionTimeout = file.question_timeout ??
    OPERATIONAL_DEFAULTS.questionTimeout;
  const questionKillAfter = file.question_kill_after ??
    OPERATIONAL_DEFAULTS.questionKillAfter;
  const clarificationTimeout = file.clarification_timeout ??
    OPERATIONAL_DEFAULTS.clarificationTimeout;
  const clarificationKillAfter = file.clarification_kill_after ??
    OPERATIONAL_DEFAULTS.clarificationKillAfter;
  const maxGrillMeRounds = file.max_grill_me_rounds ??
    OPERATIONAL_DEFAULTS.maxGrillMeRounds;
  const grillMeTimeout = file.grill_me_timeout ??
    OPERATIONAL_DEFAULTS.grillMeTimeout;
  const grillMeKillAfter = file.grill_me_kill_after ??
    OPERATIONAL_DEFAULTS.grillMeKillAfter;
  // Quorum bounds and provider trio (Issue #4112). A configured planner list
  // that is not exactly two ids is rejected loudly rather than padded or
  // truncated — a one-sided "quorum" would have nothing to judge (#3234).
  const quorumTimeout = file.quorum_timeout ??
    OPERATIONAL_DEFAULTS.quorumTimeout;
  const quorumKillAfter = file.quorum_kill_after ??
    OPERATIONAL_DEFAULTS.quorumKillAfter;
  const quorumPlanners = file.quorum_planners ?? defaultQuorumPlanners();
  if (quorumPlanners.length !== 2) {
    throw new Error(
      `quorum_planners must name exactly two drafting providers, got ` +
        `${quorumPlanners.length}. Quorum judges two plans against each other.`,
    );
  }
  const quorumJudge = file.quorum_judge ?? defaultQuorumJudge();
  const maxRateLimitRetries = file.max_rate_limit_retries ??
    OPERATIONAL_DEFAULTS.maxRateLimitRetries;
  const maxRateLimitWait = file.max_rate_limit_wait ??
    OPERATIONAL_DEFAULTS.maxRateLimitWait;
  // Issue #1453: how long the trusted-author snapshot is reused. Bounded at a
  // day — a revoked collaborator must not stay trusted longer than that — and
  // `0` keeps the per-cycle refresh for a deployment that wants it.
  const trustedAuthorsCacheHours = file.trusted_authors_cache_hours ??
    OPERATIONAL_DEFAULTS.trustedAuthorsCacheHours;
  if (
    typeof trustedAuthorsCacheHours !== "number" ||
    !Number.isFinite(trustedAuthorsCacheHours) ||
    trustedAuthorsCacheHours < 0 || trustedAuthorsCacheHours > 24
  ) {
    throw new Error(
      `trusted_authors_cache_hours must be a number between 0 and 24, got ` +
        `${JSON.stringify(file.trusted_authors_cache_hours)}`,
    );
  }
  const retryMaxDelay = file.retry_max_delay ??
    OPERATIONAL_DEFAULTS.retryMaxDelay;
  const maxIssueBodyTokens = file.max_issue_body_tokens ??
    OPERATIONAL_DEFAULTS.maxIssueBodyTokens;
  const summariseTimeout = file.summarise_timeout ??
    OPERATIONAL_DEFAULTS.summariseTimeout;
  const summariseKillAfter = file.summarise_kill_after ??
    OPERATIONAL_DEFAULTS.summariseKillAfter;
  const featureCheckTimeout = file.feature_check_timeout ??
    OPERATIONAL_DEFAULTS.featureCheckTimeout;
  const claudeNoOutputTimeout = file.claude_no_output_timeout ??
    OPERATIONAL_DEFAULTS.claudeNoOutputTimeout;
  const qualityCheckTimeout = file.quality_check_timeout ??
    OPERATIONAL_DEFAULTS.qualityCheckTimeout;

  // Health check cache TTL (Issue #1070)
  const healthCacheTtl = file.health_cache_ttl ??
    OPERATIONAL_DEFAULTS.healthCacheTtl;

  // Repository scanning order (Issue #435)
  const shuffleRepos = file.shuffle_repos ?? DEFAULT_SHUFFLE_REPOS;

  // Worker name for multi-worker visibility (Issue #436)
  const workerName = file.worker_name ?? DEFAULT_WORKER_NAME;

  // Model fallback on rate limit (Issue #1113)
  const enableModelFallback = file.enable_model_fallback ??
    OPERATIONAL_DEFAULTS.enableModelFallback;

  // Minimum free disk space before large git operations (Issue #1174)
  const minDiskSpaceMb = file.min_disk_space_mb ??
    OPERATIONAL_DEFAULTS.minDiskSpaceMb;

  // The claiming floor's two terms (Issue #732). Deliberately *not* defaulted
  // here: `resolveDiskFloors` applies the defaults, so an unset key falls
  // through to the environment override and then to DEFAULT_LOW_FLOOR_*,
  // rather than this file restating a number that would then drift.
  const hostDiskLowFloorGb = file.host_disk_low_floor_gb;
  const hostDiskLowFloorPercent = file.host_disk_low_floor_percent;

  // Periodic milestone branch sync (Issue #1238)
  const syncMilestoneBranches = file.sync_milestone_branches ??
    OPERATIONAL_DEFAULTS.syncMilestoneBranches;

  // Stale workflow thresholds (Issue #1240, #2031 — needs-clarification retired)
  const staleFailedDiagnosticDays = file.stale_failed_diagnostic_days ??
    OPERATIONAL_DEFAULTS.staleFailedDiagnosticDays;
  const stalePlanningWarningDays = file.stale_planning_warning_days ??
    OPERATIONAL_DEFAULTS.stalePlanningWarningDays;

  // Per-repository fast-failure back-off (Issue #1950)
  const fastFailureSeconds = file.fast_failure_seconds ??
    OPERATIONAL_DEFAULTS.fastFailureSeconds;
  const repoFastFailureThreshold = file.repo_fast_failure_threshold ??
    OPERATIONAL_DEFAULTS.repoFastFailureThreshold;
  const repoFastFailureWindowHours = file.repo_fast_failure_window_hours ??
    OPERATIONAL_DEFAULTS.repoFastFailureWindowHours;

  const tierModels = modelTierOverrides(
    file.phase_model_tiers,
    file.provider_model_tiers,
    PROVIDER_MODEL_TIERS,
  );

  // Issue #5081: Claude's `issue` manager (Opus) sits above its `standard`
  // tier (Sonnet), so a regenerated tier map keeps that pin unless the
  // operator places `issue` on a tier themselves.
  const claudeTiered = tierModels.claude ?? {};
  const claudeTierModels: Record<string, string> =
    Object.keys(claudeTiered).length > 0 &&
      !Object.hasOwn(file.phase_model_tiers ?? {}, "issue")
      ? { ...claudeTiered, issue: PHASE_MODEL_DEFAULTS.issue! }
      : claudeTiered;

  // Phase-specific model overrides (Issue #1265)
  const phaseModelOverrides: Record<string, string> = {
    ...claudeTierModels,
    ...(file.phase_model_overrides ?? {}),
  };

  // Phase-specific effort overrides (Issue #1403)
  const phaseEffortOverrides: Record<string, string> =
    file.phase_effort_overrides ?? {};

  // Phase-specific Codex model/effort overrides (Issue #363)
  const codexPhaseModelOverrides: Record<string, string> = {
    ...tierModels.codex,
    ...(file.codex_phase_model_overrides ?? {}),
  };
  const codexPhaseEffortOverrides: Record<string, string> =
    file.codex_phase_effort_overrides ?? {};

  // Phase-specific Gemini model overrides (Issue #364)
  const geminiPhaseModelOverrides: Record<string, string> = {
    ...tierModels.gemini,
    ...(file.gemini_phase_model_overrides ?? {}),
  };

  // Phase-specific DeepSeek model overrides (Issue #413)
  const deepseekPhaseModelOverrides: Record<string, string> = {
    ...tierModels.deepseek,
    ...(file.deepseek_phase_model_overrides ?? {}),
  };

  // Issue-executor split, host-wide (Issue #2341). A `repo_config` entry of
  // the same name overrides it per repository.
  const issueExecutorSplit = file.issue_executor_split ??
    OPERATIONAL_DEFAULTS.issueExecutorSplit;

  // Issue sub-agent tier, host-wide (Issue #3401). A `repo_config` entry of
  // the same name overrides it per repository.
  const issueSubAgentTier = resolveHostIssueSubAgentTier(
    file.issue_sub_agent_tier,
  );

  // Reviewer sub-agents, host-wide only (Issue #2575).
  const issueReviewerAgents = file.issue_reviewer_agents ??
    OPERATIONAL_DEFAULTS.issueReviewerAgents;

  // External orchestrator, host-wide only (Issue #3642). Off by default, so
  // an unconfigured host keeps the Claude-native `--agents` path.
  const externalOrchestration = file.external_orchestration ??
    OPERATIONAL_DEFAULTS.externalOrchestration;
  if (typeof externalOrchestration !== "boolean") {
    throw new Error(
      `external_orchestration must be true or false, got ` +
        `${JSON.stringify(file.external_orchestration)}`,
    );
  }
  const externalOrchestrationSettings = parseOrchestrationSettings(
    file.external_orchestration_settings,
  );

  // Fleet-wide run archive repo slug for measurement issues (Issue #2930).
  // Unset (or blank) leaves the feature off.
  const fleetRunArchiveTrimmed = file.fleet_run_archive?.trim();
  const fleetRunArchive = fleetRunArchiveTrimmed === "" ||
      fleetRunArchiveTrimmed === undefined
    ? undefined
    : fleetRunArchiveTrimmed;

  // Validated verbatim; whitespace is refused (Issue #3752).
  const subscriptionAllocationLabel = file.subscription_allocation_label;

  // Session resume for multi-phase issue processing (Issue #1324)
  const enableSessionResume = file.enable_session_resume ??
    OPERATIONAL_DEFAULTS.enableSessionResume;

  // Verbosity level (Issue #1330)
  const verbosity: VerbosityLevel =
    (file.verbosity as VerbosityLevel | undefined) ?? DEFAULT_VERBOSITY;

  // Context budget monitoring thresholds (Issue #1327)
  const contextBudgetWarningPercent = file.context_budget_warning_percent ??
    OPERATIONAL_DEFAULTS.contextBudgetWarningPercent;
  const contextBudgetErrorPercent = file.context_budget_error_percent ??
    OPERATIONAL_DEFAULTS.contextBudgetErrorPercent;
  // Hard context-budget ceiling (Issue #3713)
  const contextBudgetBlockPercent = file.context_budget_block_percent ??
    OPERATIONAL_DEFAULTS.contextBudgetBlockPercent;

  // Untrusted comment inclusion (Issue #1340)
  const includeUntrustedComments = file.include_untrusted_comments ??
    OPERATIONAL_DEFAULTS.includeUntrustedComments;

  // Closed PR cooldown (Issue #1427)
  const closedPrCooldownSeconds = file.closed_pr_cooldown_seconds ??
    OPERATIONAL_DEFAULTS.closedPrCooldownSeconds;

  // Unassign worker after successful PR creation (Issue #1453)
  const unassignOnPrCreated = file.unassign_on_pr_created ??
    OPERATIONAL_DEFAULTS.unassignOnPrCreated;

  // Stale work directory age threshold (Issue #1493)
  const staleWorkDirDays = file.stale_work_dir_days ??
    OPERATIONAL_DEFAULTS.staleWorkDirDays;

  // Software update retry settings (Issue #1496)
  const updateRetryMaxAttempts = file.update_retry_max_attempts ??
    OPERATIONAL_DEFAULTS.updateRetryMaxAttempts;
  const updateRetryBackoffSeconds = file.update_retry_backoff_seconds ??
    [...OPERATIONAL_DEFAULTS.updateRetryBackoffSeconds];

  // Treat post-Claude quality failures as passed when no new findings vs baseline (Issue #1549)
  const baselineAwareQualityGate = file.baseline_aware_quality_gate ??
    OPERATIONAL_DEFAULTS.baselineAwareQualityGate;

  // In-process retry backoff for infrastructure-category phase failures (Issue #1550)
  const infraRetryBackoffMs = file.infra_retry_backoff_ms ??
    OPERATIONAL_DEFAULTS.infraRetryBackoffMs;

  // Auto-fix attempt cap per failure signature (Issue #3582)
  const maxAutoFixAttempts = file.max_auto_fix_attempts ??
    OPERATIONAL_DEFAULTS.maxAutoFixAttempts;

  // Blocking-PR stall watchdog threshold (Issue #4025). Left undefined when
  // unset so `resolveBlockingPrStallThresholdSeconds` applies its default.
  const blockingPrStallThresholdSeconds =
    file.blocking_pr_stall_threshold_seconds;

  // Fleet PR cap on the default-branch stream (Issue #2663). Left undefined
  // when unset so `resolveFleetPrSlots` applies its documented default.
  const fleetPrSlots = file.fleet_pr_slots;

  // Per-template weights for the idle-task draw (Issue #2401)
  const idleTaskTemplateWeights: Record<string, number> =
    file.idle_task_template_weights ?? {};

  // Cadence floor for the important idle-task templates (Issues #4003, #4011).
  // Warn-and-fall-back: a malformed block never stops the worker.
  const idleTaskCadence = parseIdleTaskCadence(file.idle_task_cadence);

  // Per-tool minimum version floors for software auto-update (Issue #2622)
  const softwareMinVersions: Record<string, string> =
    file.software_min_versions ??
      { ...OPERATIONAL_DEFAULTS.softwareMinVersions };

  // Custom label → non-public prompt file mappings (Issue #846, part of
  // #843). Fail loud: assertCustomLabelPrompts throws naming the offending
  // entry rather than silently dropping a mapping — a silently ignored
  // mapping is exactly the failure #843 rules out.
  //
  // Issue #849: the configured label names decide which entries are overrides
  // of a built-in phase, so they are passed in rather than assumed.
  //
  // In container mode the configured paths are *host* paths the container
  // cannot see, so the launcher hands over where it mounted each one
  // (Issue #850) and the mapping resolves onto that. A read outside the
  // container — the launcher's own, setup, a dev run — sets no variable and
  // uses the configured path unchanged, so one `.config.json` serves both.
  const customLabelPrompts = assertCustomLabelPrompts(
    file.custom_label_prompts,
    {
      workOnLabel,
      planningLabel,
      questionLabel,
      grillMeLabel,
      quorumLabel,
      refineIssueLabel,
      resolvePath: customPromptPathResolver(env(CUSTOM_PROMPT_PATH_MAP_ENV)),
    },
  );

  // Recent activity settings (Issue #1326)
  const includeRecentActivity = file.include_recent_activity ??
    OPERATIONAL_DEFAULTS.includeRecentActivity;
  const recentActivityMergedPrLimit = file.recent_activity_merged_pr_limit ??
    OPERATIONAL_DEFAULTS.recentActivityMergedPrLimit;
  const recentActivityCommitLimit = file.recent_activity_commit_limit ??
    OPERATIONAL_DEFAULTS.recentActivityCommitLimit;
  const recentActivityMaxTokens = file.recent_activity_max_tokens ??
    OPERATIONAL_DEFAULTS.recentActivityMaxTokens;
  const recentActivityCacheTtlSeconds =
    file.recent_activity_cache_ttl_seconds ??
      OPERATIONAL_DEFAULTS.recentActivityCacheTtlSeconds;
  const timelineCacheTtlSeconds = file.timeline_cache_ttl_seconds ??
    OPERATIONAL_DEFAULTS.timelineCacheTtlSeconds;

  // Codebase map injection (Issue #4281)
  const includeCodebaseMap = file.include_codebase_map ??
    OPERATIONAL_DEFAULTS.includeCodebaseMap;

  // CodeGraph repo context (Issue #2154, part of #2145). Off unless the host
  // asks for it; a malformed block fails the load loudly here rather than
  // reading as off and silently withholding the index the operator configured.
  const parsedCodegraphContext = parseCodegraphContext(file.codegraph_context);
  if (!parsedCodegraphContext.ok) {
    throw new Error(
      `Config file ${configPath} is invalid: ${parsedCodegraphContext.error}`,
    );
  }
  const codegraphContext = parsedCodegraphContext.value;

  // RTK output (Issue #2380, part of #2328). On unless the host opts out
  // (Issue #2432); a malformed block fails the load loudly here rather than
  // reading as the default and silently ignoring what the operator wrote.
  const parsedRtkOutput = parseRtkOutput(file.rtk_output);
  if (!parsedRtkOutput.ok) {
    throw new Error(
      `Config file ${configPath} is invalid: ${parsedRtkOutput.error}`,
    );
  }
  const rtkOutput = parsedRtkOutput.value;

  // TokenEconomizer (Issue #4955, part of #4953). Off unless the host sets
  // `enabled: true`. `enabled`, `microskills` and `loopguard` are read by the
  // run launch decision; `learnings_repo` is read by the learnings persistence in
  // `lib/token_economizer_learnings.ts` (pull at launch, push after each spawn).
  // A malformed block fails the load loudly here rather than reading as the
  // default.
  const parsedTokenEconomizer = parseTokenEconomizer(file.token_economizer);
  if (!parsedTokenEconomizer.ok) {
    throw new Error(
      `Config file ${configPath} is invalid: ${parsedTokenEconomizer.error}`,
    );
  }
  const tokenEconomizer = parsedTokenEconomizer.value;

  const config: WorkerConfig = {
    allowedAuthors,
    allowedAuthor,
    prReviewer,
    prReviewers,
    repos,
    issueLabels,
    authorisedCommenters,
    exclusionTeam,
    serviceAccounts,
    ghConfigDir,
    sshKeyPath,
    // Issue #5861: opt-in. Without it the App settings change nothing here.
    ...(file.github_app_required
      ? {
        requiredGithubApp: {
          appId: file.github_app_id ?? "",
          installationId: file.github_app_installation_id ?? "",
          privateKeyPath: file.github_app_private_key_path ?? "",
          claimAssignee: file.github_app_claim_assignee ?? "",
        },
      }
      : {}),
    trustedReviewBots,
    fleetPrAuthors,
    workOnLabel,
    failedOnceLabel,
    failedLabel,
    refineIssueLabel,
    planningLabel,
    questionLabel,
    needsRevisionLabel,
    needsHumanLabel,
    grillMeLabel,
    quorumLabel,
    lowPriorityLabel,
    workDir,
    runMode,
    updateMode,
    pinnedRef,
    pinnedToolVersions,
    agentProvider,
    enabledAgentProviders: enabledAgentProviderIds,
    agentProviderFallback: [...agentProviderFallback],
    claudeWeekPaceDrain: file.claude_week_pace_drain === true,
    claudeModel,
    bestPlanningModel,
    claudeTimeout,
    claudeMaxTurns,
    minClaimRunwaySeconds,
    runFinishSeconds,
    claimLongJobLabels,
    progressExtensionEnabled,
    agentTranscriptEnabled,
    progressExtensionGrantSeconds,
    progressExtensionStallSeconds,
    progressExtensionCheckSeconds,
    screenshotRetryTimeoutSeconds,
    prePushRetryTimeoutSeconds,
    callStormEnabled,
    callStormCalls,
    callStormWindowSeconds,
    callStormNovelShare,
    quotaPollParkFloor,
    quotaPollParkNice,
    quotaPollIdleFloor,
    pollCadenceLowCycles,
    pollCadenceParkCycles,
    selfScheduleDiagnosticsEnabled,
    selfScheduleVerificationsEnabled,
    selfScheduleDiagnosticsMaxInFlight,
    prFeedbackTimeout,
    ciFixTimeout,
    claudeKillAfter,
    maxClarificationRounds,
    sleepInterval,
    trustedAuthorsCacheHours,
    maxConcurrentIssues,
    prScanningEnabled,
    creditWaitInterval,
    refinementTimeout,
    refinementKillAfter,
    planningTimeout,
    planningKillAfter,
    questionTimeout,
    questionKillAfter,
    clarificationTimeout,
    clarificationKillAfter,
    maxGrillMeRounds,
    grillMeTimeout,
    grillMeKillAfter,
    quorumTimeout,
    quorumKillAfter,
    quorumPlanners,
    quorumJudge,
    maxRateLimitRetries,
    maxRateLimitWait,
    retryMaxDelay,
    maxIssueBodyTokens,
    summariseTimeout,
    summariseKillAfter,
    featureCheckTimeout,
    claudeNoOutputTimeout,
    qualityCheckTimeout,
    healthCacheTtl,
    shuffleRepos,
    workerName,
    enableModelFallback,
    minDiskSpaceMb,
    ...(hostDiskLowFloorGb === undefined ? {} : { hostDiskLowFloorGb }),
    ...(hostDiskLowFloorPercent === undefined
      ? {}
      : { hostDiskLowFloorPercent }),
    syncMilestoneBranches,
    staleFailedDiagnosticDays,
    stalePlanningWarningDays,
    fastFailureSeconds,
    repoFastFailureThreshold,
    repoFastFailureWindowHours,
    phaseModelOverrides,
    phaseEffortOverrides,
    codexPhaseModelOverrides,
    codexPhaseEffortOverrides,
    geminiPhaseModelOverrides,
    deepseekPhaseModelOverrides,
    issueExecutorSplit,
    issueSubAgentTier,
    issueReviewerAgents,
    externalOrchestration,
    externalOrchestrationSettings,
    fleetRunArchive,
    subscriptionAllocationLabel,
    includeRecentActivity,
    includeCodebaseMap,
    codegraphContext,
    rtkOutput,
    tokenEconomizer,
    recentActivityMergedPrLimit,
    recentActivityCommitLimit,
    recentActivityMaxTokens,
    recentActivityCacheTtlSeconds,
    timelineCacheTtlSeconds,
    enableSessionResume,
    verbosity,
    contextBudgetWarningPercent,
    contextBudgetErrorPercent,
    contextBudgetBlockPercent,
    includeUntrustedComments,
    closedPrCooldownSeconds,
    unassignOnPrCreated,
    staleWorkDirDays,
    updateRetryMaxAttempts,
    updateRetryBackoffSeconds,
    baselineAwareQualityGate,
    infraRetryBackoffMs,
    maxAutoFixAttempts,
    blockingPrStallThresholdSeconds,
    fleetPrSlots,
    idleTaskTemplateWeights,
    idleTaskCadence,
    softwareMinVersions,
    customLabelPrompts,
    // Issue #806 (parent #796): `assertCallbacksConfig` is the only trusted
    // producer of the typed block, and it throws on any fault — a hook the
    // operator believes is wired, but that silently never runs, is the exact
    // failure the contract exists to prevent.
    callbacks: assertCallbacksConfig(file.callbacks),
    // Issue #2098 (part of #2060): off unless this host opted in. A malformed
    // block stops the worker here rather than reading as off on a host whose
    // operator believes Graft is on.
    graftContext: assertGraftContextConfig(file.graft_context),
    repoConfig: normaliseRepoConfigs(file.repo_config),
    subscriptionAllocation: parseAllocationPolicy(file.subscription_allocation),
  };

  // Issue #3577: reject a malformed pre-flight gate loudly at config load,
  // rather than silently ignoring it and running the repo unguarded.
  validatePreFlightConfigs(config.repoConfig);
  validateRoleProviders(config);
  // Issue #3394: make the pre-flight commands available to agent spawns.
  registerAgentPreFlightConfigs(config.repoConfig);

  // Issue #630: Optionally validate required fields at load time
  if (options?.validate) {
    validateConfig(config);
  }

  return config;
}

/**
 * Validate every repo's `preFlight` gate configuration at load time
 * (Issue #3577).
 *
 * Throws with a clear per-repo message on the first malformed entry so a
 * typo in `.config.json` fails loudly instead of silently disabling the gate.
 */
function validatePreFlightConfigs(
  repoConfig: Record<string, RepoConfig> | undefined,
): void {
  if (!repoConfig) return;
  for (const [repo, cfg] of Object.entries(repoConfig)) {
    const raw = (cfg as { preFlight?: unknown }).preFlight;
    if (raw === undefined) continue;
    const result = parsePreFlightCommands(raw);
    if (!result.ok) {
      throw new Error(
        `Invalid pre-flight for ${repo}: ${result.error}`,
      );
    }
  }
}

/**
 * Validate that the configuration has all required fields.
 *
 * @param config - Configuration to validate
 * @throws Error if required fields are missing or invalid
 */
export function validateConfig(config: WorkerConfig): void {
  if (config.exclusionTeam !== undefined) {
    if (!EXCLUSION_TEAM_PATTERN.test(config.exclusionTeam)) {
      throw new Error(
        `Configuration error: Invalid exclusion_team "${config.exclusionTeam}". ` +
          "Expected org/slug (e.g. stSoftwareAU/vibe-workers).",
      );
    }
  }

  if (config.repos.length === 0) {
    throw new Error(
      "Configuration error: repos is required. " +
        "Set via .config.json (run setup.sh to configure).",
    );
  }

  // Issue #1834: issueLabels is hardwired in code, so an empty list here
  // signals an internal bug rather than user misconfiguration.
  if (config.issueLabels.length === 0) {
    throw new Error(
      "Configuration error: issueLabels is empty. The discovery label set " +
        "is hardwired in lib/config_defaults.ts; this indicates a build " +
        "bug rather than a configuration problem.",
    );
  }

  // Validate repo format (must be owner/repo)
  for (const repo of config.repos) {
    if (!REPO_SLUG_PATTERN.test(repo)) {
      throw new Error(
        `Configuration error: Invalid repository format "${repo}". ` +
          "Repositories must be in owner/repo format.",
      );
    }
  }

  // Validate username format for all allowed authors (Issue #137)
  const usernamePattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]*(\[bot\])?$/;
  for (const author of config.allowedAuthors) {
    if (!usernamePattern.test(author)) {
      throw new Error(
        `Configuration error: Invalid username format "${author}" in allowed_authors.`,
      );
    }
  }

  // Issue #1066: `allowed_authors` is no longer required, and no longer
  // grants anything — who may direct work is derived from repository
  // collaborators every cycle. What IS required is something to *subtract*:
  // the Vibe Coder accounts hold write access by necessity, so an empty
  // fleet login set would leave the workers trusted to raise and schedule
  // their own work. Fail loudly rather than run open. Checked last so a host
  // with several problems still hears about the shape errors first.
  if (
    resolveVibeCoderLogins({
      serviceAccounts: config.serviceAccounts ?? [],
      fleetPrAuthors: config.fleetPrAuthors ?? [],
    }).size === 0
  ) {
    throw new Error(
      "Configuration error: the fleet login set is empty, so the Vibe Coder " +
        "accounts — which hold repository write access in order to push " +
        "branches — would be trusted to raise and schedule their own work. " +
        `Set ${FLEET_LOGIN_CONFIG_KEYS.join(" and/or ")} in .config.json to ` +
        "the fleet's own GitHub logins (run setup.sh to configure).",
    );
  }
}

/** Guards {@link warnDuplicateRepos} to one notice per process. */
let warnedDuplicateRepos = false;

/** Re-arm the duplicate-repository notice. Test-only. */
export function _resetDuplicateRepoWarning(): void {
  warnedDuplicateRepos = false;
}

/**
 * Name every `repos` entry dropped as a case-variant (Issue #1546).
 *
 * A warning rather than a hard failure, so a host is not stood down over a
 * casing slip — but loud, because the operator's file has a defect worth
 * fixing: whatever is keyed by the configured spelling (watermarks, caches,
 * the write-repo allowlist) forks in two until it is.
 */
function warnDuplicateRepos(
  duplicates: readonly DuplicateRepoSlug[],
  repoConfigKeys: readonly string[],
): void {
  if (duplicates.length === 0) return;
  // Once per process: `loadConfig` is re-entered by sub-commands, and the
  // same defect repeated on every read is noise an operator scrolls past.
  if (warnedDuplicateRepos) return;
  warnedDuplicateRepos = true;

  for (const warning of duplicateRepoSlugWarnings(duplicates, repoConfigKeys)) {
    console.warn(`⚠️  ${warning}`);
  }
}

/** Guards {@link warnRemovedTrustKeys} to one notice per process. */
let warnedRemovedTrustKeys = false;

/** Re-arm the migration notice. Test-only. */
export function _resetRemovedTrustKeyWarning(): void {
  warnedRemovedTrustKeys = false;
}

/**
 * Name what a still-deployed `.config.json` carries that no longer does what
 * it used to (Issue #1066).
 *
 * `author_source` is *removed* and refused outright by `REMOVED_CONFIG_KEYS`,
 * the convention Issue #805 established: a setting that reads as live and
 * does nothing is the silent failure the config load exists to prevent, and
 * `./setup.sh` strips it automatically.
 *
 * `allowed_authors` is different — it survives with a narrower purpose, so
 * refusing it would strand every deployed host for no gain. It is warned
 * about instead, once per load, naming what it no longer does.
 */
function warnRemovedTrustKeys(file: ConfigFile): void {
  // Once per process: `loadConfig` is re-entered by sub-commands and by the
  // escape-hatch follow-up gate, and a migration notice repeated on every
  // read is noise an operator learns to scroll past.
  if (warnedRemovedTrustKeys) return;
  warnedRemovedTrustKeys = true;

  const configuredAuthors = file.allowed_authors ?? [];
  if (configuredAuthors.length > 0) {
    console.warn(
      "⚠️  CHANGED: `allowed_authors` no longer grants the right to raise, " +
        "label or schedule work (Issue #1066); who may direct the worker is " +
        `derived from repository collaborators. Ignored for trust: ${
          configuredAuthors.join(", ")
        }. The first entry is still used as the default PR reviewer when ` +
        "`pr_reviewers` is unset — set `pr_reviewers` and remove this key.",
    );
  }
}

/**
 * Check whether a username may direct work — axis 1 of the trust model.
 *
 * Case-insensitive, because GitHub logins are (Issue #1066): `allowedAuthors`
 * is the derived collaborator set, normalised to lower case, while a login
 * under test arrives in the account's own casing.
 *
 * @param config - Worker configuration
 * @param username - Username to check
 * @returns true if the username may raise, label and schedule work
 */
export function isAllowedAuthor(
  config: WorkerConfig,
  username: string,
): boolean {
  const key = username.trim().toLowerCase();
  if (!key) return false;
  return config.allowedAuthors.some((a) => a.trim().toLowerCase() === key);
}
