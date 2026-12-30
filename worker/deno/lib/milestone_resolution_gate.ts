/**
 * The gate an automatic conflict resolution must pass (Issue #1559).
 *
 * A conflict the worker resolves itself gets the same verification a human's
 * resolution gets, and for the same reason: a resolution nobody checked is a
 * guess. The type-check gate of Issue #974 answers "does the merged tree still
 * compile?", which is the right question for a merge git resolved on its own.
 * It is not enough for a merge where the worker *chose a side*: dropping one
 * side's implementation compiles perfectly and fails the moment the other
 * side's tests run.
 *
 * So a resolved tree runs more of the repository's own tasks — its `check`,
 * its `check:manifests` and its unit suite — and only a tree that passes all
 * of them is pushed. A repository whose suite runs through its own
 * `quality.sh` rather than a manifest task is verified with that script
 * (Issue #2388). A tree with no Deno or Cargo project at all (a Node
 * repository, say) is verified by its `quality.sh` alone, since the type check
 * has nothing to check (Issue #5731). A tree that defines none of them is
 * reported `skipped`, and the sync treats that as a refusal: a resolution that
 * cannot be verified is not a resolution.
 *
 * A Cargo project's `cargo check` or `cargo test` step carries through the
 * same toolchain-gap detection as `milestone_merge_gate.ts`: a host `rustc`
 * older than a workspace package's `rust-version` is reported naming the
 * container's Rust pin, and skips the repair rounds built for a bad
 * resolution rather than a host limit (Issue #3255). A dependency-only
 * refusal stays an ordinary failure a repair round may answer.
 *
 * A Deno task that cannot fetch a remote module (an `https://` import the host
 * has no route to) is an environment fault the same way (Issue #4422). The
 * task did not run, so it is reported as left to the milestone PR's CI rather
 * than as passed, and it is not failed: a tree that passes every other task is
 * still pushed. A failure of any other kind still refuses the resolution.
 *
 * A repository whose pull-request CI runs a `deno task` warm-up step before
 * `deno task test:unit` gets that warm-up run first here too, in the same
 * directory and through the same runner (Issue #5785, reusing the Issue #5897
 * workflow scan). CI runs it because the unit suite deliberately has no
 * network, so a dependency's cache-first download fails every test on a cold
 * cache, and a base merge that raises the dependency's version leaves every
 * host's cache cold. A warm-up that fails refuses the resolution with the
 * warm-up named, since the unit suite was not checked; one that cannot fetch
 * its remote modules leaves the unit suite to CI, as above.
 *
 * A Cargo step that cannot reach its crate registry (Issue #4786) is retried
 * once offline, from the local cargo cache, inside the remaining budget. If the
 * retry still cannot reach the registry the step is left to CI, as a timed-out
 * Cargo step is, and the passed detail names it.
 *
 * A Deno unit suite that fails names its failing tests, and those are run once
 * more on the same tree inside the remaining budget (Issue #5969). If they pass
 * the failure was intermittent: the tree is still not pushed, but the cause is
 * `check-intermittent`, which is not charged to the branch.
 *
 * A Deno unit suite whose failures are not intermittent, and whose task is one
 * plain `deno test` run, is compared with the default branch tip (Issue
 * #6358): CI's warm-ups and then its failing tests are run there, and when
 * the tip fails every one of them with the same error, the merge did not bring
 * the failure (a native library CI builds and the host lacks, say). The tests
 * that passed verified the tree, and the shared failures are left to the
 * milestone PR's CI. Any other difference refuses the resolution as before.
 *
 * The Issue #974 type check runs first and has its own limit,
 * `typeCheckTimeoutMs` (300 s for Deno, 900 s for Cargo; Issue #4787). The
 * verification budget, {@link RESOLUTION_GATE_BUDGET_MS}, starts once that
 * check has passed and covers only the tasks after it, so a long type check
 * does not leave a later task unreached.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  checkMergedTree,
  describeRustToolchainGap,
  detectCargoRegistryGap,
  detectRemoteModuleGap,
  detectRustToolchainGap,
  findProjectManifests,
  isCargoOfflineRegistryGap,
  keepOutputTail,
  type MergeGateCause,
  type MergeGateFn,
  type MergeGateOutcome,
  type ProjectKind,
  readManifestTask,
  readManifestTasks,
  withCargoOffline,
} from "./milestone_merge_gate.ts";
import {
  GateAccountUnavailable,
  manifestsFor,
  runRepositoryCommand,
} from "./untrusted_gate_spawn.ts";
import {
  mergeUnitTestWarmupScans,
  scanWorkflowForUnitTestWarmups,
  type UnitTestWarmupScan,
} from "./ci_deno_warmup.ts";
import {
  CARGO_BUILD_SKIPPED_FOR_MERGE,
  shouldSkipEphemeralCargoBuild,
} from "./heavy_build_gate.ts";
import {
  decideSharedQualityFailure,
  decideSharedUnitSuiteFailure,
  failedTopLevelTests,
  isSingleDenoTestCommand,
  runQualityScriptAtDefaultTip,
} from "./resolution_gate_default_tip.ts";
import { serialPassSkipped } from "./deno_test_baseline.ts";
import {
  failedDenoTests,
  recheckFilterArgs,
  recheckPassed,
} from "./unit_suite_recheck.ts";

/**
 * How long the whole verification may run before it is given up on.
 *
 * A single budget across every task, not one per task: this runs inside the
 * sync cycle, and three fifteen-minute tasks per project would block the loop
 * the milestone sync is supposed to stay out of the way of. A verification
 * that does not finish inside it is a failure, never a pass.
 *
 * The budget covers only the tasks after the Issue #974 type check, and starts
 * once that check has passed (Issue #4787). The type check has its own limit,
 * `typeCheckTimeoutMs` in milestone_merge_gate.ts, so a long cold cargo check
 * cannot leave `cargo test` unreached.
 */
