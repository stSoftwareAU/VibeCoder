/**
 * Fast local checks a base merge must pass before the merge-conflict path
 * pushes it (Issue #4616).
 *
 * The repository's own fast checks (format, lint, type check and unit suite)
 * run for every project the merge touched. A failing check goes back to the
 * agent as a repair round. A check that cannot be run refuses the push, since
 * unrunnable is not clean. A Deno remote module the host cannot reach (Issue
 * #4422) or a `rustc` older than the workspace requires (Issue #3255) is an
 * environment fault: verification is deferred and the attempt is withdrawn.
 * So is an `agent` account that cannot reach the checkout, which the access
 * probe of {@link runRepositoryCommand} finds before each check runs (Issue
 * #4697): the check is unverified, not failed, so no repair round is spent on
 * it. A manifest the worker can see is absent from the merged tree is a
 * failing check, and a repair round can answer it. A merge whose checks all
 * pass is then run through the delivered-fix guard (Issue #5691): a regression
 * of a fix the base delivered spends a repair round, and a guard that cannot
 * run defers the push.
 *
 * The checks reuse the helpers the resolution gate already uses, so both gates
 * judge the same commands.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type { Logger, Result } from "../types.ts";
import type { MergeConflictAgentOutcome } from "./merge_conflict_agent.ts";
import type { MergeConflictRepairContext } from "./prompt_builder.ts";
import {
  checkDeliveredFixes,
  DELIVERED_FIX_GUARD_COMMAND,
  type DeliveredFixGuardInput,
  type DeliveredFixGuardOutcome,
  describeDeliveredFixFindings,
} from "./delivered_fix_guard.ts";
import {
  denoCheckLeavesDirUntouched,
  denoLockfileWriteRefused,
  describeRustToolchainGap,
  detectRemoteModuleGap,
  detectRustToolchainGap,
  findTypeCheckProjects,
  isFormattingOnlyDenoManifest,
  keepOutputTail,
  readManifestTasks,
} from "./milestone_merge_gate.ts";
import {
  cargoTestArgs,
  resolutionTasksFor,
} from "./milestone_resolution_gate.ts";
import {
  findProjectManifests,
  isFile,
  type ProjectKind,
} from "./project_manifests.ts";
import { runWithTimeout } from "./subprocess_timeout.ts";
import { untrustedAccountOf, untrustedSpawn } from "./quality_gate_phase.ts";
import {
  GateAccountUnavailable,
  GateCheckoutUnwritable,
  manifestsFor,
  runRepositoryCommand,
  type UntrustedGateSpawnDeps,
} from "./untrusted_gate_spawn.ts";
import { holdingInFlightPark } from "./heavy_build_gate.ts";
import { parse } from "@std/yaml/parse";

/** One budget across every fast check of one merge (Issue #4616). */
export const MERGE_FAST_CHECKS_BUDGET_MS = 900_000;

/** Repair rounds the agent gets before the push is refused (Issue #4616). */
export const MERGE_FAST_CHECK_REPAIR_ROUNDS = 2;

/** One command to run in one project. */
export interface FastCheck {
  /** Directory the command runs in. */
  dir: string;
  /** Which toolchain runs the command. */
  kind: ProjectKind;
  /** How the command reads, e.g. `deno lint in <dir>`. */
  label: string;
  /** The argv after the executable. */
  args: string[];
  /** What is left of the budget when the check starts. */
  timeoutMs: number;
}

/** Runs one check. Injected in tests; spawns the toolchain in production. */
export type FastCheckRunner = (
  check: FastCheck,
) => Promise<{ code: number; output: string }>;

/** What the fast checks concluded about the merged tree. */
export type MergeFastChecksOutcome =
  | { status: "passed"; ran: string[]; leftToCi: string[] }
  | { status: "failed"; failingCommand: string; output: string }
  | { status: "unverified"; detail: string; output: string };

/** Runs one git command in the checkout. Injected in tests. */
export type FastCheckGit = (
  args: string[],
) => Promise<{ code: number; stdout: string; stderr: string }>;

