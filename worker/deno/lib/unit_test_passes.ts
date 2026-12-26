/**
 * The gate's unit suite, as two `deno test` passes (Issue #940).
 *
 * One sequential `deno test` took 42+ minutes on a 10-core host against a
 * 45-minute phase budget, so issues died in `quality_gate` having changed
 * nothing wrong (#805 twice, #808). `--parallel` runs the same suite in
 * minutes, but 144 files cannot share a machine: 116 mutate the process
 * environment or working directory and race each other (#880), 40 are bound
 * to a wall-clock reading their own workers beat, and 2 race a real
 * subprocess.
 *
 * So the suite runs twice, over disjoint halves of the same scope:
 *
 * 1. **parallel** — everything except the integration suites (#907) and the
 *    files that cannot share a machine (#880, #940), under `--parallel`.
 * 2. **serial** — exactly those files, no `--parallel`, where mutating the
 *    process environment is safe again and a stopwatch means something.
 *
 * The halves are built from the two manifests rather than written out, so
 * dropping a file from `PARALLEL_UNSAFE_TEST_FILES` moves it from the slow
 * pass to the fast one and nothing else has to change. Both passes exclude
 * `INTEGRATION_TEST_FILES` (#907), which CI runs where the environment is
 * provisioned for them. The three `run.ps1` launcher suites are the named
 * exception (#1598): the image ships PowerShell 7 (#1596), so the gate's own
 * environment provides what they need and `IN_GATE_SCRIPT_SUITES` keeps them
 * in the passes rather than in the exclusion.
 *
 * That exclusion used to be described here as what "keeps the 32 pre-existing
 * pwsh failures out of the verdict". There are no such failures to keep out,
 * and describing the split that way is what made a standing red sound like a
 * property of the gate. #971 re-measured those suites on a host with
 * PowerShell installed and found test-side defects, not a standing failure —
 * chiefly `setup_ps1_test.ts` resolving `pwsh` against the developer's own
 * `PATH` and then spawning it with `clearEnv: true` and
 * `PATH: "/usr/bin:/bin"` — all fixed in #988. The suites are excluded because
 * they need a provisioned environment, never because they are expected to fail.
 *
 * `DENO_JOBS` is bounded to {@link CONTAINER_DENO_JOBS} inside the container
 * and left at Deno's default on the host. The container has a memory ceiling
 * and a SIGKILL history (#4267); an unbounded worker count is how a green
 * suite becomes an OOM. An operator who sets `DENO_JOBS` themselves wins —
 * the bound is a default, not a policy.
 *
 * Both passes run with a BUILT environment rather than the worker's own
 * (Issue #1281): the suite is repository-supplied code, so
 * {@link testStageEnv} applies the same allowlist every other
 * repository-controlled spawn gets.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import {
  INTEGRATION_TEST_FILES,
  integrationTestIgnoreArg,
} from "./integration_test_manifest.ts";
import {
  PARALLEL_UNSAFE_TEST_FILES,
  parallelUnsafeIgnoreArg,
} from "./parallel_unsafe_test_manifest.ts";
import {
  RUN_MODE_TEST_FILES,
  RUN_MODE_TEST_PARTS,
} from "./run_mode_test_files.ts";
import { buildUntrustedCommandEnv } from "./untrusted_command_env.ts";
import { normaliseTestPath } from "./unit_test_time_budget.ts";
import {
  CONTAINER_IMAGE_STAMP_ENV,
  runningInContainerImage,
} from "./container_stamp.ts";

/**
 * The variable the container image exports and no host run has (#4269).
 *
 * `fleet_health.ts` and `optional_feature_env.ts` already read exactly this
 * to tell the two apart; a third spelling of "am I in the container" would
 * be a third thing to keep in step. So this is an alias for
 * {@linkcode CONTAINER_IMAGE_STAMP_ENV} rather than its own string literal
 * (Issue #1493): the name stays for the callers that import it, the
 * definition lives in `container_stamp.ts`.
 */
export const CONTAINER_MARKER_VAR = CONTAINER_IMAGE_STAMP_ENV;

