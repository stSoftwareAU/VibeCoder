/**
 * Baseline and infrastructure handling for the pre-push gate's `deno test`
 * check (Issue #4930, PR #5034 review).
 *
 * A failing `deno task test:unit` run is not always the branch's fault:
 *
 * - A module-fetch failure (a JSR manifest, an npm registry or an import
 *   that could not be downloaded) is a tool-download outage, not a test
 *   regression, so it is an infrastructure failure.
 * - A CI warm-up task (`deno task <name>`, Issue #5897) that fails or cannot
 *   start means the unit tests were never checked, so it is an infrastructure
 *   failure, never a pass.
 * - A test that already fails the same way where the push forked is an
 *   established base failure. It is reported as a warning, not a block: the
 *   agent is never told to edit unrelated code to clear it.
 *
 * A failing test is downgraded to a warning only when it is red at the fork
 * too, and only when every failure in the output is accounted for. Every other
 * failed run stays a verdict (fail closed): output that names no failed test
 * (except the budget-only run below), a module that failed outside a test
 * (`(uncaught error)`), a summary that counts more failed tests than the output
 * names (Issue #6357), a base that is unavailable or passes, a different test
 * red at the fork, and a timeout. A pass the runner never reached because an
 * earlier pass failed is run before the downgrade stands
 * ({@link judgeDenoTestCheck}).
 *
 * The unit-test time budget blocks only for a test file the push changes
 * (Issue #6234, {@link splitBudgetLines}). A run whose every pass passed, and
 * that failed only for files the push does not change, is a warning
 * (`budget-only`). A failure line that cannot be read and an unchecked budget
 * (`TIME BUDGET NOT CHECKED`) block.
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import type { Result } from "../types.ts";
import { quoteArg } from "./cargo_deny_gate.ts";
import {
  type PreFlightGateError,
  type PreFlightRunner,
  runPreFlightGate,
} from "./pre_flight_gate.ts";
import {
  BUDGET_FAILURE_PREFIX,
  BUDGET_NOT_CHECKED_PREFIX,
  budgetFailureFile,
  normaliseTestPath,
} from "./unit_test_time_budget.ts";

/** Longest output line the classifier examines. */
const LINE_CAP = 2000;

// deno-lint-ignore no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;

/**
 * A line deno prints for a failed test: `<test name> => ./<file>:<line>:<col>`
 * (observed under both the ERRORS and the FAILURES heading). The file may have
 * any extension deno runs as a test module (Issue #6357), so a failure in a
 * `.tsx` file is never left out of the comparison.
 */
const FAILED_TEST_LINE =
  /^(.+?) => (\.\/[^\s:]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)):\d+:\d+$/;

/**
 * Deno's closing summary, `FAILED | 1 passed | 2 failed (1 step) (4ms)`. Its
 * failed count is of tests; a failed step's key stands for its test.
 */
const SUMMARY_LINE = /^FAILED \| \d+ passed(?: \([^)]*\))? \| (\d+) failed\b/;

/**
 * How deno reports a test module that failed outside any test (a top-level
 * throw, a dangling promise, a missing named export): `./x_test.ts (uncaught
 * error)` under ERRORS and FAILURES, and `Uncaught error from ./x_test.ts
 * FAILED` while running. Neither names a test, so neither becomes a key.
 */
const UNCAUGHT_ERROR_LINE =
  /^(?:\S+ \(uncaught error\)|Uncaught error from \S+ FAILED)$/;

/**
 * The `deno task test:unit` runner's per-pass result line (see
 * `unit_test_runner.ts`): `=== parallel pass: FAILED in 3.1s`.
 */
const PASS_RESULT_LINE = /^=== (parallel|serial) pass: (PASSED|FAILED)\b/;

