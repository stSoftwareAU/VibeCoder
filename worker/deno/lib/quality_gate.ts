/**
 * Quality gate orchestration (Issue #917).
 *
 * Orchestrates running quality checks (deno test/lint/check, mermaid,
 * markdownlint) in parallel or sequential mode. This
 * replaces the orchestration logic from quality.sh with a Deno TypeScript
 * implementation. Bash linting is delegated to each target repo's own CI
 * (Issue #3129), so the worker no longer runs shellcheck here.
 *
 * Migrated from quality.sh as part of the incremental Deno migration (#896).
 *
 * Australian English spelling used throughout (behaviour, colour, etc.).
 */

import {
  completenessTestArgs,
  deriveCompletenessTestFiles,
} from "./completeness_checks.ts";
import type { Result } from "../types.ts";
import {
  type CheckResult,
  type CheckStatus,
  detectTool,
  formatSummary,
  type QualityOptions,
  recordCheck,
  type SummaryResult,
} from "./quality_helpers.ts";
import { recordFaultEvent } from "./fault_tolerance_counters.ts";
import { scanDirectoriesForHardcodedBranches } from "./hardcoded_branch_check.ts";
import { scanDirectoriesForDirectNeedsHuman } from "./needs_human_direct_label_check.ts";
import {
  GH_SPAWN_SCAN_DIRS,
  scanDirectoriesForGhSpawn,
} from "./gh_spawn_chokepoint_check.ts";
import {
  GIT_SPAWN_SCAN_DIRS,
  scanDirectoriesForGitSpawn,
} from "./git_spawn_chokepoint_check.ts";
import {
  scanDirectoriesForSpawnTimeout,
  SPAWN_TIMEOUT_SCAN_DIRS,
} from "./spawn_timeout_check.ts";
import {
  commandOutputWithTimeout,
  isCommandTimeoutError,
} from "./subprocess_timeout.ts";
import { scanDirectoriesForRedactInversion } from "./redact_truncate_order_check.ts";
import { scanDirectoriesForSharedTmpPath } from "./tmp_state_dir_check.ts";
import { scanDirectoriesForHomeWorkDir } from "./home_workdir_check.ts";
import { scanDirectoriesForGitRefArgv } from "./git_ref_argv_check.ts";
import {
  cachedPassAt,
  computeQualityInputDigest,
  computeWorkingTreeDigest,
  invalidate,
  recordPass,
} from "./quality_gate_cache.ts";
import { withCheckoutVibecoder } from "./checkout_vibecoder.ts";
import { scanWorkflowsForHygiene } from "./workflow_hygiene_check.ts";
import { runMermaidCheck } from "./mermaid_check.ts";
import { runMarkdownlintCheck } from "./markdownlint_check.ts";
import { runSemgrepCheck } from "./semgrep_check.ts";
import { runCheckovCheck } from "./checkov_check.ts";
import { runGitleaksCheck } from "./gitleaks_check.ts";
import { checkReleaseTagRuleset } from "./release_tag_ruleset_check.ts";
import {
  RELEASE_TAG_RULESET_PATH,
  RELEASE_TAG_RULESET_REPO,
} from "./release_tag_ruleset.ts";
import { posixSingleQuote } from "./shell_quote.ts";
import {
  summariseUnitTestPasses,
  unitTestPasses,
  type UnitTestPassOutcome,
  unitTestPassTranscript,
  unitTestStageVerdict,
} from "./unit_test_passes.ts";
import {
  budgetProvedPass,
  gitGuardShimOnPath,
  passesTimeBudget,
  type TimeBudgetReport,
} from "./unit_test_time_budget.ts";

/**
 * The environment the `deno test` stage runs with (Issue #891).
 *
 * Re-exported from where the two passes are built (Issue #940) — the scrub
 * and the passes that need it belong together, and the gate is where callers
 * already look for it.
 */
export { testStageEnv } from "./unit_test_passes.ts";

/** Result of a single check execution. */
export interface CheckExecutionResult {
  name: string;
  status: CheckStatus;
  output: string;
  /** Wall time this check took, in milliseconds (Issue #86). */
  durationMs?: number;
}

/**
 * Run a check thunk and stamp its wall duration onto the result, so the gate
 * summary can show where the ~6-minute in-container cost actually goes
 * (Issue #86). A thrown check is left for the caller's own handling.
 */
async function timed(
  check: () => Promise<CheckExecutionResult>,
): Promise<CheckExecutionResult> {
  const start = Date.now();
  const result = await check();
  return { ...result, durationMs: Date.now() - start };
}

/**
 * Called as each check settles so a caller can show progress while the gate
 * is still running (Issue #399).
 */
export type QualityProgressReporter = (line: string) => void;

/** Status glyphs for the streamed progress line. */
const PROGRESS_GLYPHS: Record<CheckStatus, string> = {
  PASSED: "✓",
  FAILED: "✗",
  SKIPPED: "-",
};

/**
 * Format the one-line progress record for a settled check (Issue #399).
 *
 * The gate used to print nothing at all until every check had finished, so an
 * agent driving it could not tell a slow run from a hung one — which is why
 * the `sleep`/`pgrep` poll loops existed. One line per settled check makes a
 * live run observable without waiting for the summary table.
 */
export function formatCheckProgress(result: CheckExecutionResult): string {
  const glyph = PROGRESS_GLYPHS[result.status] ?? "?";
  const duration = result.durationMs === undefined
    ? ""
    : ` (${(result.durationMs / 1000).toFixed(1)}s)`;
  return `  ${glyph} ${result.name}: ${result.status}${duration}`;
}

/** Report a settled check, swallowing nothing — a throwing reporter fails loud. */
function report(
  onProgress: QualityProgressReporter | undefined,
  result: CheckExecutionResult,
): void {
  onProgress?.(formatCheckProgress(result));
}

/** Result of the full quality gate run. */
export interface QualityGateResult {
  checks: CheckResult[];
  summary: SummaryResult;
  passed: boolean;
  /** Combined output from all checks for display. */
  output: string;
}

/** Configuration for running the quality gate. */
export interface QualityGateConfig {
  /**
   * Root directory of the project (defaults to cwd). Must be the repository
   * root: the `deno tests` cache key is the git working tree under it.
   */
  scriptDir: string;
  /** Deno worker directory. When omitted, Deno-specific checks are skipped. */
  denoDir?: string;
  /** Quality options (strict, sequential, validatePrompts). */
  options: QualityOptions;
  /**
   * Directory for the content-addressed check cache (Issue #86). Omitted, the
   * two expensive dimensions (deno test, deno check) run every time.
   */
  cacheDir?: string;
  /**
   * Called with one line per check as it settles (Issue #399), so a caller
   * can stream progress instead of printing nothing for minutes. Omitted,
   * the gate is silent until it finishes, exactly as before.
   */
  onProgress?: QualityProgressReporter;
}

