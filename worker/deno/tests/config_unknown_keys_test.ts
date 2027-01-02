/**
 * Tests for unknown config key detection (Issue #1334).
 *
 * Validates that .config.json is checked for unknown attributes at startup,
 * catching typos and camelCase/snake_case mistakes with clear warnings.
 */

import { assertEquals } from "@std/assert";
import {
  detectRetiredRepoConfigKeys,
  detectUnknownConfigKeys,
  detectUnknownNestedKeys,
  KNOWN_CONFIG_KEYS,
  suggestSimilarKey,
} from "../lib/config_unknown_keys.ts";
import { loadConfig } from "../lib/config.ts";
import { validateConfigFileJson } from "../lib/validation.ts";
import {
  HOST_CACHE_RECLAIM_ENABLED_KEY,
  HOST_CACHE_RECLAIM_HEADROOM_KEY,
  HOST_CACHE_RECLAIM_MIN_AGE_KEY,
  HOST_CACHE_RECLAIM_ROOTS_KEY,
  HOST_CACHE_RECLAIM_ROUTINE_AGE_KEY,
} from "../lib/host_cache_reclaim.ts";

// --- Known keys completeness ---

Deno.test("config_unknown_keys - KNOWN_CONFIG_KEYS includes core fields", () => {
  // Issue #1834: `issue_labels` removed from accepted keys.
  const coreFields = [
    "allowed_authors",
    "pr_reviewers",
    "repos",
    "authorized_commenters",
    "author_source",
    "exclusion_team",
    "repo_config",
    "claude_model",
    "phase_model_overrides",
    "agent_provider_mode",
    "issue_executor_split",
    "issue_reviewer_agents",
  ];
  for (const field of coreFields) {
    assertEquals(
      KNOWN_CONFIG_KEYS.has(field),
      true,
      `Missing core field: ${field}`,
    );
  }
});

Deno.test("config_unknown_keys - KNOWN_CONFIG_KEYS includes label fields", () => {
  // Issue #1834: `work_on_label` and `low_priority_label` removed from
  // accepted keys (work-on and low-priority are hardwired).
  // Issue #2031: needs_clarification_label retired (no longer a known key).
  // Issue #2030: answered_label retired (no longer a known key).
  const labelFields = [
    "failed_once_label",
    "failed_label",
    "refine_issue_label",
    "planning_label",
    "question_label",
    "needs_revision_label",
    "needs_human_label",
  ];
  for (const field of labelFields) {
    assertEquals(
      KNOWN_CONFIG_KEYS.has(field),
      true,
      `Missing label field: ${field}`,
    );
  }
});

Deno.test("config_unknown_keys - hardwired discovery label keys are NOT accepted (Issue #1834)", () => {
  // Issue #1834: top-priority, work-on, and low-priority are hardwired
  // discovery labels. The corresponding `.config.json` keys must be
  // rejected so stale configs surface as unknown-key warnings.
  for (
    const removed of ["issue_labels", "work_on_label", "low_priority_label"]
  ) {
    assertEquals(
      KNOWN_CONFIG_KEYS.has(removed),
      false,
      `${removed} should no longer be a known config key`,
    );
  }
});

Deno.test("config_unknown_keys - issue_labels in config triggers unknown-key warning (Issue #1834)", () => {
  // The bug from Issue #1834: a config with issue_labels was silently
  // honoured and could drop top-priority. After the fix the key fails
  // validation with a clear warning.
  const data = {
    allowed_authors: ["user1"],
    repos: ["org/repo"],
    issue_labels: ["help wanted", "work-on"],
  };
  const warnings = detectUnknownConfigKeys(data);
  assertEquals(warnings.length, 1);
  assertEquals(warnings[0]!.field, "issue_labels");
});

Deno.test("config_unknown_keys - KNOWN_CONFIG_KEYS includes operational fields", () => {
  const opFields = [
    "claude_timeout",
    "claude_kill_after",
    "sleep_interval",
    "shuffle_repos",
    "worker_name",
    "enable_model_fallback",
    "min_disk_space_mb",
    "sync_milestone_branches",
    "health_cache_ttl",
    "quality_check_timeout",
    // Issue #3628: quota-aware polling gate floors.
    "quota_poll_park_floor",
    "quota_poll_park_nice",
    "quota_poll_idle_floor",
  ];
  for (const field of opFields) {
    assertEquals(
      KNOWN_CONFIG_KEYS.has(field),
      true,
      `Missing operational field: ${field}`,
    );
  }
});