/**
 * Names the suite genuinely needs beyond `ALLOWED_ENV_NAMES` (Issue #1281).
 *
 * The base allowlist covers finding and running tools — `PATH`, `HOME`,
 * `TMPDIR`, `DENO_DIR`, locale. These are the extras this particular
 * repository-controlled command has a reason for, and every one of them is a
 * switch or a path, never a credential:
 *
 * - `DENO_JOBS` — an operator debugging a race pins the worker count, and the
 *   container bound below is only a default. Dropped, that override would be
 *   silently replaced by the bound.
 * - `VIBE_IMAGE_AGENT_PROVIDERS` is deliberately NOT here (Issue #4328). The
 *   image stamp tells container from host (#4269), and the suite is written to
 *   run as a host run, as CI does. Forwarded from the worker's container, it
 *   makes provider-availability checks throw for providers the test never
 *   asked about ("did not install the codex coding-agent provider"). The
 *   container bound on `DENO_JOBS` is decided from the parent environment
 *   `unitTestPasses` is given, not from this child environment, so withholding
 *   the stamp here does not lift that bound.
 * - The opt-in switches (`RUN_INTEGRATION_TESTS`, `VIBE_PWSH`,
 *   `VIBE_CONTAINMENT_REQUIRED`, `VIBE_CONTAINMENT_IMAGE`,
 *   `VIBE_GHOSTCOMMIT_LIVE_VISION`, `VIBE_GHOSTCOMMIT_VISION_DRIVER`) —
 *   each turns a suite's SKIP into a real run. Dropping them would not fail
 *   the gate; it would quietly shrink it, which is worse.
 * - `XDG_RUNTIME_DIR` — where `container_containment_test.ts` looks for the
 *   rootless Podman socket.
 * - `PATHEXT` — how `tests/support/pwsh.ts` resolves an executable on Windows.
 *
 * Adding a name here is a decision about what repository-supplied test code
 * may read, so keep it short and say why.
 */
export const TEST_STAGE_EXTRA_ENV_NAMES: readonly string[] = [
  "DENO_JOBS",
  "RUN_INTEGRATION_TESTS",
  "VIBE_PWSH",
  "VIBE_CONTAINMENT_REQUIRED",
  "VIBE_CONTAINMENT_IMAGE",
  "VIBE_GHOSTCOMMIT_LIVE_VISION",
  "VIBE_GHOSTCOMMIT_VISION_DRIVER",
  "XDG_RUNTIME_DIR",
  "PATHEXT",
];

/**
 * Parallel workers allowed inside the container.
 *
 * Four is the count the `DENO_JOBS=4` trial recorded in #880 was measured
 * at, and it leaves headroom under the container's memory ceiling. The host,
 * which has neither the ceiling nor the SIGKILL history, keeps Deno's
 * default of one worker per core.
 */
export const CONTAINER_DENO_JOBS = "4";

/**
 * The environment the `deno test` stage runs with (Issue #1281).
 *
 * BUILT from an allowlist, never inherited — the same rule
 * `untrusted_command_env.ts` states for every other repository-controlled
 * spawn, and for the same reason. The suite is repository-supplied code: it
 * includes the `*_test.ts` files the coding agent added or edited during this
 * run, and the gate runs it before the work is pushed. Handed the worker's
 * whole environment it could read `GH_TOKEN`, the provider credentials
 * `credential_preflight.ts` exports into the process, and the worker-only
 * secrets `agent_env.ts` denies to every agent child by name.
 *
 * This replaced a two-name denylist (`CONFIG_PATH`, `WORK_DIR`) that scrubbed
 * no credential at all. Those two are still absent — nothing puts them on the
 * allowlist — so the reasons they were dropped in the first place still hold:
 *
 * - `CONFIG_PATH` (#891): the container exports
 *   `/home/vibe/.vibe-coder/run-config/.config.json`, thirty-three tests point
 *   `CONFIG_FILE` at their own fixture in a temp directory, and `setup.sh`'s
 *   guard — rightly — fails them all on `CONFIG_FILE and CONFIG_PATH are both
 *   set and name different files`. A gate that fails on its own container
 *   teaches everyone to re-run rather than read.
 * - `WORK_DIR` (#1098): the container exports the live worker volume, and
 *   production surfaces still read it (`audit_journal.ts`,
 *   `agent_mcp_config.ts`, `deepseek_env.ts`). The gate has no business
 *   handing the running fleet's state directory to four parallel test workers.
 *
 * The allowlist covers both without naming either, and covers the next
 * credential nobody has added yet — which a denylist cannot.
 */
