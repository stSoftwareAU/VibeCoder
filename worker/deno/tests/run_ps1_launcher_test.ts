/**
 * Tests for run.ps1 as a containerised launcher (Issue #4066).
 *
 * `run.ps1` is the Windows containment boundary, and is held to exactly the
 * contract `run.sh` is: the runtime executable is replaced with a recording
 * stub on PATH, the real launcher runs, and the invocation it constructed is
 * asserted on — the mounts, their read-only modes, the absence of a runtime
 * socket, of privilege-broadening flags, of host networking and of published
 * ports.
 *
 * PowerShell is not installed on every developer host, so these tests are
 * skipped (visibly, never silently passed) when `pwsh` cannot be resolved.
 * The `Validate Scripts` runner has PowerShell, so drift is caught in CI.
 *
 * Australian English spelling throughout (behaviour, colour, etc.).
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import {
  AGENT_STATE_VOLUME_NAME,
  APPROVAL_STATE_VOLUME_NAME,
  containerTargetPaths,
  WORK_VOLUME_NAME,
} from "../lib/container_launch.ts";
import {
  CONTAINER_START_EXIT_CODES,
  isNetworkUnavailableLaunch,
} from "../lib/container_restart_backoff.ts";
import { NETWORK_UNAVAILABLE_MARKER } from "../lib/github_user_resolution.ts";
import { ANOTHER_WORKER_RUNNING_EXIT } from "../commands/container_reap.ts";
import { CONTAINER_WEDGED_EXIT_STATUS } from "../lib/container_watchdog.ts";
import { parseKeepReferences } from "../lib/container_image_prune.ts";
import { executableLines } from "../lib/launcher_source.ts";
import { releaseNoticeLine } from "./support/release_notice_line.ts";
import { stripContainerfile } from "../lib/containerfile_strip.ts";
import { activeAgentProvider } from "../lib/agent_provider.ts";
import { parseContainerManifest } from "../lib/container_manifest.ts";
import { appleChildOutput } from "../lib/apple_egress_launch.ts";
import { resolveContainerImageReference } from "../lib/container_image_hash.ts";
import {
  buildCount,
  builderHealed,
  buildFailureLogDir,
  buildFailureLogs,
  declareContainerExtension,
  denoInvocationOrder,
  type Harness,
  invocationOrder,
  type LauncherInvocation,
  type LaunchOutcome,
  mountValues,
  POWERSHELL_LAUNCHER,
  PWSH,
  recorded,
  recordedBuild,
  recordedLaunchLog,
  removedImages,
  REPO_ROOT,
  runCoreLog,
  runLauncher as runHarnessLauncher,
  setupHarness,
  spawnLauncher as spawnHarnessLauncher,
  tempFileModes,
  vibecoderArgs,
  waitForRecord,
} from "./fixtures/launcher_harness.ts";

const MANIFEST = parseContainerManifest(
  await Deno.readTextFile(`${REPO_ROOT}/container/tools.json`),
);
const TARGETS = containerTargetPaths(MANIFEST);
/** The staged credential directory is named for the launcher's container. */
function stagedMounts(mounts: string[]): string[] {
  return mounts.map((m) =>
    m.replace(
      /\/run-credentials\/vibe-coder-\d+\//,
      "/run-credentials/<container>/",
    )
  );
}

const PROVIDER_SUBDIR = activeAgentProvider().credentials.subdir;
const IMAGE = await resolveContainerImageReference(REPO_ROOT);

/** Skip, visibly, on a host without PowerShell. */
const ignore = POWERSHELL_LAUNCHER === null;

/** Run `run.ps1` under the shared launcher harness. */
function runLauncher(harness: Harness): Promise<LaunchOutcome> {
  return runHarnessLauncher(harness, POWERSHELL_LAUNCHER!);
}

/** Start `run.ps1` under the shared launcher harness. */
function spawnLauncher(harness: Harness): Deno.ChildProcess {
  return spawnHarnessLauncher(harness, POWERSHELL_LAUNCHER!);
}

/** The value that follows `flag` in a recorded argument list (Issue #4498). */
function argAfter(args: string[], flag: string): string | undefined {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args[at + 1];
}

Deno.test({
  name: "run.ps1 - launches the container with exactly the permitted mounts",
  ignore,
  fn: async () => {
    const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "0" });
    try {
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 0, outcome.stderr);

      const args = await recorded(harness, "run");
      assert(args, `no container run was recorded: ${outcome.stderr}`);
      assertEquals(args[0], "run");

      assertEquals(stagedMounts(mountValues(args)), [
        // The checkout is read-only (Issue #514): the worker never modifies
        // the code it is running.
        `${REPO_ROOT}:${TARGETS.base}:ro`,
        // The work dir and its two siblings ride named volumes (Issue #4186,
        // Issue #1407): no host directory holds the worker's repositories, and
        // the agent's own state is on a volume of its own.
        `${WORK_VOLUME_NAME}:${TARGETS.work}`,
        `${APPROVAL_STATE_VOLUME_NAME}:${TARGETS.approvalState}`,
        `${AGENT_STATE_VOLUME_NAME}:${TARGETS.agentState}`,
        `${harness.logDir}:${TARGETS.logs}`,
        `${harness.tmpDir}/home/.vibe-coder/run-config:${TARGETS.config}:ro`,
        // Issue #4067: only the worker's `gh` material and the active
        // provider's credential sub-directory are exposed.
        `${harness.tmpDir}/credentials/gh:${TARGETS.credentials}/gh:ro`,
        // The selected provider token is a per-container staged copy (Issue #5973).
        `${harness.tmpDir}/home/.vibe-coder/run-credentials/<container>/${PROVIDER_SUBDIR}:` +
        `${TARGETS.credentials}/${PROVIDER_SUBDIR}:ro`,
      ]);

      // The read/write host mounts are created by the launcher, so the
      // runtime never invents a root-owned empty directory for them.
      assertEquals(
        (await Deno.stat(harness.logDir)).isDirectory,
        true,
      );

      // The volume lifecycle mirrors run.sh (Issue #4186): ensure, then the
      // idempotent ownership init, before the worker starts.
      assert(await recorded(harness, "volume-inspect"));
      assert(await recorded(harness, "volume-create"));
      const init = await recorded(harness, "run-init");
      assert(init, "the volume-ownership init must run before the worker");
      assertEquals(
        init[init.indexOf("--entrypoint") + 1],
        "/usr/local/bin/vibe-volume-init",
      );

      // The image is present, so nothing was built.
      assertEquals(await recorded(harness, "build"), null);
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - never mounts the host home, a runtime socket, or opens the container up",
  ignore,
  fn: async () => {
    const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "0" });
    try {
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 0, outcome.stderr);

      const args = await recorded(harness, "run");
      assert(args);

      for (const value of mountValues(args)) {
        const source = value.split(":")[0]!;
        assertEquals(
          source,
          source.replace(/\.sock$/, ""),
          "no container-runtime control socket may be mounted",
        );
        assertEquals(
          source === `${harness.tmpDir}/home`,
          false,
          "the host home directory must never be mounted wholesale",
        );
      }

      for (
        const flag of [
          "--privileged",
          "--publish",
          "-p",
          "--publish-all",
          "-P",
          "--cap-add",
          "--device",
          "--network=host",
          "--net=host",
          "--pid=host",
          "--userns=host",
        ]
      ) {
        assertEquals(
          args.includes(flag),
          false,
          `the container must not be started with ${flag}`,
        );
      }

      const networkIndex = args.indexOf("--network");
      if (networkIndex >= 0) {
        const nameIndex = args.indexOf("--name");
        assert(nameIndex >= 0);
        assertEquals(args[networkIndex + 1], `${args[nameIndex + 1]}-net`);
      }
      assertEquals(args.includes("--rm"), true);
      assertEquals(args[args.length - 1], IMAGE);
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - builds the image when the content-derived reference is absent",
  ignore,
  fn: async () => {
    const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "1" });
    try {
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 0, outcome.stderr);

      const inspect = await recorded(harness, "image") ??
        await recorded(harness, "images");
      assert(inspect, "the launcher must check whether the image is present");
      assertEquals(inspect[inspect.length - 1], IMAGE);

      const build = await recorded(harness, "build");
      assert(build, "an absent image reference must trigger a build");
      assertEquals(build[0], "build");
      assertEquals(build.includes(IMAGE), true);
      // Issue #4393: the build reads the comment-stripped copy the plan
      // wrote beside the plan file, never the committed Containerfile.
      const fileArg = build[build.indexOf("--file") + 1] ?? "";
      assert(
        /vibe-launch-plan-[^/\\]+\.Containerfile$/.test(fileArg),
        `--file must name the stripped copy: ${fileArg}`,
      );
      assertEquals(
        await Deno.readTextFile(`${harness.recordDir}/build.containerfile`),
        stripContainerfile(
          await Deno.readTextFile(`${REPO_ROOT}/container/Containerfile`),
        ),
      );

      // The build is not the end of the launch - the worker still starts.
      assert(await recorded(harness, "run"));
    } finally {
      await harness.cleanup();
    }
  },
});

