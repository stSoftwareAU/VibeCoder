/**
 * Runtime JSON schema validation for gh CLI responses and config files.
 *
 * Provides type guard functions that validate unknown JSON data at runtime,
 * returning typed results or explicit errors (Issue #214).
 */

import {
  isRunMode,
  REMOVED_RUN_MODES,
  RUN_MODE_CONFIG_KEY,
  RUN_MODES,
} from "./run_mode.ts";
import {
  APP_TOKEN_WORKFLOWS_KEY,
  parseAppTokenWorkflows,
} from "./app_token_workflows.ts";
import { isAbsolutePath, pathStyleFor } from "./host_path_style.ts";
import { LOG_DIR_CONFIG_KEY } from "./log_dir.ts";
import { isValidRepoSlug, renderInertRepoSlug } from "./repo_slug.ts";
import { isValidLifecycleLabel } from "./lifecycle_ledger.ts";

/**
 * GitHub org team slug in `org/slug` form (Issue #252).
 *
 * Each segment starts with an alphanumeric and may contain hyphens.
 * A bare slug, extra path segments, or whitespace is unparseable — a typo
 * that silently disabled team exclusion is the failure mode this rejects.
 */
export const EXCLUSION_TEAM_PATTERN =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\/[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/;

/**
 * Config keys this worker once honoured, mapped to the migration an operator
 * still carrying one has to make (Issue #805).
 *
 * A removed key is refused rather than ignored: a setting that reads as live
 * and does nothing is the silent failure the whole config load exists to
 * prevent. The message names the replacement so the fix is one edit, not an
 * investigation.
 */
export const REMOVED_CONFIG_KEYS: ReadonlyMap<string, string> = new Map([
  [
    "fleet_health_dir",
    "Built-in fleet health reporting was removed (Issue #805): report host " +
    "health from a `callbacks.success` (or `callbacks.always`) hook " +
    "instead — see docs/CONFIGURATION.md. Remove the key.",
  ],
  [
    "fleet_health_repo",
    "Built-in fleet health reporting was removed (Issue #805): report host " +
    "health from a `callbacks.success` (or `callbacks.always`) hook " +
    "instead — see docs/CONFIGURATION.md. Remove the key.",
  ],
  [
    "author_source",
    "The trust-source switch was removed (Issue #1066): there is now exactly " +
    "one source — the write/maintain/admin collaborators of each monitored " +
    "repo, minus the Vibe Coder logins and bots. Remove the key; nothing " +
    "replaces it. `./setup.sh` strips it for you.",
  ],
]);

/**
 * Validation error with the field that failed and a human-readable message.
 */
export interface ValidationError {
  field: string;
  message: string;
}

/**
 * Result of a validation: either a typed value or an error.
 */
export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ValidationError };

/**
 * Raw JSON structure from gh issue view (validated at runtime).
 */
export interface GhIssueJson {
  number: number;
  title: string;
  body: string | null;
  labels: Array<{ name: string }>;
  author: { login: string };
  assignees: Array<{ login: string }>;
  createdAt: string;
  updatedAt: string;
  /**
   * Present when `gh issue view` was asked for `state`. Any string `gh`
   * returns, including `MERGED` when the number is a pull request
   * (Issue #3088 review).
   */
  state?: string;
}

/**
 * Raw JSON structure from gh issue comments (validated at runtime).
 */
export interface GhCommentJson {
  id: number;
  body: string;
  author: { login: string };
  createdAt: string;
  reactions: {
    "+1": number;
    eyes: number;
    confused: number;
  };
}

/**
 * Full configuration file structure (validated at runtime).
 *
 * Issue #277: Includes operational settings (timeouts, intervals).
 * All fields are optional — only overrides are stored.
 */