export function testStageEnv(
  base: Record<string, string>,
): Record<string, string> {
  return buildUntrustedCommandEnv({
    source: base,
    extraNames: TEST_STAGE_EXTRA_ENV_NAMES,
  });
}

/** The permission set both passes run with. */
const TEST_PERMISSION_FLAGS: readonly string[] = [
  "--allow-read",
  "--allow-env",
  "--allow-run",
  "--allow-write",
  "--allow-sys=hostname",
];

/**
 * The reporter both passes run with (Issue #2430).
 *
 * `deno test --reporter` takes one of `pretty`, `dot`, `junit`, `tap`. None
 * is silent on a green run, but `dot` is the quietest — one character per
 * test against `pretty`'s line per test — and it is the only quiet one that
 * keeps a failure intact.
 */
export const TEST_REPORTER_FLAG = "--reporter=dot";

/**
 * The stage transcript one finished pass contributes.
 *
 * Nothing when the pass passed or never ran: `dot` still prints a dot per
 * test and an `ok | N passed` line, and {@link summariseUnitTestPasses}
 * already reports the pass's verdict and cost. Everything when it failed —
 * the failing test's name, its assertion message and its stack trace all
 * belong in front of the reader.
 */
export function unitTestPassTranscript(
  label: string,
  exitCode: number | null,
  output: string,
): string[] {
  if (exitCode === 0 || exitCode === null) return [];
  return [`=== deno tests: ${label} pass ===`, output];
}

/** One `deno test` invocation, ready to spawn. */
export interface UnitTestPass {
  /** Short identifier used in the stage's reported output. */
  label: string;
  /** One line saying what this pass covers, for the operator. */
  description: string;
  /** The full argument vector, `deno` included. */
  args: readonly string[];
  /** The environment this pass runs with. */
  env: Record<string, string>;
  /**
   * Where the pass writes its JUnit report, for the time budget
   * (Issue #2642). Absent when the caller asked for no report.
   */
  junitPath?: string;
}

/** Inputs for {@link unitTestPasses}. */
export interface UnitTestPassOptions {
  /** The resolved `deno` executable. */
  denoCmd: string;
  /** The ambient environment, normally `Deno.env.toObject()`. */
  env: Record<string, string>;
  /**
   * Flags inserted straight after `test`, before the permission set. The
   * `test:unit` task uses this for `--frozen --lock=deno.lock`; the gate
   * passes none.
   */
  extraArgs?: readonly string[];
  /** The manifests, injected so a test can vary them. */
  integrationFiles?: readonly string[];
  parallelUnsafeFiles?: readonly string[];
  /**
   * A directory for each pass's JUnit report (Issue #2642): the pass writes
   * `<junitDir>/<label>.xml`, which the time budget reads back.
   */
  junitDir?: string;
}

/** The JUnit report path and flag for one pass, when a directory is given. */
function junitFor(
  junitDir: string | undefined,
  label: string,
): { flag: string[]; field: { junitPath?: string } } {
  if (junitDir === undefined) return { flag: [], field: {} };
  const junitPath = `${junitDir}/${label}.xml`;
  return { flag: [`--junit-path=${junitPath}`], field: { junitPath } };
}

/**
 * The files the serial pass names explicitly.
 *
 * A file can be both a mutator and an integration suite —
 * `container_entrypoint_test.ts` is — and naming it here would run in the
 * gate the very suites #907 took out of it.
 */
export function serialPassFiles(
  parallelUnsafeFiles: readonly string[] = PARALLEL_UNSAFE_TEST_FILES,
  integrationFiles: readonly string[] = INTEGRATION_TEST_FILES,
): readonly string[] {
  const excluded = new Set(integrationFiles);
  return parallelUnsafeFiles.filter((file) => !excluded.has(file));
}

/**
 * `test`, the caller's extra flags, and the flags every pass shares.
 */
