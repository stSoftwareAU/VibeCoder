/**
 * Test files that exercise the repository's own scripts (Issue #907).
 *
 * These copy a real `.sh` or `.ps1` into a temp directory, build a fake
 * `PATH` of stub binaries, spawn `bash` or `pwsh`, and assert on captured
 * output. That is integration testing — valuable, and nothing like the 16,600
 * unit tests beside them that finish in microseconds.
 *
 * They cost roughly **12 minutes of the gate's ~36**, and the gate runs on
 * every change. #891 opens with the consequence:
 *
 * > Found while implementing #836, whose diff touches only `prompts/**` and
 * > cannot reach any of this.
 *
 * A prompts-only change spent tens of minutes producing a verdict about
 * container plumbing it never touched — and the verdict was wrong, because
 * two of those tests failed on the container regardless of the change.
 *
 * Nobody expects a CloudFormation deployment to run on a spelling fix. This
 * is the same category, so the worker's gate skips them and CI runs them,
 * where sharding absorbs the cost and the environment is provisioned for it.
 *
 * The list is not the classification — {@link isIntegrationTestSource} is.
 * `integration_test_manifest_test.ts` fails when the two disagree in either
 * direction, so a new script-driving test cannot quietly join the gate's path
 * and a retired one cannot linger here unnoticed.
 *
 * That claim was only true of one idiom until Issue #935. The classifier
 * recognised `${REPO_ROOT}/setup.sh` and not
 * `new URL("../../../setup.sh", import.meta.url)`, so fourteen suites
 * driving `setup.sh`, `volume-init.sh` and the container entrypoint were
 * never claimed by it — and a conformance test comparing two lists cannot
 * report a disagreement about a file neither list mentions. Among them was
 * one that fails on a macOS host for reasons no change of its own could
 * affect, which two separate agents reported as "a pre-existing failure on
 * main" while working on something else.
 *
 * A file the classifier claims must now be placed deliberately: in this
 * list, in {@link SCRIPT_READING_UNIT_TESTS} with a reason, or — since the
 * image began shipping `pwsh` (#1596) — in {@link IN_GATE_SCRIPT_SUITES}
 * with a reason, which is the gate running a script-driving suite on
 * purpose. None of the three is the failure; being in none of them is.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import { sourceProseLines } from "./doc_prose_scope.ts";

/**
 * Test files excluded from the gate's default suite.
 *
 * Paths are relative to `worker/deno`, the directory the gate runs `deno test`
 * from.
 */