// --- detectUnknownConfigKeys ---

Deno.test("config_unknown_keys - detectUnknownConfigKeys returns empty for valid config", () => {
  const data = {
    allowed_authors: ["user1"],
    repos: ["org/repo"],
    claude_timeout: 7200,
  };
  const warnings = detectUnknownConfigKeys(data);
  assertEquals(warnings.length, 0);
});

Deno.test("config_unknown_keys - detectUnknownConfigKeys accepts author_source and exclusion_team (Issue #252)", () => {
  const data = {
    allowed_authors: ["user1"],
    repos: ["org/repo"],
    author_source: "github",
    exclusion_team: "stSoftwareAU/vibe-workers",
  };
  const warnings = detectUnknownConfigKeys(data);
  assertEquals(warnings.length, 0);
});

Deno.test("config_unknown_keys - detectUnknownConfigKeys returns empty for empty object", () => {
  const warnings = detectUnknownConfigKeys({});
  assertEquals(warnings.length, 0);
});

Deno.test("config_unknown_keys - detectUnknownConfigKeys detects unknown key", () => {
  const data = {
    allowed_authors: ["user1"],
    repos: ["org/repo"],
    typo_field: "oops",
  };
  const warnings = detectUnknownConfigKeys(data);
  assertEquals(warnings.length, 1);
  assertEquals(warnings[0]!.field, "typo_field");
});

Deno.test("config_unknown_keys - detectUnknownConfigKeys detects camelCase key and suggests snake_case", () => {
  const data = {
    allowedAuthors: ["user1"],
  };
  const warnings = detectUnknownConfigKeys(data);
  assertEquals(warnings.length, 1);
  assertEquals(warnings[0]!.field, "allowedAuthors");
  // Should suggest the snake_case equivalent
  assertEquals(warnings[0]!.suggestion, "allowed_authors");
});

Deno.test("config_unknown_keys - detectUnknownConfigKeys detects claudeTimeout camelCase", () => {
  const data = {
    claudeTimeout: 7200,
  };
  const warnings = detectUnknownConfigKeys(data);
  assertEquals(warnings.length, 1);
  assertEquals(warnings[0]!.field, "claudeTimeout");
  assertEquals(warnings[0]!.suggestion, "claude_timeout");
});

Deno.test("config_unknown_keys - detectUnknownConfigKeys detects multiple unknown keys", () => {
  const data = {
    repos: ["org/repo"],
    allowedAuthors: ["user1"],
    sleepInterval: 60,
    completely_fake: true,
  };
  const warnings = detectUnknownConfigKeys(data);
  assertEquals(warnings.length, 3);
  const fields = warnings.map((w) => w.field).sort();
  assertEquals(fields, ["allowedAuthors", "completely_fake", "sleepInterval"]);
});

Deno.test("config_unknown_keys - detectUnknownConfigKeys accepts all known fields without warnings", () => {
  // Build an object with every known key to ensure none are false positives
  const data: Record<string, unknown> = {};
  for (const key of KNOWN_CONFIG_KEYS) {
    data[key] = "test";
  }
  const warnings = detectUnknownConfigKeys(data);
  assertEquals(warnings.length, 0);
});

// --- suggestSimilarKey ---

Deno.test("config_unknown_keys - suggestSimilarKey finds camelCase to snake_case match", () => {
  const result = suggestSimilarKey("allowedAuthors");
  assertEquals(result, "allowed_authors");
});

Deno.test("config_unknown_keys - suggestSimilarKey finds claudeModel match", () => {
  const result = suggestSimilarKey("claudeModel");
  assertEquals(result, "claude_model");
});

Deno.test("config_unknown_keys - suggestSimilarKey finds shuffleRepos match", () => {
  const result = suggestSimilarKey("shuffleRepos");
  assertEquals(result, "shuffle_repos");
});