function commonTestArgs(extraArgs: readonly string[]): string[] {
  // The gate's own `deno check '**/*.ts'` stage type-checks the whole graph
  // including tests/**, so `deno test` need not build a second full
  // TypeScript program (Issue #4347). In parallel mode both used to start
  // together and miss the shared cache — the memory spike quality.sh blames
  // for the in-container SIGKILLs.
  // Issue #2430: the gate's output is quoted back into prompts, and `pretty`
  // spends ~23,000 lines saying that a test passed. `dot` is the quietest
  // reporter `deno test` accepts that still prints a failure in full — name,
  // assertion message, diff and stack trace. It follows the permission set so
  // `extraArgs` keep the position `test:unit` expects.
  return [
    "test",
    ...extraArgs,
    "--no-check",
    ...TEST_PERMISSION_FLAGS,
    TEST_REPORTER_FLAG,
  ];
}

/** The parallel pass's environment: the container bounds `DENO_JOBS`. */
function parallelPassEnv(
  options: UnitTestPassOptions,
  env: Record<string, string>,
): Record<string, string> {
  const parallelEnv = { ...env };
  // An operator's own DENO_JOBS wins; the bound is only a default.
  if (
    runningInContainerImage((name) => options.env[name]) &&
    parallelEnv.DENO_JOBS === undefined
  ) {
    parallelEnv.DENO_JOBS = CONTAINER_DENO_JOBS;
  }
  return parallelEnv;
}

/**
 * The two passes the unit suite runs as, in order.
 *
 * Order matters: the fast pass runs first, so the common failure is reported
 * in minutes rather than after the slow pass has finished.
 */
export function unitTestPasses(
  options: UnitTestPassOptions,
): readonly UnitTestPass[] {
  const integrationFiles = options.integrationFiles ?? INTEGRATION_TEST_FILES;
  const parallelUnsafeFiles = options.parallelUnsafeFiles ??
    PARALLEL_UNSAFE_TEST_FILES;
  const extraArgs = options.extraArgs ?? [];
  const serialFiles = serialPassFiles(parallelUnsafeFiles, integrationFiles);
  const env = testStageEnv(options.env);

  const common = commonTestArgs(extraArgs);

  // Issue #907: the suites that copy the repository's own `.sh`/`.ps1` into
  // a temp tree, stub a PATH and spawn them are integration tests. They cost
  // ~12 of the gate's ~36 minutes and ran on every change, including changes
  // that cannot reach them — #891 was found exactly that way, by a diff
  // touching only `prompts/**`. CI runs them, where sharding absorbs the
  // cost; the worker's gate does not. Both passes exclude them — except the
  // `run.ps1` launcher suites, which the manifest keeps out of this list
  // because the image provisions their interpreter (#1596, #1598).
  const integrationIgnore = integrationTestIgnoreArg(integrationFiles);

  const parallelIgnore = [
    integrationIgnore,
    parallelUnsafeIgnoreArg(parallelUnsafeFiles),
  ].filter((part) => part.length > 0).join(",");

  const parallelEnv = parallelPassEnv(options, env);

  const parallelJunit = junitFor(options.junitDir, "parallel");
  const serialJunit = junitFor(options.junitDir, "serial");
  return [
    {
      label: "parallel",
      description:
        `every unit test except ${parallelUnsafeFiles.length} that race or ` +
        `measure under --parallel (#880, #940) and ` +
        `${integrationFiles.length} integration suites (#907)`,
      args: [
        options.denoCmd,
        ...common,
        ...parallelJunit.flag,
        "--parallel",
        ...(parallelIgnore.length > 0 ? [`--ignore=${parallelIgnore}`] : []),
      ],
      env: parallelEnv,
      ...parallelJunit.field,
    },
    {
      label: "serial",
      description:
        `${serialFiles.length} tests that mutate shared process state or ` +
        `assert on a real clock, run one at a time`,
      args: [
        options.denoCmd,
        ...common,
        ...serialJunit.flag,
        ...(integrationIgnore.length > 0
          ? [`--ignore=${integrationIgnore}`]
          : []),
        ...serialFiles,
      ],
      env,
      ...serialJunit.field,
    },
  ];
}