/** One gate subprocess. Minutes, so a hang fails the gate instead of the run. */
export const QUALITY_COMMAND_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Run a subprocess command and capture output.
 *
 * A supplied `env` is the child's **whole** environment, not an overlay
 * (Issue #1098). `Deno.Command` merges `env` into the parent's by default, so
 * a variable the caller deliberately left out is still inherited — which made
 * the Issue #891 `CONFIG_PATH` scrub a no-op in the gate for as long as it has
 * existed. `deno test` kept receiving the container's config path, the suite
 * kept loading the operator's real `.config.json`, and tests that only ever
 * meant to read an empty config made live `gh` calls: one of them was killed
 * mid-flight and reported `gh command failed (exit 143)` as a code failure.
 * `clearEnv` makes the omission mean what the caller wrote.
 *
 * Returns the exit code and combined stdout/stderr. A timeout is exit 124,
 * never a zero exit.
 */
export async function runCommand(
  cmd: string[],
  options?: {
    cwd?: string;
    env?: Record<string, string>;
    timeoutMs?: number;
  },
): Promise<{ exitCode: number; output: string }> {
  const timeoutMs = options?.timeoutMs ?? QUALITY_COMMAND_TIMEOUT_MS;
  const executable = cmd[0] ?? "";
  let result: Deno.CommandOutput;
  try {
    result = await commandOutputWithTimeout(executable, {
      args: cmd.slice(1),
      cwd: options?.cwd,
      ...(options?.env === undefined
        ? {}
        : { env: options.env, clearEnv: true }),
      stdout: "piped",
      stderr: "piped",
      timeoutMs,
    });
  } catch (error) {
    if (isCommandTimeoutError(error)) {
      return { exitCode: 124, output: error.message };
    }
    throw error;
  }

  const stdout = new TextDecoder().decode(result.stdout);
  const stderr = new TextDecoder().decode(result.stderr);
  const output = stdout + (stderr ? "\n" + stderr : "");

  return { exitCode: result.code, output: output.trim() };
}

/**
 * Run the prompt placeholder validation check.
 */
async function runPromptPlaceholderCheck(
  config: QualityGateConfig,
  denoCmd: string,
): Promise<CheckExecutionResult> {
  const name = "prompt placeholders";
  const args = [
    "run",
    "--allow-env",
    "--allow-read",
    `${config.denoDir}/mod.ts`,
    "prompt-manager",
    "--operation",
    "validate-all",
    "--prompts-dir",
    `${config.scriptDir}/prompts`,
  ];

  const result = await runCommand([denoCmd, ...args]);
  if (result.exitCode === 0) {
    return { name, status: "PASSED", output: "prompt placeholders: PASSED" };
  }
  return {
    name,
    status: "FAILED",
    output:
      "prompt placeholders: FAILED\nSome templates are missing required placeholders.",
  };
}

/**
 * Run the benchmark audit check (Issue #970: rewritten in pure TypeScript,
 * replacing the deleted worker/shared/benchmark_audit.sh).
 *
 * Scans Deno _test.ts files for test names containing benchmark patterns
 * (e.g., "benchmark", "bench_"). Returns non-zero if violations are found.
 */
async function runBenchmarkAudit(
  config: QualityGateConfig,
): Promise<CheckExecutionResult> {
  const name = "benchmark audit";
  const denoTestDir = `${config.scriptDir}/worker/deno/tests`;

  try {
    await Deno.stat(denoTestDir);
  } catch {
    return { name, status: "SKIPPED", output: "deno test directory not found" };
  }

  const benchmarkPattern = /Deno\.test\s*\(\s*"[^"]*bench(?:mark|_)[^"]*"/i;
  const violations: string[] = [];

  for await (const entry of Deno.readDir(denoTestDir)) {
    if (!entry.isFile || !entry.name.endsWith("_test.ts")) continue;
    const filePath = `${denoTestDir}/${entry.name}`;
    const content = await Deno.readTextFile(filePath);
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line !== undefined && benchmarkPattern.test(line)) {
        violations.push(`VIOLATION: ${filePath}:${i + 1}: ${line.trim()}`);
      }
    }
  }

  if (violations.length === 0) {
    return { name, status: "PASSED", output: "benchmark audit: PASSED" };
  }

  const output = [
    ...violations,
    "",
    "Benchmarks must NOT be disguised as unit tests (Issue #583).",
    "Unit tests verify correctness; benchmarks measure performance.",
    "Move benchmark logic to dedicated benchmark files instead.",
  ].join("\n");

  return {
    name,
    status: "FAILED",
    output: `benchmark audit: FAILED\n${output}`,
  };
}

/**
 * Run the hardcoded branch name check (Issue #1182).
 *
 * Scans Deno lib/ and commands/ source files for hardcoded default branch
 * names that assume a specific branch convention. Legitimate uses must be
 * annotated with `// allow-hardcoded-branch`.
 */
async function runHardcodedBranchCheck(
  config: QualityGateConfig,
): Promise<CheckExecutionResult> {
  const name = "hardcoded branch names";
  const libDir = `${config.scriptDir}/worker/deno/lib`;
  const commandsDir = `${config.scriptDir}/worker/deno/commands`;

  let hasDirs = false;
  for (const dir of [libDir, commandsDir]) {
    try {
      const stat = await Deno.stat(dir);
      if (stat.isDirectory) hasDirs = true;
    } catch { /* directory doesn't exist */ }
  }

  if (!hasDirs) {
    return {
      name,
      status: "SKIPPED",
      output: "deno source directories not found",
    };
  }

  const result = await scanDirectoriesForHardcodedBranches([
    libDir,
    commandsDir,
  ]);

  if (result.violations.length === 0) {
    return {
      name,
      status: "PASSED",
      output:
        `hardcoded branch names: PASSED (${result.filesScanned} files scanned)`,
    };
  }

  const violationLines = result.violations.map(
    (v) => `VIOLATION: ${v.file}:${v.line}: ${v.content}`,
  );
  const output = [
    ...violationLines,
    "",
    "Hardcoded default branch names detected (Issue #1182).",
    "Default branches vary per repo — use dynamic detection instead.",
    "If this is a legitimate use, add '// allow-hardcoded-branch' to the line.",
  ].join("\n");

  return {
    name,
    status: "FAILED",
    output: `hardcoded branch names: FAILED\n${output}`,
  };
}

/**
 * Run the `needs-human` helper chokepoint check (Issue #2689).
 *
 * Scans Deno lib/ and commands/ source files for direct `needs-human`
 * label applications that bypass the `escalateToHuman` helper. Such a
 * call would re-introduce the silent-escalation regression class
 * (Issue #2202). The only permitted direct application is the helper
 * itself (see {@link NEEDS_HUMAN_ALLOWLIST}).
 */
/**
 * Completeness checks (Issue #1483) — the tree-scanning tests that assert
 * every new module, `VIBE_*` name, prompt and suite is registered. They
 * need only read and env access and run in seconds, so they report here,
 * first, rather than at the end of the full `deno tests` stage; a one-line
 * registration omission then costs seconds locally instead of a CI matrix.
 * The membership is derived from the tree by `completeness_checks.ts`.
 */