export const INTEGRATION_TEST_FILES: readonly string[] = [
  // Issue #5109: spawns container/aws-emulator-run.sh against a fake emulator.
  "tests/aws_emulator_run_5109_test.ts",
  // Issue #1929: drives .github/scripts/detect-image-changes.sh against
  // throwaway git repositories, the same shape as
  // empty_array_expansion_check_test.ts below.
  "tests/shellcheck_gate_integration_test.ts",
  "tests/shellcheck_publication_test.ts",
  "tests/container_image_change_filter_test.ts",
  "tests/container_provider_deepseek_test.ts",
  "tests/container_provider_set_test.ts",
  "tests/container_provider_codex_6268_test.ts",
  "tests/container_restart_backoff_test.ts",
  "tests/container_tools_example_docs_test.ts",
  "tests/container_tools_install_test.ts",
  // Issue #1891: drives .github/scripts/check-empty-array-expansions.sh
  // against throwaway git repositories, the same shape as
  // next_release_tag_test.ts below.
  "tests/empty_array_expansion_check_test.ts",
  // Issue #6067: runs .github/scripts/retired-tools-absent.sh in its in-image
  // mode against a temporary root, the same shape as the entry above.
  "tests/retired_tools_absent_script_test.ts",
  "tests/first_run_script_test.ts",
  // Issue #5110: runs infra/cloudformation/test-aws-emulator.sh under fake
  // aws-emulator-run and aws binaries on a minimal PATH, asserting its refusals,
  // re-exec, status passthrough and UNSUPPORTED reporting. Its one real
  // emulator case runs only for an ordinary account with aws-emulator on PATH.
  "tests/aws_emulator_cloudformation_5110_test.ts",
  // Issue #1594: runs container/install-toolchains.sh against fixture
  // fragments, the same shape as the provider-set suite above.
  "tests/install_toolchains_test.ts",
  "tests/install_tools_test.ts",
  // Issue #873: runs loop.sh in a sandbox to prove the operator's log-directory
  // override reaches the resolver and is written to.
  "tests/log_dir_launcher_test.ts",
  // Issue #4632: drives loop.sh's wedged-container recovery with unrelated
  // Virtualization VM processes, validating that the host process sweep is gone.
  "tests/loop_force_stop_container_test.ts",
  "tests/loop_supervisor_test.ts",
  // Issue #2855: spawns .claude/skills/review-fleet-prs/scripts/run.sh under
  // a stubbed PATH, the same shape as run_sh_launcher_test.ts below. It also
  // runs the old-path forwarding shim at the skill root (Issue #3299).
  "tests/review_fleet_prs_runner_test.ts",
  // One suite in three files, so the `run-mode` CI legs can run them on
  // separate runners (RUN_MODE_TEST_PARTS below).
  "tests/run_sh_launcher_egress_test.ts",
  "tests/run_sh_launcher_recovery_test.ts",
  "tests/run_sh_launcher_test.ts",
  "tests/run_sh_upgrade_test.ts",
  "tests/setup_parity_test.ts",
  // Issue #935: these drive the same scripts through the second idiom for
  // naming them, `new URL("../../../<script>", import.meta.url)`, and so
  // were never classified or excluded.
  "tests/container_entrypoint_test.ts",
  "tests/container_store_prune_test.ts",
  "tests/container_tools_env_test.ts",
  // Issue #1656: stays here by decision, not by accident — 3s inside the
  // image, but nothing in the containment story turns on it being verified
  // locally, so it keeps the integration job's cover rather than the gate's.
  "tests/host_config_path_test.ts",
  "tests/multi_provider_credentials_test.ts",
  "tests/next_release_tag_test.ts",
  "tests/secrets_mount_test.ts",
  "tests/setup_config_atomic_write_test.ts",
  "tests/setup_credential_provisioning_test.ts",
  // Issue #2144: drives setup.sh's resolve_config_file under an ambient
  // CONFIG_PATH, the host variable that turned 40 cases of the setup_*
  // suites beside it red. Same shape, same script, same list.
  "tests/setup_config_env_test.ts",
  "tests/setup_launchagent_prompt_test.ts",
  "tests/setup_lockfile_test.ts",
  "tests/setup_provider_credential_flow_test.ts",
  "tests/setup_provider_env_parse_test.ts",
  // Issue #1656: green inside the image now that its two -ListRepos /
  // -AddRepo cases spawn with an explicit environment instead of the
  // runner's (the image's own CONFIG_PATH used to collide with the case's
  // CONFIG_FILE). Stays here by decision: 9s, and nothing in the
  // containment story turns on setup.ps1 being verified before the push.
  "tests/setup_ps1_test.ts",
  // Issue #4119: drives the real setup.ps1 update mode and setup.sh's config-exists path.
  "tests/setup_ps1_update_mode_test.ts",
  "tests/setup_sh_config_existed_test.ts",
  "tests/setup_token_transcript_cleanup_test.ts",
  "tests/setup_workdir_reminder_test.ts",
  "tests/volume_init_script_test.ts",
  // Issue #1384: runs the entrypoint over a work root laid out with
  // clones beside the worker's own state, then reads the mode bits back.
  "tests/work_root_group_grant_test.ts",
  // Issue #1445: reads the real entrypoint to pin that prompts stay on the
  // read-only checkout mount and are never staged into the writable copy.
  "tests/prompt_immutability_test.ts",
];