/** What {@link targetedUnitTestPasses} runs, and what it left out. */
export interface TargetedUnitTestPlan {
  /** The passes to run — only those with at least one requested file. */
  passes: readonly UnitTestPass[];
  /** Requested files left out because they are integration suites (#907). */
  skippedIntegration: readonly string[];
}

/**
 * The unit passes over a hand-picked list of test files (Issue #2642).
 *
 * An agent that runs `deno test` over every file its grep matched also runs
 * the integration suites the gate deliberately excludes — the launcher suites
 * alone cost minutes. This intersects the list with the unit scope: an
 * integration suite is left out and named, a parallel-unsafe file runs in the
 * serial pass, and everything else runs under `--parallel`, exactly as the
 * gate would run it.
 */
export function targetedUnitTestPasses(
  options: UnitTestPassOptions,
  files: readonly string[],
): TargetedUnitTestPlan {
  const integrationFiles = options.integrationFiles ?? INTEGRATION_TEST_FILES;
  const integration = new Set(integrationFiles);
  const serialSet = new Set(serialPassFiles(
    options.parallelUnsafeFiles ?? PARALLEL_UNSAFE_TEST_FILES,
    integrationFiles,
  ));
  const requested = [...new Set(files.map(normaliseTestPath))];
  const skippedIntegration = requested.filter((f) => integration.has(f));
  const unit = requested.filter((f) => !integration.has(f));
  const serial = unit.filter((f) => serialSet.has(f));
  const parallel = unit.filter((f) => !serialSet.has(f));

  const common = commonTestArgs(options.extraArgs ?? []);
  const env = testStageEnv(options.env);
  const passes: UnitTestPass[] = [];
  if (parallel.length > 0) {
    const junit = junitFor(options.junitDir, "parallel");
    passes.push({
      label: "parallel",
      description:
        `${parallel.length} requested parallel-safe unit test file(s)`,
      args: [
        options.denoCmd,
        ...common,
        ...junit.flag,
        "--parallel",
        ...parallel,
      ],
      env: parallelPassEnv(options, env),
      ...junit.field,
    });
  }
  if (serial.length > 0) {
    const junit = junitFor(options.junitDir, "serial");
    passes.push({
      label: "serial",
      description:
        `${serial.length} requested parallel-unsafe unit test file(s)`,
      args: [options.denoCmd, ...common, ...junit.flag, ...serial],
      env,
      ...junit.field,
    });
  }
  return { passes, skippedIntegration };
}

/** What one pass did. */
export interface UnitTestPassOutcome {
  /** The pass it describes. */
  pass: UnitTestPass;
  /**
   * The pass's exit code, or `null` when it never ran because an earlier
   * pass had already failed.
   */
  exitCode: number | null;
  /** Wall time in milliseconds, or `null` when the pass never ran. */
  durationMs: number | null;
}

/** What the `deno tests` stage reports for the pair. */
export interface UnitTestStageVerdict {
  /** `PASSED` only when every pass ran and every pass exited 0. */
  status: "PASSED" | "FAILED";
  /** The label of the pass that failed, or `null` when none did. */
  failedPass: string | null;
}

/**
 * The stage's verdict over the passes so far.
 *
 * The pair is one check, so the bar for `PASSED` is every pass green — a
 * single invocation could not get this wrong, and two can: a loop that
 * reports the last pass's code, or one that treats a pass that never ran as
 * a pass that passed, both turn a red suite green. An empty list is `FAILED`
 * for the same reason, because a stage that ran nothing has proved nothing.
 */
export function unitTestStageVerdict(
  outcomes: readonly UnitTestPassOutcome[],
): UnitTestStageVerdict {
  const failed = outcomes.find((o) => o.exitCode !== null && o.exitCode !== 0);
  if (failed !== undefined) {
    return { status: "FAILED", failedPass: failed.pass.label };
  }
  const complete = outcomes.length > 0 &&
    outcomes.every((o) => o.exitCode === 0);
  return { status: complete ? "PASSED" : "FAILED", failedPass: null };
}