/** A test path safe to hand back to deno as an argument. */
const SAFE_TEST_PATH =
  /^\.\/(?!.*\.\.)[\w@+./-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

/** A warm-up task name safe to put into a `deno task <name>` command. */
const WARMUP_TASK_NAME = /^[A-Za-z0-9][A-Za-z0-9:_.-]*$/;

/**
 * Output lines that show a module could not be fetched. Each form was observed
 * from the real tool: a JSR manifest, an `https:` import, an npm package and
 * the transport error beneath them. A 404 (`JSR package not found`) is a real
 * missing dependency, not an outage, so it is deliberately absent.
 */
const FETCH_FAILURES: readonly RegExp[] = [
  /^error: JSR package manifest for .+ failed to load/,
  /^error: Import ['"]https?:\/\/.+['"] failed\b/,
  /^error: Failed loading https?:\/\/\S+ for package/,
  /^error: Failed caching npm package/,
  /error sending request for url/,
  /\b(?:Bad Gateway|Service Unavailable|Gateway Time-?out)\b/i,
  /\bstatus(?: code)? 5\d\d\b/i,
];

function outputLines(output: string): string[] {
  return output.replace(ANSI, "").split("\n").map((line) =>
    line.replace(/\r$/, "").slice(0, LINE_CAP).trim()
  );
}

/** Most failures `denoTestFailureSummary` lists before it elides the rest. */
const FAILURE_SUMMARY_MAX_ENTRIES = 20;

/**
 * Names the failing tests in deno output, de-duplicated and in order of first
 * appearance, or null when none is named (Issue #5113). The pre-push BLOCK
 * message is cut to a head and tail, so this goes ahead of the check's output.
 */
export function denoTestFailureSummary(output: string): string | null {
  const seen = new Set<string>();
  for (const line of outputLines(output)) {
    if (FAILED_TEST_LINE.test(line) || /^\S+ \(uncaught error\)$/.test(line)) {
      seen.add(line);
    }
  }
  if (seen.size === 0) return null;
  const all = [...seen];
  const lines = all.slice(0, FAILURE_SUMMARY_MAX_ENTRIES).map((l) => `- ${l}`);
  if (all.length > FAILURE_SUMMARY_MAX_ENTRIES) {
    lines.push(`- … and ${all.length - FAILURE_SUMMARY_MAX_ENTRIES} more`);
  }
  return `Failed tests (${all.length}):\n${lines.join("\n")}`;
}

/**
 * The time-budget lines of a `deno test` output (Issue #6234), split into those
 * that block the push and those only warned about. A `TIME BUDGET NOT CHECKED`
 * line blocks. A budget failure (`FAIL: every test in …`) blocks when the push
 * changes its file, or when the file cannot be read from the line. Each is
 * anchored at the start of its trimmed line, so a budget phrase inside other
 * text does not count. A `NOT ENFORCED` line, the git guard shim's waiver, is
 * neither. `changedFiles` are relative to the deno root.
 */
function splitBudgetLines(
  output: string,
  changedFiles: readonly string[],
): { blocking: string[]; warned: string[] } {
  const changed = new Set(changedFiles.map(normaliseTestPath));
  const blocking: string[] = [];
  const warned: string[] = [];
  for (const line of outputLines(output)) {
    if (line.startsWith(BUDGET_NOT_CHECKED_PREFIX)) blocking.push(line);
    if (!line.startsWith(BUDGET_FAILURE_PREFIX)) continue;
    const file = budgetFailureFile(line);
    (file === null || changed.has(file) ? blocking : warned).push(line);
  }
  return { blocking, warned };
}

/** The warning for budget failures that do not block, one line per file. */
function budgetWarning(warned: readonly string[]): string {
  return warned.map((line) =>
    `not blocked, because this push does not change the slow test file: ${line}`
  ).join("\n");
}

/**
 * The failed tests in a `deno test` output, as `<name> => <file>` keys (the
 * line and column are dropped so an edit above a test does not rename it).
 */
export function denoTestFailureKeys(output: string): Set<string> {
  const keys = new Set<string>();
  for (const line of outputLines(output)) {
    const match = FAILED_TEST_LINE.exec(line);
    if (match) keys.add(`${match[1]} => ${match[2]}`);
  }
  return keys;
}

/**
 * Whether a test module failed outside any test, a failure the keys of
 * {@link denoTestFailureKeys} do not carry, so it cannot be compared with the
 * base.
 */
export function hasUncaughtError(output: string): boolean {
  return outputLines(output).some((line) => UNCAUGHT_ERROR_LINE.test(line));
}

/**
 * The total of the `N failed` counts in deno's summary lines, or null when the
 * output has none. The `test:unit` runner can print one per pass.
 */
function summaryFailedCount(output: string): number | null {
  let total: number | null = null;
  for (const line of outputLines(output)) {
    const match = SUMMARY_LINE.exec(line);
    if (match) total = (total ?? 0) + Number(match[1]);
  }
  return total;
}

/**
 * How many distinct failed tests the keys name. Deno's summary counts tests,
 * and a failed step's key (`test ... step => file`) stands for its test, so
 * the steps of one test count once. A test whose own name holds ` ... ` can
 * only be under-counted here, which keeps the verdict (fails closed).
 */
function failedTestCount(keys: ReadonlySet<string>): number {
  return new Set(
    [...keys].map((key) => {
      const at = key.lastIndexOf(" => ");
      return `${key.slice(at)}\n${key.slice(0, at).split(" ... ")[0]}`;
    }),
  ).size;
}

/** The runner's pass result lines, as `<pass>:<PASSED|FAILED>`. */
function passResults(output: string): string[] {
  return outputLines(output).flatMap((line) => {
    const match = PASS_RESULT_LINE.exec(line);
    return match ? [`${match[1]}:${match[2]}`] : [];
  });
}

/**
 * Whether a run failed only the time budget (Issue #6234): it names a budget
 * failure, every pass it reports passed, and no test or module failed.
 */
function isBudgetOnlyFailure(error: PreFlightGateError): boolean {
  if (error.reason !== "non-zero-exit") return false;
  const results = passResults(error.output);
  return outputLines(error.output).some((line) =>
    line.startsWith(BUDGET_FAILURE_PREFIX)
  ) &&
    results.length > 0 &&
    results.every((result) => result.endsWith(":PASSED")) &&
    denoTestFailureKeys(error.output).size === 0 &&
    !hasUncaughtError(error.output);
}

/**
 * Whether the `test:unit` runner stopped after a failed parallel pass and so
 * never ran its serial pass. A
 * run whose output has no pass result lines is not judged: its runner is not
 * ours.
 */
export function serialPassSkipped(output: string): boolean {
  const results = passResults(output);
  return results.includes("parallel:FAILED") &&
    !results.some((result) => result.startsWith("serial:"));
}

/** The distinct test files among {@link denoTestFailureKeys}, `./`-prefixed. */
function failedFiles(keys: ReadonlySet<string>): string[] {
  return [...new Set([...keys].map((key) => key.split(" => ").at(-1)!))]
    .sort();
}

/**
 * Whether a failed `deno test` run is a download outage: no test is named as
 * failed and a line shows a module fetch failing.
 */
export function isDenoFetchFailure(output: string): boolean {
  if (denoTestFailureKeys(output).size > 0) return false;
  return outputLines(output).some((line) =>
    FETCH_FAILURES.some((re) => re.test(line))
  );
}

/**
 * The text of a failed run that names the cause, for an infrastructure note: a
 * fetch failure, else the first `error:` line with the last `Caused by:` line,
 * else the first line. A program may print a banner before it fails, so the
 * first line alone can hide the error.
 */
function causeLine(output: string): string {
  const lines = outputLines(output);
  const fetchFailure = lines.find((line) =>
    FETCH_FAILURES.some((re) => re.test(line))
  );
  if (fetchFailure !== undefined) return fetchFailure;
  const named = [
    lines.find((line) => line.startsWith("error:")),
    lines.findLast((line) => line.startsWith("Caused by:")),
  ].filter((line) => line !== undefined);
  if (named.length > 0) return named.join(" ");
  return lines.find((line) => line !== "") ?? "no error text captured";
}

/** The verdict on a failed `deno test` check. */
export type DenoTestOutcome =
  | { kind: "infrastructure"; message: string }
  | { kind: "verdict"; message: string; error: PreFlightGateError }
  | { kind: "base-only"; warning: string }
  /** Every pass passed; only files the push does not change are over budget. */
  | { kind: "budget-only"; warning: string };

/** The injected seams {@link judgeDenoTestFailure} reads the base through. */
export interface DenoTestBaseline {
  /**
   * Run the failed tests again where the push forked. Null: cannot compare.
   * `{ infrastructure }`: a CI warm-up task failed at the fork, so the base was
   * never checked (Issue #5897); the message says why.
   */
  runAtBase(
    command: (files: string[]) => string | null,
    files: string[],
  ): Promise<
    | { ranFiles: string[]; error: PreFlightGateError | null }
    | { infrastructure: string }
    | null
  >;
}

/**
 * Decide what a failed `deno test` check means (see the module doc).
 * `baseCommand` builds the command that re-runs given test files; a failed
 * test is base-only when its file exists at the base, the base run fails, and
 * the base output names the same failed test.
 */
export async function judgeDenoTestFailure(
  error: PreFlightGateError,
  baseline: DenoTestBaseline | null,
  baseCommand: (files: string[]) => string | null,
): Promise<DenoTestOutcome> {
  const verdict: DenoTestOutcome = {
    kind: "verdict",
    message: error.message,
    error,
  };
  if (error.reason === "not-started") {
    return {
      kind: "infrastructure",
      message:
        `deno test could not run, so the unit tests were not checked (this is not a pass): "${
          causeLine(error.output)
        }"`,
    };
  }
  if (error.reason === "non-zero-exit" && isDenoFetchFailure(error.output)) {
    return {
      kind: "infrastructure",
      message:
        `deno test could not fetch a module, so the unit tests were not checked (this is not a pass): "${
          causeLine(error.output)
        }"`,
    };
  }
  if (error.reason !== "non-zero-exit" || baseline === null) return verdict;

  const headKeys = denoTestFailureKeys(error.output);
  if (headKeys.size === 0) return verdict;
  // A module that failed outside a test has no key to compare: fail closed.
  if (hasUncaughtError(error.output)) return verdict;
  // Deno counts more failed tests than the output names: one was not read, so
  // it cannot be compared with the base (Issue #6357).
  const counted = summaryFailedCount(error.output);
  if (counted !== null && counted > failedTestCount(headKeys)) return verdict;
  const files = failedFiles(headKeys);
  if (!files.every((file) => SAFE_TEST_PATH.test(file))) return verdict;

  const base = await baseline.runAtBase(baseCommand, files);
  if (base !== null && "infrastructure" in base) {
    return { kind: "infrastructure", message: base.infrastructure };
  }
  if (base === null || base.error === null) return verdict;
  // A failing file the base lacks was added by the push: its failure is ours.
  if (!files.every((file) => base.ranFiles.includes(file))) return verdict;
  const baseKeys = denoTestFailureKeys(base.error.output);
  const fresh = [...headKeys].filter((key) => !baseKeys.has(key));
  if (fresh.length > 0) return verdict;
  return {
    kind: "base-only",
    warning:
      `${headKeys.size} unit test(s) fail the same way where this push ` +
      `forked, so they are not blocked: ${[...headKeys].sort().join("; ")}`,
  };
}

/**
 * The verdict on a base-only failure whose output reports a blocking
 * time-budget line (Issues #4930, #6234): the failing tests are red at the
 * fork, but the budget failed for a test file this push changes, or was not
 * checked, so the push is blocked.
 */
function budgetVerdict(
  error: PreFlightGateError,
  blockers: string[],
): DenoTestOutcome {
  return {
    kind: "verdict",
    message: [
      error.message,
      "the failing unit tests are red where this push forked too, but the " +
      "unit-test time budget failed for a test file this push changes, or " +
      "was not checked, so the push is blocked:",
      ...blockers,
    ].join("\n"),
    error,
  };
}

/** What {@link judgeRun} needs beside the failed run itself. */
interface JudgeRunOptions {
  baseline: DenoTestBaseline | null;
  baseCommand: (files: string[]) => string | null;
  changedFiles: readonly string[];
}

/** Judge one failed run: its failing tests and its time-budget lines. */
async function judgeRun(
  error: PreFlightGateError,
  opts: JudgeRunOptions,
): Promise<DenoTestOutcome> {
  const { blocking, warned } = splitBudgetLines(
    error.output,
    opts.changedFiles,
  );
  // Before the outage check, which matches free text a passing test may print.
  if (isBudgetOnlyFailure(error)) {
    return blocking.length > 0
      ? { kind: "verdict", message: error.message, error }
      : { kind: "budget-only", warning: budgetWarning(warned) };
  }
  const outcome = await judgeDenoTestFailure(
    error,
    opts.baseline,
    opts.baseCommand,
  );
  if (outcome.kind !== "base-only") return outcome;
  if (blocking.length > 0) return budgetVerdict(error, blocking);
  if (warned.length === 0) return outcome;
  return {
    kind: "base-only",
    warning: `${outcome.warning}\n${budgetWarning(warned)}`,
  };
}

/**
 * Judge a failed `deno test` check and, when it is base-only, make sure the
 * rest of the suite was run. `deno task test:unit` stops after a failed
 * parallel pass, so its serial pass never ran: the serial pass is run here
 * (`--serial-only`) and judged the same way, and a pass that did not run is
 * never counted as passed. `run` runs a command at the head.
 *
 * The runner holds a pass's JUnit report to the time budget too (Issue #4930),
 * failed passes included. A budget failure blocks only when its file is in
 * `changedFiles`, the paths the push touches relative to the deno root
 * (Issue #6234); an unreadable failure line or a `TIME BUDGET NOT CHECKED`
 * line blocks. A blocked output is a verdict at once, before the serial rerun,
 * and the rerun's own output is judged the same way.
 */
export async function judgeDenoTestCheck(
  opts: JudgeRunOptions & {
    error: PreFlightGateError;
    command: string;
    run: (command: string) => Promise<Result<void, PreFlightGateError>>;
  },
): Promise<DenoTestOutcome> {
  const first = await judgeRun(opts.error, opts);
  if (first.kind !== "base-only") return first;
  if (!serialPassSkipped(opts.error.output)) return first;
  const rest = await opts.run(`${opts.command} --serial-only`);
  if (rest.ok) return first;
  const second = await judgeRun(rest.error, opts);
  if (second.kind === "infrastructure" || second.kind === "verdict") {
    return second;
  }
  return {
    kind: "base-only",
    warning: `${first.warning}\n${second.warning}`,
  };
}

/** Quote paths into the unit task, or the full test task for impacted baselines. */
export function unitTestCommand(
  files: readonly string[],
  task: "test:unit" | "test" = "test:unit",
): string | null {
  const quoted: string[] = [];
  for (const file of files) {
    const value = quoteArg(file.replace(/^\.\//, ""));
    if (value === null) return null;
    quoted.push(value);
  }
  return `deno task ${task} ${quoted.join(" ")}`;
}

/**
 * Run CI's warm-up tasks (`deno task <name>`, Issue #5897) in `cwd`, in order,
 * before a unit-test run. Null when every one passed; otherwise the
 * infrastructure message for the first that failed or could not start, quoting
 * its cause line.
 */
export async function runUnitTestWarmups(
  tasks: readonly string[],
  opts: { cwd: string; runner?: PreFlightRunner; timeoutSeconds?: number },
): Promise<string | null> {
  const invalid = tasks.find((name) => !WARMUP_TASK_NAME.test(name));
  if (invalid !== undefined) {
    return `the warm-up task name "${invalid}" cannot be run, so the unit tests were not checked (this is not a pass)`;
  }
  for (const name of tasks) {
    const result = await runPreFlightGate([`deno task ${name}`], {
      cwd: opts.cwd,
      runner: opts.runner,
      timeoutSeconds: opts.timeoutSeconds,
    });
    if (!result.ok) {
      return `deno task ${name}, the warm-up step CI runs before the unit tests, failed, so the unit tests were not checked (this is not a pass): "${
        causeLine(result.error.output)
      }"`;
    }
  }
  return null;
}

/** Where the throwaway worktrees live, under the repository's git directory. */
export const BASELINE_WORKTREE_DIR = "vibe-deno-test-base";

/**
 * A {@link DenoTestBaseline} that checks the fork commit out into a throwaway
 * worktree and re-runs the failed test files there. Any git failure makes the
 * baseline unavailable (null), never a pass. The worktree is removed after.
 *
 * Git itself makes the worktree, under the repository's common git directory
 * (`git rev-parse --git-common-dir`), and removes it again (`git worktree
 * remove --force`, then `git worktree prune`). The Deno process writes nothing,
 * so the agent's pre-push hook, whose Deno process may write only to the temp
 * directory, can run it (PR #5034 review). A checkout that cannot be made is
 * an unavailable baseline (null), so the verdict keeps the head's own output.
 *
 * `warmups` are CI's warm-up tasks (Issue #5897), run in the fork checkout's
 * root directory before the re-run. A warm-up that fails there makes the base
 * an infrastructure outcome (`{ infrastructure }`), and the re-run is skipped.
 */
export function worktreeBaseline(opts: {
  cwd: string;
  /** Path of the deno root relative to the repository ("." for the top). */
  root: string;
  forkSha: string;
  git: (
    args: string[],
    cwd: string,
  ) => Promise<{ code: number; stdout: string; stderr: string }>;
  runner?: PreFlightRunner;
  timeoutSeconds?: number;
  /** CI's warm-up tasks, run in the fork's root directory before the re-run. */
  warmups?: readonly string[];
}): DenoTestBaseline {
  return {
    async runAtBase(command, files) {
      let tree: string | null = null;
      try {
        const common = await opts.git(
          ["rev-parse", "--path-format=absolute", "--git-common-dir"],
          opts.cwd,
        );
        const gitDir = common.stdout.trim();
        if (common.code !== 0 || !gitDir.startsWith("/")) return null;
        const candidate =
          `${gitDir}/${BASELINE_WORKTREE_DIR}/${crypto.randomUUID()}`;
        const add = await opts.git(
          ["worktree", "add", "--detach", candidate, opts.forkSha],
          opts.cwd,
        );
        if (add.code !== 0) return null;
        tree = candidate;
        const rootDir = opts.root === "." ? tree : `${tree}/${opts.root}`;
        const prefix = opts.root === "." ? "" : `${opts.root}/`;
        const present = await opts.git(
          [
            "ls-tree",
            "-r",
            "--name-only",
            opts.forkSha,
            "--",
            ...files.map((f) => `${prefix}${f.replace(/^\.\//, "")}`),
          ],
          opts.cwd,
        );
        if (present.code !== 0) return null;
        const atBase = new Set(present.stdout.split("\n").filter((p) => p));
        const ranFiles = files.filter((f) =>
          atBase.has(`${prefix}${f.replace(/^\.\//, "")}`)
        );
        if (ranFiles.length === 0) return { ranFiles, error: null };
        const baseCommand = command(ranFiles);
        if (baseCommand === null) return null;
        const warmupFailure = await runUnitTestWarmups(opts.warmups ?? [], {
          cwd: rootDir,
          runner: opts.runner,
          timeoutSeconds: opts.timeoutSeconds,
        });
        if (warmupFailure !== null) {
          return {
            infrastructure: `at the fork ${
              opts.forkSha.slice(0, 12)
            }: ${warmupFailure}`,
          };
        }
        const result: Result<void, PreFlightGateError> = await runPreFlightGate(
          [baseCommand],
          {
            cwd: rootDir,
            runner: opts.runner,
            timeoutSeconds: opts.timeoutSeconds,
          },
        );
        return { ranFiles, error: result.ok ? null : result.error };
      } catch (error) {
        console.warn(
          `[PRE_PUSH_WARNING] the fork checkout for the deno test baseline failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return null;
      } finally {
        if (tree !== null) {
          const removed = await opts.git(
            ["worktree", "remove", "--force", tree],
            opts.cwd,
          );
          if (removed.code !== 0) {
            console.warn(
              `[PRE_PUSH_WARNING] could not remove ${tree}: ${removed.stderr.trim()}`,
            );
          }
          await opts.git(["worktree", "prune"], opts.cwd);
        }
      }
    },
  };
}