/**
 * Script-driving suites the gate runs anyway, and why (Issue #1598).
 *
 * The exclusion above is about a **prerequisite the gate cannot count on**,
 * not about the cost alone: a suite that needs `pwsh` fails on a host that
 * has none, for reasons no change of its own could affect. Issue #1596 baked
 * PowerShell 7 into the container image, so for the `run.ps1` launcher — the
 * Windows containment boundary — that prerequisite is now met wherever the
 * worker runs its gate, and #971's exclusion has outlived its reason.
 *
 * The three entries below cost about 97s of the gate on the image (76s, 15s
 * and 6s, measured serially inside the container at PowerShell 7.6.5). What
 * they buy is a verdict on `run.ps1` **before the push**, from the same gate
 * that decides everything else about the change. CI's cover was uneven:
 * `deno task test:run-mode` already ran two of them in the required
 * `validate (container)` / `validate (no-runtime)` legs, while
 * `launcher_egress_probe_test.ts` was only ever in the `integration tests`
 * job, which deliberately cannot block a merge.
 *
 * The other `setup.ps1` suites stay excluded, by decision rather than by
 * default (Issue #1656): nothing in this repository's containment story
 * turns on them being verified locally, and they cost 12s of the gate for
 * that. They are green inside the image — the two cases that used to
 * inherit the runner's environment, and so met the image's own
 * `CONFIG_PATH` beside their `CONFIG_FILE`, now spawn with an explicit one.
 * The exceptions are `setup_bootstrap_6444_test.ts` and
 * `setup_repeat_run_6443_test.ts`, which are in the map: the `integration
 * tests` job cannot fail `quality.yml`, so a setup that skips a build
 * prerequisite, or rewrites a file on a repeat run, would merge.
 *
 * An entry here is a **named exception with a reason**, exactly as
 * {@link SCRIPT_READING_UNIT_TESTS} is: the classifier claims these files,
 * and being claimed means being placed deliberately in one of the three
 * lists rather than defaulting into any of them.
 *
 * Fail loud, never skip: `pwsh_suites_in_the_gate_test.ts` fails the gate on
 * a host without PowerShell rather than letting these suites report
 * "ignored" and the gate report green.
 */