/** `2m23s`, `41s`, `0.4s` — whichever reads best at that scale. */
export function formatPassDuration(durationMs: number): string {
  const seconds = durationMs / 1000;
  if (seconds < 10) return `${seconds.toFixed(1)}s`;
  const whole = Math.round(seconds);
  if (whole < 60) return `${whole}s`;
  return `${Math.floor(whole / 60)}m${String(whole % 60).padStart(2, "0")}s`;
}

/**
 * The per-pass verdict lines.
 *
 * Two invocations reported as one `deno tests FAILED` is worse than one, so
 * every pass gets a line naming itself, its verdict, what it cost and what it
 * covered — including the pass that never ran, which would otherwise look
 * like a pass that passed.
 */
export function summariseUnitTestPasses(
  outcomes: readonly UnitTestPassOutcome[],
): string[] {
  return outcomes.map((outcome) => {
    const label = `Deno tests [${outcome.pass.label}]`;
    if (outcome.exitCode === null) {
      return `${label}: NOT RUN (an earlier pass failed) — ${outcome.pass.description}`;
    }
    const verdict = outcome.exitCode === 0 ? "PASSED" : "FAILED";
    const cost = outcome.durationMs === null
      ? ""
      : ` in ${formatPassDuration(outcome.durationMs)}`;
    return `${label}: ${verdict}${cost} — ${outcome.pass.description}`;
  });
}

/**
 * The third slice of the same partition: the integration suites (Issue #940).
 *
 * `deno task test:integration` carried its own hand-typed list, and it had
 * already drifted — thirteen files where the manifest holds twenty-seven,
 * because #935 added fourteen the task was never updated for. Deriving it
 * from `INTEGRATION_TEST_FILES` removes the second copy rather than
 * correcting it, so the escape hatch and the gate's exclusion cannot disagree
 * about what an integration test is.
 *
 * Serial, like the gate's second pass: several of these spawn scripts that
 * write to shared temp paths.
 */
export function integrationTestPass(
  options: UnitTestPassOptions,
): UnitTestPass {
  const files = options.integrationFiles ?? INTEGRATION_TEST_FILES;
  return sequentialPass(
    options,
    "integration",
    `${files.length} suites that copy a repository script into a temp ` +
      `tree and spawn it (#907), run one at a time`,
    files,
  );
}

/**
 * The integration suites one CI shard runs.
 *
 * The `run-mode` legs already run {@link RUN_MODE_TEST_FILES} on every pull
 * request, behind the required gate, so the integration job does not run them
 * again.
 */
export function integrationShardFiles(
  index: number,
  count: number,
  integrationFiles: readonly string[] = INTEGRATION_TEST_FILES,
  runModeFiles: readonly string[] = RUN_MODE_TEST_FILES,
): readonly string[] {
  const elsewhere = new Set(runModeFiles);
  return shardTestFiles(
    integrationFiles.filter((file) => !elsewhere.has(file)),
    index,
    count,
  );
}

/**
 * The launcher and worker suites of the `run-mode` legs: one part of
 * {@link RUN_MODE_TEST_PARTS}, or all of them when `part` is not given.
 *
 * @param part - 0-based part index
 */
export function runModeTestPass(
  options: UnitTestPassOptions,
  part?: number,
): UnitTestPass {
  const files = part === undefined
    ? RUN_MODE_TEST_FILES
    : RUN_MODE_TEST_PARTS[part];
  if (files === undefined) {
    throw new Error(
      `run-mode part must be 0..${RUN_MODE_TEST_PARTS.length - 1}, got ${part}`,
    );
  }
  return sequentialPass(
    options,
    "run-mode",
    `${files.length} launcher and worker suites, run one at a time`,
    files,
  );
}

/** A pass that runs exactly `files`, one at a time, with no JUnit report. */
function sequentialPass(
  options: UnitTestPassOptions,
  label: string,
  description: string,
  files: readonly string[],
): UnitTestPass {
  return {
    label,
    description,
    args: [
      options.denoCmd,
      "test",
      ...(options.extraArgs ?? []),
      "--no-check",
      ...TEST_PERMISSION_FLAGS,
      ...files,
    ],
    env: testStageEnv(options.env),
  };
}