/** What {@link verifyMergeBeforePush} concluded about the push. */
export type PrePushVerification =
  | {
    kind: "passed";
    ran: string[];
    leftToCi: string[];
    repairRounds: number;
  }
  | { kind: "refused"; detail: string }
  | { kind: "deferred"; detail: string }
  | { kind: "cut-short"; outcome: MergeConflictAgentOutcome };

/** Inputs to {@link verifyMergeBeforePush}. */
export interface VerifyBeforePushOptions {
  /** Root of the checkout the base merge is in. */
  repoDir: string;
  /** The PR head the merge started from, before the base was merged in. */
  headBeforeMerge: string;
  /** The base branch merged in, read from `origin/<baseBranch>`. */
  baseBranch: string;
  /** Runs one git command in the checkout. */
  git: FastCheckGit;
  /**
   * Host-disk park before each round of checks (Issue #4616). Omitted, the
   * verification uses a holding park: each checkout it admits keeps its cargo
   * headroom until the verification returns (Issue #5797). Tests pass their own.
   */
  park?: (repoDir: string) => Promise<string | null>;
  repoCredentialEnv?: Record<string, string>;
  runChecks?: (
    repoDir: string,
    touchedPaths: readonly string[],
  ) => Promise<MergeFastChecksOutcome>;
  /**
   * Override the delivered-fix guard (tests). Defaults to checkDeliveredFixes
   * (Issue #5691).
   */
  checkDeliveredFixes?: (
    input: DeliveredFixGuardInput,
  ) => Promise<DeliveredFixGuardOutcome>;
  /** Runs one repair round of the merge-conflict agent. */
  runRepairAgent: (
    repair: MergeConflictRepairContext,
  ) => Promise<Result<MergeConflictAgentOutcome>>;
  /** Repair rounds allowed; defaults to {@link MERGE_FAST_CHECK_REPAIR_ROUNDS}. */
  maxRounds?: number;
  /** Logs each repair round. */
  logger: Logger;
}

/** Append output to a one-line detail, when there is any. */
function withOutput(detail: string, output: string): string {
  return output ? `${detail}\n${output}` : detail;
}

/** A planned check; its timeout is set when it runs. */
function plannedCheck(
  kind: ProjectKind,
  dir: string,
  args: string[],
): FastCheck {
  const executable = kind === "cargo" ? "cargo" : "deno";
  return {
    dir,
    kind,
    label: `${executable} ${args.join(" ")} in ${dir}`,
    args,
    timeoutMs: 0,
  };
}

/**
 * Whether the merge touches a project. The root project (`rel` is empty) is
 * touched by any path; a nested project only by a path under its directory.
 */
function isTouched(rel: string, touchedPaths: readonly string[]): boolean {
  if (touchedPaths.length === 0) return false;
  if (rel === "") return true;
  return touchedPaths.some((path) => path.startsWith(`${rel}/`));
}

/** A project's directory relative to the repository root ("" for the root). */
function relativeDir(repoDir: string, dir: string): string {
  if (dir === repoDir) return "";
  const prefix = repoDir.endsWith("/") ? repoDir : `${repoDir}/`;
  return dir.startsWith(prefix) ? dir.slice(prefix.length) : dir;
}

/**
 * The paths the merge touched, against the PR head it started from.
 *
 * `git diff` against a commit compares the working tree with that commit, so
 * it covers a merge staged but uncommitted and a merge already committed alike.
 * `-z` keeps an unusual path name whole.
 *
 * @param git - Runs one git command in the checkout
 * @param headBeforeMerge - The PR head the merge started from
 * @returns The touched paths, or an error carrying git's own message
 */
export async function listMergeTouchedPaths(
  git: FastCheckGit,
  headBeforeMerge: string,
): Promise<Result<string[]>> {
  let result: { code: number; stdout: string; stderr: string };
  try {
    result = await git(["diff", "--name-only", "-z", headBeforeMerge]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: new Error(`git diff --name-only failed: ${message}`),
    };
  }
  if (result.code !== 0) {
    return {
      ok: false,
      error: new Error(
        `git diff --name-only failed (exit ${result.code}): ${result.stderr.trim()}`,
      ),
    };
  }
  return {
    ok: true,
    value: result.stdout.split("\0").filter((path) => path.length > 0),
  };
}