export const IN_GATE_SCRIPT_SUITES: ReadonlyMap<string, string> = new Map([
  [
    "tests/host_vibecoder_install_test.ts",
    "runs the host installers and run.sh/run.ps1 with fixture compilers; " +
    "about 5s locally, retains version checks and installation failure " +
    "preservation in the required gate",
  ],
  [
    "tests/launchagent_guard_script_test.ts",
    "runs launchagent-guard.sh against a stub launchctl in a private " +
    "directory, about 1.5s in all; it is the only thing that restarts a " +
    "host whose launcher is stuck, so a wrong decision must fail the gate",
  ],
  [
    "tests/graft_smoke_6017_test.ts",
    "runs the build-time Graft verifier against a local CLI fixture; keeps version, graph, retrieval and failure propagation checks in the gate (Issue #6017)",
  ],
  [
    "tests/npm_install_6017_test.ts",
    "runs the shared npm installer with a private prefix, real npm and an offline package fixture; keeps checksum and effective-version failures in the gate (Issue #6017)",
  ],
  [
    "tests/container_sudoers_cargo_jobs_test.ts",
    "runs vibe-agent-sudoers.sh's own writes against a scratch file, in " +
    "about 0.1s, so a wrong or wider sudo grant fails the gate without an " +
    "image build (Issue #6069)",
  ],
  [
    "tests/launcher_harness_reclaim_stub_test.ts",
    "runs the real run.sh through the shared harness to prove host cache " +
    "reclaim is intercepted before it can delete host caches; 2.87s for " +
    "two launches, retained in the gate for test-host safety (Issue #4766)",
  ],
  [
    "tests/launcher_signal_readiness_test.ts",
    "runs run.sh through the shared harness to prove readiness records " +
    "are safe to signal; retains the required serial coverage and measured " +
    "scheduler-race reason in SUBPROCESS_TIMING_TEST_FILES (Issue #4766)",
  ],
  [
    "tests/run_ps1_launcher_test.ts",
    "drives run.ps1, the Windows containment boundary, against a stub " +
    "PATH; the image ships pwsh 7.7.1 (Issue #1596) so the gate can run " +
    "it — 76s, plus about 11s for Issue #4119's three release-notice " +
    "cases, in the serial pass because it times a launcher watchdog",
  ],
  [
    "tests/loop_ps1_log_dir_test.ts",
    "runs a sandboxed loop.ps1 with stub run.ps1, installer and program " +
    "to prove the supervisor installs the host program and writes its " +
    "launch logs where log-dir says, in three cases (Issue #6365)",
  ],
  [
    "tests/loop_managed_pull_6566_test.ts",
    "runs sandboxed copies of loop.sh and loop.ps1 to prove a managed host's " +
    "end-of-cycle pull offers no ambient GitHub login or SSH key, about 40s " +
    "in all; kept in the gate because it drives loop.sh and loop.ps1 " +
    "with a stub run script (Issue #6566)",
  ],
  [
    "tests/launcher_process_start_test.ts",
    "runs run.sh, loop.sh, run.ps1 and loop.ps1 with a probing host program " +
    "to prove each refuses an unlisted program for every group, and loop.sh " +
    "once more to prove nothing it started outlives the run (Issue #6565), " +
    "about 11s; kept in the gate because it drives run.ps1 (Issue #6242)",
  ],
  [
    "tests/launcher_parity_test.ts",
    "compares the contract run.sh and run.ps1 keep, so a run.ps1 that " +
    "gains a host-execution path is caught before the push — 15s",
  ],
  [
    "tests/launcher_egress_probe_test.ts",
    "holds run.ps1's egress probe to the same behaviour as run.sh's " +
    "wherever PowerShell is installed — 6s",
  ],
  [
    "tests/launcher_toolchain_selfcheck_test.ts",
    "holds run.ps1 to run.sh's handling of an image that failed its " +
    "toolchain self-check (Issue #1956) — the rebuild a Windows host must " +
    "not skip; 17s",
  ],
  [
    "tests/quality_gate_script_5110_test.ts",
    "runs the real .github/scripts/gate.sh (bash and jq, about a tenth of a " +
    "second) to prove a skipped, cancelled or failed aws-emulator job closes " +
    "the required gate; retained in the gate because that is the AWS " +
    "Emulator check's last link to a red check (Issue #5110)",
  ],
  [
    "tests/review_fleet_prs_trial_permissions_5691_test.ts",
    "reads the launch lines of gate.ts (run.sh) and post.ts and runs a Deno " +
    "harness under exactly those --allow-* flags, so the review-fleet-prs " +
    "reviewer's trial merge is proven to run with the permissions it ships " +
    "with; about a second a test without the git guard shim, so kept past " +
    "the unit-test budget and retained in the gate because a missing flag " +
    "made every trial fail (Issue #5691)",
  ],
  [
    "tests/setup_bootstrap_6444_test.ts",
    "runs the real setup.sh, setup.ps1 and bootstrap_vibecoder.py against " +
    "stub package managers and compilers, so a setup that installs or skips " +
    "the wrong build prerequisite fails the required gate on its own pull " +
    "request (Issue #6444) - about 13s",
  ],
  [
    "tests/setup_repeat_run_6443_test.ts",
    "runs the real setup.sh and setup.ps1 twice per case against a temporary " +
    "host with stub gh and container runtimes, so a setup step that rewrites " +
    "a file on a repeat run fails the required gate on its own pull request " +
    "while the steps move to Rust (Issue #6443) — about 36s",
  ],
  [
    "tests/host_program_workflow_6445_test.ts",
    "runs host-program-check.sh with stub setup scripts, about 0.5s in all; " +
    "the workflow it checks is in the required gate, so a check that cannot " +
    "fail must fail the gate (Issue #6445)",
  ],
  [
    "tests/review_fleet_prs_managed_git_6566_test.ts",
    "runs gate.ts and post.ts as subprocesses under their shipped --allow-* " +
    "flags against a local git origin, so the review runner's managed-host " +
    "credential refusals are proven; 1-3s a test, retained in the gate " +
    "because a failure there lets a review use the host's own credentials " +
    "(Issue #6566)",
  ],
]);