Deno.test("config_unknown_keys - suggestSimilarKey returns null for unrecognised key", () => {
  const result = suggestSimilarKey("completely_unknown_field_xyz");
  assertEquals(result, null);
});

Deno.test("config_unknown_keys - suggestSimilarKey finds close typo match", () => {
  // "repos" vs "repo" — close enough to suggest
  const result = suggestSimilarKey("repo");
  assertEquals(result, "repos");
});

Deno.test("config_unknown_keys - suggestSimilarKey finds phaseModelOverrides match", () => {
  const result = suggestSimilarKey("phaseModelOverrides");
  assertEquals(result, "phase_model_overrides");
});

// --- Warning message formatting ---

Deno.test("config_unknown_keys - warning message includes suggestion when available", () => {
  const data = { claudeTimeout: 7200 };
  const warnings = detectUnknownConfigKeys(data);
  assertEquals(warnings.length, 1);
  assertEquals(
    warnings[0]!.message.includes("claude_timeout"),
    true,
    "Warning message should mention the suggested key",
  );
});

Deno.test("config_unknown_keys - warning message for truly unknown key has no suggestion", () => {
  const data = { xyzzy_plugh: 42 };
  const warnings = detectUnknownConfigKeys(data);
  assertEquals(warnings.length, 1);
  assertEquals(warnings[0]!.suggestion, null);
  assertEquals(
    warnings[0]!.message.includes("Unknown"),
    true,
    "Warning message should indicate the key is unknown",
  );
});

// --- Retired keys (Issue #1776) ---

Deno.test("config_unknown_keys - a retired milestone_sync_cooldown_seconds is warned about once, not refused", () => {
  // Issue #1776: the cooldown is gone — the sync runs on every cycle in which
  // the default tip moved. An operator's existing config must keep loading.
  const config = {
    repos: ["owner/repo"],
    sync_milestone_branches: true,
    milestone_sync_cooldown_seconds: 3600,
  };

  assertEquals(KNOWN_CONFIG_KEYS.has("milestone_sync_cooldown_seconds"), false);

  const warnings = detectUnknownConfigKeys(config);
  assertEquals(warnings.length, 1);
  assertEquals(warnings[0]?.field, "milestone_sync_cooldown_seconds");

  // Ignored, never an error: validation still accepts the file.
  const validated = validateConfigFileJson(config);
  assertEquals(validated.ok, true);
});

// --- Nested blocks (Issue #2098) ---

Deno.test("config_unknown_keys - detectUnknownNestedKeys returns empty for a recognised nested key", () => {
  assertEquals(
    detectUnknownNestedKeys(
      { enabled: true },
      "graft_context",
      new Set(["enabled"]),
    ),
    [],
  );
});

Deno.test("config_unknown_keys - detectUnknownNestedKeys dots the field and suggests within the block", () => {
  const warnings = detectUnknownNestedKeys(
    { enabledd: true },
    "graft_context",
    new Set(["enabled"]),
  );
  assertEquals(warnings.length, 1);
  assertEquals(warnings[0]?.field, "graft_context.enabledd");
  assertEquals(warnings[0]?.suggestion, "graft_context.enabled");
});

Deno.test("config_unknown_keys - detectUnknownNestedKeys converts a camelCase nested key", () => {
  const warnings = detectUnknownNestedKeys(
    { timeoutSeconds: 30 },
    "graft_context",
    new Set(["timeout_seconds"]),
  );
  assertEquals(warnings[0]?.suggestion, "graft_context.timeout_seconds");
});

Deno.test("config_unknown_keys - detectUnknownNestedKeys reports no suggestion for a distant key", () => {
  const warnings = detectUnknownNestedKeys(
    { completely_unrelated_attribute: 1 },
    "graft_context",
    new Set(["enabled"]),
  );
  assertEquals(warnings.length, 1);
  assertEquals(warnings[0]?.suggestion, null);
  assertEquals(
    warnings[0]?.message.includes(
      "graft_context.completely_unrelated_attribute",
    ),
    true,
  );
});

Deno.test("config_unknown_keys - detectUnknownNestedKeys returns empty for an empty block", () => {
  assertEquals(
    detectUnknownNestedKeys({}, "graft_context", new Set(["enabled"])),
    [],
  );
});