export interface ConfigFileJson {
  allowed_authors?: string[];
  pr_reviewers?: string[];
  repos?: string[];
  authorized_commenters?: string[];
  /** `"github"` | `"config"` — default `"config"` (Issue #252). */
  /** Org team slug `org/slug` excluded from GitHub-derived allowlists. */
  exclusion_team?: string;
  /** Bot accounts whose PR review comments are auto-trusted (Issue #1856) */
  trusted_review_bots?: string[];
  // Issue #1834: `issue_labels`, `work_on_label`, and `low_priority_label`
  // are no longer valid keys. The three discovery labels (top-priority,
  // work-on, low-priority) are hardwired in `lib/config_defaults.ts`.
  failed_once_label?: string;
  failed_label?: string;
  refine_issue_label?: string;
  planning_label?: string;
  question_label?: string;
  needs_revision_label?: string;
  needs_human_label?: string;
  repo_config?: Record<string, unknown>;
  /** Where the worker runs — `container` or `native` (Issue #4146). */
  run_mode?: string;
  /** How the host tracks releases — `dynamic` or `frozen` (Issue #622). */
  update_mode?: string;
  /** Commit SHA or tag a frozen host is held at (Issue #622). */
  pinned_ref?: string;
  /** Exact tool versions a frozen host installs (Issue #622). */
  pinned_tool_versions?: Record<string, unknown>;
  /** Active coding-agent provider id (Issue #4067). */
  agent_provider?: string;
  /** Provider selection strategy (Issue #1926). */
  agent_provider_mode?: string;
  /** Providers enabled for a run (Issue #4108). */
  agent_providers?: string[];
  /** Opt-in ordered fallback providers (Issue #1700). */
  agent_provider_fallback?: string[];
  /**
   * Drain the held Claude token to zero rather than parking the backlog
   * at the week-pace projection (Issue #2474).
   */
  claude_week_pace_drain?: boolean;
  claude_model?: string;
  best_planning_model?: string;
  claude_timeout?: number;
  min_claim_runway_seconds?: number;
  /** Seconds from run start to the run's target (Issue #6206). */
  run_target_seconds?: number;
  /** Seconds from run start to the run's finish deadline (Issue #4242). */
  run_finish_seconds?: number;
  /** Labels marking an issue as a long job (Issue #245). */
  claim_long_job_labels?: string[];
  claude_kill_after?: number;
  max_clarification_rounds?: number;
  sleep_interval?: number;
  credit_wait_interval?: number;
  refinement_timeout?: number;
  refinement_kill_after?: number;
  planning_timeout?: number;
  planning_kill_after?: number;
  question_timeout?: number;
  question_kill_after?: number;
  clarification_timeout?: number;
  clarification_kill_after?: number;
  max_rate_limit_retries?: number;
  max_rate_limit_wait?: number;
  retry_max_delay?: number;
  max_issue_body_tokens?: number;
  summarise_timeout?: number;
  summarise_kill_after?: number;
  feature_check_timeout?: number;
  claude_no_output_timeout?: number;
  quality_check_timeout?: number;
  health_cache_ttl?: number;
  shuffle_repos?: boolean;
  update_gh_user_status?: boolean;
  enable_model_fallback?: boolean;
  sync_milestone_branches?: boolean;
  worker_name?: string;
  ssh_key_path?: string;
  gh_config_dir?: string;
  log_dir?: string;
  log_max_size_mb?: number;
  log_max_rotations?: number;
  stuck_issue_timeout?: number;
  issue_retry_cooldown?: number;
  imgbb_api_key?: string;
  github_app_id?: string;
  github_app_installation_id?: string;
  github_app_private_key_path?: string;
  github_app_required?: boolean;
  github_app_claim_assignee?: string;
  github_app_coordination_repos?: string[];
  app_token_workflows?: Record<string, unknown>;
  min_disk_space_mb?: number;
  host_disk_low_floor_gb?: number;
  host_disk_low_floor_percent?: number;
  stale_failed_diagnostic_days?: number;
  stale_planning_warning_days?: number;
  fast_failure_seconds?: number;
  repo_fast_failure_threshold?: number;
  repo_fast_failure_window_hours?: number;
  phase_model_overrides?: Record<string, string>;
  phase_effort_overrides?: Record<string, string>;
  codex_phase_model_overrides?: Record<string, string>;
  codex_phase_effort_overrides?: Record<string, string>;
  gemini_phase_model_overrides?: Record<string, string>;
  deepseek_phase_model_overrides?: Record<string, string>;
  /** Host-wide issue-executor split (Issue #2341) */
  issue_executor_split?: boolean;
  /**
   * Host-wide issue sub-agent tier (Issue #3401). Deliberately NOT failed by
   * `validateConfigFileJson`: `loadConfig` throws on any validation error, so
   * a bad tier (non-string or unknown value) is warned about and replaced by
   * the default at load instead of stopping the worker.
   */
  issue_sub_agent_tier?: unknown;
  /** Host-wide reviewer sub-agents (Issue #2575) */
  issue_reviewer_agents?: boolean;
  /** Fleet-wide run archive repo slug for measurement issues (Issue #2930) */
  fleet_run_archive?: string;
  /** Operator label for the subscription allocation (Issue #3718) */
  subscription_allocation_label?: string;
  enable_session_resume?: boolean;
  /** Global verbosity level override (Issue #1330) */
  verbosity?: string;
  context_budget_warning_percent?: number;
  context_budget_error_percent?: number;
  context_budget_block_percent?: number;
  /** Per-template weights for the idle-task draw (Issue #2401) */
  idle_task_template_weights?: Record<string, number>;
  /**
   * Cadence floor for the important idle-task templates (Issue #4011).
   *
   * Deliberately unvalidated here: `parseIdleTaskCadence()` warns loudly and
   * falls back per fault, because a typo in a spend policy must not stop the
   * worker from starting.
   */
  idle_task_cadence?: unknown;
  /** Per-tool minimum version floors for software auto-update (Issue #2622) */
  software_min_versions?: Record<string, string>;
  /**
   * Post-run callback hooks (Issue #806, parent #796).
   *
   * Deliberately unvalidated here: `parseCallbacksConfig()` owns the shape and
   * fails the config load loudly, so a hook that would never run is caught
   * before any issue is claimed against it.
   */
  callbacks?: unknown;
}

// --- Helpers ---

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(field: string, message: string): ValidationResult<never> {
  return { ok: false, error: { field, message } };
}

function ok<T>(value: T): ValidationResult<T> {
  return { ok: true, value };
}

// --- String array validation ---

function validateStringArray(
  arr: unknown,
  fieldName: string,
): ValidationResult<string[]> {
  if (!Array.isArray(arr)) {
    return fail(fieldName, `Expected array, got ${typeof arr}`);
  }
  for (let i = 0; i < arr.length; i++) {
    if (typeof arr[i] !== "string") {
      return fail(
        `${fieldName}[${i}]`,
        `Expected string, got ${typeof arr[i]}`,
      );
    }
  }
  return ok(arr as string[]);
}

// --- Optional string field validation ---

function validateOptionalString(
  value: unknown,
  fieldName: string,
): ValidationResult<string | undefined> {
  if (value === undefined) {
    return ok(undefined);
  }
  if (typeof value !== "string") {
    return fail(fieldName, `Expected string, got ${typeof value}`);
  }
  return ok(value);
}

// --- Optional string array validation ---

function validateOptionalStringArray(
  value: unknown,
  fieldName: string,
): ValidationResult<string[] | undefined> {
  if (value === undefined) {
    return ok(undefined);
  }
  return validateStringArray(value, fieldName);
}

// --- Optional boolean field validation (Issue #435) ---

function validateOptionalBoolean(
  value: unknown,
  fieldName: string,
): ValidationResult<boolean | undefined> {
  if (value === undefined) {
    return ok(undefined);
  }
  if (typeof value !== "boolean") {
    return fail(fieldName, `Expected boolean, got ${typeof value}`);
  }
  return ok(value);
}

// --- Optional number field validation (Issue #277) ---

function validateOptionalNumber(
  value: unknown,
  fieldName: string,
): ValidationResult<number | undefined> {
  if (value === undefined) {
    return ok(undefined);
  }
  if (typeof value !== "number") {
    return fail(fieldName, `Expected number, got ${typeof value}`);
  }
  return ok(value);
}

