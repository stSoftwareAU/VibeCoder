/**
 * The launcher and worker suites the `run-mode` CI legs run, in parts.
 *
 * `validate (container N/3)` and `validate (no-runtime N/3)` each run one part
 * on their own runner. The launcher suites start a real script hundreds of
 * times, one at a time, and several of them time a watchdog, so they are split
 * across machines rather than run under `--parallel` on one.
 *
 * Both legs are behind the required `gate` check, so `testShardPlan` leaves
 * these files out of the `validate (tests N/4)` shards and
 * `integrationShardFiles` leaves them out of the integration job: the same
 * suite no longer runs three times for one pull request. The local gate and
 * a plain `deno task test:integration` are unchanged.
 *
 * The parts are balanced by measured CI time (December 2026, in the
 * comments), not by file count. Move a file when one part becomes the slowest
 * job.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

/** One entry per CI part; every file belongs to exactly one. */
export const RUN_MODE_TEST_PARTS: readonly (readonly string[])[] = [
  [
    "tests/run_sh_launcher_test.ts", // 282s
    "tests/launcher_parity_test.ts", // 41s
  ],
  [
    "tests/run_sh_launcher_recovery_test.ts", // 294s
    "tests/launcher_source_test.ts",
    "tests/run_mode_test.ts",
    "tests/run_mode_ci_coverage_test.ts",
    "tests/container_launch_test.ts",
    "tests/container_runtime_test.ts",
    "tests/setup_prerequisites_test.ts",
  ],
  [
    "tests/run_ps1_launcher_test.ts", // 272s
    "tests/run_sh_launcher_egress_test.ts", // 92s
  ],
];

/** Every file the `run-mode` legs run between them. */
export const RUN_MODE_TEST_FILES: readonly string[] = RUN_MODE_TEST_PARTS
  .flat();