// --- Nested block keys (Issue #2154) ---

Deno.test("config_unknown_keys - codegraph_context is a known top-level key", () => {
  assertEquals(KNOWN_CONFIG_KEYS.has("codegraph_context"), true);

  const warnings = detectUnknownConfigKeys({
    repos: ["owner/repo"],
    codegraph_context: { enabled: true },
  });
  assertEquals(warnings, []);
});

Deno.test("config_unknown_keys - an unknown key inside codegraph_context is warned about with its block prefix", () => {
  const warnings = detectUnknownConfigKeys({
    repos: ["owner/repo"],
    codegraph_context: { enabeld: true },
  });

  assertEquals(warnings.length, 1);
  assertEquals(warnings[0]?.field, "codegraph_context.enabeld");
  assertEquals(warnings[0]?.suggestion, "codegraph_context.enabled");
});

Deno.test("config_unknown_keys - a nested key with no close match warns without a suggestion", () => {
  const warnings = detectUnknownConfigKeys({
    codegraph_context: { zzzzzzzzzzzz: 1 },
  });

  assertEquals(warnings.length, 1);
  assertEquals(warnings[0]?.field, "codegraph_context.zzzzzzzzzzzz");
  assertEquals(warnings[0]?.suggestion, null);
});

Deno.test("config_unknown_keys - a non-object codegraph_context block yields no nested warnings", () => {
  // A block that is not an object has no keys to check. It is refused by
  // `parseCodegraphContext()` at config load — this module reports typos, not
  // malformed blocks, so guessing at one here would only add noise.
  assertEquals(detectUnknownConfigKeys({ codegraph_context: "on" }), []);
  assertEquals(detectUnknownConfigKeys({ codegraph_context: null }), []);
  assertEquals(detectUnknownConfigKeys({ codegraph_context: [1] }), []);
});

Deno.test("config_unknown_keys - codeowners_owners is a known key (Issue #2627)", () => {
  assertEquals(KNOWN_CONFIG_KEYS.has("codeowners_owners"), true);
});

Deno.test("config_unknown_keys - a misspelt external_orchestration key is flagged with a suggestion (Issue #3642)", () => {
  const warnings = detectUnknownConfigKeys({ external_orchestraton: true });

  assertEquals(warnings.length, 1);
  assertEquals(warnings[0]?.field, "external_orchestraton");
  assertEquals(warnings[0]?.suggestion, "external_orchestration");
});

Deno.test("config_unknown_keys - the two external orchestration keys produce no warnings (Issue #3642)", () => {
  assertEquals(
    detectUnknownConfigKeys({
      external_orchestration: true,
      external_orchestration_settings: { max_retries: 1 },
    }),
    [],
  );
});