// --- GhIssueJson validation ---

/**
 * Validate unknown data as a GhIssueJson structure.
 *
 * @param data - Unknown data (typically from JSON.parse)
 * @returns Validated GhIssueJson or a ValidationError
 */
export function validateGhIssueJson(
  data: unknown,
): ValidationResult<GhIssueJson> {
  if (!isObject(data)) {
    return fail(
      "root",
      `Expected object, got ${data === null ? "null" : typeof data}`,
    );
  }

  // number
  if (typeof data.number !== "number") {
    return fail("number", `Expected number, got ${typeof data.number}`);
  }

  // title
  if (typeof data.title !== "string") {
    return fail("title", `Expected string, got ${typeof data.title}`);
  }

  // body: string | null
  if (data.body !== null && typeof data.body !== "string") {
    return fail("body", `Expected string or null, got ${typeof data.body}`);
  }

  // labels: Array<{ name: string }>
  if (!Array.isArray(data.labels)) {
    return fail("labels", `Expected array, got ${typeof data.labels}`);
  }
  for (let i = 0; i < data.labels.length; i++) {
    const label = data.labels[i];
    if (!isObject(label) || typeof label.name !== "string") {
      return fail(
        `labels[${i}].name`,
        "Expected object with string 'name' field",
      );
    }
  }

  // author: { login: string }
  if (!isObject(data.author)) {
    return fail(
      "author",
      `Expected object, got ${
        data.author === null ? "null" : typeof data.author
      }`,
    );
  }
  if (typeof data.author.login !== "string") {
    return fail(
      "author.login",
      `Expected string, got ${typeof data.author.login}`,
    );
  }

  // assignees: Array<{ login: string }>
  if (!Array.isArray(data.assignees)) {
    return fail("assignees", `Expected array, got ${typeof data.assignees}`);
  }
  for (let i = 0; i < data.assignees.length; i++) {
    const assignee = data.assignees[i];
    if (!isObject(assignee) || typeof assignee.login !== "string") {
      return fail(
        `assignees[${i}].login`,
        "Expected object with string 'login' field",
      );
    }
  }

  // createdAt
  if (typeof data.createdAt !== "string") {
    return fail("createdAt", `Expected string, got ${typeof data.createdAt}`);
  }

  // updatedAt
  if (typeof data.updatedAt !== "string") {
    return fail("updatedAt", `Expected string, got ${typeof data.updatedAt}`);
  }

  // state is optional: older callers omit it. When present it is whatever
  // string `gh issue view` returned. A merged pull request is `MERGED`, and
  // rejecting that made every `getIssue` on a merged PR throw (Issue #3088
  // review). A non-string is still rejected.
  if (data.state !== undefined && typeof data.state !== "string") {
    return fail("state", `Expected string, got ${typeof data.state}`);
  }

  return ok(data as unknown as GhIssueJson);
}

// --- GhCommentJson validation ---

/**
 * Validate unknown data as a GhCommentJson structure.
 * Normalises null/missing reaction values to 0.
 *
 * @param data - Unknown data (typically from JSON.parse)
 * @returns Validated GhCommentJson or a ValidationError
 */
export function validateGhCommentJson(
  data: unknown,
): ValidationResult<GhCommentJson> {
  if (!isObject(data)) {
    return fail(
      "root",
      `Expected object, got ${data === null ? "null" : typeof data}`,
    );
  }

  // id
  if (typeof data.id !== "number") {
    return fail("id", `Expected number, got ${typeof data.id}`);
  }

  // body
  if (typeof data.body !== "string") {
    return fail("body", `Expected string, got ${typeof data.body}`);
  }

  // author
  if (!isObject(data.author)) {
    return fail(
      "author",
      `Expected object, got ${
        data.author === null ? "null" : typeof data.author
      }`,
    );
  }
  if (typeof data.author.login !== "string") {
    return fail(
      "author.login",
      `Expected string, got ${typeof data.author.login}`,
    );
  }

  // createdAt
  if (typeof data.createdAt !== "string") {
    return fail("createdAt", `Expected string, got ${typeof data.createdAt}`);
  }

  // reactions
  if (!isObject(data.reactions)) {
    return fail(
      "reactions",
      `Expected object, got ${
        data.reactions === null ? "null" : typeof data.reactions
      }`,
    );
  }

  // Normalise null/undefined/missing reaction values to 0
  const reactions = data.reactions as Record<string, unknown>;
  const thumbsUp = typeof reactions["+1"] === "number"
    ? reactions["+1"] as number
    : 0;
  const eyes = typeof reactions.eyes === "number"
    ? reactions.eyes as number
    : 0;
  const confused = typeof reactions.confused === "number"
    ? reactions.confused as number
    : 0;

  const validated: GhCommentJson = {
    id: data.id as number,
    body: data.body as string,
    author: { login: data.author.login as string },
    createdAt: data.createdAt as string,
    reactions: { "+1": thumbsUp, eyes, confused },
  };

  return ok(validated);
}

// --- Comments array validation ---

/**
 * Validate unknown data as an array of GhCommentJson.
 *
 * @param data - Unknown data (typically from JSON.parse)
 * @returns Validated GhCommentJson array or a ValidationError
 */
export function validateGhCommentsJson(
  data: unknown,
): ValidationResult<GhCommentJson[]> {
  if (!Array.isArray(data)) {
    return fail("root", `Expected array, got ${typeof data}`);
  }

  const result: GhCommentJson[] = [];
  for (let i = 0; i < data.length; i++) {
    const commentResult = validateGhCommentJson(data[i]);
    if (!commentResult.ok) {
      return fail(
        `comments[${i}].${commentResult.error.field}`,
        commentResult.error.message,
      );
    }
    result.push(commentResult.value);
  }

  return ok(result);
}

// --- ConfigFile validation ---

/**
 * Validate unknown data as a ConfigFile structure.
 * All fields are optional, but those present must have correct types.
 *
 * @param data - Unknown data (typically from JSON.parse)
 * @returns Validated ConfigFileJson or a ValidationError
 */