/** A local image store holding the current reference and two superseded ones. */
const SUPERSEDED = ["vibe-coder:aaaaaaaaaaaa", "vibe-coder:bbbbbbbbbbbb"];
const IMAGE_STORE = [
  IMAGE,
  ...SUPERSEDED,
  // Not ours: neither may be touched.
  "node:22",
  "ghcr.io/other/vibe-coder:latest",
].join("\n");

Deno.test({
  name: "run.ps1 - prunes every superseded vibe-coder tag (Issue #4162)",
  ignore,
  fn: async () => {
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "0",
      STUB_IMAGE_LIST: IMAGE_STORE,
    });
    try {
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 0, outcome.stderr);

      // Exactly the superseded tags of our own image - the current reference
      // and every foreign image are left alone, as on the bash launcher.
      assertEquals(await removedImages(harness), SUPERSEDED);
      for (const reference of SUPERSEDED) {
        assertStringIncludes(outcome.stderr, reference);
      }
      assert(await recorded(harness, "run"));
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - the prune is told the launch's whole image dependency chain (Issue #1059)",
  ignore,
  fn: async () => {
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "0",
      STUB_IMAGE_LIST: IMAGE_STORE,
    });
    try {
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 0, outcome.stderr);

      // Same contract as run.sh: the plan's `keep` token reaches `--keep`
      // whole, so an extension layer's base image survives the launch that
      // built it on Windows too.
      const args = await recorded(harness, "container-image-prune");
      assert(args, "the prune was never invoked");
      const keep = args[args.indexOf("--keep") + 1] ?? "";
      const kept = parseKeepReferences(keep);
      // The run image leads; the one other reference is the review loop's image
      // (a different tag, built with the reviewer providers), kept so the next
      // review round does not rebuild it.
      assertEquals(kept.length, 2);
      assertEquals(kept[0], IMAGE);
      const review = kept[1] ?? "";
      assert(review.startsWith("vibe-coder:") && review !== IMAGE, review);
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - a superseded tag the runtime refuses to remove is a warning, not a failed launch",
  ignore,
  fn: async () => {
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "0",
      STUB_IMAGE_LIST: IMAGE_STORE,
      STUB_IMAGE_REMOVE_EXIT: "1",
    });
    try {
      const outcome = await runLauncher(harness);
      // Reclaiming disk must never block a launch, but it must be said aloud.
      assertEquals(outcome.code, 0, outcome.stderr);
      assertStringIncludes(outcome.stderr, "prune");
      assert(await recorded(harness, "run"), "the worker still launched");
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name: "run.ps1 - exits with the container's exit status",
  ignore,
  fn: async () => {
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "0",
      STUB_RUN_EXIT: "17",
    });
    try {
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 17, outcome.stderr);
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - removes its own staged provider credential after a failed run and leaves a concurrent launch's copy (Issue #5973)",
  ignore,
  fn: async () => {
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "0",
      STUB_RUN_EXIT: "17",
    });
    try {
      // A concurrent launch's staged copy, which this launch must never touch.
      const concurrentDir =
        `${harness.tmpDir}/home/.vibe-coder/run-credentials/vibe-coder-concurrent`;
      const concurrentFile = `${concurrentDir}/${PROVIDER_SUBDIR}/provider.env`;
      const concurrentContent =
        "CLAUDE_CODE_OAUTH_TOKEN=synthetic-concurrent\n";
      await Deno.mkdir(`${concurrentDir}/${PROVIDER_SUBDIR}`, {
        recursive: true,
      });
      await Deno.writeTextFile(concurrentFile, concurrentContent);

      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 17, outcome.stderr);

      // Positive control: the launch mounted a staged copy of its own.
      const args = await recorded(harness, "run");
      assert(args, `no container run was recorded: ${outcome.stderr}`);
      const suffix = `:${TARGETS.credentials}/${PROVIDER_SUBDIR}:ro`;
      const mount = mountValues(args).find((m) => m.endsWith(suffix));
      assert(mount, "the provider credential mount was not recorded");
      const source = mount.slice(0, -suffix.length);
      const stagedRoot = `${harness.tmpDir}/home/.vibe-coder/run-credentials/`;
      assert(source.startsWith(stagedRoot), `unexpected source: ${source}`);
      assert(
        !source.startsWith(`${concurrentDir}/`),
        "used the concurrent copy",
      );

      // Its own staged container directory is gone after the failed run.
      const ownDir = source.slice(0, source.lastIndexOf("/"));
      await assertRejects(() => Deno.stat(ownDir), Deno.errors.NotFound);

      // The concurrent launch's copy is untouched.
      assertEquals(await Deno.readTextFile(concurrentFile), concurrentContent);
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name: "run.ps1 - fails the launch when the image cannot be built",
  ignore,
  fn: async () => {
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "1",
      STUB_BUILD_EXIT: "9",
    });
    try {
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 9, outcome.stderr);
      assertStringIncludes(outcome.stderr, "failed to build");
      assertEquals(
        await recorded(harness, "run"),
        null,
        "a failed build must not fall through to a launch",
      );
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - waits for the container and reports a termination as failure",
  ignore,
  fn: async () => {
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "0",
      STUB_RUN_SLEEP: "5",
    });
    try {
      const child = spawnLauncher(harness);
      await waitForRecord(harness, "run");

      // The launcher is still alive while the container runs — it did not
      // replace itself with the runtime — so terminating it is observable.
      child.kill("SIGTERM");
      // The supervisor must also release inherited pipes after parent death.
      // A leaked fixture must fail this assertion instead of hanging the gate.
      const output = await appleChildOutput(child, undefined, 15_000);

      assert(
        output.code !== 0,
        "a terminated launcher must report failure to loop.ps1 / Task " +
          "Scheduler, never a clean exit",
      );
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - refuses to launch when another worker is already running on this host (Issue #26)",
  ignore,
  fn: async () => {
    const live = `vibe-coder-${Deno.pid}`;
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "0",
      STUB_LIST_JSON: JSON.stringify([{ Names: live }]),
    });
    try {
      const outcome = await runLauncher(harness);

      // The same status run.sh reports (Issue #1056): the by-design stop is
      // ANOTHER_WORKER_RUNNING_EXIT on both launchers, so the outcome
      // recorder recognises it rather than reading it as a worker crash.
      assertEquals(
        outcome.code,
        ANOTHER_WORKER_RUNNING_EXIT,
        `a second worker must not launch, and must say why: ${outcome.stderr}`,
      );
      assertStringIncludes(outcome.stderr, "another worker is already running");
      assertStringIncludes(outcome.stderr, live);
      assertEquals(await recorded(harness, "kill"), null);
      assertEquals(await recorded(harness, "build"), null);
      assertEquals(await recorded(harness, "run"), null);
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name: "run.ps1 - reaps a container that outlives the watchdog deadline",
  ignore,
  fn: async () => {
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "0",
      // The wedge: the container never exits and the runtime's own kill cannot
      // reap it, exactly as observed on host-23 (Issue #4173).
      STUB_RUN_SLEEP: "900",
      STUB_KILL_EXIT: "1",
      VIBE_CONTAINER_WATCHDOG_SECONDS: "2",
      VIBE_CONTAINER_REAP_GRACE_SECONDS: "2",
    });
    try {
      const outcome = await runLauncher(harness);

      // The same named non-zero reason run.sh reports, so the scheduler's next
      // cycle runs instead of the slot staying blocked.
      assertEquals(outcome.code, CONTAINER_WEDGED_EXIT_STATUS, outcome.stderr);
      assertStringIncludes(outcome.stderr, "watchdog");

      const args = await recorded(harness, "run");
      assert(args, "the container never started");
      assertEquals(
        await recorded(harness, "kill"),
        ["kill", args[args.indexOf("--name") + 1]!],
      );
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - exits non-zero with an actionable message when no runtime is available",
  ignore,
  fn: async () => {
    const harness = await setupHarness({ STUB_PROBE_EXIT: "1" });
    try {
      const outcome = await runLauncher(harness);
      assert(outcome.code !== 0, "an unavailable runtime must fail the launch");
      assertStringIncludes(outcome.stderr, "No supported container runtime");
      assertStringIncludes(outcome.stderr, "no host fallback");
      assertEquals(await recorded(harness, "run"), null);
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name: "run.ps1 - fails loud when the credential directory is absent",
  ignore,
  fn: async () => {
    const harness = await setupHarness(
      { STUB_IMAGE_INSPECT_EXIT: "0" },
      { credentials: false },
    );
    try {
      const outcome = await runLauncher(harness);
      assert(outcome.code !== 0, "a missing credential directory must fail");
      assertStringIncludes(outcome.stderr, "credentials");
      assertEquals(await recorded(harness, "run"), null);
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - an early refusal finishes its cleanup and ends on its own message (Issue #6533)",
  ignore,
  fn: async () => {
    const cases: { env: Record<string, string>; refusal: string }[] = [
      {
        env: { STUB_RUN_MODE_EXIT: "1" },
        refusal: "Error: cannot resolve the run mode:",
      },
      {
        env: { STUB_LOG_DIR_EXIT: "1" },
        refusal: "Error: cannot resolve the log directory:",
      },
    ];
    for (const { env, refusal } of cases) {
      const harness = await setupHarness({
        STUB_IMAGE_INSPECT_EXIT: "0",
        ...env,
      });
      try {
        const outcome = await runLauncher(harness);
        assertEquals(outcome.code, 1, outcome.stderr);
        assertEquals(
          outcome.stderr.includes(
            "cannot be retrieved because it has not been set",
          ),
          false,
          outcome.stderr,
        );
        // A PowerShell error raised inside Exit-Launcher would land after the refusal.
        const last = outcome.stderr.trimEnd().split("\n").at(-1) ?? "";
        assert(last.startsWith(refusal), outcome.stderr);
        assertEquals(await recorded(harness, "run"), null);
      } finally {
        await harness.cleanup();
      }
    }
  },
});

Deno.test({
  name:
    "run.ps1 - heals the builder and retries once when the build dies on storage (Issue #4441)",
  ignore,
  fn: async () => {
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "1",
      STUB_BUILD_EXIT: "1",
      STUB_BUILD_STDERR:
        'Error: resourceExhausted: "failed to solve: write /out.tar: no ' +
        'space left on device"',
      // The retry succeeds once the builder is usable again.
      STUB_BUILD_RETRY_EXIT: "0",
    });
    try {
      const outcome = await runLauncher(harness);

      assertEquals(outcome.code, 0, outcome.stderr);
      assertEquals(await buildCount(harness), 2);
      // The heal is whatever the launch plan's runtime needs: Docker and
      // Podman prune the build cache, Apple container (what the stub resolves
      // to on a macOS host) restarts its builder VM.
      assert(
        await builderHealed(harness),
        `no builder heal was performed: ${outcome.stderr}`,
      );
      assert(await recorded(harness, "run"), "the worker must still launch");
      assertStringIncludes(
        await runCoreLog(harness),
        "container-build-heal",
      );
    } finally {
      await harness.cleanup();
    }
  },
});

/**
 * `run.ps1` under a permissive umask, via `bash` (Issue #3057).
 *
 * The umask is inherited, not configurable, so a mode a temporary file is
 * left to take from the umask is only distinguishable from one the launcher
 * sets explicitly when the umask would otherwise have allowed a wider mode
 * through — exactly the `run.sh` precedent for the stderr capture FIFO
 * (Issue #1299).
 */
const PERMISSIVE_UMASK_PS1_LAUNCHER: LauncherInvocation = {
  name: "run.ps1 (umask 022)",
  command: "bash",
  args: [
    "-c",
    'umask 022; exec "$0" "$@"',
    PWSH!,
    "-NoProfile",
    "-NonInteractive",
    "-File",
    `${REPO_ROOT}/run.ps1`,
  ],
};

Deno.test({
  name:
    "run.ps1 - the run's temporary files are private to this account (Issue #3057)",
  ignore: ignore || Deno.build.os === "windows",
  fn: async () => {
    // A heal-and-retry launch (Issue #4441) touches every run-scoped
    // temporary file in one pass: the launch plan and its sibling
    // Containerfile, the egress probe's evidence (run unconditionally,
    // before the build), the builder-heal log, the build log (written
    // twice - once per attempt) and the run's own stderr capture.
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "1",
      STUB_BUILD_EXIT: "1",
      STUB_BUILD_STDERR:
        'Error: resourceExhausted: "failed to solve: write /out.tar: no ' +
        'space left on device"',
      STUB_BUILD_RETRY_EXIT: "0",
      STUB_RECORD_TEMP_MODES: "1",
    });
    const tmp = `${harness.tmpDir}/tmp`;
    await Deno.mkdir(tmp, { recursive: true });
    harness.env.TMPDIR = tmp;
    try {
      // Run under a permissive umask on purpose: see
      // PERMISSIVE_UMASK_PS1_LAUNCHER above.
      const outcome = await runHarnessLauncher(
        harness,
        PERMISSIVE_UMASK_PS1_LAUNCHER,
      );
      assertEquals(outcome.code, 0, outcome.stderr);

      const records = await tempFileModes(harness);
      const classes: [string, RegExp][] = [
        ["the launch plan", /^vibe-launch-plan-[^.]+$/],
        [
          "the launch plan's Containerfile",
          /^vibe-launch-plan-.*\.Containerfile$/,
        ],
        ["the egress probe's evidence", /^vibe-egress-/],
        ["the builder-heal log", /^vibe-heal-/],
        ["the build log", /^vibe-build-/],
        ["the run's stderr capture", /^vibe-run-/],
      ];
      for (const [label, pattern] of classes) {
        assert(
          records.some((record) => pattern.test(record.name)),
          `${label} was never seen on disk; seen: ${JSON.stringify(records)}`,
        );
      }
      for (const record of records) {
        assertEquals(
          record.mode,
          "600",
          `${record.name} must be owner-only, was ${record.mode}`,
        );
      }
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - a build that failed for its own reasons is not healed or retried (Issue #4441)",
  ignore,
  fn: async () => {
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "1",
      STUB_BUILD_EXIT: "9",
      STUB_BUILD_STDERR: "E: Unable to locate package nosuchpackage",
    });
    try {
      const outcome = await runLauncher(harness);

      assertEquals(outcome.code, 9, outcome.stderr);
      assertEquals(await buildCount(harness), 1);
      assertEquals(await builderHealed(harness), false);
      assertEquals(await recorded(harness, "run"), null);
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - a not-healable build failure records the build's own words (Issue #1019)",
  ignore,
  fn: async () => {
    const failure = "E: Unable to locate package libgrq23-dev";
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "1",
      STUB_BUILD_EXIT: "1",
      STUB_BUILD_STDERR: failure,
    });
    try {
      const outcome = await runLauncher(harness);
      assert(outcome.code !== 0, "an unhealable build failure must still fail");

      const log = await runCoreLog(harness);
      assertStringIncludes(log, "does not cover");
      assertStringIncludes(log, failure);

      const kept = await buildFailureLogs(harness);
      assertEquals(kept.length, 1, `preserved logs: ${kept.join(", ")}`);
      const preserved = `${buildFailureLogDir(harness)}/${kept[0]}`;
      assertStringIncludes(log, preserved);
      assertStringIncludes(await Deno.readTextFile(preserved), failure);
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - a heal that fails records the heal's own output (Issue #1019)",
  ignore,
  fn: async () => {
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "1",
      STUB_BUILD_EXIT: "1",
      // Healable, so the heal is attempted...
      STUB_BUILD_STDERR:
        'Error: resourceExhausted: "failed to solve: write /out.tar: no ' +
        'space left on device"',
      // ...and the step that would leave a usable builder behind fails.
      STUB_BUILDER_HEAL_EXIT: "1",
      STUB_BUILDER_HEAL_STDERR: "Error: the builder VM is read-only",
    });
    try {
      const outcome = await runLauncher(harness);
      assert(outcome.code !== 0, "a build that never succeeded must fail");
      assertEquals(await buildCount(harness), 1);

      const log = await runCoreLog(harness);
      assertStringIncludes(log, "could not heal");
      assertStringIncludes(log, "the builder VM is read-only");

      const kept = await buildFailureLogs(harness);
      const healLog = kept.find((name) => name.includes("heal-output"));
      assert(healLog, `no preserved heal output: ${kept.join(", ")}`);
      assertStringIncludes(log, `${buildFailureLogDir(harness)}/${healLog}`);
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - a build that failed silently is recorded as having said nothing (Issue #1019)",
  ignore,
  fn: async () => {
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "1",
      STUB_BUILD_EXIT: "1",
    });
    try {
      const outcome = await runLauncher(harness);
      assert(outcome.code !== 0, "a failed build must still fail");

      const log = await runCoreLog(harness);
      assertStringIncludes(log, "no output could be preserved");
      assertStringIncludes(log, "build output: no output was captured");
      assertEquals(await buildFailureLogs(harness), []);
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - a preserve that cannot be made says why, and the launch still fails loud (Issue #1019)",
  ignore,
  fn: async () => {
    const failure = "E: Unable to locate package libgrq23-dev";
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "1",
      STUB_BUILD_EXIT: "1",
      STUB_BUILD_STDERR: failure,
    });
    try {
      // A regular file where the directory must go.
      await Deno.mkdir(harness.logDir, { recursive: true });
      await Deno.writeTextFile(
        buildFailureLogDir(harness),
        "not a directory\n",
      );

      const outcome = await runLauncher(harness);
      assert(outcome.code !== 0, "a failed build must still fail");
      assertStringIncludes(outcome.stderr, "cannot preserve");

      const log = await runCoreLog(harness);
      assertStringIncludes(log, "no output could be preserved");
      assertStringIncludes(log, failure);
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - the image_build escalation carries the heal's words, not just the build's (Issue #1019)",
  ignore,
  fn: async () => {
    const buildFailure =
      'Error: resourceExhausted: "failed to solve: write /out.tar: no space ' +
      'left on device"';
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "1",
      STUB_BUILD_EXIT: "1",
      STUB_BUILD_STDERR: buildFailure,
      STUB_BUILDER_HEAL_EXIT: "1",
      STUB_BUILDER_HEAL_STDERR: "Error: the builder VM is read-only",
    }, { denoStub: true });
    try {
      const outcome = await runLauncher(harness);
      assert(outcome.code !== 0, "a build that never succeeded must fail");

      const log = await recordedLaunchLog(harness);
      assert(log !== null, "the build log was deleted before it was reported");
      assertStringIncludes(log, buildFailure);
      assertStringIncludes(log, "the builder VM is read-only");
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - preserved build logs are bounded, and the newest is never the one dropped (Issue #1019)",
  ignore,
  fn: async () => {
    const failure = "E: Unable to locate package libgrq23-dev";
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "1",
      STUB_BUILD_EXIT: "1",
      STUB_BUILD_STDERR: failure,
    });
    try {
      const directory = buildFailureLogDir(harness);
      await Deno.mkdir(directory, { recursive: true });
      const seeded: string[] = [];
      for (let i = 0; i < 25; i++) {
        const name = `20200101T0000${
          String(i).padStart(2, "0")
        }Z-build-output-1.log`;
        await Deno.writeTextFile(`${directory}/${name}`, "an older failure\n");
        seeded.push(name);
      }

      const outcome = await runLauncher(harness);
      assert(outcome.code !== 0, "the build must still fail");

      const kept = await buildFailureLogs(harness);
      assert(
        kept.length > 0 && kept.length <= 20,
        `retention left ${kept.length} logs: ${kept.join(", ")}`,
      );
      assertEquals(kept.includes(seeded[0]!), false);
      assertStringIncludes(
        await Deno.readTextFile(`${directory}/${kept[kept.length - 1]}`),
        failure,
      );
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - updates the worker checkout before it builds the launch plan (Issue #512)",
  ignore,
  fn: async () => {
    const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "0" });
    try {
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 0, outcome.stderr);

      const args = await recorded(harness, "worker-checkout-update");
      assert(args, `the checkout was never updated: ${outcome.stderr}`);
      assertEquals(args[args.indexOf("--base-dir") + 1], REPO_ROOT);
      // A managed host's fetch mints an App token in this process, so it needs
      // GitHub's API and no other host (Issue #6566).
      assertEquals(args.filter((a) => a.startsWith("--allow-net")), [
        "--allow-net=api.github.com",
      ]);

      const order = await denoInvocationOrder(harness);
      const update = order.indexOf("worker-checkout-update");
      const plan = order.indexOf("container-launch-plan");
      assert(update > -1 && plan > -1, `deno order: ${order.join(", ")}`);
      assert(
        update < plan,
        `the checkout update must precede the launch plan: ${order.join(", ")}`,
      );
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - a failed checkout update warns and launches on the existing checkout (Issue #512)",
  ignore,
  fn: async () => {
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "0",
      STUB_CHECKOUT_UPDATE_EXIT: "1",
    });
    try {
      const outcome = await runLauncher(harness);
      assertEquals(
        outcome.code,
        0,
        `a failed update must not abort the launch: ${outcome.stderr}`,
      );
      assertStringIncludes(outcome.stderr, "could not update the worker");
      assert(
        await recorded(harness, "run"),
        "the container must still be launched",
      );
      assertStringIncludes(await runCoreLog(harness), "worker-checkout-update");
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test("run.ps1 - PowerShell availability is reported, never assumed", () => {
  // Fail loud rather than silently passing an untested launcher: when
  // PowerShell is present the suite above must have run.
  assertEquals(
    PWSH === null,
    ignore,
    "the PowerShell suite must run whenever PowerShell is resolvable",
  );
  if (ignore) {
    console.warn(
      "run.ps1 behavioural tests skipped: PowerShell (pwsh) is not " +
        "installed on this host. Set VIBE_PWSH to run them locally.",
    );
  }
});

Deno.test({
  name:
    "run.ps1 - carries the container_tools spec into the build, JSON intact (Issue #72)",
  ignore,
  fn: async () => {
    const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "1" });
    try {
      const spec = [
        {
          id: "java",
          version: "21.0.5+11",
          url: { noarch: "https://example.com/openjdk21.tar.gz" },
          sha256: { noarch: "a".repeat(64) },
          stripComponents: 1,
          bin: ["bin"],
          env: { JAVA_HOME: "" },
        },
      ];
      await Deno.writeTextFile(
        `${harness.tmpDir}/config.json`,
        JSON.stringify({ repos: ["org/repo1"], container_tools: spec }),
      );

      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 0, outcome.stderr);

      const build = await recorded(harness, "build");
      assert(build, "an absent image reference must trigger a build");
      const at = build.indexOf("--build-arg");
      assert(at !== -1, `build carried no --build-arg: ${build.join(" ")}`);
      // The JSON (quotes, braces, commas) must survive PowerShell argument
      // handling byte-for-byte — the parity risk this issue calls out.
      assertEquals(
        build[at + 1],
        `VIBE_CONTAINER_TOOLS=${JSON.stringify(spec)}`,
      );
      assertEquals(build.at(-1), `${REPO_ROOT}/container`);
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name: "run.ps1 - no container_tools means no extra build arg (Issue #72)",
  ignore,
  fn: async () => {
    const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "1" });
    try {
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 0, outcome.stderr);
      const build = await recorded(harness, "build");
      assert(build, "an absent image reference must trigger a build");
      assertEquals(
        build.some((a) => a.startsWith("VIBE_CONTAINER_TOOLS=")),
        false,
      );
    } finally {
      await harness.cleanup();
    }
  },
});

// ---------------------------------------------------------------------------
// The container start the runtime client refused (Issue #720)
// ---------------------------------------------------------------------------
//
// The Windows counterpart of the run.sh capture (Issue #711). A
// `container_start` escalation filed from a Windows host named the phase and
// the exit status and nothing about why, because the client's stderr was
// inherited by the console and kept nowhere. `run.ps1` now pumps that stream to
// the console *and* to a capture, and hands the capture to the recorder as
// `--launch-log` for exactly the statuses that become a `container_start`
// escalation.

Deno.test({
  name:
    "run.ps1 - a refused container start quotes the runtime client's own stderr (Issue #720)",
  ignore,
  fn: async () => {
    const refusal =
      'Error: no such image "vibe-coder:deadbeef"; refusing to start';
    for (const status of CONTAINER_START_EXIT_CODES) {
      const harness = await setupHarness({
        STUB_IMAGE_INSPECT_EXIT: "0",
        STUB_RUN_EXIT: `${status}`,
        STUB_RUN_STDERR: refusal,
      }, { denoStub: true });
      try {
        const outcome = await runLauncher(harness);
        assertEquals(outcome.code, status, outcome.stderr);

        // The container's output IS this run's console, so capturing it must
        // not take it away from the console.
        assertStringIncludes(outcome.stderr, refusal);

        const args = await recorded(harness, "container-restart-backoff");
        assert(args, "a refused start must still record its outcome");
        assert(
          args.includes("--launch-log"),
          `a container_start escalation with no evidence: ${args.join(" ")}`,
        );

        // The launcher removes the capture on its way out; handing it over
        // while it is still readable is the behaviour, not naming the path.
        const log = await recordedLaunchLog(harness);
        assert(
          log !== null,
          "the run capture was deleted before the outcome was recorded",
        );
        assertStringIncludes(log, refusal);
      } finally {
        await harness.cleanup();
      }
    }
  },
});

Deno.test({
  name:
    "run.ps1 - the client's stderr reaches the console while the container is still running (Issue #720)",
  ignore,
  fn: async () => {
    // Capturing the output must not hold it back until the container exits:
    // the container's output IS this run's console, so an operator watching a
    // launch has to see it as it is produced. The stub prints its line and then
    // stalls, so a console line read before the launcher returns can only have
    // been streamed.
    const line = "[stub] pulling image layers";
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "0",
      STUB_RUN_STDERR: line,
      STUB_RUN_SLEEP: "30",
    }, { denoStub: true });
    const child = spawnLauncher(harness);
    const reader = child.stderr.getReader();
    const decoder = new TextDecoder();
    let console_ = "";
    try {
      const deadline = Date.now() + 120_000;
      while (!console_.includes(line) && Date.now() < deadline) {
        const read = await Promise.race([
          reader.read(),
          new Promise<null>((resolve) =>
            setTimeout(() => resolve(null), 5_000)
          ),
        ]);
        // A quiet slice is not the end of the stream (Issue #971). The
        // launcher inspects the image, prunes the store and creates two
        // volumes before the container is ever started, which on a slower
        // host is more than five seconds of silence — treating that silence
        // as end-of-stream failed the test for the one thing it does not
        // assert, how quickly the launcher gets as far as launching. Only the
        // overall deadline above ends the wait.
        if (read === null) continue;
        if (read.done) break;
        console_ += decoder.decode(read.value, { stream: true });
      }
      assert(
        console_.includes(line),
        `the container's stderr was not on the console while it was still ` +
          `running: ${console_}`,
      );
    } finally {
      child.kill("SIGTERM");
      await reader.cancel();
      await child.stdout.cancel();
      await child.status;
      await harness.cleanup();
    }
  },
});

// ---------------------------------------------------------------------------
// The worker that stopped itself inside a container that started (Issue #1029)
// ---------------------------------------------------------------------------
//
// The Windows twin of the run.sh change. Issue #720 read exit 1 as "a
// container that started, so its output says nothing about the launch" and
// withheld the capture for it; Issue #1029 is what that costs — a host nine
// consecutive failures into `worker_run` with the worker's own account sitting
// unread in this capture. These two tests replace the Issue #720 assertion
// that the capture is withheld for exit 1: the behaviour it pinned is the
// defect.

Deno.test({
  name:
    "run.ps1 - a worker that failed inside a started container is quoted as evidence (Issue #1029)",
  ignore,
  fn: async () => {
    // Exit status 1 is the worker reporting its own bootstrap, config,
    // credential or loop failure — the lines saying which one are on the
    // stream this capture holds.
    const reason = "[run-worker] credential preflight failed: no Claude token";
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "0",
      STUB_RUN_EXIT: "1",
      STUB_RUN_STDERR: reason,
    }, { denoStub: true });
    try {
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 1, outcome.stderr);

      const args = await recorded(harness, "container-restart-backoff");
      assert(args, "run.ps1 must record its own launcher outcome");
      assert(
        args.includes("--launch-log"),
        `a worker_run escalation with no evidence: ${args.join(" ")}`,
      );

      const log = await recordedLaunchLog(harness);
      assert(
        log !== null,
        "the run capture was deleted before the outcome was recorded",
      );
      assertStringIncludes(log, reason);
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - the network-unavailable marker reaches the recorder (Issues #949, #1029)",
  ignore,
  fn: async () => {
    // Issue #949's "not this host's fault" decision is read out of the log the
    // recorder is handed, so a launcher that hands over nothing can never make
    // it — and every transient outage climbs the failure ladder instead.
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "0",
      STUB_RUN_EXIT: "1",
      STUB_RUN_STDERR:
        `[run-worker] ${NETWORK_UNAVAILABLE_MARKER} - GitHub was unreachable ` +
        `for every attempt; not a host fault`,
    }, { denoStub: true });
    try {
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 1, outcome.stderr);

      const log = await recordedLaunchLog(harness);
      assert(log !== null, "no capture was handed to the outcome recorder");
      assert(
        isNetworkUnavailableLaunch(log),
        `the recorder could not see the network marker in: ${log}`,
      );
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - a launch that succeeded is never quoted as failure evidence (Issue #1029)",
  ignore,
  fn: async () => {
    // The other half of the rule: a clean run has no failure for its output to
    // be the evidence of.
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "0",
      STUB_RUN_EXIT: "0",
      STUB_RUN_STDERR: "worker: nothing to do this cycle",
    }, { denoStub: true });
    try {
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 0, outcome.stderr);

      const args = await recorded(harness, "container-restart-backoff");
      assert(args, "run.ps1 must record its own launcher outcome");
      assertEquals(
        args.includes("--launch-log"),
        false,
        `a successful launch must not be quoted as a failure: ${
          args.join(" ")
        }`,
      );
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - keeps reaping a container that outruns the watchdog while it is still writing (Issue #720)",
  ignore,
  fn: async () => {
    // The regression the capture could introduce: the pump is what the
    // launcher waits in, so a deadline checked only while the stream is idle
    // would let a chatty container postpone its own reaping indefinitely —
    // the wedge the watchdog exists to end (Issue #4173).
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "0",
      STUB_RUN_SLEEP: "60",
      STUB_RUN_STDERR: "[stub] still working",
      // 600 writes, one every 50ms: the container is still talking well past
      // the 2s deadline below, and falls quiet ~30s in.
      STUB_RUN_STDERR_REPEAT: "0.05",
      STUB_KILL_EXIT: "1",
      VIBE_CONTAINER_WATCHDOG_SECONDS: "2",
      VIBE_CONTAINER_REAP_GRACE_SECONDS: "2",
    });
    try {
      // Timed from the container's first line to the reap, not across the
      // whole launcher run (Issue #971). The run also covers image
      // inspection, a store prune and two volume creations before the
      // container starts, and the orphaned writer holds the stderr pipe open
      // after it: on a slower host that padding alone outran the bound, so
      // the test failed for everything except the deadline it names.
      const child = spawnLauncher(harness);
      const decoder = new TextDecoder();
      let stderr = "";
      let containerStarted = -1;
      let reaped = -1;
      for await (const chunk of child.stderr) {
        stderr += decoder.decode(chunk, { stream: true });
        if (containerStarted < 0 && stderr.includes("[stub] still working")) {
          containerStarted = Date.now();
        }
        if (reaped < 0 && stderr.includes("watchdog:")) reaped = Date.now();
      }
      const status = await child.status;
      await child.stdout.cancel();

      assertEquals(status.code, CONTAINER_WEDGED_EXIT_STATUS, stderr);
      assertStringIncludes(stderr, "watchdog");
      // The stream really was flowing across the deadline, so the reap was
      // not merely an idle timeout.
      assertStringIncludes(stderr, "[stub] still working");
      assert(containerStarted >= 0, `the container never wrote: ${stderr}`);
      assert(reaped >= 0, `the watchdog never reported a reap: ${stderr}`);
      // Reaped on the deadline, not when the container happened to fall
      // quiet: a launcher that waits out the chatter takes the writer's whole
      // ~30s, three times this bound.
      const elapsed = reaped - containerStarted;
      assert(
        elapsed < 10_000,
        `the wedge was reaped ${elapsed}ms after the container started ` +
          `writing, long after the 2s deadline - the container's own output ` +
          `postponed it`,
      );
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - a disk refusal records what the container store holds (Issue #6114)",
  ignore,
  fn: async () => {
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "0",
      STUB_SYSTEM_DF: "Images\\t9GB\\nContainers\\t62GB\\n",
      VIBE_HOST_DISK_HARD_FLOOR_GB: "999999",
    });
    try {
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 1, outcome.stderr);
      assertStringIncludes(outcome.stderr, "hard floor");
      assertStringIncludes(
        await runCoreLog(harness),
        "container-store at refusal: images=9000000000 containers=62000000000 volumes=unknown (bytes)",
      );
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - a host below its claiming floor runs the host cache reclaim, logs it and carries on (Issue #4498)",
  ignore,
  fn: async () => {
    // A floor no host can clear: the drive is always below it, so the reclaim
    // runs. The hard floor (5 GB) is far lower, so the launch still proceeds.
    const floorGb = 999999;
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "0",
      VIBE_HOST_DISK_LOW_FLOOR_GB: String(floorGb),
      VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
      STUB_RECLAIM_STDOUT: [
        "[HOST_CACHE_RECLAIM] removed /home/tester/src/old-project/target (2048.0 MB, idle 960.0 h)",
        "[HOST_CACHE_RECLAIM] freed 2048.0 MB; est. free 17408.0 MB vs floor 999999 GB",
      ].join("\n"),
    });
    try {
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 0, outcome.stderr);

      const args = await recorded(harness, "reclaim-host-caches");
      assert(args, "a host below its floor must run reclaim-host-caches");
      assertEquals(argAfter(args, "--floor-kb"), String(floorGb * 1024 * 1024));
      assert(
        /^\d+$/.test(argAfter(args, "--free-kb") ?? ""),
        `--free-kb must be a whole number of kilobytes, got ${args}`,
      );
      // The command resolves the host config itself from the checkout, so a
      // host that moved it with CONFIG_FILE / CONFIG_PATH is honoured (#750).
      assertEquals(argAfter(args, "--base-dir"), REPO_ROOT);
      assertEquals(
        args.includes("--config"),
        false,
        `the launcher must not pin the checkout's .config.json, got ${args}`,
      );
      assert(args.includes("--protect"), `--protect missing from ${args}`);

      // The reclaim's lines reach the console and the run log, and the
      // worker still starts: a failed or short reclaim never blocks a launch.
      assertStringIncludes(
        outcome.stderr,
        "[HOST_CACHE_RECLAIM] removed /home/tester/src/old-project/target",
      );
      assertStringIncludes(
        await runCoreLog(harness),
        "[HOST_CACHE_RECLAIM] freed 2048.0 MB",
      );
      assert(await recorded(harness, "run"), "the worker must still start");
    } finally {
      await harness.cleanup();
    }
  },
});

/**
 * Free gigabytes on the drive that holds the temp directory, where the
 * harness's fake HOME lives, or null when `df` cannot say. run.ps1 measures
 * the real drive, so a test of its thresholds has to know what it will see.
 */
async function tempDriveFreeGb(): Promise<number | null> {
  const dir = await Deno.makeTempDir({ prefix: "run-ps1-drive-" });
  try {
    const out = await new Deno.Command("df", {
      args: ["-kP", dir],
      stdout: "piped",
      stderr: "null",
    }).output();
    if (!out.success) return null;
    const line = new TextDecoder().decode(out.stdout).trim().split("\n").pop();
    const kb = Number(line?.split(/\s+/)[3]);
    return Number.isFinite(kb) ? kb / (1024 * 1024) : null;
  } catch {
    return null;
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const DRIVE_FREE_GB = ignore ? null : await tempDriveFreeGb();

Deno.test({
  name:
    "run.ps1 - a host with the floor plus the cargo build headroom free still runs the host cache reclaim for its routine sweep (Issue #5744)",
  // A floor of zero: whatever the drive has free, the reclaim runs every
  // launch, and the command alone decides whether the host is short.
  ignore,
  fn: async () => {
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "0",
      VIBE_HOST_DISK_LOW_FLOOR_GB: "0",
      VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
    });
    try {
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 0, outcome.stderr);
      const args = await recorded(harness, "reclaim-host-caches");
      assert(args, "every launch must run the routine sweep");
      assertEquals(argAfter(args, "--floor-kb"), "0");
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - a host above its claiming floor but short of the cargo build headroom runs the host cache reclaim (Issue #4540)",
  ignore: ignore || DRIVE_FREE_GB === null,
  fn: async () => {
    // A floor about 10 GB under what the drive has free: above the floor,
    // well short of the floor plus the 25 GB cargo headroom.
    const floorGb = Math.max(0, Math.floor(DRIVE_FREE_GB! - 10));
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "0",
      VIBE_HOST_DISK_LOW_FLOOR_GB: String(floorGb),
      VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
    });
    try {
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 0, outcome.stderr);
      const args = await recorded(harness, "reclaim-host-caches");
      assert(args, "short of the cargo headroom, the reclaim must run");
      assertEquals(argAfter(args, "--floor-kb"), String(floorGb * 1024 * 1024));
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test("run.ps1 - carries no copy of the recorder's refused-start statuses (Issue #1029)", async () => {
  // The evidence rule is now one rule — a launch that failed hands its
  // capture over — so the launcher has no reason to know which statuses mean
  // "the runtime refused the start". That distinction still exists, once, in
  // CONTAINER_START_EXIT_CODES, where the recorder uses it to choose between
  // the container_start and worker_run phases. A copy reappearing here is the
  // special case coming back, and with it the empty worker_run reports
  // (#994, #995, #996, #1029) it produced. Runs everywhere, PowerShell or
  // not: it is the contract that is asserted.
  const source = executableLines(
    await Deno.readTextFile(`${REPO_ROOT}/run.ps1`),
    "powershell",
  ).join("\n");
  for (const status of CONTAINER_START_EXIT_CODES) {
    // Whole numbers only: a bound of 1250 seconds is not a copy of 125.
    assertEquals(
      new RegExp(`(?<!\\d)${status}(?!\\d)`).test(source),
      false,
      `run.ps1 must leave the refused-start statuses to the recorder, ` +
        `found ${status}`,
    );
  }
});

Deno.test({
  name:
    "run.ps1 - the stderr capture leaves nothing behind in the temporary directory (Issue #720)",
  ignore,
  fn: async () => {
    const refusal = "Error: invalid reference format";
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "0",
      STUB_RUN_EXIT: "125",
      STUB_RUN_STDERR: refusal,
    }, { denoStub: true });
    const tmp = `${harness.tmpDir}/tmp`;
    await Deno.mkdir(tmp, { recursive: true });
    // .NET reads TMPDIR on Unix and TMP/TEMP on Windows; the launcher's
    // temporary directory is whichever this host uses.
    harness.env.TMPDIR = tmp;
    harness.env.TMP = tmp;
    harness.env.TEMP = tmp;
    try {
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 125, outcome.stderr);

      // The capture existed and was quoted — the recorder's copy of it is the
      // proof, so an empty directory below cannot mean "never created".
      const log = await recordedLaunchLog(harness);
      assert(log !== null, "no capture was handed to the outcome recorder");
      assertStringIncludes(log, refusal);

      // And it did not outlive the launcher: one leaked capture per launch
      // would fill the host it is meant to keep launching.
      const leftovers: string[] = [];
      for await (const entry of Deno.readDir(tmp)) leftovers.push(entry.name);
      assertEquals(leftovers, []);
    } finally {
      await harness.cleanup();
    }
  },
});

// ---------------------------------------------------------------------------
// Self-heal attribution (Issue #710)
// ---------------------------------------------------------------------------

Deno.test({
  name:
    "run.ps1 - attributes a failed volume init to volume preparation, not runtime detection (Issue #710)",
  ignore,
  fn: async () => {
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "0",
      STUB_INIT_EXIT: "125",
    });
    try {
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 125, outcome.stderr);
      const marker = await Deno.readTextFile(
        `${harness.tmpDir}/home/.vibe-coder/last-launch-phase`,
      );
      assertEquals(marker.trim(), "volume_init");
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - the outcome recorder may read the hostname, so the alert can name the host (Issue #710)",
  ignore,
  fn: async () => {
    const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "0" }, {
      denoStub: true,
    });
    try {
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 0, outcome.stderr);

      const args = await recorded(harness, "container-restart-backoff");
      assert(args, "the launcher must record its own outcome");
      assert(
        args.some((arg) => arg.startsWith("--allow-sys=")) &&
          args.some((arg) => arg.includes("hostname")),
        `the recorder cannot resolve the host without --allow-sys=hostname: ${
          args.join(" ")
        }`,
      );
    } finally {
      await harness.cleanup();
    }
  },
});