Deno.test("config_unknown_keys - loadConfig defaults external orchestration to off with empty settings (Issue #3642)", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const configPath = `${tempDir}/.config.json`;
    await Deno.writeTextFile(
      configPath,
      JSON.stringify({
        allowed_authors: ["testuser"],
        repos: ["org/repo1"],
      }),
    );
    const config = await loadConfig(configPath);

    assertEquals(config.externalOrchestration, false);
    assertEquals(config.externalOrchestrationSettings, {});
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("the host cache reclaim keys are known config keys (Issue #4498, #4500 review)", () => {
  // Built from the reclaim's own exported key names, so a renamed or added
  // key that is not registered in KNOWN_CONFIG_KEYS fails here.
  const record = {
    [HOST_CACHE_RECLAIM_ENABLED_KEY]: false,
    [HOST_CACHE_RECLAIM_MIN_AGE_KEY]: 48,
    [HOST_CACHE_RECLAIM_HEADROOM_KEY]: 20,
    [HOST_CACHE_RECLAIM_ROOTS_KEY]: ["/Volumes/scratch"],
    [HOST_CACHE_RECLAIM_ROUTINE_AGE_KEY]: 168,
  };
  assertEquals(detectUnknownConfigKeys(record), []);
});

Deno.test("config_unknown_keys - the review-fleet-prs test-policy keys are known (Issue #4655)", () => {
  // Both are read by the skill, not the worker; an unknown-key warning on
  // either would tell the owner to delete a working override.
  for (
    const key of ["pr_reviewer_test_hold_repos", "pr_reviewer_auto_release"]
  ) {
    assertEquals(KNOWN_CONFIG_KEYS.has(key), true, key);
  }
});

Deno.test("config_unknown_keys - a retired mutation-check repo_config key is warned about by name (Issue #5095)", () => {
  const warnings = detectRetiredRepoConfigKeys({
    "org/repo": {
      skip_mutation_check: true,
      mutationCheckBudgetSeconds: 120,
      skipScreenshotCheck: true,
    },
    "org/other": { skip_quality_check: true },
  });
  assertEquals(
    warnings.map((warning) => warning.field),
    [
      "repo_config.org/repo.skip_mutation_check",
      "repo_config.org/repo.mutationCheckBudgetSeconds",
    ],
  );
  for (const warning of warnings) {
    assertEquals(warning.message.includes("Issue #5095"), true);
    assertEquals(warning.message.includes("ignored"), true);
    assertEquals(warning.suggestion, null, "retired keys have no replacement");
  }
});

Deno.test("config_unknown_keys - retired coverage carry-over keys cite Issue #5247, mutation keys still cite Issue #5095", () => {
  const warnings = detectRetiredRepoConfigKeys({
    "org/repo": {
      skip_coverage_carryover_check: true,
      skipCoverageCarryOverCheck: true,
      skip_mutation_check: true,
      skipScreenshotCheck: true,
    },
  });
  assertEquals(
    warnings.map((warning) => warning.field),
    [
      "repo_config.org/repo.skip_coverage_carryover_check",
      "repo_config.org/repo.skipCoverageCarryOverCheck",
      "repo_config.org/repo.skip_mutation_check",
    ],
  );
  for (const warning of warnings) {
    const retiredByCoverage = warning.field.includes("carryover") ||
      warning.field.includes("CarryOver");
    assertEquals(
      warning.message.includes("Issue #5247"),
      retiredByCoverage,
      warning.field,
    );
    assertEquals(
      warning.message.includes("Issue #5095"),
      !retiredByCoverage,
      warning.field,
    );
  }
});

Deno.test("config_unknown_keys - detectRetiredRepoConfigKeys is empty when no repo_config is set (Issue #5095)", () => {
  assertEquals(detectRetiredRepoConfigKeys(undefined), []);
  assertEquals(detectRetiredRepoConfigKeys({}), []);
});

Deno.test("config_unknown_keys - malformed repo_config blocks are ignored (Issue #5095)", () => {
  for (const repoConfig of [null, [{ skip_mutation_check: true }]]) {
    assertEquals(detectRetiredRepoConfigKeys(repoConfig), []);
  }
});

Deno.test("config_unknown_keys - malformed repository entries are ignored without hiding a valid neighbour (Issue #5095)", () => {
  // Arrays remain invalid entries even if a caller attached a retired key.
  const arrayEntry = Object.assign([], { skip_mutation_check: true });
  for (const entry of [undefined, null, arrayEntry]) {
    const warnings = detectRetiredRepoConfigKeys({
      "org/invalid": entry,
      "org/valid": { skip_mutation_check: true },
    });
    assertEquals(warnings.map((warning) => warning.field), [
      "repo_config.org/valid.skip_mutation_check",
    ]);
  }
});

Deno.test("config_unknown_keys - a config still carrying the retired self-start key loads, with the value ignored (Issue #6334)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "retired-key-6334-" });
  const originalError = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => void logged.push(args.join(" "));
  try {
    const path = `${dir}/.config.json`;
    await Deno.writeTextFile(
      path,
      JSON.stringify({
        repos: ["acme/private-app"],
        allowed_authors: ["alice"],
        // Any value: the key is no longer type-checked.
        self_schedule_verifications_enabled: "false",
      }),
    );
    const config = await loadConfig(path);
    assertEquals(config.repos, ["acme/private-app"]);
    assertEquals("selfScheduleVerificationsEnabled" in config, false);
    assertEquals(
      logged.some((line) =>
        line.includes("self_schedule_verifications_enabled")
      ),
      false,
    );
  } finally {
    console.error = originalError;
    await Deno.remove(dir, { recursive: true });
  }
});