export function validateConfigFileJson(
  data: unknown,
): ValidationResult<ConfigFileJson> {
  if (!isObject(data)) {
    return fail(
      "root",
      `Expected object, got ${data === null ? "null" : typeof data}`,
    );
  }

  // A key this worker used to honour and no longer does must fail loudly:
  // ignoring it would leave the operator with a setting that reads as live
  // and does nothing (Issue #805).
  const stale = [...REMOVED_CONFIG_KEYS.keys()].filter((key) =>
    data[key] !== undefined
  );
  if (stale.length > 0) {
    // One message for the whole migration — fixing one key and rediscovering
    // the next on the following start is not actionable.
    const guidance = [
      ...new Set(stale.map((key) => REMOVED_CONFIG_KEYS.get(key)!)),
    ];
    return fail(
      stale.join(", "),
      `${stale.map((key) => `"${key}"`).join(" and ")} ${
        stale.length === 1 ? "was" : "were"
      } removed. ${guidance.join(" ")}`,
    );
  }

  // Optional string fields
  // Issue #1834: `work_on_label` and `low_priority_label` removed — the
  // three discovery labels are hardwired and not configurable.
  const stringFields = [
    "failed_once_label",
    "failed_label",
    "refine_issue_label",
    "planning_label",
    "question_label",
    "needs_revision_label",
    "needs_human_label",
    "run_mode",
    // Update mode and the checkout pin (Issue #622). The accepted values and
    // the frozen-mode rules are enforced by `validateUpdateModeSettings`;
    // here only the JSON type is checked.
    "update_mode",
    "pinned_ref",
    "agent_provider_mode",
    "agent_provider",
    "claude_model",
    "best_planning_model",
    "worker_name",
    "ssh_key_path",
    "gh_config_dir",
    LOG_DIR_CONFIG_KEY,
    "imgbb_api_key",
    "github_app_id",
    "github_app_installation_id",
    "github_app_private_key_path",
    "github_app_claim_assignee",
    "verbosity",
    "exclusion_team",
  ] as const;

  for (const field of stringFields) {
    const result = validateOptionalString(data[field], field);
    if (!result.ok) return result as ValidationResult<never>;
  }

  // run_mode accepts only container (Issues #4146, #4) — a typo must fail
  // here rather than be coerced to the default (Issue #3234), and a removed
  // mode (native, seatbelt) is named as removed so the operator learns why.
  if (
    data[RUN_MODE_CONFIG_KEY] !== undefined &&
    !isRunMode(data[RUN_MODE_CONFIG_KEY])
  ) {
    const raw = data[RUN_MODE_CONFIG_KEY];
    if (typeof raw === "string" && REMOVED_RUN_MODES.includes(raw.trim())) {
      return fail(
        RUN_MODE_CONFIG_KEY,
        `Run mode ${JSON.stringify(raw)} was removed (Issue #4): containment ` +
          `is mandatory, the worker runs only inside the container. Remove ` +
          `the key.`,
      );
    }
    return fail(
      RUN_MODE_CONFIG_KEY,
      `Expected one of ${RUN_MODES.join(", ")}, got ${JSON.stringify(raw)}`,
    );
  }

  if (
    data.agent_provider_mode !== undefined &&
    data.agent_provider_mode !== "pinned" &&
    data.agent_provider_mode !== "auto"
  ) {
    return fail(
      "agent_provider_mode",
      `Expected one of pinned, auto, got ${
        JSON.stringify(data.agent_provider_mode)
      }`,
    );
  }

  // log_dir must be a path a launcher can act on (Issue #873). A relative
  // value resolves against whichever directory each launcher was started in,
  // so the logs would split across directories — exactly what this key exists
  // to prevent. Refused here, where the operator is told which key is wrong.
  if (data[LOG_DIR_CONFIG_KEY] !== undefined) {
    const raw = data[LOG_DIR_CONFIG_KEY] as string;
    const stated = raw.trim();
    const anchored = stated === "~" || stated.startsWith("~/") ||
      stated.startsWith("~\\");
    if (
      stated !== "" && !anchored &&
      !isAbsolutePath(stated, pathStyleFor(stated))
    ) {
      return fail(
        LOG_DIR_CONFIG_KEY,
        `Expected an absolute path or one starting with "~/", got ${
          JSON.stringify(raw)
        }`,
      );
    }
  }

  // exclusion_team must be org/slug when present (Issue #252). A typo that
  // silently disables team exclusion is the failure mode this rejects.
  if (data.exclusion_team !== undefined) {
    if (!EXCLUSION_TEAM_PATTERN.test(data.exclusion_team as string)) {
      return fail(
        "exclusion_team",
        `Expected org/slug (e.g. stSoftwareAU/vibe-workers), got ${
          JSON.stringify(data.exclusion_team)
        }`,
      );
    }
  }

  // fleet_run_archive must be an owner/repo slug when present (Issue #2930):
  // measurement issues treat it as a repository to read, so a typo or a
  // hostile value must fail loudly rather than be used as-is.
  if (data.fleet_run_archive !== undefined) {
    const raw = data.fleet_run_archive;
    const trimmed = typeof raw === "string" ? raw.trim() : raw;
    if (!isValidRepoSlug(trimmed)) {
      return fail(
        "fleet_run_archive",
        `Expected an owner/repo slug, got ${renderInertRepoSlug(raw)}`,
      );
    }
  }

  // subscription_allocation_label is an operator label (Issue #3718). The
  // ledger owns the label rule. The message never echoes the value, which
  // could be an account email. Whitespace is invalid (Issue #3752).
  if (data.subscription_allocation_label !== undefined) {
    const raw = data.subscription_allocation_label;
    if (!isValidLifecycleLabel(raw)) {
      return fail(
        "subscription_allocation_label",
        "Expected an operator label of lowercase letters, digits, '.', '_' or '-' (at most 64 characters) — never an account email, ID or fee",
      );
    }
  }

  // Optional string array fields
  // Issue #1834: `issue_labels` removed — the three discovery labels are
  // hardwired and not configurable.
  const arrayFields = [
    "allowed_authors",
    "pr_reviewers",
    "repos",
    "authorized_commenters",
    "trusted_review_bots",
    "agent_providers",
    "agent_provider_fallback",
    "claude_week_pace_drain",
    // Long-job labels for the adaptive claim floor (Issue #245).
    "claim_long_job_labels",
    // Extra repositories for the App token (Issue #6566).
    "github_app_coordination_repos",
  ] as const;

  for (const field of arrayFields) {
    const result = validateOptionalStringArray(data[field], field);
    if (!result.ok) return result as ValidationResult<never>;
  }

  // Optional number fields (Issue #277 — operational settings)
  const numberFields = [
    "claude_timeout",
    "min_claim_runway_seconds",
    "run_target_seconds",
    "run_finish_seconds",
    "claude_kill_after",
    "max_clarification_rounds",
    "sleep_interval",
    "credit_wait_interval",
    "refinement_timeout",
    "refinement_kill_after",
    "planning_timeout",
    "planning_kill_after",
    "question_timeout",
    "question_kill_after",
    "clarification_timeout",
    "clarification_kill_after",
    "max_rate_limit_retries",
    "max_rate_limit_wait",
    "retry_max_delay",
    "max_issue_body_tokens",
    "summarise_timeout",
    "summarise_kill_after",
    "feature_check_timeout",
    "claude_no_output_timeout",
    "quality_check_timeout",
    "health_cache_ttl",
    "log_max_size_mb",
    "log_max_rotations",
    "stuck_issue_timeout",
    "issue_retry_cooldown",
    "min_disk_space_mb",
    "host_disk_low_floor_gb",
    "host_disk_low_floor_percent",
    "stale_failed_diagnostic_days",
    "stale_planning_warning_days",
    "fast_failure_seconds",
    "repo_fast_failure_threshold",
    "repo_fast_failure_window_hours",
    "context_budget_warning_percent",
    "context_budget_error_percent",
    "context_budget_block_percent",
  ] as const;

  for (const field of numberFields) {
    const result = validateOptionalNumber(data[field], field);
    if (!result.ok) return result as ValidationResult<never>;
  }

  // Optional boolean fields (Issue #435)
  const booleanFields = [
    "self_schedule_verifications_enabled",
    "shuffle_repos",
    "update_gh_user_status",
    "enable_model_fallback",
    "sync_milestone_branches",
    "enable_session_resume",
    // Host-wide issue-executor split (Issue #2341).
    "issue_executor_split",
    // Host-wide reviewer sub-agents (Issue #2575).
    "issue_reviewer_agents",
    // Drain the held Claude token to zero (Issue #2474).
    "claude_week_pace_drain",
    // Authenticate only as the GitHub App (Issue #5861).
    "github_app_required",
  ] as const;

  for (const field of booleanFields) {
    const result = validateOptionalBoolean(data[field], field);
    if (!result.ok) return result as ValidationResult<never>;
  }

  // Workflows selected for App tokens (Issue #5861).
  try {
    parseAppTokenWorkflows(data[APP_TOKEN_WORKFLOWS_KEY]);
  } catch (error) {
    return fail(
      APP_TOKEN_WORKFLOWS_KEY,
      error instanceof Error ? error.message : String(error),
    );
  }

  // pinned_tool_versions is an object of tool → exact version string
  // (Issue #622). Only the shape is checked here; whether the versions are
  // present and usable is `validateUpdateModeSettings`'s call.
  if (data.pinned_tool_versions !== undefined) {
    if (!isObject(data.pinned_tool_versions)) {
      return fail(
        "pinned_tool_versions",
        `Expected object, got ${
          data.pinned_tool_versions === null
            ? "null"
            : typeof data.pinned_tool_versions
        }`,
      );
    }
    for (
      const [tool, version] of Object.entries(data.pinned_tool_versions)
    ) {
      const result = validateOptionalString(
        version,
        `pinned_tool_versions.${tool}`,
      );
      if (!result.ok) return result as ValidationResult<never>;
    }
  }

  // repo_config is optional and loosely typed (validated elsewhere)
  if (data.repo_config !== undefined && !isObject(data.repo_config)) {
    return fail(
      "repo_config",
      `Expected object, got ${typeof data.repo_config}`,
    );
  }

  // Per-phase routing overrides are optional Record<string, string> maps —
  // Claude's (Issues #1265, #1403), Codex's (Issue #363), Gemini's
  // (Issue #364, model only) and DeepSeek's (Issue #413, model only).
  const phaseOverrideFields = [
    "phase_model_overrides",
    "phase_effort_overrides",
    "codex_phase_model_overrides",
    "codex_phase_effort_overrides",
    "gemini_phase_model_overrides",
    "deepseek_phase_model_overrides",
  ] as const;

  for (const field of phaseOverrideFields) {
    const value = data[field];
    if (value === undefined) continue;
    if (!isObject(value)) {
      return fail(field, `Expected object, got ${typeof value}`);
    }
    for (const [key, val] of Object.entries(value)) {
      if (typeof val !== "string") {
        return fail(`${field}.${key}`, `Expected string, got ${typeof val}`);
      }
    }
  }

  // idle_task_template_weights is optional Record<string, number> (Issue #2401)
  if (data.idle_task_template_weights !== undefined) {
    if (!isObject(data.idle_task_template_weights)) {
      return fail(
        "idle_task_template_weights",
        `Expected object, got ${typeof data.idle_task_template_weights}`,
      );
    }
    for (const [key, val] of Object.entries(data.idle_task_template_weights)) {
      if (typeof val !== "number") {
        return fail(
          `idle_task_template_weights.${key}`,
          `Expected number, got ${typeof val}`,
        );
      }
    }
  }

  // software_min_versions is optional Record<string, string> (Issue #2622)
  if (data.software_min_versions !== undefined) {
    if (!isObject(data.software_min_versions)) {
      return fail(
        "software_min_versions",
        `Expected object, got ${typeof data.software_min_versions}`,
      );
    }
    for (const [key, val] of Object.entries(data.software_min_versions)) {
      if (typeof val !== "string") {
        return fail(
          `software_min_versions.${key}`,
          `Expected string, got ${typeof val}`,
        );
      }
    }
  }

  // custom_label_prompts is optional and must be an array of objects when
  // present (Issue #846). Field-level checks happen in
  // parseCustomLabelPrompts()/assertCustomLabelPrompts() — this is only the
  // shallow JSON-shape gate every other config key gets here.
  if (data.custom_label_prompts !== undefined) {
    if (!Array.isArray(data.custom_label_prompts)) {
      return fail(
        "custom_label_prompts",
        `Expected array, got ${typeof data.custom_label_prompts}`,
      );
    }
    for (let i = 0; i < data.custom_label_prompts.length; i++) {
      if (!isObject(data.custom_label_prompts[i])) {
        return fail(
          `custom_label_prompts[${i}]`,
          `Expected object, got ${typeof data.custom_label_prompts[i]}`,
        );
      }
    }
  }

  return ok(data as unknown as ConfigFileJson);
}

