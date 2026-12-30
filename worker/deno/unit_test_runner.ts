/**
 * `deno task test:unit` — the gate's unit suite, run by hand (Issue #940).
 *
 * The task used to carry its own hand-typed `--ignore` list, which had
 * already drifted: it named the thirteen integration suites #907 started
 * with and not the fourteen #935 added, so a developer running the task got
 * a slower, differently-scoped suite than the gate would run on the same
 * change. Deriving the exclusions from the manifests removes the second copy
 * rather than correcting it, and running the same two passes as
 * `runDenoTests` means "it passed locally" and "the gate passed" mean the
 * same thing.
 *
 * Usage:
 *   deno task test:unit               # both passes
 *   deno task test:unit --parallel-only
 *   deno task test:unit --serial-only
 *   deno task test:unit tests/a_test.ts tests/b_test.ts
 *                                     # only the unit tests among these files
 *   deno task test:integration        # the #907 suites, same manifest
 *   deno task test:integration --shard=1/2
 *                                     # one CI shard, without the run-mode files
 *   deno task test:run-mode           # every launcher and worker suite
 *   deno task test:run-mode --part=1  # one CI part of them (1-based)
 *
 * The unit passes first build the checkout's Rust `vibecoder` binary and put it
 * on PATH (Issue #6236), see `lib/checkout_vibecoder.ts`. The integration and
 * run-mode tasks use the one already on PATH.
 *
 * Every unit pass is held to the time budget (Issue #2642): a test over one
 * second is reported as a WARNING, and a file whose tests are all over it
 * fails the run unless it is exempt — see `lib/unit_test_time_budget.ts`.
 * A failed pass is held to it too (Issue #4930): its report is read before the
 * run stops, so its output says whether a slow file is behind the failure.
 * Under the agent's git guard shim that failure is reported as NOT ENFORCED
 * instead (Issue #2669): the shim's per-call cost is not the test's.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import { fileURLToPath } from "node:url";
import { withCheckoutVibecoder } from "./lib/checkout_vibecoder.ts";
import { installConsoleRedaction } from "./lib/console_redaction.ts";
import {
  formatPassDuration,
  integrationShardFiles,
  integrationTestPass,
  runModeTestPass,
  targetedUnitTestPasses,
  type UnitTestPass,
  unitTestPasses,
} from "./lib/unit_test_passes.ts";
import {
  failedRunBudgetLines,
  gitGuardShimOnPath,
  passesTimeBudget,
} from "./lib/unit_test_time_budget.ts";

/** The runner's own flags; anything else starting with `-` is refused. */
const KNOWN_FLAGS = [
  "--",
  "--integration",
  "--parallel-only",
  "--run-mode",
  "--serial-only",
];

/** `--shard=1/2`, for the integration suites alone. */
const SHARD_FLAG = /^--shard=(\d+)\/(\d+)$/;

/** `--part=1`, for the run-mode suites alone. */
const PART_FLAG = /^--part=(\d+)$/;

/** The first argument `pattern` matches, or null. */
function matchedFlag(pattern: RegExp): RegExpExecArray | null {
  for (const arg of Deno.args) {
    const match = pattern.exec(arg);
    if (match) return match;
  }
  return null;
}

/**
 * Run the passes, stopping at the first failure, then apply the budget. A
 * failed pass's report is held to the budget before the stop (Issue #4930).
 */
async function main(): Promise<void> {
  // Issue #1280 (SEC-1217-12): every entry point patches its own console —
  // this one prints pass labels alongside inherited `deno test` output.
  installConsoleRedaction();

  const integration = Deno.args.includes("--integration");
  const runMode = Deno.args.includes("--run-mode");
  const junitDir = integration || runMode ? undefined : await Deno.makeTempDir({
    prefix: "vibe_unit_junit_",
  });
  let code: number;
  try {
    code = await runPasses(integration, runMode, junitDir);
  } finally {
    if (junitDir) await Deno.remove(junitDir, { recursive: true });
  }
  if (code !== 0) Deno.exit(code);
}