// ---------------------------------------------------------------------------
// The operator's private layer (Issue #980, parent #933)
//
// The same deployment `run_sh_launcher_test.ts` exercises: a Windows host must
// not build a different pair of images from a macOS or Linux one.
// ---------------------------------------------------------------------------

Deno.test({
  name:
    "run.ps1 - builds the operator's private layer after the standard image (Issue #980)",
  ignore,
  fn: async () => {
    const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "1" });
    try {
      const directory = await declareContainerExtension(harness, {
        start: "start.sh",
      });
      const extensionImage = await resolveContainerImageReference(REPO_ROOT, {
        containerExtension: {
          path: directory,
          containerfile: "Containerfile",
          start: "start.sh",
        },
      });

      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 0, outcome.stderr);

      assertEquals(await buildCount(harness), 2);
      const standard = await recordedBuild(harness, 1);
      assert(standard, "the standard image must be built first");
      assertEquals(standard[standard.indexOf("--tag") + 1], IMAGE);

      const layer = await recordedBuild(harness, 2);
      assert(layer, "the operator's layer must be built second");
      assertEquals(
        layer[layer.indexOf("--file") + 1],
        `${directory}/Containerfile`,
      );
      assertEquals(layer[layer.indexOf("--tag") + 1], extensionImage);
      assert(layer.includes(`VIBE_BASE_IMAGE=${IMAGE}`));
      assert(layer.includes("VIBE_EXTENSION_START=start.sh"));
      assertEquals(layer.at(-1), directory);

      const run = await recorded(harness, "run");
      assert(run, `no container run was recorded: ${outcome.stderr}`);
      assertEquals(run.at(-1), extensionImage);
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - a failed standard build never reaches the extension build (Issue #980)",
  ignore,
  fn: async () => {
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "1",
      STUB_BUILD_EXIT: "1",
    });
    try {
      await declareContainerExtension(harness);

      const outcome = await runLauncher(harness);
      assert(outcome.code !== 0, "a failed build must fail the launch");
      assertStringIncludes(outcome.stderr, "failed to build");
      assertEquals(await buildCount(harness), 1);
      assertEquals(await recordedBuild(harness, 2), null);
      assertEquals(await recorded(harness, "run"), null);
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - a failed extension build fails the launch and starts nothing (Issue #980)",
  ignore,
  fn: async () => {
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "1",
      STUB_BUILD_RETRY_EXIT: "9",
    });
    try {
      await declareContainerExtension(harness);

      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 9, outcome.stderr);
      assertStringIncludes(outcome.stderr, "container extension");
      assertEquals(await buildCount(harness), 2);
      assertEquals(await recorded(harness, "run"), null);
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - an extension build that never returns is stopped, the builder healed and the build retried",
  ignore,
  fn: async () => {
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "1",
      STUB_BUILD_HANG_ONLY: "2",
      VIBE_IMAGE_BUILD_TIMEOUT_SECONDS: "3",
    });
    try {
      const directory = await declareContainerExtension(harness);
      const extensionImage = await resolveContainerImageReference(REPO_ROOT, {
        containerExtension: { path: directory, containerfile: "Containerfile" },
      });

      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 0, outcome.stderr);

      // The standard image, the layer that hung, and the layer again.
      assertEquals(await buildCount(harness), 3);
      assert(
        await builderHealed(harness),
        `no builder heal: ${outcome.stderr}`,
      );
      const retry = await recordedBuild(harness, 3);
      assert(retry, "the layer must be built again");
      assertEquals(
        retry[retry.indexOf("--file") + 1],
        `${directory}/Containerfile`,
      );
      assertEquals(retry[retry.indexOf("--tag") + 1], extensionImage);
      const run = await recorded(harness, "run");
      assert(run, `no container run was recorded: ${outcome.stderr}`);
      assertEquals(run.at(-1), extensionImage);
    } finally {
      await harness.cleanup();
    }
  },
});