// =============================================================================
// Shared gh CLI validators (Issue #1532)
// =============================================================================
//
// These validators cover the remaining `JSON.parse(...) as Type` boundaries
// in the Deno libs so malformed gh CLI output produces a typed error rather
// than a late-binding runtime crash. Each validator returns a
// ValidationResult — callers decide whether to surface the error as a
// Result or log-and-fallback.

// --- GitHub milestones ---

/** Minimal milestone shape used by sync/completion/health checks. */
export interface GitHubMilestoneJson {
  title: string;
  number: number;
  /**
   * Closed issue + PR count carried by the REST milestone payload
   * (Issue #1488). Optional and deliberately not required here: a payload
   * built with `--jq` may omit it, and a caller that gates on it fails
   * open (spends the query) for anything that is not a number, rather
   * than rejecting the whole listing and disabling the sweep.
   */
  closed_issues?: number;
}

/**
 * Validate unknown data as an array of GitHub milestones.
 *
 * @param data - Unknown data (typically from JSON.parse)
 * @returns Validated milestones or a ValidationError
 */
export function validateGitHubMilestonesJson(
  data: unknown,
): ValidationResult<GitHubMilestoneJson[]> {
  if (!Array.isArray(data)) {
    return fail("root", `Expected array, got ${typeof data}`);
  }
  for (let i = 0; i < data.length; i++) {
    const item = data[i];
    if (!isObject(item)) {
      return fail(`milestones[${i}]`, "Expected object");
    }
    if (typeof item.title !== "string") {
      return fail(
        `milestones[${i}].title`,
        `Expected string, got ${typeof item.title}`,
      );
    }
    if (typeof item.number !== "number") {
      return fail(
        `milestones[${i}].number`,
        `Expected number, got ${typeof item.number}`,
      );
    }
  }
  return ok(data as GitHubMilestoneJson[]);
}