/**
 * Files the classifier claims that are **not** integration tests (Issue #935).
 *
 * Both read a repository script and assert on its text without ever running
 * it, so both finish in about a second. Excluding them would take a real
 * unit test out of the gate — the false positive the classifier's design
 * note calls the expensive one, because nobody notices a test that quietly
 * stops running.
 *
 * The entry is required rather than inferred: a file that constructs a path
 * to a script has to be placed in one list or the other deliberately, so a
 * suite that later grows a spawn cannot keep a "reads it only" exemption it
 * silently outgrew.
 */
export const SCRIPT_READING_UNIT_TESTS: ReadonlyMap<string, string> = new Map([
  [
    "tests/host_cache_reclaim_test.ts",
    "reads run.sh with Deno.readTextFile to assert it carries the cargo " +
    "build headroom the host cache reclaim is judged against (Issues #4540, " +
    "#5744); it never spawns a launcher",
  ],
  [
    "tests/launcher_egress_selfcheck_test.ts",
    "reads run.sh and run.ps1 with Deno.readTextFile to assert both " +
    "launchers restate the egress self-check exit status and marker (Issue " +
    "#4048); it never spawns either one, and runs in milliseconds",
  ],
  [
    "tests/container_manifest_test.ts",
    "reads container/entrypoint.sh with Deno.readTextFile to assert its " +
    "seed directory matches the Containerfile; runs in 1.2s",
  ],
  [
    "tests/loop_checkout_refresh_test.ts",
    "reads loop.sh and loop.ps1 with Deno.readTextFile to assert both " +
    "supervisors pull their checkout at the end of every cycle (Issue " +
    "#1401); it never spawns either one, and runs in milliseconds",
  ],
  [
    "tests/loop_parity_test.ts",
    "reads loop.sh and loop.ps1 with Deno.readTextFile to compare the " +
    "supervision contract each one keeps (Issue #1403); it never spawns " +
    "either one, and runs in milliseconds",
  ],
  [
    "tests/loop_log_dir_test.ts",
    "reads loop.sh and loop.ps1 with Deno.readTextFile to assert both " +
    "supervisors ask `vibecoder log-dir` where their launch logs go (Issue " +
    "#1402); it never spawns either one, and runs in milliseconds",
  ],
  [
    "tests/container_build_probe_paths_test.ts",
    "reads .github/scripts/detect-image-changes.sh with Deno.readTextFile " +
    "to take the pull-request pathspecs the image build turns on (Issue " +
    "#1929); it never spawns the script, and runs in about a second",
  ],
  [
    "tests/workflow_definitions_test.ts",
    "reads .github/scripts/deno-test-shard.sh to assert the workflow and " +
    "the script agree on sharding; runs in 1.2s",
  ],
  [
    "tests/issue_5110_aws_emulator_workflow_test.ts",
    "stat()s infra/cloudformation/test-aws-emulator.sh for the executable bit; " +
    "never spawns it, and runs in milliseconds",
  ],
]);

/**
 * Whether `source` drives one of the repository's own scripts.
 *
 * The signal is deliberately narrow: constructing a repository script path,
 * or passing an imported shared-harness launcher descriptor to its launch
 * helper. Merely importing the harness's path or stub utilities does not
 * claim a test. A test that only spawns `git` is not caught either.
 *
 * Narrow because the cost of a false positive is real: a unit test wrongly
 * excluded stops running on every change, and nobody would notice. A false
 * negative merely leaves a slow test in the gate, which is visible.
 */