/**
 * One CI shard's share of `files` (PR #1170).
 *
 * The stride split — every `count`-th file from a sorted list — is what
 * `.github/scripts/deno-test-shard.sh` has always used, and it is kept
 * because it is deterministic and needs no state: shard `index` on any
 * machine, at any time, picks the same files. Sorting first is what makes
 * that true, so it is done here rather than trusted to the caller.
 */
export function shardTestFiles(
  files: readonly string[],
  index: number,
  count: number,
): readonly string[] {
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`shard count must be a positive integer, got ${count}`);
  }
  if (!Number.isInteger(index) || index < 0 || index >= count) {
    throw new Error(`shard index must be 0..${count - 1}, got ${index}`);
  }
  return [...files].sort().filter((_, i) => i % count === index);
}

/** What one CI shard runs, and what it deliberately does not. */
export interface TestShardPlan {
  /** This shard's parallel-safe unit tests, for one `--parallel` run. */
  parallel: readonly string[];
  /** This shard's parallel-unsafe unit tests, for one serial run. */
  serial: readonly string[];
  /**
   * Every integration suite in `testFiles` — not this shard's share, the
   * whole set. The shard prints it so a reader of the CI log can see what
   * the gate left out and which job took it, rather than inferring a
   * silently shrunken suite from a falling file count.
   */
  integration: readonly string[];
  /**
   * Every other suite in `testFiles` that the `run-mode` legs run instead,
   * whole on every shard for the same reason.
   */
  runMode: readonly string[];
}

/** Inputs for {@link testShardPlan}. */
export interface TestShardPlanOptions {
  /** Every `tests/*_test.ts` on disk, in any order. */
  testFiles: readonly string[];
  /** 0-based shard number. */
  index: number;
  /** Total shards. */
  count: number;
  /** The manifests, injected so a test can vary them. */
  integrationFiles?: readonly string[];
  parallelUnsafeFiles?: readonly string[];
  runModeFiles?: readonly string[];
}

/**
 * The CI shard's passes, built from the same manifests as `test:unit`.
 *
 * CI used to run `find tests -maxdepth 1 -name '*_test.ts'` and hand the
 * whole sorted list to one `deno test`, so the gate that decides a merge and
 * the gate a developer runs before pushing were two different suites over two
 * different scopes. The merge gate carried the 27 integration suites #907
 * took out of the unit suite — which is why every shard job had to install
 * `pwsh` before it could start — and it ran the {@link PARALLEL_UNSAFE_TEST_FILES}
 * in the same invocation as everything else, so the split those files exist
 * for was only ever honoured on a developer's machine.
 *
 * The partition here is {@link unitTestPasses}' partition, taken from the
 * manifests rather than restated: parallel-safe unit tests, then
 * {@link serialPassFiles}, with the integration suites excluded from both and
 * reported so the exclusion is visible. Sharding is applied inside each pass
 * so the two stay balanced across the matrix independently — a shard that
 * drew every serial file would be the slowest job by minutes.
 *
 * {@link RUN_MODE_TEST_FILES} are left out too, and reported: the `run-mode`
 * legs run them twice on every pull request, behind the same required gate.
 */
export function testShardPlan(options: TestShardPlanOptions): TestShardPlan {
  const integrationFiles = options.integrationFiles ?? INTEGRATION_TEST_FILES;
  const parallelUnsafeFiles = options.parallelUnsafeFiles ??
    PARALLEL_UNSAFE_TEST_FILES;
  const integration = new Set(integrationFiles);
  const serial = new Set(
    serialPassFiles(parallelUnsafeFiles, integrationFiles),
  );
  const runMode = new Set(options.runModeFiles ?? RUN_MODE_TEST_FILES);
  const known = [...options.testFiles].sort();
  const here = known.filter((file) =>
    !integration.has(file) && !runMode.has(file)
  );
  return {
    parallel: shardTestFiles(
      here.filter((file) => !serial.has(file)),
      options.index,
      options.count,
    ),
    serial: shardTestFiles(
      here.filter((file) => serial.has(file)),
      options.index,
      options.count,
    ),
    integration: known.filter((file) => integration.has(file)),
    runMode: known.filter((file) =>
      runMode.has(file) && !integration.has(file)
    ),
  };
}