async function runCompletenessChecks(
  config: QualityGateConfig,
  denoCmd: string,
): Promise<CheckExecutionResult> {
  const name = "completeness checks";
  const denoDir = config.denoDir;
  if (!denoDir) {
    return {
      name,
      status: "SKIPPED",
      output: "deno source directory not found",
    };
  }

  const started = Date.now();
  let files: string[];
  try {
    files = await deriveCompletenessTestFiles(denoDir);
  } catch (error) {
    return {
      name,
      status: "FAILED",
      output: `completeness checks: could not derive the family: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  if (files.length === 0) {
    // An empty family is a broken derivation, never a pass.
    return {
      name,
      status: "FAILED",
      output: "completeness checks: no test file was derived from the tree",
    };
  }

  const result = await runCommand(
    [denoCmd, ...completenessTestArgs(files)],
    { cwd: denoDir },
  );
  const durationMs = Date.now() - started;
  const lines = result.output.split("\n");
  const tail = lines.slice(-40).join("\n");
  if (result.exitCode === 0) {
    return {
      name,
      status: "PASSED",
      output: `completeness checks: PASSED (${files.length} files, ${
        (durationMs / 1000).toFixed(1)
      }s)`,
      durationMs,
    };
  }
  return {
    name,
    status: "FAILED",
    output: `completeness checks: FAILED (${files.length} files) — a new ` +
      `module, VIBE_ name, prompt or suite is not registered; run ` +
      `\`deno task check:manifests\` for the full report\n${tail}`,
    durationMs,
  };
}

async function runNeedsHumanHelperCheck(
  config: QualityGateConfig,
): Promise<CheckExecutionResult> {
  const name = "needs-human chokepoint";
  const relDirs = ["worker/deno/lib", "worker/deno/commands"];

  let hasDirs = false;
  for (const relDir of relDirs) {
    try {
      const stat = await Deno.stat(`${config.scriptDir}/${relDir}`);
      if (stat.isDirectory) hasDirs = true;
    } catch { /* directory doesn't exist */ }
  }

  if (!hasDirs) {
    return {
      name,
      status: "SKIPPED",
      output: "deno source directories not found",
    };
  }

  const result = await scanDirectoriesForDirectNeedsHuman(
    config.scriptDir,
    relDirs,
  );

  if (result.violations.length === 0) {
    return {
      name,
      status: "PASSED",
      output:
        `needs-human chokepoint: PASSED (${result.filesScanned} files scanned)`,
    };
  }

  const violationLines = result.violations.map(
    (v) =>
      `VIOLATION: ${v.file}:${v.line}: ${v.text}  (matched /${v.pattern}/)`,
  );
  const output = [
    ...violationLines,
    "",
    "Direct `needs-human` label applications detected outside the",
    "`escalateToHuman` helper (Issue #2202). Route the call through",
    "`worker/deno/lib/needs_human_escalation.ts` so an explanation",
    "comment is always posted in the same run.",
  ].join("\n");

  return {
    name,
    status: "FAILED",
    output: `needs-human chokepoint: FAILED\n${output}`,
  };
}

/** The environment whose PATH holds this checkout's `vibecoder` binary. */
async function checkoutVibecoderEnv(
  scriptDir: string,
): Promise<Record<string, string>> {
  const env = Deno.env.toObject();
  try {
    await Deno.stat(`${scriptDir}/container/vibecoder/Cargo.toml`);
  } catch (error) {
    // Not a checkout of the crate: the binary on PATH is the only one.
    if (error instanceof Deno.errors.NotFound) return env;
    throw error;
  }
  return await withCheckoutVibecoder(env, scriptDir);
}

/** What one Rust-backed spawn check scans and says. */
interface SpawnGateCheck {
  name: string;
  relDirs: readonly string[];
  scan: (
    repoRoot: string,
    relDirs: readonly string[],
    env: Record<string, string>,
  ) => Promise<{
    filesScanned: number;
    found: { file: string; line: number; text: string }[];
  }>;
  /** Printed below the violations. */
  help: string[];
}

/**
 * Run one spawn check. A failed build, a missing binary or a scan fault is
 * FAILED with its reason: an unscanned tree never passes.
 */
async function runSpawnGateCheck(
  config: QualityGateConfig,
  vibecoderEnv: () => Promise<Record<string, string>>,
  { name, relDirs, scan, help }: SpawnGateCheck,
): Promise<CheckExecutionResult> {
  let hasDirs = false;
  for (const relDir of relDirs) {
    try {
      const stat = await Deno.stat(`${config.scriptDir}/${relDir}`);
      if (stat.isDirectory) hasDirs = true;
    } catch { /* directory doesn't exist */ }
  }

  if (!hasDirs) {
    return {
      name,
      status: "SKIPPED",
      output: "deno source directories not found",
    };
  }

  let result: Awaited<ReturnType<SpawnGateCheck["scan"]>>;
  try {
    result = await scan(config.scriptDir, relDirs, await vibecoderEnv());
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return { name, status: "FAILED", output: `${name}: FAILED\n${why}` };
  }

  if (result.found.length === 0) {
    return {
      name,
      status: "PASSED",
      output: `${name}: PASSED (${result.filesScanned} files scanned)`,
    };
  }

  const output = [
    ...result.found.map((v) => `VIOLATION: ${v.file}:${v.line}: ${v.text}`),
    "",
    ...help,
  ].join("\n");

  return { name, status: "FAILED", output: `${name}: FAILED\n${output}` };
}

/**
 * Run the `gh` spawn chokepoint check (Issue #3703).
 *
 * Scans Deno lib/, commands/ and setup/ source files (Issue #1259) for a
 * direct `new Deno.Command("gh", …)`. Such a spawn bypasses both the per-run
 * write-repo allowlist and the audit journal, which is exactly how ~20
 * modules had drifted away from the documented chokepoint. The only
 * permitted spawn is the chokepoint itself (`worker/deno/lib/gh_spawn.ts`).
 *
 * A spawn whose binary is a variable counts too (Issue #1227): five modules
 * wrote `new Deno.Command(cmd[0]!, …)` and were handed `["gh", …]` by their
 * callers, so they spawned `gh` while this check reported a clean tree.
 */
function runGhSpawnChokepointCheck(
  config: QualityGateConfig,
  vibecoderEnv: () => Promise<Record<string, string>>,
): Promise<CheckExecutionResult> {
  return runSpawnGateCheck(config, vibecoderEnv, {
    name: "gh spawn chokepoint",
    relDirs: GH_SPAWN_SCAN_DIRS,
    scan: async (root, dirs, env) => {
      const result = await scanDirectoriesForGhSpawn(root, dirs, env);
      return { filesScanned: result.filesScanned, found: result.violations };
    },
    help: [
      "`gh` subprocess spawns detected outside the shared chokepoint",
      "(Issue #3703), directly or through a variable (Issue #1378). Such a",
      "spawn skips the per-run write-repo allowlist and the audit journal.",
      "Route the call through `spawnGh`/`runGhOrThrow` in",
      "`worker/deno/lib/gh_spawn.ts` instead.",
      "",
      "A spawn whose binary is a variable (`new Deno.Command(cmd[0]!, …)`) in a",
      "module that names `gh` in an argv literal counts too (Issue #1227) —",
      "delegate `gh` to the chokepoint and spawn other binaries directly.",
    ],
  });
}

/**
 * Run the redact-before-truncate order check (Issue #1257).
 *
 * Scans Deno lib/ and commands/ source files for a truncation nested inside a
 * redaction call — `redactSecrets(truncateLogTail(log, maxBytes))` and the
 * `.slice()` variants. `SECURITY.md` requires the opposite order: cutting
 * first splits a credential, and the fragment left in the kept text matches no
 * signature rule on the later pass. Fourteen sinks had drifted into the
 * inversion, two of them documenting it as deliberate.
 */
async function runRedactTruncateOrderCheck(
  config: QualityGateConfig,
): Promise<CheckExecutionResult> {
  const name = "redact before truncate";
  const relDirs = ["worker/deno/lib", "worker/deno/commands"];

  let hasDirs = false;
  for (const relDir of relDirs) {
    try {
      const stat = await Deno.stat(`${config.scriptDir}/${relDir}`);
      if (stat.isDirectory) hasDirs = true;
    } catch { /* directory doesn't exist */ }
  }

  if (!hasDirs) {
    return {
      name,
      status: "SKIPPED",
      output: "deno source directories not found",
    };
  }

  const result = await scanDirectoriesForRedactInversion(
    config.scriptDir,
    relDirs,
  );

  if (result.violations.length === 0) {
    return {
      name,
      status: "PASSED",
      output:
        `redact before truncate: PASSED (${result.filesScanned} files scanned)`,
    };
  }

  const output = [
    ...result.violations.map(
      (v) => `VIOLATION: ${v.file}:${v.line}: ${v.text}`,
    ),
    "",
    "A truncation runs inside a redaction call (Issue #1257). Cutting first",
    "splits a credential — most damagingly a PEM block, whose END marker",
    "falls past the cut — and the fragment matches no rule on the later pass.",
    "",
    "Redact the whole text first: use `redactedTail`/`redactedHead`/",
    "`redactedLineTail`/`redactedLogTail` from",
    "`worker/deno/lib/redacted_text.ts`, or call `redactSecrets()` on the",
    "untruncated text and cut its result.",
  ].join("\n");

  return {
    name,
    status: "FAILED",
    output: `redact before truncate: FAILED\n${output}`,
  };
}

/**
 * Run the `git` spawn chokepoint check (Issue #1214).
 *
 * Scans Deno lib/, commands/ and setup/ source files (Issue #1259) for a
 * direct `new Deno.Command("git", …)`. Such a spawn bypasses the timeout, the audit
 * journal and the work-volume fault detector that `runGitCommand` owns — the
 * unpushed-work rescue in `stale_workdir.ts` was pushing to a remote outside
 * all three. The only permitted spawn is the chokepoint itself
 * (`worker/deno/lib/git_timeout.ts`).
 *
 * A spawn whose binary is a variable counts too (Issue #1227) — three further
 * modules named `git` only in the argv they passed to their own runner.
 */
function runGitSpawnChokepointCheck(
  config: QualityGateConfig,
  vibecoderEnv: () => Promise<Record<string, string>>,
): Promise<CheckExecutionResult> {
  return runSpawnGateCheck(config, vibecoderEnv, {
    name: "git spawn chokepoint",
    relDirs: GIT_SPAWN_SCAN_DIRS,
    scan: async (root, dirs, env) => {
      const result = await scanDirectoriesForGitSpawn(root, dirs, env);
      return { filesScanned: result.filesScanned, found: result.violations };
    },
    help: [
      "`git` subprocess spawns detected outside the shared chokepoint",
      "(Issue #1214), directly or through a variable (Issue #1378). Such a",
      "spawn has no timeout, so a stalled remote hangs the worker, and a",
      "mutation never reaches the audit journal. Route the call through",
      "`runGitCommand`/`runGitCommandChecked` in",
      "`worker/deno/lib/git_timeout.ts` instead.",
      "",
      "A spawn whose binary is a variable (`new Deno.Command(call.bin, …)`) in a",
      "module that names `git` in an argv literal counts too (Issue #1227) —",
      "delegate `git` to the chokepoint and spawn other binaries directly.",
      "",
      "So does a generic argv pass-through runner that spawns the head of a",
      "caller's argv (Issue #1553): its callers are in other modules, so the",
      "gate cannot see whether one hands it `git`. Delegate with",
      '`if (cmd[0] === "git") return await runGitArgv(cmd);`.',
    ],
  });
}

/**
 * Run the spawn-timeout check (Issue #4248).
 *
 * A `new Deno.Command` with no `signal`, outside the chokepoint modules, or a
 * `runWithTimeout` call with no `timeoutMs`, fails the gate.
 */
function runSpawnTimeoutCheck(
  config: QualityGateConfig,
  vibecoderEnv: () => Promise<Record<string, string>>,
): Promise<CheckExecutionResult> {
  return runSpawnGateCheck(config, vibecoderEnv, {
    name: "spawn timeout",
    relDirs: SPAWN_TIMEOUT_SCAN_DIRS,
    scan: async (root, dirs, env) => {
      const result = await scanDirectoriesForSpawnTimeout(root, dirs, env);
      return { filesScanned: result.filesScanned, found: result.offences };
    },
    help: [
      "A subprocess spawn has no explicit timeout (Issue #4248). Pass `signal`",
      "to `new Deno.Command`, or `timeoutMs` to `runWithTimeout`.",
    ],
  });
}

/**
 * Run the host work-dir guard check (Issue #135, parent #118).
 *
 * Scans the Deno source tree (tests excluded — fixtures legitimately build
 * these paths) for constructions of a work-dir path
 * (`…/auto-issue-work`) from `HOME`/`USERPROFILE` or any other base outside
 * the explicit, commented allowlist in `home_workdir_check.ts`. A new
 * HOME-derived default would silently recreate a stray `~/auto-issue-work`
 * on the host — the regression class Issues #131/#132/#133 removed.
 */
async function runHomeWorkDirGuardCheck(
  config: QualityGateConfig,
): Promise<CheckExecutionResult> {
  const name = "host work-dir guard";
  const relDirs = ["worker/deno"];

  let hasDirs = false;
  for (const relDir of relDirs) {
    try {
      const stat = await Deno.stat(`${config.scriptDir}/${relDir}`);
      if (stat.isDirectory) hasDirs = true;
    } catch { /* directory doesn't exist */ }
  }

  if (!hasDirs) {
    return {
      name,
      status: "SKIPPED",
      output: "deno source directories not found",
    };
  }

  const result = await scanDirectoriesForHomeWorkDir(
    config.scriptDir,
    relDirs,
  );

  if (result.violations.length === 0 && result.staleAllowlist.length === 0) {
    // Issue #883: an allowlist entry whose file is gone is reported, not
    // fatal. It cannot mask a violation — there is no file to construct a
    // work dir in — and failing over it cost #805 two runs and #808 two more,
    // none of which had changed anything wrong. The note keeps it visible so
    // the entry still gets trimmed.
    const note = result.orphanedAllowlist.length === 0 ? "" : "\n" + [
      ...result.orphanedAllowlist.map((s) => `ORPHANED ALLOWLIST: ${s}`),
      "These entries name files that no longer exist. They cannot hide a",
      "violation, so they do not fail the gate — trim them when convenient.",
    ].join("\n");
    return {
      name,
      status: "PASSED",
      output:
        `host work-dir guard: PASSED (${result.filesScanned} files scanned)${note}`,
    };
  }

  const output = [
    ...result.violations.map(
      (v) => `VIOLATION: ${v.file}:${v.line}: ${v.text}`,
    ),
    ...result.staleAllowlist.map((s) => `STALE ALLOWLIST: ${s}`),
    "",
    "A work-dir path (…/auto-issue-work) is being built from HOME/USERPROFILE",
    "(or another base) outside the commented allowlist (Issue #135, parent",
    "#118). Such a default silently creates a stray work dir under the host's",
    "home. Read WORK_DIR (exported by the run driver, Issue #4370) or",
    "take an explicit work dir; if the site is genuinely legitimate, add it to",
    "HOME_WORKDIR_ALLOWLIST in worker/deno/lib/home_workdir_check.ts with a",
    "comment saying why.",
  ].join("\n");

  return {
    name,
    status: "FAILED",
    output: `host work-dir guard: FAILED\n${output}`,
  };
}

/**
 * Run the shared-tmp state directory check (Issue #1242, SEC-1215-06).
 *
 * Scans the Deno source tree for a worker state directory composed from the
 * host's shared temporary root by hand — the residual class Issue #1215 left
 * behind in the label cache, the MCP config, the audit journal, the repo
 * failure counters and the browser profile. Such a path is the same for every
 * account on the host, so whoever creates it first owns what the worker later
 * reads back.
 */
async function runTmpStateDirCheck(
  config: QualityGateConfig,
): Promise<CheckExecutionResult> {
  const name = "tmp state dir chokepoint";
  const relDirs = [
    "worker/deno/lib",
    "worker/deno/commands",
    "worker/deno/setup",
  ];

  let hasDirs = false;
  for (const relDir of relDirs) {
    try {
      const stat = await Deno.stat(`${config.scriptDir}/${relDir}`);
      if (stat.isDirectory) hasDirs = true;
    } catch { /* directory doesn't exist */ }
  }
  if (!hasDirs) {
    return {
      name,
      status: "SKIPPED",
      output: "deno source directories not found",
    };
  }

  const result = await scanDirectoriesForSharedTmpPath(
    config.scriptDir,
    relDirs,
  );
  if (result.violations.length === 0) {
    return {
      name,
      status: "PASSED",
      output:
        `tmp state dir chokepoint: PASSED (${result.filesScanned} files scanned)`,
    };
  }

  const output = [
    ...result.violations.map((v) =>
      `VIOLATION: ${v.file}:${v.line}: ${v.text}`
    ),
    "",
    "A worker state directory is built from the shared temporary root by hand",
    "(Issue #1242, CWE-377). That path is identical for every account on the",
    "host, so a local user can create it first and own what the worker reads",
    "back. Compose it with `sharedTmpStateDir(<name>)` from",
    "`worker/deno/lib/private_cache_dir.ts`, create it with `ensureStateDir`",
    "and act on the trust verdict it returns.",
  ].join("\n");

  return {
    name,
    status: "FAILED",
    output: `tmp state dir chokepoint: FAILED\n${output}`,
  };
}

async function runGitRefArgvCheck(
  config: QualityGateConfig,
): Promise<CheckExecutionResult> {
  const name = "git ref chokepoint";
  const relDirs = ["worker/deno/lib", "worker/deno/commands"];

  let hasDirs = false;
  for (const relDir of relDirs) {
    try {
      const stat = await Deno.stat(`${config.scriptDir}/${relDir}`);
      if (stat.isDirectory) hasDirs = true;
    } catch { /* directory doesn't exist */ }
  }
  if (!hasDirs) {
    return {
      name,
      status: "SKIPPED",
      output: "deno source directories not found",
    };
  }

  const result = await scanDirectoriesForGitRefArgv(config.scriptDir, relDirs);
  if (result.violations.length === 0) {
    return {
      name,
      status: "PASSED",
      output:
        `git ref chokepoint: PASSED (${result.filesScanned} files scanned)`,
    };
  }
  const output = [
    ...result.violations.map((v) =>
      `VIOLATION: ${v.file}:${v.line}: ${v.text}`
    ),
    "",
    "A PR head branch name reached a git ref argument inline (Issue #12,",
    "CWE-88). A dash-leading branch (e.g. `--upload-pack=…`) would be parsed",
    "as an option, not a ref. Route it through the builders in",
    "`worker/deno/lib/git_ref_args.ts` (buildFetchArgs / buildPullArgs /",
    "buildCheckoutArgs / buildCheckoutNewBranchArgs), which validate the ref",
    "and insert `--end-of-options`.",
  ].join("\n");
  return {
    name,
    status: "FAILED",
    output: `git ref chokepoint: FAILED\n${output}`,
  };
}

/**
 * Run the workflow-hygiene check (Issue #3716).
 *
 * Two static invariants over `.github/workflows`: every multi-line `run:`
 * block opens with `set -euo pipefail` (so a failing command mid-block
 * cannot be silently ignored), and a pinned action SHA carries the same
 * version comment everywhere it appears (so the comment stays a usable
 * review signal).
 */
async function runWorkflowHygieneCheck(
  config: QualityGateConfig,
): Promise<CheckExecutionResult> {
  const name = "workflow hygiene";

  const result = await scanWorkflowsForHygiene(config.scriptDir);

  if (result.filesScanned === 0) {
    return { name, status: "SKIPPED", output: "no workflow files found" };
  }

  if (result.violations.length === 0) {
    return {
      name,
      status: "PASSED",
      output:
        `workflow hygiene: PASSED (${result.filesScanned} workflows scanned)`,
    };
  }

  const output = [
    ...result.violations.map(
      (v) => `VIOLATION: ${v.file}:${v.line}: ${v.detail}`,
    ),
    "",
    "Workflow hygiene defects detected (Issue #3716). Every multi-line",
    "`run:` block must open with `set -euo pipefail`, and one pinned SHA",
    "must carry one version comment everywhere it appears.",
  ].join("\n");

  return {
    name,
    status: "FAILED",
    output: `workflow hygiene: FAILED\n${output}`,
  };
}

/**
 * Build the bash script the config integration smoke test runs.
 */
export function configSmokeScript(scriptDir: string, denoCmd: string): string {
  // Issue #97: the retired `config_defaults.sh` shim used to seed these arrays
  // before the load-config output was eval'd. Initialise them inline instead.
  // The invariant is that load-config *populates* REPOS and *assigns*
  // ALLOWED_AUTHORS, possibly to `()` because `allowed_authors` is optional
  // since #1066. So ALLOWED_AUTHORS is seeded with a sentinel and the check
  // fails only if the sentinel survives (Issue #3490).
  const unsetSentinel = "__vibe_unset_sentinel__";
  return `
    set -euo pipefail
    REPOS=()
    ALLOWED_AUTHORS=(${posixSingleQuote(unsetSentinel)})
    ISSUE_LABELS=()
    _output=$(cd ${posixSingleQuote(scriptDir)} && ${
    posixSingleQuote(denoCmd)
  } run --allow-read --allow-env worker/deno/mod.ts load-config 2>/dev/null) || true
    if [[ -n "$_output" ]]; then
        eval "$_output"
    fi
    if [[ \${#REPOS[@]} -eq 0 ]]; then
        echo 'FAIL: REPOS is empty after loading config — load-config output did not populate REPOS'
        exit 1
    fi
    if [[ \${#ALLOWED_AUTHORS[@]} -eq 1 && "\${ALLOWED_AUTHORS[0]}" == ${
    posixSingleQuote(unsetSentinel)
  } ]]; then
        echo 'FAIL: ALLOWED_AUTHORS was not assigned after loading config — load-config output did not set ALLOWED_AUTHORS'
        exit 1
    fi
    echo "OK: \${#REPOS[@]} repo(s), \${#ALLOWED_AUTHORS[@]} author(s)"
  `;
}

/**
 * Run the config integration smoke test.
 */
async function runConfigSmokeTest(
  config: QualityGateConfig,
  denoCmd: string,
): Promise<CheckExecutionResult> {
  const name = "config integration";

  // Check if .config.json exists
  try {
    await Deno.stat(`${config.scriptDir}/.config.json`);
  } catch {
    return {
      name,
      status: "SKIPPED",
      output:
        "config integration: SKIPPED (deno or .config.json not available)",
    };
  }

  const script = configSmokeScript(config.scriptDir, denoCmd);

  const result = await runCommand(["bash", "-c", script]);
  if (result.exitCode === 0) {
    return {
      name,
      status: "PASSED",
      output: `config integration: PASSED (${result.output.trim()})`,
    };
  }
  return {
    name,
    status: "FAILED",
    output: `config integration: FAILED\n${result.output}`,
  };
}

/**
 * Run source target validation.
 *
 * Scans all .sh files for source directives and verifies targets exist.
 * Uses Deno file I/O for reliable cross-platform parsing.
 */
async function runSourceTargetCheck(
  config: QualityGateConfig,
): Promise<CheckExecutionResult> {
  const name = "source targets";

  // Find all .sh files
  const findResult = await runCommand([
    "find",
    config.scriptDir,
    "-name",
    "*.sh",
    "-not",
    "-path",
    "*/node_modules/*",
    "-not",
    "-path",
    "*/.git/*",
    "-type",
    "f",
  ]);

  const files = findResult.output.split("\n").filter((f) => f.trim());
  if (files.length === 0) {
    return {
      name,
      status: "SKIPPED",
      output: "source target validation: SKIPPED (no .sh files found)",
    };
  }

  let failures = 0;
  let checked = 0;
  const errors: string[] = [];

  // Pattern to match source/dot directives: source "path" or . "path"
  const sourcePattern = /^\s*(source|\.) +(.+)/;

  for (const file of files) {
    let content: string;
    try {
      content = await Deno.readTextFile(file);
    } catch {
      continue;
    }

    const lines = content.split("\n");
    for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
      const line = lines[lineIdx]!;

      // Skip shellcheck directives and skip markers
      if (line.includes("shellcheck") || line.includes("# skip")) continue;

      const match = sourcePattern.exec(line);
      if (!match) continue;

      // Extract and clean target path
      let target = match[2]!;
      // Remove trailing comments
      target = target.replace(/#.*/, "").trim();
      // Remove quotes
      target = target.replace(/["']/g, "");

      // Skip variable expansions — we can only validate literal paths
      if (target.includes("$") || target.includes("`")) continue;
      if (!target) continue;

      checked++;
      const lineno = lineIdx + 1;

      // Check if file exists (absolute or relative to the file's directory)
      let exists = false;
      try {
        await Deno.stat(target);
        exists = true;
      } catch {
        // Try relative path
        const dir = file.substring(0, file.lastIndexOf("/"));
        try {
          await Deno.stat(`${dir}/${target}`);
          exists = true;
        } catch {
          // Does not exist
        }
      }

      if (!exists) {
        errors.push(
          `${file}:${lineno} sources '${target}' which does not exist`,
        );
        failures++;
      }
    }
  }

  if (failures > 0) {
    return {
      name,
      status: "FAILED",
      output: [
        ...errors,
        `source target validation: FAILED (${failures} missing target(s) in ${checked} checked)`,
      ].join("\n"),
    };
  }

  return {
    name,
    status: "PASSED",
    output: `source target validation: PASSED (${checked} targets checked)`,
  };
}

/**
 * Run the mermaid quality check (Issue #1683).
 *
 * Validates every Mermaid block in every `.md` file in the repository so
 * syntax regressions like Issue #1663 are caught before they ship. The
 * check is fast and dependency-free — no Node/Mermaid toolchain
 * required — so it never SKIPS in normal runs.
 */
async function runMermaidQualityCheck(
  config: QualityGateConfig,
): Promise<CheckExecutionResult> {
  const result = await runMermaidCheck(config.scriptDir);
  return {
    name: "mermaid",
    status: result.status,
    output: result.output,
  };
}

/**
 * Run the markdownlint quality check (Issue #1685).
 *
 * Drives `markdownlint-cli2` against the published Markdown set
 * (AGENTS.md, README.md, SECURITY.md, docs/**\/*.md) using the rule
 * selection in `.markdownlint-cli2.jsonc`. Catches structural defects
 * the mermaid (#1683) check misses. Returns
 * SKIPPED when no markdownlint-cli2 binary is available, and also when the
 * repo configures no `globs` (Issue #4438); strict mode promotes SKIPPED to
 * FAILED.
 */
async function runMarkdownlintQualityCheck(
  config: QualityGateConfig,
): Promise<CheckExecutionResult> {
  const result = await runMarkdownlintCheck(config.scriptDir);
  return {
    name: "markdownlint",
    status: result.status,
    output: result.output,
  };
}

/**
 * Run the semgrep SAST check over the branch's changed files (Issue #559).
 *
 * `semgrep ci --config p/default --no-suppress-errors` blocks the PR, but
 * nothing ran it locally, so an agent's first sight of a SAST finding was a
 * red PR. This runs the same ruleset over the changed-file set only. SKIPPED —
 * loudly, with the reason — when semgrep is unavailable; strict mode promotes
 * that to FAILED.
 */
async function runSemgrepQualityCheck(
  config: QualityGateConfig,
): Promise<CheckExecutionResult> {
  const result = await runSemgrepCheck(config.scriptDir);
  return { name: "semgrep", status: result.status, output: result.output };
}

/**
 * Local Checkov scan (Issue #3972) — the same CI-pinned CloudFormation scan
 * the blocking `checkov.yml` PR check runs, so a template finding is met before
 * the push rather than after it. SKIPPED loudly, with the reason, when no
 * pinned checkov is reachable; strict mode promotes that to FAILED.
 */
async function runCheckovQualityCheck(
  config: QualityGateConfig,
): Promise<CheckExecutionResult> {
  const result = await runCheckovCheck(config.scriptDir);
  return { name: "checkov", status: result.status, output: result.output };
}

/**
 * Local gitleaks scan (Issue #5121) — the same commit-range scan the blocking
 * `gitleaks / gitleaks` PR check runs, so a committed secret is met before the
 * push rather than after it. SKIPPED loudly, with the reason, when no pinned
 * gitleaks is reachable on a host; FAILED inside the fleet image, which bakes
 * it in.
 */
async function runGitleaksQualityCheck(
  config: QualityGateConfig,
): Promise<CheckExecutionResult> {
  const result = await runGitleaksCheck(config.scriptDir);
  return { name: "gitleaks", status: result.status, output: result.output };
}

/**
 * Whether a committed ruleset payload is present in this checkout.
 *
 * Only a genuine absence answers `false` — the worker's gate runs over
 * monitored repositories that carry no payload, and those have nothing to
 * reconcile. Anything else (a permission error, an I/O fault) propagates
 * rather than silently dropping the check from the run.
 */
async function payloadExists(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

/**
 * Reconcile the applied release-tag ruleset against the committed payload
 * (Issue #1049).
 *
 * `infra/rulesets/release-tags.json` called itself the source of truth for the
 * tag ruleset and nothing compared it against GitHub, so the applied ruleset
 * sat without its `update` rule — a released tag could still be fast-forwarded
 * onto a later commit — and the gate stayed green.
 *
 * SKIPPED, never FAILED, without a credential holding `administration:read`:
 * a check that goes red on every fork is a check that gets disabled. Strict
 * mode promotes that skip, the same as every other credential-dependent check.
 */
export async function runReleaseTagRulesetQualityCheck(
  config: QualityGateConfig,
  repo: string,
  reconcile: typeof checkReleaseTagRuleset = checkReleaseTagRuleset,
): Promise<CheckExecutionResult> {
  const name = "release-tag ruleset";
  try {
    const result = await reconcile({ repo, root: config.scriptDir });
    const status: CheckStatus = result.status === "ok"
      ? "PASSED"
      : result.status === "skipped"
      ? "SKIPPED"
      : "FAILED";
    return { name, status, output: `[${name}] ${result.message}` };
  } catch (error) {
    // Never swallowed: an unrecognised failure is a red check, not a pass.
    const message = error instanceof Error ? error.message : String(error);
    return {
      name,
      status: "FAILED",
      output: `[${name}] could not be reconciled — ${message}`,
    };
  }
}

/**
 * The `deno tests` cache key (Issue #3392): the whole working tree, not just
 * `.ts`. Null (caching off) when no cache dir is set, so a host dev run pays
 * nothing.
 */
export async function denoTestsDigest(
  config: QualityGateConfig,
): Promise<string | null> {
  return config.cacheDir
    ? await computeWorkingTreeDigest(config.scriptDir)
    : null;
}

/**
 * The `deno type check` cache key. `deno check` type-checks every `.ts` file
 * under `worker/deno`, tests included. Those tests import `.ts` files outside
 * `worker/deno` (`.claude/skills/review-fleet-prs/scripts/*.ts`), and
 * `deno test` runs with `--no-check`, so a stale PASS here goes red only in CI. The key is therefore
 * the working tree as git sees it plus the `.ts` digest (which also covers
 * ignored `.ts` files under `worker/deno`). Null (caching off) when no cache
 * dir is set or either half cannot be computed.
 */
export async function denoCheckDigest(
  config: QualityGateConfig,
): Promise<string | null> {
  if (!config.cacheDir) return null;
  const tree = await computeWorkingTreeDigest(config.scriptDir);
  const sources = await computeQualityInputDigest(config.denoDir ?? ".");
  return tree === null || sources === null ? null : `${tree}+${sources}`;
}

/**
 * Run the unit suite as two `deno test` passes (Issue #940).
 *
 * One sequential invocation took 42+ minutes on a 10-core host against a
 * 45-minute phase budget, so issues died here having changed nothing wrong
 * (#805 twice, #808). The parallel-safe files now run under `--parallel` and
 * the 97 process-state mutators (#880) run serially afterwards.
 *
 * The pair is one check. `PASSED` needs both passes green; either one red is
 * `FAILED`, with that pass's output. The fast pass runs first and a failure
 * stops the pair, so the common red is reported in minutes rather than after
 * the slow pass has also finished — and the pass that never ran says so,
 * rather than looking like a pass that passed.
 *
 * Exported for tests. `env` is the environment the build and passes start from.
 */
export async function runDenoTests(
  config: QualityGateConfig,
  denoCmd: string,
  env: Record<string, string> = Deno.env.toObject(),
): Promise<CheckExecutionResult> {
  const name = "deno tests";
  // Content-addressed skip (Issue #86): reuse a cached PASS only when the
  // working tree as git sees it is identical to the last passing run (Issue
  // #3392: the tests read docs, prompts and workflows, not just .ts). The
  // digest is skipped entirely when caching is off, so a host dev run pays
  // nothing for it. It wraps the pair, not each pass — a cached PASS still
  // means "both passes passed on this input set".
  const digest = await denoTestsDigest(config);
  const cachedAt = await cachedPassAt(config.cacheDir, name, digest);
  if (cachedAt) {
    return {
      name,
      status: "PASSED",
      output:
        `Deno tests: PASSED (cached — inputs unchanged since ${cachedAt})`,
    };
  }

  // Issue #2642: each pass writes a JUnit report the time budget reads back.
  const junitDir = await Deno.makeTempDir({ prefix: "vibe_gate_junit_" });
  try {
    return await runUnitTestPasses(
      config,
      denoCmd,
      name,
      digest,
      junitDir,
      env,
    );
  } finally {
    await Deno.remove(junitDir, { recursive: true }).catch((error) =>
      console.warn(`Could not remove ${junitDir}: ${error}`)
    );
  }
}

/** The two passes, their verdict and the time budget over them. */
async function runUnitTestPasses(
  config: QualityGateConfig,
  denoCmd: string,
  name: string,
  digest: string | null,
  junitDir: string,
  env: Record<string, string>,
): Promise<CheckExecutionResult> {
  // Issue #6236: the tests run the binary this checkout builds.
  let testEnv: Record<string, string>;
  try {
    testEnv = await withCheckoutVibecoder(env, config.scriptDir);
  } catch (error) {
    await invalidate(config.cacheDir, name);
    const reason = error instanceof Error ? error.message : String(error);
    return { name, status: "FAILED", output: `${reason}\nDeno tests: FAILED` };
  }
  const passes = unitTestPasses({ denoCmd, env: testEnv, junitDir });
  const outcomes: UnitTestPassOutcome[] = [];
  const transcript: string[] = [];

  for (const pass of passes) {
    // A failed pass stops the pair: the remaining pass costs minutes and
    // cannot change the verdict.
    if (unitTestStageVerdict(outcomes).failedPass !== null) {
      outcomes.push({ pass, exitCode: null, durationMs: null });
      continue;
    }
    const startedAt = Date.now();
    const result = await runCommand([...pass.args], {
      cwd: config.denoDir,
      env: pass.env,
    });
    outcomes.push({
      pass,
      exitCode: result.exitCode,
      durationMs: Date.now() - startedAt,
    });
    // Issue #2430: a green pass says nothing beyond its summary line; a red
    // one reports in full.
    transcript.push(
      ...unitTestPassTranscript(pass.label, result.exitCode, result.output),
    );
  }

  const verdict = unitTestStageVerdict(outcomes);
  let budget: TimeBudgetReport = {
    warnings: [],
    exemptNotes: [],
    failedFiles: [],
    failures: [],
    unenforced: [],
  };
  if (verdict.status === "PASSED") {
    try {
      budget = await passesTimeBudget(
        passes.flatMap((pass) => pass.junitPath ? [pass.junitPath] : []),
        { gitGuardShim: await gitGuardShimOnPath(Deno.env.get("PATH")) },
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      budget = { ...budget, failures: [`FAIL: time budget: ${reason}`] };
    }
  }
  const body = [
    ...transcript,
    ...summariseUnitTestPasses(outcomes),
    // A green stage says one line about slow tests, not one per test
    // (Issue #2430); `deno task test:unit` lists them.
    ...(budget.warnings.length > 0
      ? [
        `${budget.warnings.length} unit test(s) over the one-second budget ` +
        `(Issue #2642) — \`deno task test:unit\` lists them`,
      ]
      : []),
    ...budget.unenforced,
    ...budget.failures,
  ].join("\n");

  if (verdict.status === "PASSED" && budget.failures.length > 0) {
    await invalidate(config.cacheDir, name);
    return {
      name,
      status: "FAILED",
      output: `${body}\nDeno tests: FAILED (unit-test time budget)`,
    };
  }
  if (verdict.status === "PASSED") {
    // Issue #2669: a pass that waived the budget is not cached.
    if (budgetProvedPass(budget)) {
      await recordPass(config.cacheDir, name, digest, isoNow());
    }
    return { name, status: "PASSED", output: `${body}\nDeno tests: PASSED` };
  }
  await invalidate(config.cacheDir, name);
  const which = verdict.failedPass === null
    ? ""
    : ` (${verdict.failedPass} pass)`;
  return {
    name,
    status: "FAILED",
    output: `${body}\nDeno tests: FAILED${which}`,
  };
}

/**
 * Run Deno lint.
 */
async function runDenoLint(
  config: QualityGateConfig,
  denoCmd: string,
): Promise<CheckExecutionResult> {
  const name = "deno lint";
  const result = await runCommand([denoCmd, "lint"], { cwd: config.denoDir });

  if (result.exitCode === 0) {
    return {
      name,
      status: "PASSED",
      output: `${result.output}\nDeno lint: PASSED`,
    };
  }
  return {
    name,
    status: "FAILED",
    output: `${result.output}\nDeno lint: FAILED`,
  };
}

/**
 * Run `deno fmt --check` (Issue #2940).
 *
 * `deno lint` was already enforced both locally and in CI, but the
 * formatter gate was not, so ordinary formatting drift (import ordering,
 * line wrapping) could merge unnoticed. This check fails when any file in
 * the Deno tree is not formatted to the configured style; the offending
 * paths are surfaced in the output.
 *
 * Scope, deliberately (Issue #1503): it runs from `config.denoDir`, so the
 * Deno tree is the formatter's whole remit. The Markdown under `docs/` and
 * at the repository root is hand-wrapped and checked by markdownlint's
 * structural rules instead — `deno fmt`'s Markdown rules would rewrap every
 * paragraph, turning a two-line doc edit into a 1,500-line diff.
 * CONTRIBUTING.md says so to contributors; this says so to the next reader
 * wondering why the docs are not in the gate's fmt run.
 */
export async function runDenoFmtCheck(
  config: QualityGateConfig,
  denoCmd: string,
): Promise<CheckExecutionResult> {
  const name = "deno fmt";
  const result = await runCommand([denoCmd, "fmt", "--check"], {
    cwd: config.denoDir,
  });

  if (result.exitCode === 0) {
    return {
      name,
      status: "PASSED",
      output: `${result.output}\nDeno fmt: PASSED`,
    };
  }
  return {
    name,
    status: "FAILED",
    output: `${result.output}\nDeno fmt: FAILED (run \`deno fmt\` to fix)`,
  };
}

// Issue #2569: check the whole tree via a recursive glob rather than just
// `mod.ts`. Checking only `mod.ts` type-checks the module graph reachable
// from `mod.ts`, so standalone entrypoints that nothing imports —
// `quality.ts` (the gate runner itself) and the `setup/` CLIs — were left
// unchecked or only covered incidentally via test imports. The glob is
// passed as a single literal argument so Deno expands it internally
// (recursively, including top-level files); a shell without `globstar`
// would otherwise miss the top-level entrypoints.
export async function runDenoCheck(
  config: QualityGateConfig,
  denoCmd: string,
): Promise<CheckExecutionResult> {
  const name = "deno type check";
  const digest = await denoCheckDigest(config);
  const cachedAt = await cachedPassAt(config.cacheDir, name, digest);
  if (cachedAt) {
    return {
      name,
      status: "PASSED",
      output:
        `Deno type check: PASSED (cached — inputs unchanged since ${cachedAt})`,
    };
  }
  const result = await runCommand(
    [denoCmd, "check", "**/*.ts"],
    { cwd: config.denoDir },
  );

  if (result.exitCode === 0) {
    await recordPass(config.cacheDir, name, digest, isoNow());
    return {
      name,
      status: "PASSED",
      output: `${result.output}\nDeno type check: PASSED`,
    };
  }
  await invalidate(config.cacheDir, name);
  return {
    name,
    status: "FAILED",
    output: `${result.output}\nDeno type check: FAILED`,
  };
}

/** ISO-8601 now, isolated so the cache stamp is easy to stub in tests. */
function isoNow(): string {
  return new Date().toISOString();
}

/**
 * Run a set of checks in parallel, collecting results as they complete.
 *
 * Uses Promise.allSettled() so that a single throwing check does not
 * abort all other checks (Issue #1168). Rejected checks are recorded
 * as FAILED with the error message. Each check is reported to `onProgress`
 * the moment it settles, not when the slowest one does (Issue #399).
 */
export async function runChecksParallel(
  checks: Array<() => Promise<CheckExecutionResult>>,
  onProgress?: QualityProgressReporter,
): Promise<CheckExecutionResult[]> {
  const settled = await Promise.allSettled(checks.map(async (check, index) => {
    try {
      const result = await timed(check);
      report(onProgress, result);
      return result;
    } catch (err) {
      report(onProgress, {
        name: `check-${index + 1}`,
        status: "FAILED",
        output: "",
      });
      throw err;
    }
  }));
  return settled.map((outcome, index) => {
    if (outcome.status === "fulfilled") {
      return outcome.value;
    }
    const reason = outcome.reason instanceof Error
      ? outcome.reason.message
      : String(outcome.reason);
    recordFaultEvent(
      "promise_settled_rejection",
      `Quality check ${index + 1} rejected: ${reason}`,
    );
    return {
      name: `check-${index + 1}`,
      status: "FAILED" as CheckStatus,
      output: `Check threw an unexpected error: ${reason}`,
    };
  });
}

/**
 * Run a set of checks sequentially, reporting each one as it finishes
 * (Issue #399) rather than only when the whole set is done.
 */
export async function runChecksSequential(
  checks: Array<() => Promise<CheckExecutionResult>>,
  onProgress?: QualityProgressReporter,
): Promise<CheckExecutionResult[]> {
  const results: CheckExecutionResult[] = [];
  for (const check of checks) {
    const result = await timed(check);
    report(onProgress, result);
    results.push(result);
  }
  return results;
}

/**
 * A FAILED or SKIPPED check's own output (Issues #1852, #3726).
 *
 * A FAILED check's output feeds the baseline comparison (Issue #1852); the
 * comparison never reads a passing check, and the combined `output` field
 * already carries everything for display. A SKIPPED check's output is the
 * reason it was skipped, which is the stage-outcome record an audit needs to
 * match a CI-only failure to a stage that did not run locally (Issue #3726).
 */
function recordedOutput(result: CheckExecutionResult): string | undefined {
  return result.status === "FAILED" || result.status === "SKIPPED"
    ? result.output
    : undefined;
}

/**
 * Run the full quality gate.
 *
 * Orchestrates all quality checks: pre-checks (sequential), then main checks
 * (parallel by default, sequential with --sequential flag).
 *
 * Returns the overall result including check statuses and summary.
 */
export async function runQualityGate(
  config: QualityGateConfig,
): Promise<Result<QualityGateResult>> {
  const checks: CheckResult[] = [];
  const allOutput: string[] = [];

  /** Keep a settled check's output, record it, and stream it (Issue #399). */
  const note = (result: CheckExecutionResult): void => {
    allOutput.push(result.output);
    recordCheck(checks, result.name, result.status, recordedOutput(result));
    report(config.onProgress, result);
  };

  allOutput.push("=== Running Quality Checks ===");
  config.onProgress?.("=== Running Quality Checks ===");

  // Detect tools
  const denoResult = await detectTool("deno");
  if (!denoResult.ok) {
    // Fail loud: four FAILED Deno checks with no stated reason cost a CI run
    // to diagnose (PR #888). Say why, in the gate output and on stderr.
    // Worded so `detectFailureCategory` reads it as `missing_tools` rather
    // than `unknown` (Issue #1852): a host without deno is the environment,
    // not the repository, and the pre-existing comparison must be able to
    // tell the two apart before it decides a run failed on someone else's
    // breakage.
    const why =
      `[quality-gate] deno is not installed or not in PATH: ${denoResult.error.message} — every Deno check is reported FAILED`;
    console.error(why);
    allOutput.push(why);
    config.onProgress?.(why);
    recordCheck(checks, "deno tests", "FAILED", why);
    recordCheck(checks, "deno lint", "FAILED", why);
    recordCheck(checks, "deno type check", "FAILED", why);
    recordCheck(checks, "deno fmt", "FAILED", why);
    const summary = formatSummary(checks, config.options.strict);
    return {
      ok: true,
      value: { checks, summary, passed: false, output: allOutput.join("\n") },
    };
  }
  const denoCmd = denoResult.value;

  // --- Pre-checks (sequential) ---

  // Prompt placeholders (only with --validate-prompts)
  if (config.options.validatePrompts && config.denoDir) {
    const placeholderResult = await runPromptPlaceholderCheck(config, denoCmd);
    note(placeholderResult);
  }

  // Benchmark audit
  note(await runBenchmarkAudit(config));

  // Hardcoded branch names (Issue #1182)
  note(await runHardcodedBranchCheck(config));

  // needs-human chokepoint (Issue #2689) — every `needs-human` label
  // application must route through the `escalateToHuman` helper.
  note(await runNeedsHumanHelperCheck(config));

  // The three spawn checks run in the Rust binary this checkout builds, built
  // once and only when there is something to scan.
  let spawnEnv: Promise<Record<string, string>> | undefined;
  const vibecoderEnv = () =>
    spawnEnv ??= checkoutVibecoderEnv(config.scriptDir);

  // gh spawn chokepoint (Issue #3703) — every `gh` subprocess must be
  // spawned by `gh_spawn.ts` so the write-repo allowlist and the audit
  // journal are unavoidable.
  note(await runGhSpawnChokepointCheck(config, vibecoderEnv));

  // git spawn chokepoint (Issue #1214) — every `git` subprocess must be
  // spawned by `git_timeout.ts` so the timeout and the audit journal are
  // unavoidable.
  note(await runGitSpawnChokepointCheck(config, vibecoderEnv));

  // spawn timeout (Issue #4248) — any subprocess with no explicit timeout
  // fails the gate.
  note(await runSpawnTimeoutCheck(config, vibecoderEnv));

  // redact before truncate (Issue #1257) — a size cap may not run inside a
  // redaction call, or the cut splits the credential the rules key on.
  note(await runRedactTruncateOrderCheck(config));

  // host work-dir guard (Issue #135, parent #118) — no source file may build
  // a work-dir path from HOME/USERPROFILE outside the commented allowlist,
  // so a host-side entry point can never grow back a ~/auto-issue-work
  // default.
  note(await runHomeWorkDirGuardCheck(config));

  // git ref chokepoint (Issue #12) — a PR head branch name must reach git
  // only through the ref-arg builders, never as an inline positional.
  note(await runGitRefArgvCheck(config));

  // shared-tmp state dir chokepoint (Issue #1242) — a worker state directory
  // under the host's temporary root must be composed by `sharedTmpStateDir`,
  // never by raw TMPDIR/`/tmp` interpolation.
  note(await runTmpStateDirCheck(config));

  // Workflow hygiene (Issue #3716) — strict-mode `run:` blocks and
  // consistent SHA/version pin comments across .github/workflows.
  note(await runWorkflowHygieneCheck(config));
  // Completeness checks (Issue #1483) — seconds, before anything slow.
  note(await runCompletenessChecks(config, denoCmd));

  // Config integration smoke test
  const configResult = await runConfigSmokeTest(config, denoCmd);
  note(configResult);
  if (configResult.status === "FAILED") {
    const summary = formatSummary(checks, config.options.strict);
    return {
      ok: true,
      value: { checks, summary, passed: false, output: allOutput.join("\n") },
    };
  }

  // Check deno dir exists
  let denoModuleExists = false;
  if (config.denoDir) {
    try {
      const stat = await Deno.stat(config.denoDir);
      denoModuleExists = stat.isDirectory;
    } catch (err) {
      // Directory does not exist — log for diagnostics (Issue #1168)
      console.warn(
        `[quality-gate] Deno directory not found at ${config.denoDir}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  // --- Main checks (parallel or sequential) ---
  const mainChecks: Array<() => Promise<CheckExecutionResult>> = [];

  // Source target validation
  mainChecks.push(() => runSourceTargetCheck(config));

  // Mermaid (Issue #1683) — validates every Mermaid block in every .md
  // file in the repo. No external toolchain required.
  mainChecks.push(() => runMermaidQualityCheck(config));

  // Markdownlint (Issue #1685) — drives markdownlint-cli2 against the
  // published Markdown set to catch structural defects (broken tables,
  // heading hierarchy, missing-space ATX headings) that the mermaid
  // check misses. Skipped when the linter
  // binary is not available locally.
  mainChecks.push(() => runMarkdownlintQualityCheck(config));

  // Semgrep (Issue #559) — the same `p/default` ruleset the blocking
  // `semgrep.yml` PR check runs, over the branch's changed files only, so a
  // SAST finding is met before the push rather than after it. Skipped loudly
  // when semgrep is unavailable.
  mainChecks.push(() => runSemgrepQualityCheck(config));

  // Local Checkov scan (Issue #3972) — only where the blocking `checkov.yml`
  // workflow exists, so the stage mirrors a check the repo actually runs.
  if (
    await payloadExists(`${config.scriptDir}/.github/workflows/checkov.yml`)
  ) {
    mainChecks.push(() => runCheckovQualityCheck(config));
  }

  // Local gitleaks scan (Issue #5121) — only where the blocking `gitleaks.yml`
  // workflow exists, so the stage mirrors a check the repo actually runs.
  if (
    await payloadExists(`${config.scriptDir}/.github/workflows/gitleaks.yml`)
  ) {
    mainChecks.push(() => runGitleaksQualityCheck(config));
  }

  // Release-tag ruleset reconciliation (Issue #1049) — only in a checkout that
  // carries the committed payload, so the worker's gate over a monitored repo
  // never compares that repo against this one's ruleset.
  if (await payloadExists(`${config.scriptDir}/${RELEASE_TAG_RULESET_PATH}`)) {
    mainChecks.push(() =>
      runReleaseTagRulesetQualityCheck(config, RELEASE_TAG_RULESET_REPO)
    );
  }

  // Keep the blanket ShellCheck scan out of quality_gate (Issue #3129): each
  // repo owns its CI flags and exclusions. The shared pre-push gate runs that
  // repo-specific policy only for affected scripts when CI's workflow is
  // supported, so a bare worker scan cannot drift from the target repo's rule.
  // A genuine CI ShellCheck failure is handled by ci_failure_classifier.ts.

  // Deno checks
  if (denoModuleExists) {
    mainChecks.push(() => runDenoTests(config, denoCmd));
    mainChecks.push(() => runDenoLint(config, denoCmd));
    mainChecks.push(() => runDenoCheck(config, denoCmd));
    // Issue #2940 — enforce formatting drift alongside lint/type-check.
    mainChecks.push(() => runDenoFmtCheck(config, denoCmd));
  }

  // Execute checks
  let mainResults: CheckExecutionResult[];
  if (config.options.sequential) {
    mainResults = await runChecksSequential(mainChecks, config.onProgress);
  } else {
    allOutput.push("");
    allOutput.push(
      "Running independent checks in parallel (Issue #625)...",
    );
    config.onProgress?.("Running independent checks in parallel...");
    mainResults = await runChecksParallel(mainChecks, config.onProgress);
  }

  // Record results, with a per-check duration line so the gate's cost is
  // visible (Issue #86) — the two heavy dimensions dominate, and a cached
  // skip shows as a few milliseconds.
  for (const result of mainResults) {
    allOutput.push(result.output);
    if (result.durationMs !== undefined) {
      allOutput.push(
        `  ⏱  ${result.name}: ${(result.durationMs / 1000).toFixed(1)}s`,
      );
    }
    recordCheck(checks, result.name, result.status, recordedOutput(result));
  }

  // Record skipped checks for missing tools. The reason is recorded as the
  // stage's output so the run's stage outcomes can say why (Issue #3726).
  if (!denoModuleExists) {
    const reason = "no Deno worker directory configured or found";
    recordCheck(checks, "deno tests", "SKIPPED", reason);
    recordCheck(checks, "deno lint", "SKIPPED", reason);
    recordCheck(checks, "deno type check", "SKIPPED", reason);
    recordCheck(checks, "deno fmt", "SKIPPED", reason);
  }

  const summary = formatSummary(checks, config.options.strict);
  return {
    ok: true,
    value: {
      checks,
      summary,
      passed: summary.passed,
      output: allOutput.join("\n"),
    },
  };
}