// --- Branch compare (milestone health) ---

/** Classified outcome of a GraphQL branch compare query (Issue #3856). */
export type GraphQLBranchCompare =
  | { kind: "errors"; messages: string[] }
  | { kind: "absent" }
  | { kind: "unavailable" }
  | { kind: "compare"; aheadBy: number; behindBy: number };

/**
 * Validate unknown `gh api graphql` output for a branch compare (Issue #3856).
 *
 * Non-empty `errors` win over `data`. A null `ref` means the branch is absent;
 * a null `compare` means the comparison is unavailable.
 *
 * @param data - Unknown data (typically from JSON.parse)
 * @returns The classified outcome or a ValidationError
 */
export function validateGraphQLBranchCompareJson(
  data: unknown,
): ValidationResult<GraphQLBranchCompare> {
  if (!isObject(data)) {
    return fail(
      "root",
      `Expected object, got ${data === null ? "null" : typeof data}`,
    );
  }

  const errors = data.errors;
  if (errors !== undefined && errors !== null) {
    if (!Array.isArray(errors)) {
      return fail("errors", `Expected array, got ${typeof errors}`);
    }
    const messages: string[] = [];
    for (let i = 0; i < errors.length; i++) {
      const item = errors[i];
      if (!isObject(item)) {
        return fail(
          `errors[${i}]`,
          `Expected object, got ${item === null ? "null" : typeof item}`,
        );
      }
      if (typeof item.message !== "string") {
        return fail(
          `errors[${i}].message`,
          `Expected string, got ${typeof item.message}`,
        );
      }
      messages.push(item.message);
    }
    if (messages.length > 0) {
      return ok({ kind: "errors", messages });
    }
  }

  const payload = data.data;
  if (!isObject(payload)) {
    return fail(
      "data",
      `Expected object, got ${payload === null ? "null" : typeof payload}`,
    );
  }
  const repository = payload.repository;
  if (!isObject(repository)) {
    return fail(
      "data.repository",
      `Expected object, got ${
        repository === null ? "null" : typeof repository
      }`,
    );
  }

  const ref = repository.ref;
  // GraphQL returns every selected field, null when unresolved: only an
  // explicit null means "branch absent"; an omitted key is malformed.
  if (ref === null) {
    return ok({ kind: "absent" });
  }
  if (!isObject(ref)) {
    return fail(
      "data.repository.ref",
      `Expected object or null, got ${typeof ref}`,
    );
  }

  const compare = ref.compare;
  if (compare === null) {
    return ok({ kind: "unavailable" });
  }
  if (!isObject(compare)) {
    return fail(
      "data.repository.ref.compare",
      `Expected object or null, got ${typeof compare}`,
    );
  }
  if (typeof compare.aheadBy !== "number") {
    return fail(
      "data.repository.ref.compare.aheadBy",
      `Expected number, got ${typeof compare.aheadBy}`,
    );
  }
  if (typeof compare.behindBy !== "number") {
    return fail(
      "data.repository.ref.compare.behindBy",
      `Expected number, got ${typeof compare.behindBy}`,
    );
  }

  return ok({
    kind: "compare",
    aheadBy: compare.aheadBy,
    behindBy: compare.behindBy,
  });
}