export const RESOLUTION_GATE_BUDGET_MS = 900_000;

/**
 * The tasks a resolved tree is verified with, beyond the Issue #974 type
 * check, in the order they run.
 *
 * `test:unit` and `test` are alternatives — the first one the repository
 * defines is the unit suite, so a repo with both does not run its integration
 * tests inside a sync cycle.
 */
export const RESOLUTION_GATE_TASKS = [
  "check:manifests",
  "test:unit",
  "test",
] as const;

/**
 * The repository's own quality gate, run as the unit suite when the tree
 * defines no unit-suite task and no Cargo workspace (Issue #2388).
 *
 * `quality.sh` is the fleet's convention for "everything this repository
 * checks before a PR" — `codebase_map.ts` tells every agent to run it, and the
 * CI-fix path runs it. A repository whose suite is `node --test …` behind that
 * script has no `deno task test` to find, and the gate used to call that
 * "nothing to verify with": a conflict the worker had already resolved
 * correctly was refused, uncharged, for every issue of its milestone, every
 * hour. The script runs a superset of a unit suite, which is more
 * verification than the gate asks for, never less.
 *
 * Run through `bash` rather than executed directly so a script committed
 * without its executable bit still verifies. It is the merged tree of two of
 * the repository's own protected branches — the same trust the `deno task`
 * and `cargo test` branches above already extend.
 *
 * It is also the whole verification of a tree with no Deno or Cargo project
 * (Issue #5731).
 */
export const QUALITY_SCRIPT = "quality.sh";

/** The unit-suite task names, most specific first. */
const UNIT_SUITE_TASKS = ["test:unit", "test"] as const;

/** One task to run in one project. */
export interface ResolutionTask {
  /** Directory the task runs in. */
  dir: string;
  /**
   * `deno task <task>`, `cargo <args>` for a Cargo workspace (#2138), or
   * `script` for the repository's own `quality.sh` (Issue #2388).
   */
  kind: ProjectKind | "script";
  /** The manifest task name, e.g. `check:manifests`; `test` for cargo. */
  task: string;
  /** The argv after the executable. */
  args: string[];
  /** What is left of {@link RESOLUTION_GATE_BUDGET_MS} when it starts. */
  timeoutMs: number;
  /** Set on a CI warm-up step run before the unit suite (Issue #5785). */
  warmup?: true;
  /**
   * The checkout whose repository's declared credentials the task gets, when
   * `dir` is not inside it: the default branch tip's scratch worktree takes
   * the resolved clone's (Issue #5957). Omitted, they are `dir`'s own.
   */
  credentialDir?: string;
}

/** How a task is spelled in a log line or an escalation. */
export function describeTask(task: ResolutionTask): string {
  if (task.kind === "script") return `./${task.args.join(" ")}`;
  return task.kind === "cargo"
    ? `cargo ${task.args.join(" ")}`
    : `deno task ${task.task}`;
}

/**
 * `cargo test` over the whole workspace as the unit suite (Issue #2138) —
 * `--locked` only when a `Cargo.lock` is committed, as the type check does.
 */
export async function cargoTestArgs(dir: string): Promise<string[]> {
  const args = ["test", "--workspace"];
  try {
    if ((await Deno.stat(`${dir}/Cargo.lock`)).isFile) args.push("--locked");
  } catch {
    // no lockfile: an unlocked crate is verified unlocked
  }
  return args;
}

/** Runs one task. Injected in tests; spawns `deno task <name>` in production. */
export type ResolutionTaskRunner = (
  task: ResolutionTask,
) => Promise<
  {
    code: number;
    output: string;
    accountUnavailable?: string;
    /** The command boundary failed before the repository check could run. */
    unrunnable?: true;
    /**
     * Set when the task hit its time limit (Issue #4786), so the caller can
     * tell a timeout from a failing task. Set by the production runner only.
     */
    timedOut?: boolean;
  }
>;

/**
 * Which of a project's tasks verify a resolution.
 * `readManifestTasks` normalises string and command-bearing object tasks;
 * dependencies-only tasks are not discovered as checks or suites.
 *
 * @param defined - Every task the project's manifest declares
 * @returns The tasks to run, in order; empty when it declares none of them
 */
export function resolutionTasksFor(defined: string[]): string[] {
  const tasks: string[] = [];
  if (defined.includes("check:manifests")) tasks.push("check:manifests");
  const unitSuite = UNIT_SUITE_TASKS.find((name) => defined.includes(name));
  if (unitSuite) tasks.push(unitSuite);
  return tasks;
}