// ---------------------------------------------------------------------------
// An image build that never returns
// ---------------------------------------------------------------------------

Deno.test({
  name:
    "run.ps1 - a build that never returns is stopped, the builder healed and the build retried",
  ignore,
  fn: async () => {
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "1",
      STUB_BUILD_STDERR: "#46 sending tarball",
      STUB_BUILD_HANG_UNTIL: "1",
      VIBE_IMAGE_BUILD_TIMEOUT_SECONDS: "3",
    });
    try {
      const outcome = await runLauncher(harness);

      assertEquals(outcome.code, 0, outcome.stderr);
      assertEquals(await buildCount(harness), 2);
      assert(
        await builderHealed(harness),
        `no builder heal: ${outcome.stderr}`,
      );
      assert(
        await recorded(harness, "run"),
        "the worker must still be launched",
      );
      assertStringIncludes(
        await runCoreLog(harness),
        "build stopped after 3s without finishing",
      );
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - a build that hangs twice ends the launch, so the next one can start",
  ignore,
  fn: async () => {
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "1",
      STUB_BUILD_HANG_UNTIL: "2",
      VIBE_IMAGE_BUILD_TIMEOUT_SECONDS: "3",
    });
    try {
      const outcome = await runLauncher(harness);

      assertEquals(outcome.code, 124, outcome.stderr);
      assertEquals(await buildCount(harness), 2);
      assertEquals(await recorded(harness, "run"), null);
      assertStringIncludes(await runCoreLog(harness), "recreating the builder");
    } finally {
      await harness.cleanup();
    }
  },
});