/** Compare payload from the REST `repos/{repo}/compare/...` endpoint (Issue #3856). */
export interface RestCompareJson {
  ahead_by: number;
  behind_by: number;
}

/**
 * Validate unknown REST compare output (Issue #3856). Extra fields are ignored.
 *
 * @param data - Unknown data (typically from JSON.parse)
 * @returns Validated counts or a ValidationError
 */
export function validateRestCompareJson(
  data: unknown,
): ValidationResult<RestCompareJson> {
  if (!isObject(data)) {
    return fail(
      "root",
      `Expected object, got ${data === null ? "null" : typeof data}`,
    );
  }
  if (typeof data.ahead_by !== "number") {
    return fail(
      "ahead_by",
      `Expected number, got ${typeof data.ahead_by}`,
    );
  }
  if (typeof data.behind_by !== "number") {
    return fail(
      "behind_by",
      `Expected number, got ${typeof data.behind_by}`,
    );
  }
  return ok({ ahead_by: data.ahead_by, behind_by: data.behind_by });
}

// --- Issue number list (used for closed issue checks, etc.) ---

/**
 * Validate unknown data as an array of `{ number: number }`.
 *
 * Matches gh output where only the issue number field was requested.
 */
export function validateIssueNumberListJson(
  data: unknown,
): ValidationResult<{ number: number }[]> {
  if (!Array.isArray(data)) {
    return fail("root", `Expected array, got ${typeof data}`);
  }
  for (let i = 0; i < data.length; i++) {
    const item = data[i];
    if (!isObject(item)) {
      return fail(`items[${i}]`, "Expected object");
    }
    if (typeof item.number !== "number") {
      return fail(
        `items[${i}].number`,
        `Expected number, got ${typeof item.number}`,
      );
    }
  }
  return ok(data as { number: number }[]);
}

// --- Issue labels wrapper ---

/** `{ labels: Array<{ name: string }> }` shape. */
export interface IssueLabelsWrapperJson {
  labels: Array<{ name: string }>;
}

/**
 * Validate `{ labels: [{ name }] }` — used by gh issue view --json labels.
 */
export function validateIssueLabelsJson(
  data: unknown,
): ValidationResult<IssueLabelsWrapperJson> {
  if (!isObject(data)) {
    return fail(
      "root",
      `Expected object, got ${data === null ? "null" : typeof data}`,
    );
  }
  if (!Array.isArray(data.labels)) {
    return fail("labels", `Expected array, got ${typeof data.labels}`);
  }
  for (let i = 0; i < data.labels.length; i++) {
    const label = data.labels[i];
    if (!isObject(label) || typeof label.name !== "string") {
      return fail(
        `labels[${i}].name`,
        "Expected object with string 'name' field",
      );
    }
  }
  return ok(data as unknown as IssueLabelsWrapperJson);
}

// --- Timeline label events (label security / authorship checks) ---

/** Timeline event as returned by `gh api .../timeline`. */
export interface TimelineLabelEventJson {
  event: string;
  label?: { name: string };
  actor?: { login: string };
  assignee?: { login: string };
  /** ISO-8601 timestamp when the event occurred (Issue #1561). */
  created_at?: string;
}

/**
 * Validate a timeline events array. Only events with `event: "labeled"`
 * rely on label/actor fields, so those fields remain optional.
 */
export function validateTimelineLabelEventsJson(
  data: unknown,
): ValidationResult<TimelineLabelEventJson[]> {
  if (!Array.isArray(data)) {
    return fail("root", `Expected array, got ${typeof data}`);
  }
  for (let i = 0; i < data.length; i++) {
    const item = data[i];
    if (!isObject(item)) {
      return fail(`timeline[${i}]`, "Expected object");
    }
    if (typeof item.event !== "string") {
      return fail(
        `timeline[${i}].event`,
        `Expected string, got ${typeof item.event}`,
      );
    }
    if (item.label !== undefined && item.label !== null) {
      if (!isObject(item.label) || typeof item.label.name !== "string") {
        return fail(
          `timeline[${i}].label.name`,
          "Expected object with string 'name' field",
        );
      }
    }
    if (item.actor !== undefined && item.actor !== null) {
      if (!isObject(item.actor) || typeof item.actor.login !== "string") {
        return fail(
          `timeline[${i}].actor.login`,
          "Expected object with string 'login' field",
        );
      }
    }
    if (item.assignee !== undefined && item.assignee !== null) {
      if (!isObject(item.assignee) || typeof item.assignee.login !== "string") {
        return fail(
          `timeline[${i}].assignee.login`,
          "Expected object with string 'login' field",
        );
      }
    }
    if (item.created_at !== undefined && item.created_at !== null) {
      if (typeof item.created_at !== "string") {
        return fail(`timeline[${i}].created_at`, "Expected string");
      }
    }
  }
  return ok(data as TimelineLabelEventJson[]);
}

// --- Issue milestone wrapper ---

/** `{ milestone?: { title } | null }` shape. */
export interface IssueMilestoneWrapperJson {
  milestone?: { title: string } | null;
}

/**
 * Validate `{ milestone: { title } | null | undefined }` — used by
 * gh issue view --json milestone.
 */
export function validateIssueMilestoneJson(
  data: unknown,
): ValidationResult<IssueMilestoneWrapperJson> {
  if (!isObject(data)) {
    return fail(
      "root",
      `Expected object, got ${data === null ? "null" : typeof data}`,
    );
  }
  if (data.milestone === undefined || data.milestone === null) {
    return ok({ milestone: null });
  }
  if (!isObject(data.milestone)) {
    return fail(
      "milestone",
      `Expected object or null, got ${typeof data.milestone}`,
    );
  }
  if (typeof data.milestone.title !== "string") {
    return fail(
      "milestone.title",
      `Expected string, got ${typeof data.milestone.title}`,
    );
  }
  return ok({ milestone: { title: data.milestone.title as string } });
}

// --- Issue body wrapper ---

/** `{ body?: string }` shape — used by gh issue view --json body. */
export interface IssueBodyWrapperJson {
  body?: string;
}