/** Whether the tree carries the repository's own quality gate. */
async function hasQualityScript(repoDir: string): Promise<boolean> {
  try {
    return (await Deno.stat(`${repoDir}/${QUALITY_SCRIPT}`)).isFile;
  } catch {
    return false;
  }
}

/**
 * CI's warm-up tasks for `deno task test:unit`, per repo-relative directory,
 * read from the merged tree's `.github/workflows/` (Issue #5785). Only regular
 * files are read, so a linked workflow is not followed; a directory that
 * cannot be listed yields no warm-ups, as a repository without workflows does.
 */
export async function readCiUnitTestWarmups(
  repoDir: string,
): Promise<UnitTestWarmupScan> {
  const dir = `${repoDir}/.github/workflows`;
  const scans: UnitTestWarmupScan[] = [];
  let entries: Deno.DirEntry[];
  try {
    entries = await Array.fromAsync(Deno.readDir(dir));
  } catch {
    return { warmups: {}, notChecked: [] };
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isFile || !/\.ya?ml$/.test(entry.name)) continue;
    let text: string;
    try {
      text = await Deno.readTextFile(`${dir}/${entry.name}`);
    } catch {
      continue;
    }
    scans.push(
      scanWorkflowForUnitTestWarmups(
        `.github/workflows/${entry.name}`,
        text,
      ),
    );
  }
  return mergeUnitTestWarmupScans(scans);
}

/** A project directory relative to the tree, "." for the top. */
function relativeDir(repoDir: string, dir: string): string {
  const root = repoDir.replace(/\/+$/, "");
  if (dir === root) return ".";
  return dir.startsWith(`${root}/`) ? dir.slice(root.length + 1) : dir;
}

/** Whether a task name is the unit suite (the one the issue requires). */
function isUnitSuite(task: string): boolean {
  return (UNIT_SUITE_TASKS as readonly string[]).includes(task);
}

/**
 * Spawn one of the repository's own tasks within the remaining budget. The
 * command runner is injectable so a test can check what a timed-out task
 * returns (Issue #4786), as {@link spawnTypeCheck}'s is (Issue #4787).
 */
export const spawnTask = async (
  task: ResolutionTask,
  /** The command runner. Production uses the real one; tests inject a fake. */
  run: typeof runRepositoryCommand = runRepositoryCommand,
): ReturnType<ResolutionTaskRunner> => {
  // The repository's own code runs with a stated environment and no parent
  // credential (Issue #4659). Build-cache placement for the checkout (Issue
  // #2247) is decided inside runRepositoryCommand, not here.
  const result = await run(
    task.kind === "script"
      ? "bash"
      : task.kind === "cargo"
      ? "cargo"
      : Deno.execPath(),
    task.args,
    {
      cwd: task.dir,
      timeoutMs: task.timeoutMs,
      manifests: await manifestsFor(task.kind, task.dir),
      ...(task.credentialDir === undefined
        ? {}
        : { credentialDir: task.credentialDir }),
    },
  );
  if (!result.ok) {
    return {
      code: 1,
      output: result.error.message,
      ...(result.error instanceof GateAccountUnavailable
        ? { accountUnavailable: result.error.message }
        : { unrunnable: true }),
    };
  }
  const { code, stdout, stderr, timedOut } = result.value;
  const output = [stdout, stderr].map((s) => s.trim()).filter(Boolean)
    .join("\n");
  if (timedOut) {
    return {
      code: 124,
      output: `${output}\n'${
        describeTask(task)
      }' timed out after ${task.timeoutMs}ms`
        .trim(),
      timedOut: true,
    };
  }
  return { code, output };
};

/** A startup error leaves the resolution unverified. */
function unrunnableTask(where: string, error: unknown): MergeGateOutcome {
  return {
    status: "failed",
    detail: `${where} could not be run`,
    output: keepOutputTail(
      error instanceof Error ? error.message : String(error),
    ),
    cause: "check-could-not-run",
  };
}

/** A step killed at its time limit is a timeout, not a verdict (Issue #5162). */
function stepFailureCause(timedOut: boolean | undefined): MergeGateCause {
  return timedOut ? "check-timed-out" : "tree-check-failed";
}

/** How many shared failing tests a passed detail names before it counts the rest. */
const SHARED_FAILURES_SHOWN = 5;

/**
 * Run a failing Deno unit suite's failed tests on the default branch tip and
 * report whether the tip fails every one of them the same way (Issue #6358).
 *
 * @returns The shared failures and the tip commit; `refused` with the tip
 *   worktree's clean-up failure when the failure stands and the worktree
 *   could not be removed; or `undefined` when the failure stands
 */
async function unitSuiteFailureSharedWithTip(
  repoDir: string,
  step: ResolutionTask,
  manifest: string,
  warmups: readonly ResolutionTask[],
  output: string,
  left: number,
  runner: ResolutionTaskRunner,
): Promise<
  | { failing: string[]; sha: string; cleanupError?: string }
  | { refused: true; cleanupError: string }
  | undefined