export function isIntegrationTestSource(source: string): boolean {
  // Building a path to one of the repository's own shell or PowerShell
  // scripts is the whole signal. Spawning is deliberately not required:
  // several of these suites spawn through a shared harness rather than
  // calling `Deno.Command` themselves, and requiring the direct call missed
  // four of them.
  //
  // Two idioms are in use for naming the script, and Issue #935 is what it
  // cost to recognise only the first: fourteen suites that drive `setup.sh`,
  // `volume-init.sh` and the container entrypoint stayed in the gate,
  // including one that fails on a macOS host for reasons no change of
  // theirs could affect.
  //
  // The match is on the path *construction*, never on the name alone —
  // several of these files discuss `setup.sh` in their doc comments, and
  // matching bare text would exclude unit tests that merely mention a
  // script. That asymmetry is the whole design: a false negative leaves a
  // slow test in the gate, which is visible, while a false positive stops a
  // unit test running on every change, which nobody would notice.
  if (INTEGRATION_SOURCE_PATTERNS.some((pattern) => pattern.test(source))) {
    return true;
  }
  // The shared harness owns the script path. Importing its helpers alone
  // does not run a script: require a launcher descriptor passed to a spawn.
  const rawLines = source.split("\n");
  const executable = sourceProseLines(source, "test.ts").lines.map((
    line,
    index,
  ) => line.code.padEnd(rawLines[index]!.length)).join("\n");
  // ShellCheck integration suites explicitly require the host binary.
  if (
    /\bimport\s*\{[^}]*\brequireRealShellcheck\b[^}]*\}\s*from\s*["']\.\/support\/shellcheck_support\.ts["']/
      .test(source) &&
    /\bawait\s+requireRealShellcheck\s*\(\s*\)/.test(executable)
  ) return true;
  // `fixtures/run_sh_launcher.ts` binds `run.sh` to its two spawn helpers, so a
  // call to either one is the spawn.
  if (
    /\bimport\s*\{[^}]*\b(?:runLauncher|spawnLauncher)\b[^}]*\}\s*from\s*["']\.\/fixtures\/run_sh_launcher\.ts["']/
      .test(source) &&
    /\b(?:runLauncher|spawnLauncher)\s*\(/.test(executable)
  ) return true;
  const names = new Set<string>();
  for (
    const imported of executable.matchAll(
      /\bimport\s*\{([\w$\s,]+)\}\s*from\s*(["'])/g,
    )
  ) {
    const specifierAt = imported.index + imported[0].length;
    if (
      !source.startsWith(
        `./fixtures/launcher_harness.ts${imported[2]}`,
        specifierAt,
      )
    ) continue;
    for (const name of imported[1]!.split(",")) names.add(name.trim());
  }
  for (
    const call of executable.matchAll(
      /\b(runLauncher|spawnLauncher)\s*\([^,;()]+,\s*(BASH_LAUNCHER|POWERSHELL_LAUNCHER)\b/g,
    )
  ) {
    if (names.has(call[1]!) && names.has(call[2]!)) return true;
  }
  return false;
}

/** Path constructions that name a repository script. */
const INTEGRATION_SOURCE_PATTERNS: readonly RegExp[] = [
  // `${REPO_ROOT}/setup.sh`, and the shared harnesses built on it.
  /REPO_ROOT[^\n]*\.(sh|ps1)/,
  // `new URL("../../../setup.sh", import.meta.url)`.
  /new URL\(\s*"[^"\n]*\.(sh|ps1)"/,
];

/** The `--ignore` value for the gate's `deno test` invocation. */
export function integrationTestIgnoreArg(
  files: readonly string[] = INTEGRATION_TEST_FILES,
): string {
  return files.join(",");
}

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
 * job. Every file belongs to exactly one part.
 */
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