/**
 * Validate `{ body?: string }`. The body field is optional; when present
 * it must be a string.
 */
export function validateIssueBodyJson(
  data: unknown,
): ValidationResult<IssueBodyWrapperJson> {
  if (!isObject(data)) {
    return fail(
      "root",
      `Expected object, got ${data === null ? "null" : typeof data}`,
    );
  }
  if (data.body === undefined || data.body === null) {
    return ok({});
  }
  if (typeof data.body !== "string") {
    return fail("body", `Expected string, got ${typeof data.body}`);
  }
  return ok({ body: data.body });
}

// --- Issue state wrapper ---

/**
 * `{ number, state, title, milestone? }` — used by
 * `gh issue view --json number,state,title,milestone`.
 *
 * Issue #2533: `milestone` is optional so callers that still request only
 * `number,state,title` keep validating, while the diagnose commands can carry
 * the dependency's milestone title into the cross-milestone hold (Issue #2173).
 */
export interface IssueStateJson {
  number: number;
  state: string;
  title: string;
  /** Milestone title, or `null` when the issue has no milestone. */
  milestone?: string | null;
}

/**
 * Validate an issue state response.
 */
export function validateIssueStateJson(
  data: unknown,
): ValidationResult<IssueStateJson> {
  if (!isObject(data)) {
    return fail(
      "root",
      `Expected object, got ${data === null ? "null" : typeof data}`,
    );
  }
  if (typeof data.number !== "number") {
    return fail("number", `Expected number, got ${typeof data.number}`);
  }
  if (typeof data.state !== "string") {
    return fail("state", `Expected string, got ${typeof data.state}`);
  }
  if (typeof data.title !== "string") {
    return fail("title", `Expected string, got ${typeof data.title}`);
  }
  // Issue #2533: `gh` returns `milestone` as an object (or null); anything
  // else is treated as "no milestone" rather than failing the whole read, so a
  // caller that never requested the field still validates.
  const milestone: string | null =
    isObject(data.milestone) && typeof data.milestone.title === "string"
      ? data.milestone.title
      : null;
  return ok({
    number: data.number as number,
    state: data.state as string,
    title: data.title as string,
    milestone,
  });
}

// --- Full issue view (diagnose) ---

/**
 * Shape returned by `gh issue view ... --json number,title,assignees,url,
 * labels,createdAt,author,milestone`.
 */
export interface GhIssueViewJson {
  number: number;
  title: string;
  url: string;
  assignees: Array<{ login: string }>;
  labels: Array<{ name: string }>;
  createdAt: string;
  author: { login: string };
  milestone?: { title: string } | null;
}

/**
 * Validate the full issue view JSON (with assignees, labels, etc.).
 */
export function validateGhIssueViewJson(
  data: unknown,
): ValidationResult<GhIssueViewJson> {
  if (!isObject(data)) {
    return fail(
      "root",
      `Expected object, got ${data === null ? "null" : typeof data}`,
    );
  }

  if (typeof data.number !== "number") {
    return fail("number", `Expected number, got ${typeof data.number}`);
  }
  if (typeof data.title !== "string") {
    return fail("title", `Expected string, got ${typeof data.title}`);
  }
  if (typeof data.url !== "string") {
    return fail("url", `Expected string, got ${typeof data.url}`);
  }
  if (typeof data.createdAt !== "string") {
    return fail("createdAt", `Expected string, got ${typeof data.createdAt}`);
  }

  if (!isObject(data.author)) {
    return fail(
      "author",
      `Expected object, got ${
        data.author === null ? "null" : typeof data.author
      }`,
    );
  }
  if (typeof data.author.login !== "string") {
    return fail(
      "author.login",
      `Expected string, got ${typeof data.author.login}`,
    );
  }

  if (!Array.isArray(data.assignees)) {
    return fail("assignees", `Expected array, got ${typeof data.assignees}`);
  }
  for (let i = 0; i < data.assignees.length; i++) {
    const a = data.assignees[i];
    if (!isObject(a) || typeof a.login !== "string") {
      return fail(
        `assignees[${i}].login`,
        "Expected object with string 'login' field",
      );
    }
  }

  if (!Array.isArray(data.labels)) {
    return fail("labels", `Expected array, got ${typeof data.labels}`);
  }
  for (let i = 0; i < data.labels.length; i++) {
    const l = data.labels[i];
    if (!isObject(l) || typeof l.name !== "string") {
      return fail(
        `labels[${i}].name`,
        "Expected object with string 'name' field",
      );
    }
  }

  // milestone is optional
  if (data.milestone !== undefined && data.milestone !== null) {
    if (!isObject(data.milestone) || typeof data.milestone.title !== "string") {
      return fail(
        "milestone.title",
        "Expected object with string 'title' field",
      );
    }
  }

  return ok(data as unknown as GhIssueViewJson);
}

// --- Default branch cache entries ---

/** One entry in the persistent default-branch cache. */
export interface DefaultBranchCacheEntryJson {
  branch: string;
  fetchedAt: number;
}

/**
 * Validate a `Record<string, {branch, fetchedAt}>` persisted cache.
 *
 * Entries that fail validation are dropped (rather than rejecting the
 * whole cache) so a single corrupt entry does not invalidate the file.
 * Returns the validated entries as a plain record.
 */
export function validateDefaultBranchCacheJson(
  data: unknown,
): ValidationResult<Record<string, DefaultBranchCacheEntryJson>> {
  if (!isObject(data)) {
    return fail(
      "root",
      `Expected object, got ${data === null ? "null" : typeof data}`,
    );
  }
  const validated: Record<string, DefaultBranchCacheEntryJson> = {};
  for (const [key, entry] of Object.entries(data)) {
    if (
      isObject(entry) &&
      typeof entry.branch === "string" &&
      typeof entry.fetchedAt === "number"
    ) {
      validated[key] = { branch: entry.branch, fetchedAt: entry.fetchedAt };
    }
    // Silently drop malformed entries — the cache is best-effort.
  }
  return ok(validated);
}