> {
  if (left <= 0) return undefined;
  // Only one plain `deno test` run shows in one summary that every test of
  // the suite ran; a chained, fail-fast or dependent task does not.
  const task = await readManifestTask(manifest, step.task);
  if (
    task === undefined ||
    !isSingleDenoTestCommand(task.command, task.hasDependencies)
  ) {
    return undefined;
  }
  // A run whose failures cannot all be named, or whose later pass never ran,
  // has nothing the tip can be compared with.
  const names = failedTopLevelTests(output);
  if (names.length === 0 || serialPassSkipped(output)) return undefined;
  const tip = await runQualityScriptAtDefaultTip(
    repoDir,
    { ...step, args: [...step.args, ...recheckFilterArgs(names)] },
    left,
    runner,
    describeTask(step),
    warmups,
  );
  // A tip worktree that could not be removed is reported on a refusal too,
  // as the quality.sh comparison does (Issue #5957).
  const refused = tip.cleanupError === undefined
    ? undefined
    : { refused: true as const, cleanupError: tip.cleanupError };
  if (
    !tip.ok || tip.result.unrunnable || tip.result.accountUnavailable ||
    tip.result.timedOut
  ) {
    return refused;
  }
  const decision = decideSharedUnitSuiteFailure(
    { output, dir: repoDir },
    { code: tip.result.code, output: tip.result.output, dir: tip.dir },
  );
  if (!decision.accepted) return refused;
  return {
    failing: decision.failing,
    sha: tip.sha,
    ...(tip.cleanupError ? { cleanupError: tip.cleanupError } : {}),
  };
}

/**
 * Verify a tree whose conflicts the worker resolved itself.
 *
 * @param repoDir - Root of the merged working tree (the clone's cwd)
 * @param runner - Override the spawned task (tests)
 * @returns `passed` when every task that ran passed. A task left to CI because
 *   the host could not fetch its remote modules (Issue #4422) is not run, so
 *   the passed outcome names it in `suiteLeftToCi` and in its detail. A type
 *   check left to CI the same way is carried through as `checkLeftToCi`
 *   (Issue #4441), so the report does not claim it passed. A Cargo step (check
 *   carried through, or `cargo test`) that hit its time limit (Issue #4786) is
 *   left to CI the same way and named as timed out in the passed detail; a Cargo
 *   step that could not reach its crate registry even on an offline retry
 *   (Issue #4786) is left to CI likewise and named in the passed detail; a Deno
 *   task that times out is still a failure. A tree with no Deno or Cargo
 *   project is verified by its `quality.sh` alone (Issue #5731). A `quality.sh`
 *   that fails on the tree is accepted only when the default branch tip fails
 *   it with the same exit code, every `❌` line, failure diagnostic and
 *   failing-step output line of the tree is the tip's, compared exactly (tree
 *   paths masked and `⏱` timing lines dropped; no duration or secret masked),
 *   and the tree passed at least one `✅` step and every `✅` step the tip
 *   passes (Issue #5957). Those `✅` steps verified the tree;
 *   the failing step and the rest are left to CI, named in `suiteLeftToCi` and
 *   the detail, which never says quality.sh passed. A failure the tip does not
 *   share is refused. A Deno unit suite whose every failing test fails the same
 *   way on the tip is accepted the same way, its shared failures left to CI
 *   (Issue #6358). `skipped` when
 *   the tree defines nothing to run, which the caller must treat as a refusal. That
 *   refusal is fail closed: an all-left-to-CI tree where no unit suite or
 *   quality script ran is still `skipped`, and the early `skipped` return (the
 *   type check did not pass) never carries `checkLeftToCi`
 */