// ---------------------------------------------------------------------------
// New-release notice (Issues #690, #4119)
// ---------------------------------------------------------------------------

Deno.test({
  name:
    "run.ps1 - the new-release notice is one WARNING line on stderr and in run_core.log (Issue #4119)",
  ignore,
  fn: async () => {
    const notice = releaseNoticeLine("1.0.4", "1.0.5");
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "0",
      STUB_RELEASE_NOTICE_STDOUT: notice,
    });
    try {
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 0, outcome.stderr);

      // The check is asked about this checkout, after the checkout update and
      // before the launch plan, as in run.sh.
      const args = await vibecoderArgs(harness, "release-notice");
      assert(args, `the release check never ran: ${outcome.stderr}`);
      assertEquals(args[args.indexOf("--base-dir") + 1], REPO_ROOT);
      const order = await denoInvocationOrder(harness);
      assert(
        order.indexOf("worker-checkout-update") <
            order.indexOf("release-notice") &&
          order.indexOf("release-notice") <
            order.indexOf("container-launch-plan"),
        `deno order: ${order.join(", ")}`,
      );

      // A frozen host behind the newest release is degraded but continuing:
      // one WARNING line on stderr...
      const stderrLines = outcome.stderr.split("\n").filter((line) =>
        line.includes(notice)
      );
      assertEquals(
        stderrLines,
        [`[run.ps1] WARNING: ${notice}`],
        `stderr must hold exactly one WARNING notice line: ${outcome.stderr}`,
      );
      // ...and one in the run-core log, once per launch.
      const logLines = (await runCoreLog(harness)).split("\n").filter((
        line,
      ) => line.includes(notice));
      assertEquals(logLines.length, 1, `run_core.log: ${logLines}`);
      assertStringIncludes(logLines[0] ?? "", `WARNING: ${notice}`);
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - says nothing when the release check has nothing to say (Issue #4119)",
  ignore,
  fn: async () => {
    const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "0" });
    try {
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 0, outcome.stderr);

      assert(
        await vibecoderArgs(harness, "release-notice"),
        "the release check must still run",
      );
      assertEquals(outcome.stderr.includes("WARNING:"), false);
      assertEquals((await runCoreLog(harness)).includes("WARNING:"), false);
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test({
  name:
    "run.ps1 - a failed release check warns with its reason and the launch proceeds (Issue #4119)",
  ignore,
  fn: async () => {
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "0",
      STUB_RELEASE_NOTICE_EXIT: "1",
      STUB_RELEASE_NOTICE_STDERR: "gh: could not resolve api.github.com",
    });
    try {
      const outcome = await runLauncher(harness);
      // Never blocks the launch: the container still runs.
      assertEquals(outcome.code, 0, outcome.stderr);
      assert(await recorded(harness, "run"), outcome.stderr);

      assertStringIncludes(
        outcome.stderr,
        "[run.ps1] warning: could not check for a newer release (status 1) - gh: could not resolve api.github.com",
      );
      assertStringIncludes(
        await runCoreLog(harness),
        "release-notice: failed (status 1) - gh: could not resolve api.github.com",
      );
    } finally {
      await harness.cleanup();
    }
  },
});