/** The clippy arguments used where the repository's CI declares none. */
const DEFAULT_CLIPPY_ARGS = [
  "--workspace",
  "--all-targets",
  "--",
  "-D",
  "warnings",
];

/**
 * The arguments the repository's CI passes to `cargo clippy` (Issue #4616).
 *
 * Reads `.github/workflows/*.yml` and `*.yaml` in name order and returns the
 * tokens after `clippy` on the first run invocation it can reproduce, so the
 * planned command carries the same lint flags CI does. Comment lines are
 * skipped, a backslash continuation is joined, and a line with a shell
 * expansion or quote (`${{ }}`, `$VAR`, a quoted word) is skipped because it
 * cannot be reproduced as argv.
 *
 * @param repoDir - Root of the checkout
 * @returns The CI's clippy arguments, or `undefined` when none is declared
 */
export async function readCiClippyArgs(
  repoDir: string,
): Promise<string[] | undefined> {
  const dir = `${repoDir}/.github/workflows`;
  const names: string[] = [];
  try {
    for await (const entry of Deno.readDir(dir)) {
      if (entry.isFile && /\.ya?ml$/.test(entry.name)) names.push(entry.name);
    }
  } catch {
    return undefined;
  }
  for (const name of names.sort()) {
    let text: string;
    try {
      text = await Deno.readTextFile(`${dir}/${name}`);
    } catch {
      continue;
    }
    let workflow: unknown;
    try {
      workflow = parse(text);
    } catch {
      continue;
    }
    const runs = (value: unknown): string[] => {
      if (Array.isArray(value)) return value.flatMap(runs);
      if (value === null || typeof value !== "object") return [];
      return Object.entries(value).flatMap(([key, child]) =>
        key === "run" && typeof child === "string" ? [child] : runs(child)
      );
    };
    for (const script of runs(workflow)) {
      for (const line of script.replace(/\\\r?\n/g, " ").split("\n")) {
        const found = /^\s*cargo\s+(?:\+\S+\s+)?clippy((?:\s+[^\s&|;#]+)*)/
          .exec(line);
        if (!found) continue;
        const tokens = (found[1] ?? "").split(/\s+/).filter(Boolean);
        if (!tokens.length || tokens.some((token) => /[$"'`]/.test(token))) {
          continue;
        }
        return tokens;
      }
    }
  }
  return undefined;
}

/**
 * The checks to run for every project the merge touched, in order.
 *
 * A Deno project runs `fmt --check`, `lint`, its type check (the repository's
 * own `check` task where one is defined; none for an outer project
 * {@link findTypeCheckProjects} omits, Issue #5749) and each task that
 * {@link resolutionTasksFor} names. A Cargo project runs `fmt`, `clippy` with
 * the arguments the repository's CI passes ({@link readCiClippyArgs}, else
 * `--workspace --all-targets -- -D warnings` when CI omits warnings denial), and {@link cargoTestArgs}. Every planned check leaves
 * `timeoutMs` at 0; {@link runMergeFastChecks} sets the remaining budget when
 * it runs the check, and a check that exceeds it is `unverified` (exit 124),
 * never a repair target.
 *
 * @param repoDir - Root of the checkout
 * @param touchedPaths - The paths the merge touched
 * @returns The checks to run; empty when no project is touched
 */
export async function planFastChecks(
  repoDir: string,
  touchedPaths: readonly string[],
): Promise<FastCheck[]> {
  const typeCheckArgs = new Map(
    (await findTypeCheckProjects(repoDir))
      .filter((project) => project.kind === "deno")
      .map((project) => [project.dir, project.args]),
  );
  const checks: FastCheck[] = [];
  const declaredClippyArgs = await readCiClippyArgs(repoDir);
  const clippyArgs =
    declaredClippyArgs?.some((arg, index) =>
        arg === "-Dwarnings" ||
        (arg === "-D" && declaredClippyArgs[index + 1] === "warnings")
      )
      ? declaredClippyArgs
      : DEFAULT_CLIPPY_ARGS;
  const manifests = await findProjectManifests(repoDir);
  for (const project of manifests) {
    const rel = relativeDir(repoDir, project.dir);
    if (!isTouched(rel, touchedPaths)) continue;
    if (project.kind === "cargo") {
      const locked = (await isFile(`${project.dir}/Cargo.lock`)) &&
          !clippyArgs.includes("--locked")
        ? ["--locked"]
        : [];
      // `--locked` is a cargo option, so it goes before the `--` separator.
      const separator = clippyArgs.indexOf("--");
      const cargoSide = separator < 0
        ? clippyArgs
        : clippyArgs.slice(0, separator);
      const lintSide = separator < 0 ? [] : clippyArgs.slice(separator);
      checks.push(
        plannedCheck("cargo", project.dir, ["fmt", "--all", "--", "--check"]),
        plannedCheck("cargo", project.dir, [
          "clippy",
          ...cargoSide,
          ...locked,
          ...lintSide,
        ]),
        plannedCheck("cargo", project.dir, await cargoTestArgs(project.dir)),
      );
      continue;
    }
    const typeCheck = typeCheckArgs.get(project.dir);
    // Only the formatting-only outer manifest is intentionally omitted.
    // Any other miss is a bug, not permission to skip a check.
    const omittedOuter = typeCheck === undefined &&
      await isFormattingOnlyDenoManifest(project.manifest) &&
      manifests.some((other) =>
        other.kind === "deno" && other.dir.startsWith(`${project.dir}/`)
      );
    if (typeCheck === undefined && !omittedOuter) {
      throw new Error(`no type check resolved for ${project.dir}`);
    }
    checks.push(
      plannedCheck("deno", project.dir, ["fmt", "--check"]),
      plannedCheck("deno", project.dir, ["lint"]),
    );
    if (typeCheck !== undefined) {
      checks.push(plannedCheck("deno", project.dir, typeCheck));
    }
    for (
      const task of resolutionTasksFor(
        await readManifestTasks(project.manifest),
      )
    ) {
      checks.push(plannedCheck("deno", project.dir, ["task", task]));
    }
  }
  return checks;
}

/**
 * Spawn one check within its remaining budget (Issues #4616, #4697).
 *
 * The check runs through {@link runRepositoryCommand}, so it is dropped to the
 * `agent` account only where that account can reach the checkout, and the
 * access probe runs first. Checks that may write require a writable checkout;
 * read-only checks can run in a readable sub-directory (Issue #4782). A private cargo target
 * sits under the writable clone root on the work volume, where it can execute.
 * There is no fallback to the worker: an account that
 * is unavailable refuses to run the check. An account that cannot reach the
 * checkout, and a probe that fails, throw, so the caller reports the check
 * unverified rather than failed, and no repair round is spent on it. The one
 * exception is a manifest the worker itself can see is absent from the merged
 * tree: that is a failing check, and it returns exit 1 for a repair round to
 * answer. The declared `repoCredentialEnv` rides the stdin channel of the `sudo`
 * wrapper (Issue #4705): the values are never in argv, because `sudo`'s
 * `env_reset` would strip them from the environment. A spawn failure (the
 * toolchain is not installed) throws, and so does a channel fault, naming the
 * wrapper's fault line but never a value, so the caller reports the check as
 * unverified rather than as a failure or a pass. `environment` is a test seam
 * for the environment the check's account is built from; production omits it.
 */
export async function spawnFastCheck(
  check: FastCheck,
  repoCredentialEnv: Record<string, string> = {},
  spawn: typeof runWithTimeout = runWithTimeout,
  drop: typeof untrustedSpawn = untrustedSpawn,
  environment: Pick<UntrustedGateSpawnDeps, "source" | "trimRefused"> = {},
  repoDir: string = check.dir,
): Promise<{ code: number; output: string }> {
  const dropped = await drop([
    check.kind === "cargo" ? "cargo" : Deno.execPath(),
    ...check.args,
  ]);
  if (untrustedAccountOf(dropped) !== "agent") {
    throw new Error(
      "Cannot run merge checks: untrusted account is unavailable",
    );
  }
  const manifests = await manifestsFor(
    check.kind === "cargo" ? "cargo" : "deno",
    check.dir,
  );
  const args = check.args;
  const readOnlyCheckout = check.kind === "cargo"
    ? args[0] === "fmt" ||
      ((args[0] === "clippy" || args[0] === "test") &&
        args.slice(0, args.indexOf("--") < 0 ? undefined : args.indexOf("--"))
          .includes("--locked"))
    : args[0] === "fmt" && args.includes("--check") || args[0] === "lint" ||
      await denoCheckLeavesDirUntouched(check.dir, args);
  const result = await runRepositoryCommand(
    check.kind === "cargo" ? "cargo" : Deno.execPath(),
    check.args,
    {
      cwd: check.dir,
      timeoutMs: check.timeoutMs,
      manifests,
      readOnlyCheckout,
    },
    {
      spawn,
      drop,
      ...environment,
      credentials: () => Promise.resolve(repoCredentialEnv),
      // Provision the fallback on the executable work volume, independently
      // of the trim-refused cache placement.
      privateTargetRoot: fastCheckCargoRoot(repoDir),
    },
  );
  if (!result.ok) {
    // An account that cannot reach the checkout is unverified, unless the
    // worker can see the planned manifest is genuinely absent (Issue #4697).
    if (result.error instanceof GateAccountUnavailable) {
      for (const name of manifests) {
        if (!await isFile(`${check.dir}/${name}`)) {
          return {
            code: 1,
            output: `${name} is missing from ${check.dir} in the merged tree`,
          };
        }
      }
    }
    throw result.error;
  }
  const { code, stdout, stderr, timedOut } = result.value;
  const output = [stdout, stderr].map((s) => s.trim()).filter(Boolean)
    .join("\n");
  if (timedOut) {
    return {
      code: 124,
      output: `${output}\n${check.label} timed out after ${check.timeoutMs}ms`
        .trim(),
    };
  }
  if (
    code !== 0 && check.kind === "deno" && readOnlyCheckout &&
    denoLockfileWriteRefused(check.dir, output)
  ) {
    throw new GateCheckoutUnwritable(output);
  }
  return { code, output };
}

/** Private targets live at the clone root, not in a nested project or tmpfs. */
export function fastCheckCargoRoot(repoDir: string): string {
  return `${repoDir.replace(/\/+$/, "")}/.vibe-fast-check-target`;
}

/**
 * Run the planned checks against the merged tree, stopping at the first
 * failure.
 *
 * One deadline covers every check, and each check gets what is left of it. A
 * check failing for an environment reason (an unreachable remote module, a
 * `rustc` older than the workspace requires) leaves the merge unverified. Any
 * other failure stops the run, so the repair round names the first thing that
 * is wrong. A check that cannot run, a check whose `agent` account cannot reach
 * the checkout or whose access probe fails (Issue #4697), a check that times out
 * (exit code 124, which a repair round cannot fix), or a budget spent before a
 * check starts, is `unverified`.
 *
 * @param repoDir - Root of the checkout
 * @param touchedPaths - The paths the merge touched
 * @param runner - Runs one check (tests inject it)
 * @param now - Reads the clock (tests inject it so the budget is deterministic)
 * @returns `passed` when every check that ran passed, `failed` at the first
 *   failing check, or `unverified` when a check could not be run
 */
export async function runMergeFastChecks(
  repoDir: string,
  touchedPaths: readonly string[],
  runner: FastCheckRunner = (check) =>
    spawnFastCheck(check, {}, runWithTimeout, untrustedSpawn, {}, repoDir),
  now: () => number = () => Date.now(),
): Promise<MergeFastChecksOutcome> {
  const plan = await planFastChecks(repoDir, touchedPaths);
  const deadline = now() + MERGE_FAST_CHECKS_BUDGET_MS;
  const ran: string[] = [];
  const leftToCi: string[] = [];

  for (const check of plan) {
    const remaining = deadline - now();
    if (remaining <= 0) {
      return {
        status: "unverified",
        detail: `${check.label} was not reached within the ` +
          `${MERGE_FAST_CHECKS_BUDGET_MS}ms budget — the merge is unverified, ` +
          "so it is not pushed",
        output: "",
      };
    }
    let result: { code: number; output: string };
    try {
      result = await runner({ ...check, timeoutMs: remaining });
    } catch (err) {
      if (err instanceof GateCheckoutUnwritable) {
        leftToCi.push(`${check.label}: ${err.message}`);
        continue;
      }
      // Unrunnable is not clean: the merge stays unverified.
      return {
        status: "unverified",
        detail: `${check.label} could not be run`,
        output: keepOutputTail(
          err instanceof Error ? err.message : String(err),
        ),
      };
    }
    if (result.code === 0) {
      ran.push(check.label);
      continue;
    }
    // A timeout (code 124, from spawnFastCheck) is not something a repair round
    // can fix, and the check never finished, so it is unverified, not failed.
    if (result.code === 124) {
      return {
        status: "unverified",
        detail:
          `${check.label} timed out — the merge is unverified, so it is ` +
          "not pushed",
        output: keepOutputTail(result.output),
      };
    }
    // Environment faults a repair round cannot answer (Issues #4422, #3255).
    const remote = check.kind === "deno"
      ? detectRemoteModuleGap(result.output)
      : undefined;
    if (remote) {
      return {
        status: "unverified",
        detail:
          `${check.label} could not fetch its remote modules (${remote.cause})`,
        output: keepOutputTail(result.output),
      };
    }
    const gap = check.kind === "cargo"
      ? detectRustToolchainGap(result.output)
      : undefined;
    if (gap) {
      return {
        status: "unverified",
        detail: describeRustToolchainGap(check.label, result.code, gap),
        output: keepOutputTail(result.output),
      };
    }
    return {
      status: "failed",
      failingCommand: check.label,
      output: keepOutputTail(result.output),
    };
  }
  if (ran.length === 0 && leftToCi.length > 0) {
    return {
      status: "unverified",
      detail: "No checks ran",
      output: leftToCi.join("; "),
    };
  }
  return { status: "passed", ran, leftToCi };
}

/**
 * The subjects of the base commits the merge brought in, newest first. Any
 * failure reads as none: the repair prompt is better without them than the
 * repair round is lost.
 */
async function mergedCommitSubjects(
  git: FastCheckGit,
  headBeforeMerge: string,
  baseBranch: string,
): Promise<string[]> {
  try {
    const result = await git([
      "log",
      "--format=%s",
      "-n",
      "20",
      `${headBeforeMerge}..origin/${baseBranch}`,
    ]);
    if (result.code !== 0) return [];
    return result.stdout.split("\n").filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

/** Whether a merge is staged and uncommitted (`MERGE_HEAD` exists). */
async function mergeIsStaged(git: FastCheckGit): Promise<boolean> {
  try {
    const result = await git(["rev-parse", "-q", "--verify", "MERGE_HEAD"]);
    return result.code === 0;
  } catch {
    return false;
  }
}

/**
 * Decide whether a base merge may be pushed, repairing it on the way if a
 * fast check fails (Issue #4616).
 *
 * A failing check gets up to `maxRounds` repair rounds. Each round runs the
 * merge-conflict agent with the failing command and its output, then lists the
 * touched paths and runs the checks again. An `unverified` check is deferred at
 * once, with no repair: the agent cannot answer a check that did not run. A
 * repair run the worker or the provider ended is `cut-short`, not judged.
 *
 * Each park before a round holds its checkout's cargo headroom from admission
 * until this function returns: the checks pass, fail, are refused or throw. The
 * nested repair agent takes and releases its own hold, so it does not free this
 * one (Issue #5797).
 *
 * @param opts - The checkout, the merge base, git, the repair runner and logger
 * @returns Whether the push may proceed, must be refused, or was cut short
 */
export async function verifyMergeBeforePush(
  opts: VerifyBeforePushOptions,
): Promise<PrePushVerification> {
  const { repoDir, headBeforeMerge, baseBranch, git, logger } = opts;
  const runChecks = opts.runChecks ??
    ((dir, paths) =>
      runMergeFastChecks(
        dir,
        paths,
        (check) =>
          spawnFastCheck(
            check,
            opts.repoCredentialEnv,
            runWithTimeout,
            untrustedSpawn,
            {},
            dir,
          ),
      ));
  const maxRounds = opts.maxRounds ?? MERGE_FAST_CHECK_REPAIR_ROUNDS;

  const listed = await listMergeTouchedPaths(git, headBeforeMerge);
  if (!listed.ok) {
    return {
      kind: "refused",
      detail:
        `could not list the paths the merge touched: ${listed.error.message}`,
    };
  }
  let touched = listed.value;
  let repairRounds = 0;

  // Issue #5797: each checkout this verification admits keeps its cargo headroom
  // held until it returns, across repair rounds and the nested repair agent.
  const holding = holdingInFlightPark({
    log: (level, line) => logger[level](line),
  });
  const park = opts.park ?? holding.park;
  try {
    for (;;) {
      const parked = await park(repoDir);
      if (parked) return { kind: "deferred", detail: parked };
      const checked = await runChecks(repoDir, touched);
      let outcome: MergeFastChecksOutcome = checked;
      if (checked.status === "passed") {
        const guard = await (opts.checkDeliveredFixes ?? checkDeliveredFixes)({
          git,
          sinceRef: headBeforeMerge,
          baseRef: `origin/${baseBranch}`,
        });
        if (guard.status === "unverified") {
          return {
            kind: "deferred",
            detail:
              `${DELIVERED_FIX_GUARD_COMMAND} could not run: ${guard.detail}`,
          };
        }
        for (const port of guard.ports ?? []) {
          // Named so the review sees which fix rests on its kept tests.
          logger.info(
            `${DELIVERED_FIX_GUARD_COMMAND}: drops in ${port.fixPath} excused ` +
              `as a port to ${port.portedTo.join(", ")}; kept tests: ` +
              `${port.keptTests.join(", ")} (Issue #6438)`,
          );
        }
        if (guard.status === "regressed") {
          outcome = {
            status: "failed",
            failingCommand: DELIVERED_FIX_GUARD_COMMAND,
            output: describeDeliveredFixFindings(guard.findings),
          };
        }
      }
      if (outcome.status === "passed") {
        return {
          kind: "passed",
          ran: outcome.ran,
          leftToCi: outcome.leftToCi,
          repairRounds,
        };
      }
      if (outcome.status === "unverified") {
        return {
          kind: "deferred",
          detail: withOutput(outcome.detail, outcome.output),
        };
      }
      if (repairRounds >= maxRounds) {
        return {
          kind: "refused",
          detail: withOutput(
            `${outcome.failingCommand} still fails after ${repairRounds} ` +
              "repair round(s) — the merge is not pushed",
            outcome.output,
          ),
        };
      }

      repairRounds++;
      logger.info(
        `Pre-push checks of the merge into ${baseBranch} failed at ` +
          `${outcome.failingCommand}; repair round ${repairRounds} of ${maxRounds}`,
      );
      const repair: MergeConflictRepairContext = {
        round: repairRounds,
        maxRounds,
        failingCommand: outcome.failingCommand,
        output: outcome.output,
        mergedCommitSubjects: await mergedCommitSubjects(
          git,
          headBeforeMerge,
          baseBranch,
        ),
        mergeStaged: await mergeIsStaged(git),
      };
      const agent = await opts.runRepairAgent(repair);
      if (!agent.ok) {
        return {
          kind: "refused",
          detail: `repair agent failed: ${agent.error.message}`,
        };
      }
      const reply = agent.value;
      if (
        reply.terminated || reply.providerUnavailable !== undefined ||
        reply.finishDeadline === true
      ) {
        return { kind: "cut-short", outcome: reply };
      }

      // The repair may have changed what the merge touches, so list again.
      const relisted = await listMergeTouchedPaths(git, headBeforeMerge);
      if (!relisted.ok) {
        return {
          kind: "refused",
          detail:
            `could not list the paths the merge touched: ${relisted.error.message}`,
        };
      }
      touched = relisted.value;
    }
  } finally {
    await holding.release();
  }
}