export async function verifyResolvedTree(
  repoDir: string,
  runner: ResolutionTaskRunner = spawnTask,
  /** The Issue #974 type check. Injected in tests; the real gate otherwise. */
  typeCheck: MergeGateFn = checkMergedTree,
  /** Reads the clock. Injected in tests so the budget is deterministic. */
  now: () => number = () => Date.now(),
  /**
   * Whether the ephemeral cargo build must not run (Issue #4326).
   * Defaults to a fresh read of the host-disk budget. A mixed tree's type
   * check still passes, so the detail string is not where this is decided.
   */
  skipCargoBuild: () => Promise<boolean> = () =>
    shouldSkipEphemeralCargoBuild(repoDir),
): Promise<MergeGateOutcome> {
  // A tree that cannot be read is a verification that could not be run.
  try {
    if (!(await Deno.stat(repoDir)).isDirectory) {
      return {
        status: "failed",
        detail: `merged tree '${repoDir}' is not a directory — nothing ` +
          `verified the resolution`,
        output: "",
        cause: "tree-unreadable",
      };
    }
  } catch (err) {
    return {
      status: "failed",
      detail: `merged tree '${repoDir}' could not be read — nothing verified ` +
        `the resolution`,
      output: keepOutputTail(err instanceof Error ? err.message : String(err)),
      cause: "tree-unreadable",
    };
  }

  // The Issue #974 gate first, exactly as it stands — including its fallback
  // to a whole-tree `deno check` where the manifest names no `check` task.
  // Re-implementing it here would quietly drop that fallback, and a
  // resolution pushed without any type check is the state #974 exists to end.
  const typed = await typeCheck(repoDir);
  const projects = await findProjectManifests(repoDir);
  let noTypeCheckProject = false;
  if (typed.status !== "passed") {
    if (typed.status === "failed") return typed;
    // Issue #5731: a tree with no Deno or Cargo project gives the type check
    // nothing to check, so its own quality.sh is the verification, if any.
    if (projects.length === 0 && await hasQualityScript(repoDir)) {
      noTypeCheckProject = true;
    } else {
      return {
        status: "skipped",
        detail: `${typed.detail} — the Issue #974 type check did not run`,
        output: typed.output,
        ...(typed.cargoSkipped ? { cargoSkipped: true } : {}),
      };
    }
  }

  // The budget starts after the type check, which has its own limit, so a long
  // cold cargo check does not spend the budget of the tasks after it (Issue
  // #4787).
  const deadline = now() + RESOLUTION_GATE_BUDGET_MS;

  const ran: string[] = noTypeCheckProject ? [] : [typed.detail];
  // Tasks the host could not run for want of remote modules (Issue #4422).
  const leftToCi: string[] = [];
  let unitSuiteRan = false;
  let unitSuiteLeftToCi = false;
  // Set when quality.sh failed on the tree at a step the default branch tip
  // fails identically (Issue #5957). It is left to CI and named in the passed
  // detail, which never claims quality.sh passed.
  let sharedFailureNote: string | undefined;
  // Re-read the budget. A mixed tree's type check returns `passed` after it
  // skips cargo, and parsing that detail would miss a budget that flipped
  // between the two gates (Issue #4326). The type check's own `cargoSkipped`
  // is honoured as well: a `cargo check` that timed out (Issue #4786) fills
  // the same cold target as `cargo test`, so the suite waits for CI too.
  const skipCargo = projects.some((project) => project.kind === "cargo") &&
    (typed.cargoSkipped === true || await skipCargoBuild());
  let skippedCargoSuite = false;
  // Cargo steps left to CI: those that hit their time limit, and those that
  // could not reach their crate registry even offline (Issue #4786). Each entry
  // names the step and its cause; the passed detail adds the CI suffix.
  const cargoLeftNotes: string[] = [];
  // Deno unit suites whose only failures the default branch tip shares
  // (Issue #6358). Each is named in the passed detail and left to CI.
  const sharedSuiteNotes: string[] = [];
  // CI's warm-up steps for each directory's `deno task test:unit` (Issue
  // #5785), read only when a Deno project is there to run them.
  const ciWarmups = projects.some((project) => project.kind === "deno")
    ? (await readCiUnitTestWarmups(repoDir)).warmups
    : {};
  // Run Deno first: a cargo timeout may consume the whole remaining budget.
  const orderedProjects = [
    ...projects.filter((project) => project.kind !== "cargo"),
    ...projects.filter((project) => project.kind === "cargo"),
  ];
  for (const project of orderedProjects) {
    if (project.kind === "cargo" && skipCargo) {
      // `cargo test` fills the same ephemeral target the type check declined
      // to fill. The suite waits for CI.
      skippedCargoSuite = true;
      continue;
    }
    // Issue #2138: a Cargo workspace's unit suite is `cargo test`; a Deno
    // project's is whichever of its tasks resolutionTasksFor names.
    const planned: ResolutionTask[] = project.kind === "cargo"
      ? [{
        dir: project.dir,
        kind: "cargo",
        task: "test",
        args: await cargoTestArgs(project.dir),
        timeoutMs: 0,
      }]
      : resolutionTasksFor(await readManifestTasks(project.manifest)).flatMap(
        (task): ResolutionTask[] => {
          const step: ResolutionTask = {
            dir: project.dir,
            kind: "deno",
            task,
            args: ["task", task],
            timeoutMs: 0,
          };
          if (task !== "test:unit") return [step];
          // CI runs these first, so the unit suite starts on a warm cache
          // (Issue #5785).
          const warmups = ciWarmups[relativeDir(repoDir, project.dir)] ?? [];
          return [
            ...warmups.map((name): ResolutionTask => ({
              dir: project.dir,
              kind: "deno",
              task: name,
              args: ["task", name],
              timeoutMs: 0,
              warmup: true,
            })),
            step,
          ];
        },
      );
    // A warm-up that could not run leaves the unit suite after it to CI.
    let warmupLeftSuite = false;
    for (const step of planned) {
      const task = step.task;
      const where = step.warmup
        ? `${
          describeTask(step)
        } (CI's warm-up before deno task test:unit) in ${project.dir}`
        : `${describeTask(step)} in ${project.dir}`;
      if (warmupLeftSuite) {
        leftToCi.push(
          `${where} was not run, as CI's warm-up before it could not run`,
        );
        if (isUnitSuite(task) && !step.warmup) unitSuiteLeftToCi = true;
        continue;
      }
      let timeoutMs = deadline - now();
      if (timeoutMs <= 0) {
        return {
          status: "failed",
          detail: `${where} was not reached within the ` +
            `${RESOLUTION_GATE_BUDGET_MS}ms verification budget — the ` +
            `resolution is unverified, so it is not pushed`,
          output: "",
          cause: "check-timed-out",
        };
      }
      let result: Awaited<ReturnType<ResolutionTaskRunner>>;
      try {
        result = await runner({ ...step, timeoutMs });
      } catch (err) {
        // Unrunnable is not clean — the resolution stays unverified.
        return unrunnableTask(where, err);
      }
      // The cause the first attempt named when it could not reach the crate
      // registry (Issue #4786); set only when the step was retried offline.
      let registryCause: string | undefined;
      const firstGap = step.kind === "cargo" && result.code !== 0 &&
          !result.timedOut && !result.accountUnavailable && !result.unrunnable
        ? detectCargoRegistryGap(result.output)
        : undefined;
      if (firstGap) {
        // A cargo step that cannot reach its registry is retried once offline,
        // from the local cargo cache, inside whatever budget is left (Issue
        // #4786). The retry gets a fresh reading of the clock.
        registryCause = firstGap.cause;
        timeoutMs = deadline - now();
        if (timeoutMs <= 0) {
          return {
            status: "failed",
            detail: `${where} was not reached within the ` +
              `${RESOLUTION_GATE_BUDGET_MS}ms verification budget — the ` +
              `resolution is unverified, so it is not pushed`,
            output: "",
            cause: "check-timed-out",
          };
        }
        try {
          result = await runner({
            ...step,
            args: withCargoOffline(step.args),
            timeoutMs,
          });
        } catch (err) {
          return unrunnableTask(where, err);
        }
        // Still no registry after the offline retry: the step is left to CI,
        // with the first attempt's cause (Issue #4786).
        if (
          result.code !== 0 && !result.accountUnavailable &&
          !result.unrunnable &&
          isCargoOfflineRegistryGap(result.output)
        ) {
          skippedCargoSuite = true;
          cargoLeftNotes.push(
            `${where} could not reach its crate registry (${registryCause})`,
          );
          continue;
        }
      }
      if (result.unrunnable) return unrunnableTask(where, result.output);
      if (result.accountUnavailable) {
        leftToCi.push(`${where}: ${result.accountUnavailable}`);
        if (step.warmup) warmupLeftSuite = true;
        else if (step.kind === "cargo" || isUnitSuite(task)) {
          unitSuiteLeftToCi = true;
        }
        continue;
      }
      if (result.code !== 0) {
        // Issue #4786: a cargo step that hit its time limit on a cold ephemeral
        // target says nothing about the resolution, so it is left to CI. A
        // Deno task that times out is still a failure, below.
        if (step.kind === "cargo" && result.timedOut) {
          skippedCargoSuite = true;
          cargoLeftNotes.push(`${where} timed out after ${timeoutMs}ms`);
          continue;
        }
        // Issue #4422: a Deno task that could not fetch a remote module ran on
        // a host with no route to the module host. That is an environment
        // fault, so the task is left to CI rather than failed or passed.
        const remote = step.kind === "deno"
          ? detectRemoteModuleGap(result.output)
          : undefined;
        if (remote) {
          leftToCi.push(
            `${where} could not fetch its remote modules (${remote.cause})`,
          );
          if (step.warmup) warmupLeftSuite = true;
          else if (isUnitSuite(task)) unitSuiteLeftToCi = true;
          continue;
        }
        // Issue #3255: `cargo test` fails the same way `cargo check` does
        // when the host's rustc is older than the tree's rust-version — an
        // environment fault, not a bad resolution, so it is named as such.
        const gap = step.kind === "cargo"
          ? detectRustToolchainGap(result.output)
          : undefined;
        if (gap) {
          return {
            status: "failed",
            detail: describeRustToolchainGap(where, result.code, gap),
            output: keepOutputTail(result.output),
            toolchainGap: gap,
            cause: "rust-toolchain-too-old",
          };
        }
        // Issue #5969: a test that fails and then passes on this same tree is
        // no verdict on the merge. The tree stays unverified and unpushed, but
        // the failure is not charged to the branch.
        const failing = step.kind === "deno" && !step.warmup &&
            isUnitSuite(task) && !result.timedOut
          ? failedDenoTests(result.output)
          : undefined;
        const left = deadline - now();
        if (failing !== undefined && left > 0) {
          let again: Awaited<ReturnType<ResolutionTaskRunner>> | undefined;
          try {
            again = await runner({
              ...step,
              args: [...step.args, ...recheckFilterArgs(failing)],
              timeoutMs: left,
            });
          } catch {
            // The second run only ever excuses the first, so the first stands.
          }
          if (
            again !== undefined && !again.timedOut && !again.unrunnable &&
            !again.accountUnavailable && recheckPassed(again, failing)
          ) {
            return {
              status: "failed",
              detail: `${where} failed (exit ${result.code}), but its ` +
                `failing test(s) passed when run again on the same tree: ` +
                `'${failing.join("', '")}' — the tree is unverified, so it ` +
                `is not pushed (Issue #5969)`,
              output: keepOutputTail(result.output),
              cause: "check-intermittent",
            };
          }
        }
        // Issue #6358: a unit suite whose failing tests fail the same way on
        // the default branch tip failed for a reason the merge did not bring
        // (a native library CI builds and this host lacks, say). The tests
        // that passed verified the tree; the shared failures are left to CI.
        if (
          step.kind === "deno" && !step.warmup && isUnitSuite(task) &&
          !result.timedOut
        ) {
          const shared = await unitSuiteFailureSharedWithTip(
            repoDir,
            step,
            project.manifest,
            planned.filter((planStep) => planStep.warmup),
            result.output,
            deadline - now(),
            runner,
          );
          if (shared !== undefined && "refused" in shared) {
            return {
              status: "failed",
              detail: `${where} failed (exit ${result.code}); ` +
                shared.cleanupError,
              output: keepOutputTail(result.output),
              cause: stepFailureCause(result.timedOut),
            };
          }
          if (shared !== undefined) {
            sharedSuiteNotes.push(
              `${where} failed (exit ${result.code}) only in ` +
                `${shared.failing.length} test(s) that fail the same way on ` +
                `the default branch tip ${shared.sha.slice(0, 12)} ('${
                  shared.failing.slice(0, SHARED_FAILURES_SHOWN).join("', '")
                }'${
                  shared.failing.length > SHARED_FAILURES_SHOWN
                    ? `, and ${
                      shared.failing.length - SHARED_FAILURES_SHOWN
                    } more`
                    : ""
                }), so they did not verify the resolution — left to the ` +
                `milestone PR's CI (Issue #6358)` +
                (shared.cleanupError ? `; ${shared.cleanupError}` : ""),
            );
            unitSuiteRan = true;
            continue;
          }
        }
        return {
          status: "failed",
          detail: step.warmup
            ? `${where} failed (exit ${result.code}), so the unit suite was ` +
              `not checked`
            : `${where} failed (exit ${result.code})`,
          output: keepOutputTail(result.output),
          cause: stepFailureCause(result.timedOut),
        };
      }
      // A step that passed only on the offline retry says so (Issue #4786).
      ran.push(
        registryCause !== undefined
          ? `${where} (verified offline from the local cargo cache, Issue #4786)`
          : where,
      );
      if (!step.warmup && (step.kind === "cargo" || isUnitSuite(task))) {
        unitSuiteRan = true;
      }
    }
  }

  // `quality.sh` runs cargo. It is not a substitute for a suite the budget
  // just skipped, and a `skipped` verdict would refuse the resolution that
  // budget exists to let land (Issue #4326).
  const cargoSkippedAsOnlySuite = !unitSuiteRan && skippedCargoSuite;
  // A unit suite the host could not fetch (Issue #4422) is not replaced by
  // quality.sh either: the script runs the same suite and hits the same host
  // limit, so the suite stays left to CI.
  if (
    !unitSuiteRan && !skippedCargoSuite && !unitSuiteLeftToCi &&
    await hasQualityScript(repoDir)
  ) {
    // Issue #2388: no manifest names a unit suite, but the repository has its
    // own quality gate — run that, inside whatever budget is left.
    const step: ResolutionTask = {
      dir: repoDir,
      kind: "script",
      task: QUALITY_SCRIPT,
      args: [QUALITY_SCRIPT],
      timeoutMs: 0,
    };
    const where = `${describeTask(step)} in ${repoDir}`;
    const timeoutMs = deadline - now();
    if (timeoutMs <= 0) {
      return {
        status: "failed",
        detail: `${where} was not reached within the ` +
          `${RESOLUTION_GATE_BUDGET_MS}ms verification budget — the ` +
          `resolution is unverified, so it is not pushed`,
        output: "",
        cause: "check-timed-out",
      };
    }
    let result: Awaited<ReturnType<ResolutionTaskRunner>>;
    try {
      result = await runner({ ...step, timeoutMs });
    } catch (err) {
      return unrunnableTask(where, err);
    }
    if (result.unrunnable) return unrunnableTask(where, result.output);
    if (result.accountUnavailable) {
      leftToCi.push(`${where}: ${result.accountUnavailable}`);
      unitSuiteLeftToCi = true;
    } else if (result.code !== 0) {
      // A refusal keeps the shape it has always had; only its reason is new.
      const refuse = (
        reason: string,
        cleanupError?: string,
      ): MergeGateOutcome => ({
        status: "failed",
        detail: `${where} failed (exit ${result.code}) — ${reason}` +
          (cleanupError ? `; ${cleanupError}` : ""),
        output: keepOutputTail(result.output),
        cause: "tree-check-failed",
      });
      if (result.timedOut) {
        return {
          status: "failed",
          detail: `${where} failed (exit ${result.code})`,
          output: keepOutputTail(result.output),
          cause: stepFailureCause(result.timedOut),
        };
      }
      // Issue #5957: a failure the default branch tip already has is not the
      // resolution's, so it is compared with the tip's own run.
      const left = deadline - now();
      if (left <= 0) {
        return refuse(
          "no budget left to run quality.sh on the default branch tip",
        );
      }
      const tip = await runQualityScriptAtDefaultTip(
        repoDir,
        step,
        left,
        runner,
      );
      if (!tip.ok) return refuse(tip.reason, tip.cleanupError);
      if (tip.result.unrunnable) {
        return refuse(
          "quality.sh could not be run on the default branch tip",
          tip.cleanupError,
        );
      }
      if (tip.result.accountUnavailable) {
        return refuse(
          `quality.sh could not run on the default branch tip: ${tip.result.accountUnavailable}`,
          tip.cleanupError,
        );
      }
      if (tip.result.timedOut) {
        return refuse(
          "quality.sh timed out on the default branch tip",
          tip.cleanupError,
        );
      }
      const decision = decideSharedQualityFailure(
        { code: result.code, output: result.output, dir: repoDir },
        { code: tip.result.code, output: tip.result.output, dir: tip.dir },
      );
      if (!decision.accepted) {
        return refuse(decision.reason, tip.cleanupError);
      }
      // The ✅ steps verified the tree; the failing step and those after it
      // did not complete here, so they are left to CI.
      unitSuiteRan = true;
      sharedFailureNote = `${where} verified the steps it reported passing ` +
        `('${
          decision.passed.join("', '")
        }'); it failed (exit ${result.code}) ` +
        `at '${decision.failing.join("', '")}', which the default branch tip ` +
        `${tip.sha.slice(0, 12)} fails identically, so that step and every ` +
        `step after it did not complete here — left to the milestone PR's CI ` +
        `(Issue #5957)` +
        (tip.cleanupError ? `; ${tip.cleanupError}` : "");
    } else {
      ran.push(where);
      unitSuiteRan = true;
    }
  }

  // Nothing else verified a tree with no type-check project, so a quality.sh
  // left to CI leaves it unverified: fail closed (Issue #5731).
  if (noTypeCheckProject && !unitSuiteRan) {
    return {
      status: "skipped",
      detail: `no deno.json(c) or Cargo.toml under '${repoDir}' and ` +
        `./${QUALITY_SCRIPT} did not run — nothing verified the resolution` +
        (leftToCi.length > 0
          ? `; ${leftToCi.join("; ")} — left to the milestone PR's CI`
          : ""),
      output: "",
    };
  }

  // A unit suite left to CI for want of remote modules is not "nothing ran the
  // cases" either: it was not run because the host could not, and the report
  // names it (Issue #4422).
  if (!unitSuiteRan && !cargoSkippedAsOnlySuite && !unitSuiteLeftToCi) {
    // Choosing a side compiles perfectly while dropping the other side's
    // behaviour, so the type check alone does not verify a resolution.
    return {
      status: "skipped",
      detail: `no ${UNIT_SUITE_TASKS.join("/")} task, Cargo.toml or ` +
        `${QUALITY_SCRIPT} under '${repoDir}' — nothing ran the cases that ` +
        "would show a dropped implementation",
      output: "",
    };
  }

  const cargoLeftToCi = skippedCargoSuite || typed.cargoSkipped === true;
  const cargoNote = cargoLeftToCi &&
      !typed.detail.includes(CARGO_BUILD_SKIPPED_FOR_MERGE)
    ? `; ${CARGO_BUILD_SKIPPED_FOR_MERGE} (Issue #4326)`
    : "";
  const suiteNote = leftToCi.length > 0
    ? `; ${leftToCi.join("; ")} — left to the milestone PR's CI (Issue #4422)`
    : "";
  const sharedSuiteNote = sharedSuiteNotes.map((note) => `; ${note}`).join("");
  const cargoLeftNote = cargoLeftNotes.map((note) =>
    `; ${note} — left to CI (Issue #4786)`
  ).join("");
  const noTypeCheckNote = noTypeCheckProject
    ? sharedFailureNote === undefined
      ? `; no deno.json(c) or Cargo.toml, so no Issue #974 type check ran — ` +
        `./${QUALITY_SCRIPT} is the whole verification (Issue #5731)`
      : `; no deno.json(c) or Cargo.toml, so no Issue #974 type check ran — ` +
        `the ✅ steps ./${QUALITY_SCRIPT} reported before it failed are the ` +
        `whole verification (Issues #5731, #5957)`
    : "";
  const ranDetail = sharedFailureNote === undefined
    ? `${ran.join("; ")} passed`
    : ran.length > 0
    ? `${ran.join("; ")} passed; ${sharedFailureNote}`
    : sharedFailureNote;
  const suiteLeftToCi = [
    ...leftToCi,
    ...sharedSuiteNotes,
    ...(sharedFailureNote === undefined ? [] : [sharedFailureNote]),
  ];
  return {
    status: "passed",
    detail: `${ranDetail}${sharedSuiteNote}${cargoNote}${cargoLeftNote}` +
      `${suiteNote}${noTypeCheckNote}`,
    output: "",
    ...(cargoLeftToCi ? { cargoSkipped: true } : {}),
    ...(suiteLeftToCi.length > 0
      ? { suiteLeftToCi: suiteLeftToCi.join("; ") }
      : {}),
    ...(typed.checkLeftToCi ? { checkLeftToCi: typed.checkLeftToCi } : {}),
  };
}