/** Run the selected passes; the exit code the task should end with. */
async function runPasses(
  integration: boolean,
  runMode: boolean,
  junitDir: string | undefined,
): Promise<number> {
  const options = {
    denoCmd: Deno.execPath(),
    env: Deno.env.toObject(),
    extraArgs: ["--frozen", "--lock=deno.lock"],
    ...(junitDir ? { junitDir } : {}),
  };

  const only = Deno.args.includes("--parallel-only")
    ? "parallel"
    : Deno.args.includes("--serial-only")
    ? "serial"
    : null;
  // Positional arguments are test files (Issue #2642); `--` is what an
  // operator types to separate them from the task's own flags.
  const files = Deno.args.filter((arg) => !arg.startsWith("-"));
  // Fail loud on anything else: `--filter foo` would otherwise read `foo` as
  // a file and run a different suite from the one asked for.
  const shard = integration ? matchedFlag(SHARD_FLAG) : null;
  const part = runMode ? matchedFlag(PART_FLAG) : null;
  const unknown = Deno.args.filter((arg) =>
    arg.startsWith("-") && !KNOWN_FLAGS.includes(arg) &&
    arg !== shard?.[0] && arg !== part?.[0]
  );
  if (unknown.length > 0) {
    console.error(`Unknown option(s): ${unknown.join(" ")}`);
    return 2;
  }

  let passes: readonly UnitTestPass[];
  if (integration) {
    passes = [integrationTestPass(
      shard
        ? {
          ...options,
          integrationFiles: integrationShardFiles(
            Number(shard[1]) - 1,
            Number(shard[2]),
          ),
        }
        : options,
    )];
  } else if (runMode) {
    passes = [
      runModeTestPass(options, part ? Number(part[1]) - 1 : undefined),
    ];
  } else if (files.length > 0) {
    const plan = targetedUnitTestPasses(options, files);
    for (const file of plan.skippedIntegration) {
      console.log(`skipped (integration suite, #907): ${file}`);
    }
    if (plan.passes.length === 0) {
      console.error("No unit test files among the files given.");
      return 1;
    }
    passes = plan.passes;
  } else {
    passes = unitTestPasses(options);
  }
  passes = passes.filter((pass) => only === null || pass.label === only);

  if (!integration && !runMode && passes.length > 0) {
    let built: Record<string, string>;
    try {
      built = await withCheckoutVibecoder(
        options.env,
        fileURLToPath(new URL("../../", import.meta.url)),
      );
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return 1;
    }
    // Unchanged env means no cargo: leave the passes as they are.
    if (built !== options.env) {
      passes = passes.map((pass) => ({
        ...pass,
        env: { ...pass.env, PATH: built.PATH! },
      }));
    }
  }

  const junitPaths: string[] = [];
  for (const pass of passes) {
    console.log(`\n=== deno test: ${pass.label} pass — ${pass.description}`);
    const startedAt = Date.now();
    const status = await new Deno.Command(pass.args[0]!, {
      args: pass.args.slice(1),
      // The pass env is the whole environment, not an overlay (Issue #1098):
      // without `clearEnv` the child inherits the variables the pass scrubbed,
      // and "it passed locally" stops meaning what the gate means.
      env: pass.env,
      clearEnv: true,
      stdout: "inherit",
      stderr: "inherit",
    }).output();
    const elapsed = formatPassDuration(Date.now() - startedAt);
    const verdict = status.code === 0 ? "PASSED" : "FAILED";
    console.log(`=== ${pass.label} pass: ${verdict} in ${elapsed}`);
    if (status.code !== 0) {
      // Stop at the first failure: the remaining pass costs minutes and cannot
      // change the exit code. A failed pass still wrote its JUnit report, so
      // its times, and any green pass's, are held to the budget first
      // (Issue #4930): the gate reads these lines and blocks a budget
      // failure of a test file the push changes (Issue #6234).
      if (pass.junitPath) junitPaths.push(pass.junitPath);
      if (junitPaths.length > 0) {
        const lines = await failedRunBudgetLines(junitPaths, {
          gitGuardShim: await gitGuardShimOnPath(Deno.env.get("PATH")),
        });
        for (const line of lines) console.log(line);
      }
      return status.code;
    }
    if (pass.junitPath) junitPaths.push(pass.junitPath);
  }

  const budget = await passesTimeBudget(junitPaths, {
    gitGuardShim: await gitGuardShimOnPath(Deno.env.get("PATH")),
  });
  for (
    const line of [
      ...budget.exemptNotes,
      ...budget.warnings,
      ...budget.unenforced,
      ...budget.failures,
    ]
  ) {
    console.log(line);
  }
  return budget.failures.length > 0 ? 1 : 0;
}

if (import.meta.main) await main();