async function tinyEgressBundle(): Promise<string> {
  const bundle = await Deno.makeTempDir({ prefix: "vibe_egress_bundle_" });
  await Deno.mkdir(`${bundle}/worker/deno`, { recursive: true });
  await Deno.writeTextFile(
    `${bundle}/worker/deno/egress_proxy_main.ts`,
    "export {};\n",
  );
  return bundle;
}

Deno.test({
  name:
    "run.ps1 - creates the egress network before the proxy and the proxy before the worker (Issue #4047)",
  ignore,
  async fn() {
    const bundle = await tinyEgressBundle();
    const harness = await setupHarness({
      STUB_INJECT_EGRESS_PLAN: "1",
      STUB_EGRESS_BUNDLE: bundle,
    }, { denoStub: true });
    try {
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 0, outcome.stderr);
      const order = await invocationOrder(harness);
      const removed = order.indexOf("network-rm");
      const created = order.indexOf("network-create");
      const proxy = order.indexOf("run-proxy");
      const connect = order.indexOf("network-connect");
      const worker = order.lastIndexOf("run");
      assert(removed >= 0 && removed < created, order.join(","));
      assert(
        created < proxy && proxy < connect && connect < worker,
        order.join(","),
      );
      assert(order.lastIndexOf("network-rm") > worker, order.join(","));
      assert(order.lastIndexOf("rm") > worker, order.join(","));
      const log = await Deno.readTextFile(`${harness.logDir}/egress-proxy.log`);
      assertStringIncludes(log, "[EGRESS_PROXY] listening");
    } finally {
      await harness.cleanup();
      await Deno.remove(bundle, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "run.ps1 - refuses an enforcing plan missing a network or proxy key (Issue #4047)",
  ignore,
  async fn() {
    for (const key of ["network-create", "proxy-run"]) {
      const harness = await setupHarness({
        STUB_FORCE_EGRESS_ENFORCED: "1",
        STUB_OMIT_PLAN_KEYS: key,
      }, { denoStub: true });
      try {
        const outcome = await runLauncher(harness);
        assert(outcome.code !== 0, `a plan missing ${key} must be refused`);
        assertStringIncludes(outcome.stderr, "missing a network or proxy key");
        assertEquals(await recorded(harness, "run"), null);
      } finally {
        await harness.cleanup();
      }
    }
  },
});

Deno.test({
  name:
    "run.ps1 - a failed egress network create does not start the worker (Issue #4047)",
  ignore,
  async fn() {
    const bundle = await tinyEgressBundle();
    const harness = await setupHarness({
      STUB_INJECT_EGRESS_PLAN: "1",
      STUB_EGRESS_BUNDLE: bundle,
      STUB_NETWORK_CREATE_EXIT: "1",
    }, { denoStub: true });
    try {
      const outcome = await runLauncher(harness);
      assert(outcome.code !== 0, outcome.stderr);
      assertStringIncludes(
        outcome.stderr,
        "could not create the egress network",
      );
      assertEquals(await recorded(harness, "run"), null);
      assertEquals(await recorded(harness, "run-proxy"), null);
    } finally {
      await harness.cleanup();
      await Deno.remove(bundle, { recursive: true });
    }
  },
});

Deno.test("run.ps1 - holds ES_SYSTEM_REQUIRED on Windows for its lifetime (Issue #5738)", async () => {
  // The Windows twin of run.sh's caffeinate: SetThreadExecutionState with
  // ES_CONTINUOUS | ES_SYSTEM_REQUIRED keeps idle sleep away until the
  // launcher's process exits. Windows only, and best-effort. Runs everywhere,
  // PowerShell or not: it is the contract that is asserted.
  const source = executableLines(
    await Deno.readTextFile(`${REPO_ROOT}/run.ps1`),
    "powershell",
  ).join("\n");
  const call = source.indexOf("SetThreadExecutionState(");
  assert(call !== -1, "run.ps1 must call SetThreadExecutionState");
  const guard = source.lastIndexOf("if ($script:VibeIsWindows)", call);
  assert(guard !== -1, "the call must be guarded by $script:VibeIsWindows");
  assertStringIncludes(source, "2147483648"); // ES_CONTINUOUS, 0x80000000
  assertStringIncludes(source, "Add-Type");
});

Deno.test({
  name: "run.ps1 - takes no sleep assertion off Windows (Issue #5738)",
  ignore: ignore || Deno.build.os === "windows",
  fn: async () => {
    const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "0" });
    try {
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 0, outcome.stderr);
      assertEquals(
        (outcome.stdout + outcome.stderr).includes("idle-sleep"),
        false,
        "a non-Windows run.ps1 must leave sleep alone",
      );
    } finally {
      await harness.cleanup();
    }
  },
});
