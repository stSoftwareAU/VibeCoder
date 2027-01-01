/**
 * Tests for run.sh as a launcher (Issues #4065, #4148).
 *
 * `run.sh` is the trusted containment boundary: whatever it hands the
 * container runtime is exactly what the worker can reach. These tests replace
 * the runtime executable with a recording stub on PATH and run the real
 * `run.sh`, then assert on the invocation it actually constructed - the
 * mounts, the absence of a runtime socket, of `--privileged`, of host
 * networking and of published ports - so a future edit that broadens the
 * container's privileges fails here in the `Validate Scripts` workflow.
 *
 * Containment is mandatory (Issue #4): the host-native run mode (#4148) and
 * the macOS seatbelt mode (#4300) are gone. The run-mode cases in
 * `run_sh_launcher_recovery_test.ts` hold the line that matters: container is what runs, a configuration
 * naming a removed mode fails loud and launches nothing, and a missing
 * container runtime never quietly becomes a host run.
 *
 * The end-to-end containment behaviour (a container genuinely cannot read
 * prohibited host paths) is verified separately by the containment
 * integration tests.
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
  WORK_VOLUME_NAME,
} from "../lib/container_launch.ts";
import { parseKeepReferences } from "../lib/container_image_prune.ts";
import { consumeLaunchTerminationMarker } from "../lib/launcher_termination.ts";
import { CONTAINER_WEDGED_EXIT_STATUS } from "../lib/container_watchdog.ts";
import { stripContainerfile } from "../lib/containerfile_strip.ts";
import { parseHardKillEvidence } from "../lib/hard_kill_report.ts";
import { ANOTHER_WORKER_RUNNING_EXIT } from "../commands/container_reap.ts";
import {
  HOST_DISK_REFRESH_FILE,
  HOST_DISK_REFRESH_INTERVAL_ENV,
  parseHostDiskRefresh,
} from "../lib/host_disk.ts";
import {
  type Harness,
  mountValues,
  recorded,
  removedImages,
  removedVolumes,
  REPO_ROOT,
  runCoreLog,
  setupHarness,
  waitForRecord,
} from "./fixtures/launcher_harness.ts";
import {
  exists,
  hasTimeoutCommand,
  IMAGE,
  PROVIDER_SUBDIR,
  runLauncher,
  spawnLauncher,
  stagedMounts,
  TARGETS,
} from "./fixtures/run_sh_launcher.ts";

Deno.test("run.sh - LOG_DIR does not move the writable host mount (Issue #1388)", async () => {
  // The log directory is the fleet's only writable host mount. On the host,
  // `.config.json` is the only configuration, so an exported LOG_DIR must
  // change neither the mount nor where run_core.log lands: both stay on the
  // resolved directory, and the launcher and the mount still agree.
  const stale = await Deno.makeTempDir({ prefix: "vibe_logdir_export_" });
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    LOG_DIR: stale,
  });
  try {
    assert(
      harness.logDir !== stale,
      "the harness resolves through the real resolveLogDir, which must ignore LOG_DIR",
    );
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    const args = await recorded(harness, "run");
    assert(args, `no container run was recorded: ${outcome.stderr}`);
    assert(
      mountValues(args).includes(`${harness.logDir}:${TARGETS.logs}`),
      `the resolved log directory is not the mount source: ${
        mountValues(args).join(", ")
      }`,
    );
    assert(
      !mountValues(args).includes(`${stale}:${TARGETS.logs}`),
      "an exported LOG_DIR became the mount source",
    );
    // The launcher's own run-core log lands in the resolved directory too.
    // (The line naming the ignored export comes from the real `log-dir`
    // program, covered by container/vibecoder/src/log_dir.rs; the harness
    // stubs it.)
    assert(
      (await runCoreLog(harness)).trim().length > 0,
      "run.sh wrote no run_core.log in the resolved directory",
    );
  } finally {
    await harness.cleanup();
    await Deno.remove(stale, { recursive: true }).catch(() => {});
  }
});

Deno.test("run.sh - launches the container with exactly the permitted mounts", async () => {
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

    // The read/write host mounts are created by the launcher, so the runtime
    // never invents a root-owned empty directory for them.
    assertEquals(
      (await Deno.stat(harness.logDir)).isDirectory,
      true,
    );

    // The image is present, so nothing was built.
    assertEquals(await recorded(harness, "build"), null);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - ensures the named volumes and runs the ownership init (Issue #4186)", async () => {
  const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "0" });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    // The stub reports every volume absent, so both are created.
    const inspect = await recorded(harness, "volume-inspect");
    assert(inspect, `no volume presence check was made: ${outcome.stderr}`);
    const create = await recorded(harness, "volume-create");
    assert(create, "an absent volume must be created");
    assertEquals(create[0], "volume");
    assertEquals(create[1], "create");
    // The recorder keeps the last invocation, which is now the agent-state
    // volume (Issue #1407) — the third and last created.
    assertEquals(create[2], AGENT_STATE_VOLUME_NAME);

    // The ownership init: root chowns the volume mount roots to the image's
    // worker account before the worker starts, and nothing else — no host
    // mount, no credentials, no config.
    const init = await recorded(harness, "run-init");
    assert(init, "the volume-ownership init must run before the worker");
    assertEquals(init.includes("--user"), true);
    assertEquals(init[init.indexOf("--user") + 1], "0:0");
    assertEquals(
      init[init.indexOf("--entrypoint") + 1],
      "/usr/local/bin/vibe-volume-init",
    );
    // Issue #1407: the agent-state volume is chowned by the same init, so
    // the agent can write its sessions from the first launch. Asserted here
    // rather than assumed from the plan's initArgs.
    assertEquals(mountValues(init), [
      `${WORK_VOLUME_NAME}:${TARGETS.work}`,
      `${APPROVAL_STATE_VOLUME_NAME}:${TARGETS.approvalState}`,
      `${AGENT_STATE_VOLUME_NAME}:${TARGETS.agentState}`,
    ]);

    // The worker itself still ran.
    assert(await recorded(harness, "run"));
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a volume that already exists is not recreated, but is still re-owned", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_VOLUME_INSPECT_EXIT: "0",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    assert(await recorded(harness, "volume-inspect"));
    assertEquals(
      await recorded(harness, "volume-create"),
      null,
      "an existing volume must not be recreated",
    );
    // The init is idempotent and runs every launch, so a first launch that
    // died between create and chown heals here instead of wedging forever.
    assert(await recorded(harness, "run-init"));
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - passes the real host identity into the container (VIBE_HOST_ID)", async () => {
  // End-to-end through the REAL plan command under run.sh's restricted Deno
  // sandbox. Regression: the plan invocation lacked --allow-sys=hostname, so
  // Deno.hostname() threw, the silent catch dropped the host id, and fleet
  // heartbeats reported the ephemeral container name (observed live:
  // "Reporting health as Vibe Coder:vibe-coder-98446" while the FLEET-health
  // board showed host-23 dead all day).
  const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "0" });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    const args = await recorded(harness, "run");
    assert(args, `no container run was recorded: ${outcome.stderr}`);
    const expected = `VIBE_HOST_ID=${Deno.hostname().split(".")[0]}`;
    assert(
      args.includes(expected),
      `container run must carry ${expected}; env args were: ${
        args.filter((a, i) => a === "--env" || args[i - 1] === "--env").join(
          " ",
        )
      }`,
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - passes the supervisor run cap into the container (Issue #421)", async () => {
  // The bound the worker's progress-extension policy applies. If a launcher
  // refactor drops this passthrough the worker silently applies no ceiling
  // and a progressing run walks into loop.sh's `timeout` SIGTERM — no
  // orderly WIP commit window, and a launcher failure against the host.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    VIBE_RUN_MAX_SECONDS: "10800",
    VIBE_RUN_STARTED_EPOCH: "1700000000",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    const args = await recorded(harness, "run");
    assert(args, `no container run was recorded: ${outcome.stderr}`);
    for (
      const expected of [
        "VIBE_RUN_MAX_SECONDS=10800",
        "VIBE_RUN_STARTED_EPOCH=1700000000",
      ]
    ) {
      assert(
        args.includes(expected),
        `container run must carry ${expected}; got: ${args.join(" ")}`,
      );
    }
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - no supervisor cap in the environment leaves the worker uncapped (Issue #421)", async () => {
  // A launcher invoked outside loop.sh publishes nothing, and the worker
  // extends exactly as it did before the cap existed.
  const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "0" });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);
    const args = await recorded(harness, "run");
    assert(args, `no container run was recorded: ${outcome.stderr}`);
    assert(
      !args.some((arg) => arg.startsWith("VIBE_RUN_")),
      `no run-cap env should be passed; got: ${args.join(" ")}`,
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - never mounts the host home, a runtime socket, or opens the container up", async () => {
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
});

Deno.test("run.sh - builds the image when the content-derived reference is absent", async () => {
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
    // Issue #4393: the build reads a comment-stripped copy written beside
    // the plan file, never the committed Containerfile; the context is still
    // the container/ directory.
    const fileArg = build[build.indexOf("--file") + 1] ?? "";
    assert(
      /vibe-launch-plan\.[^/]+\.Containerfile$/.test(fileArg),
      `--file must name the stripped copy: ${fileArg}`,
    );
    assertEquals(build.at(-1), `${REPO_ROOT}/container`);
    const built = await Deno.readTextFile(
      `${harness.recordDir}/build.containerfile`,
    );
    const committed = await Deno.readTextFile(
      `${REPO_ROOT}/container/Containerfile`,
    );
    assertEquals(built, stripContainerfile(committed));
    assert(!built.includes("\n#"), "no comment lines survive the strip");
    // ...and the copy is gone once the launcher exits.
    assertEquals(await exists(fileArg), false);

    // The build is not the end of the launch - the worker still starts.
    assert(await recorded(harness, "run"));
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Pruning superseded image tags (Issue #4162)
// ---------------------------------------------------------------------------

/** A local image store holding the current reference and two superseded ones. */
const SUPERSEDED = ["vibe-coder:aaaaaaaaaaaa", "vibe-coder:bbbbbbbbbbbb"];
const IMAGE_STORE = [
  IMAGE,
  ...SUPERSEDED,
  // Not ours: neither may be touched.
  "node:22",
  "ghcr.io/other/vibe-coder:latest",
].join("\n");

Deno.test("run.sh - prunes every superseded vibe-coder tag (Issue #4162)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_IMAGE_LIST: IMAGE_STORE,
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    // Exactly the superseded tags of our own image - the current reference and
    // every foreign image are left alone.
    assertEquals(await removedImages(harness), SUPERSEDED);

    // Loud by design: each removed tag is named on the host log.
    for (const reference of SUPERSEDED) {
      assertStringIncludes(outcome.stderr, reference);
    }

    // Reclaiming disk is not the end of the launch - the worker still starts.
    assert(await recorded(harness, "run"));
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - prunes after a build, keeping the reference it just built", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_IMAGE_LIST: IMAGE_STORE,
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    assert(await recorded(harness, "build"), "the absent image was rebuilt");
    const removed = await removedImages(harness);
    assertEquals(removed, SUPERSEDED);
    assertEquals(
      removed.includes(IMAGE),
      false,
      "the reference this checkout resolves to must never be pruned",
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - the prune is told the launch's whole image dependency chain (Issue #1059)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_IMAGE_LIST: IMAGE_STORE,
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    // The launcher passes the plan's `keep` token through verbatim rather than
    // the single reference it runs, so a deployment whose extension layer is
    // built FROM the standard image keeps that base too.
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
});

Deno.test("run.sh - a superseded tag the runtime refuses to remove is a warning, not a failed launch", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_IMAGE_LIST: IMAGE_STORE,
    STUB_IMAGE_REMOVE_EXIT: "1",
  });
  try {
    const outcome = await runLauncher(harness);
    // Reclaiming disk must never block a launch, but it must be said out loud.
    assertEquals(outcome.code, 0, outcome.stderr);
    assertStringIncludes(outcome.stderr, "prune");
    assert(await recorded(harness, "run"), "the worker still launched");
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a store holding only the current reference prunes nothing", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_IMAGE_LIST: IMAGE,
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);
    assertEquals(await removedImages(harness), []);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - exits with the container's exit status", async () => {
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
});

Deno.test("run.sh - removes its own staged provider credential after a failed run and leaves a concurrent launch's copy (Issue #5973)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RUN_EXIT: "17",
  });
  try {
    // A concurrent launch's staged copy, which this launch must never touch.
    const concurrentDir =
      `${harness.tmpDir}/home/.vibe-coder/run-credentials/vibe-coder-concurrent`;
    const concurrentFile = `${concurrentDir}/${PROVIDER_SUBDIR}/provider.env`;
    const concurrentContent = "CLAUDE_CODE_OAUTH_TOKEN=synthetic-concurrent\n";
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
    assert(!source.startsWith(`${concurrentDir}/`), "used the concurrent copy");

    // Its own staged container directory is gone after the failed run.
    const ownDir = source.slice(0, source.lastIndexOf("/"));
    await assertRejects(() => Deno.stat(ownDir), Deno.errors.NotFound);

    // The concurrent launch's copy is untouched.
    assertEquals(await Deno.readTextFile(concurrentFile), concurrentContent);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - removes its own staged provider credential when the launch is cancelled with SIGTERM, and leaves a concurrent launch's copy (Issue #5973)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RUN_SLEEP: "60",
    STUB_RUN_SIGNAL_EXIT: "143",
  });
  try {
    // A concurrent launch's staged copy, which this launch must never touch.
    const concurrentDir =
      `${harness.tmpDir}/home/.vibe-coder/run-credentials/vibe-coder-concurrent`;
    const concurrentFile = `${concurrentDir}/${PROVIDER_SUBDIR}/provider.env`;
    const concurrentContent = "CLAUDE_CODE_OAUTH_TOKEN=synthetic-concurrent\n";
    await Deno.mkdir(`${concurrentDir}/${PROVIDER_SUBDIR}`, {
      recursive: true,
    });
    await Deno.writeTextFile(concurrentFile, concurrentContent);

    const child = spawnLauncher(harness);
    await waitForRecord(harness, "run");

    // Positive control: while running, the launch's own staged copy exists.
    const args = await recorded(harness, "run");
    assert(args, "no container run was recorded");
    const suffix = `:${TARGETS.credentials}/${PROVIDER_SUBDIR}:ro`;
    const mount = mountValues(args).find((m) => m.endsWith(suffix));
    assert(mount, "the provider credential mount was not recorded");
    const source = mount.slice(0, -suffix.length);
    const stagedRoot = `${harness.tmpDir}/home/.vibe-coder/run-credentials/`;
    assert(source.startsWith(stagedRoot), `unexpected source: ${source}`);
    assert(!source.startsWith(`${concurrentDir}/`), "used the concurrent copy");
    assert((await Deno.stat(source)).isDirectory, "staged copy is missing");
    assert(
      (await Deno.stat(`${source}/provider.env`)).isFile,
      "staged provider.env is missing",
    );

    child.kill("SIGTERM");
    const output = await child.output();
    assertEquals(
      output.code,
      143,
      new TextDecoder().decode(output.stderr),
    );

    // Its own staged container directory is gone after the cancelled run.
    const ownDir = source.slice(0, source.lastIndexOf("/"));
    await assertRejects(() => Deno.stat(ownDir), Deno.errors.NotFound);

    // The concurrent launch's copy is untouched.
    assertEquals(await Deno.readTextFile(concurrentFile), concurrentContent);
  } finally {
    await harness.cleanup();
  }
});

Deno.test({
  name:
    "run.sh - refuses the launch with a redacted diagnostic when the host credential pool fails its check, starts no container and leaves no staged copy (Issue #5973)",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "0" });
    try {
      // An unselected pool file that is not owner-only: it would never reach
      // the container, yet the host must still refuse the launch.
      const secret = "synthetic-5973-unselected-value";
      const wideFile = `${harness.tmpDir}/credentials/claude/provider-2.env`;
      await Deno.writeTextFile(wideFile, `CLAUDE_CODE_OAUTH_TOKEN=${secret}\n`);
      await Deno.chmod(wideFile, 0o644);
      const stageRoot = `${harness.tmpDir}/home/.vibe-coder/run-credentials`;

      const outcome = await runLauncher(harness);
      const output = `${outcome.stdout}\n${outcome.stderr}`;
      assert(outcome.code !== 0, `the launch was not refused: ${output}`);
      assertStringIncludes(output, "credential-permissions-too-open");
      assert(!output.includes(secret), "the token value was not redacted");
      assertEquals(await recorded(harness, "run"), null);
      let staged: string[] = [];
      try {
        staged = await Array.fromAsync(Deno.readDir(stageRoot), (e) => e.name);
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      assertEquals(staged, [], "a staged credential copy was left behind");

      // Positive control: the same harness without the wide file launches.
      // A two-token pool would make the default selector probe the network
      // budget endpoint, so the control drops the second file instead.
      await Deno.remove(wideFile);
      const control = await runLauncher(harness);
      assertEquals(control.code, 0, control.stderr);
      assert(
        await recorded(harness, "run"),
        `no container run was recorded: ${control.stderr}`,
      );
    } finally {
      await harness.cleanup();
    }
  },
});

// Covers the "pause, retain work and retry safely" path of a refused launch.
Deno.test({
  name:
    "run.sh - a launch refused for a failing host credential pool records its failure for the self-heal backoff, keeps the work volumes, and the next launch retries once the pool passes (Issue #5973)",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const harness = await setupHarness(
      { STUB_IMAGE_INSPECT_EXIT: "0" },
      { denoStub: true },
    );
    try {
      const secret = "synthetic-5973-retry-value";
      const wideFile = `${harness.tmpDir}/credentials/claude/provider-2.env`;
      await Deno.writeTextFile(wideFile, `CLAUDE_CODE_OAUTH_TOKEN=${secret}\n`);
      await Deno.chmod(wideFile, 0o644);

      const refused = await runLauncher(harness);
      const output = `${refused.stdout}\n${refused.stderr}`;
      assert(refused.code !== 0, `the launch was not refused: ${output}`);
      assertStringIncludes(output, "credential-permissions-too-open");
      assert(!output.includes(secret), "the token value was not redacted");
      assertEquals(await recorded(harness, "run"), null);
      assertEquals(await removedVolumes(harness), []);
      const failed = await recorded(harness, "container-restart-backoff");
      assert(failed, "the refusal was not recorded for the self-heal backoff");
      assertEquals(
        failed[failed.indexOf("--exit-status") + 1],
        String(refused.code),
      );

      // Once the pool passes, the next launch retries and records success.
      await Deno.remove(wideFile);
      const retry = await runLauncher(harness);
      assertEquals(retry.code, 0, retry.stderr);
      assert(
        await recorded(harness, "run"),
        `no container run was recorded: ${retry.stderr}`,
      );
      const succeeded = await recorded(harness, "container-restart-backoff");
      assert(succeeded, "the retry did not record its outcome");
      assertEquals(succeeded[succeeded.indexOf("--exit-status") + 1], "0");
      assertEquals(await removedVolumes(harness), []);
    } finally {
      await harness.cleanup();
    }
  },
});

// ---------------------------------------------------------------------------
// The outer watchdog (Issue #4173)
// ---------------------------------------------------------------------------

/** The container listing a runtime was asked for, whichever it spells. */
function listing(harness: Harness): Promise<string[] | null> {
  return recorded(harness, "list").then((args) =>
    args ?? recorded(harness, "ps")
  );
}

/** A pid that is certainly not running, for the orphan-container cases. */
async function deadPid(): Promise<number> {
  const child = new Deno.Command("true", { stdout: "null", stderr: "null" })
    .spawn();
  const pid = child.pid;
  await child.status;
  return pid;
}

/** A token-shaped GitHub token, seeded into a worker log (Issue #4253). */
const WEDGE_LOG_TOKEN = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";

/**
 * The hard-kill records the reaper wrote into a directory (Issue #4253).
 *
 * @param dir - Directory to search
 * @param prefix - Leading part of the file name: `hard-kill-` for any record,
 *   `hard-kill-<container>-` for one container's
 * @returns Full paths of the matching `.json` records, sorted
 */
async function hardKillRecords(dir: string, prefix: string): Promise<string[]> {
  const found: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    if (
      entry.isFile && entry.name.startsWith(prefix) &&
      entry.name.endsWith(".json")
    ) {
      found.push(`${dir}/${entry.name}`);
    }
  }
  return found.sort();
}

/** True while the stub runtime still holds the container (Issue #5161). */
async function containerExists(
  harness: { recordDir: string },
  name: string,
): Promise<boolean> {
  try {
    await Deno.stat(`${harness.recordDir}/containers/${name}`);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

Deno.test("run.sh - reaps a container that outlives the watchdog deadline", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    // The wedge: the container never exits and the runtime's own kill cannot
    // reap it ("running and can not be deleted", as observed on host-23).
    STUB_RUN_SLEEP: "900",
    STUB_KILL_EXIT: "1",
    VIBE_CONTAINER_WATCHDOG_SECONDS: "2",
    // Keep the test fast: the reaper's own grace period before it escalates
    // to SIGKILL is 30s in production.
    VIBE_CONTAINER_REAP_GRACE_SECONDS: "2",
  });
  try {
    // The worker's own log, in the host-visible log directory the next
    // container mounts. The token in it must come out redacted from the
    // hard-kill record (Issue #4253).
    await Deno.mkdir(harness.logDir, { recursive: true });
    await Deno.writeTextFile(
      `${harness.logDir}/worker-1.log`,
      `cloning with ${WEDGE_LOG_TOKEN}\n`,
    );

    const outcome = await runLauncher(harness);

    // A named non-zero reason, so the supervisor proceeds to the next cycle
    // instead of waiting for ever.
    assertEquals(
      outcome.code,
      CONTAINER_WEDGED_EXIT_STATUS,
      outcome.stderr,
    );
    assertStringIncludes(outcome.stderr, "watchdog");

    const args = await recorded(harness, "run");
    assert(args, "the container never started");
    const name = args[args.indexOf("--name") + 1]!;

    const killed = await recorded(harness, "kill");
    assert(killed, `the wedged container was never killed: ${outcome.stderr}`);
    assertEquals(killed, ["kill", name]);

    // The forced reap is fleet telemetry, not just a host log line.
    const events = await Deno.readTextFile(
      `${harness.tmpDir}/work/logs/self-heal.jsonl`,
    );
    assertStringIncludes(events, "container_wedged");
    assertStringIncludes(events, name);

    // Hard-kill evidence (Issue #4253): exactly one record, written by the
    // reaper into the launcher's log directory (the `--evidence-dir` it was
    // handed), naming the wedged container and carrying each field an operator
    // reads it for.
    const records = await hardKillRecords(
      harness.logDir,
      `hard-kill-${name}-`,
    );
    assertEquals(
      records.length,
      1,
      `the reaper must write one hard-kill record into ${harness.logDir}: ${outcome.stderr}`,
    );
    const text = await Deno.readTextFile(records[0]!);
    const evidence: Record<string, unknown> = JSON.parse(text);
    assertEquals(evidence.container, name);
    // The host is named (Issue #4253). A host the reaper cannot read is
    // recorded as "unavailable: <cause>", so this goes red if run.sh drops
    // --allow-sys=hostname from the reap.
    assertEquals(typeof evidence.host, "string");
    const host = evidence.host as string;
    assert(host.length > 0, "the record must name the host");
    assert(
      !host.startsWith("unavailable:"),
      `the reaper could not read the host: ${host}`,
    );
    assert(host !== "unknown", "the record must not fall back to 'unknown'");
    assertHostStateRead(evidence);
    for (
      const field of [
        "host",
        "runId",
        "lastLogLine",
        "lastToolCall",
        "evidence",
      ]
    ) {
      assert(field in evidence, `the hard-kill record lacks "${field}"`);
    }

    // The worker log's secret is redacted, not copied verbatim.
    assertStringIncludes(text, "***REDACTED***");
    assertEquals(
      text.includes(WEDGE_LOG_TOKEN),
      false,
      "the hard-kill record must not carry the worker's token",
    );
  } finally {
    await harness.cleanup();
  }
});

/**
 * Assert that a hard-kill record carries host disk and memory facts that the
 * reaper actually read (Issue #5250). They come from the production `df` and
 * memory seams; a narrowed permission or a wrong path records "unavailable:".
 * "level=unknown" is what a refused or failed memory read records and the
 * issue renders as "not available", so only "ok" and "high" count as read.
 * Each `container-reap` invocation in run.sh that writes evidence needs its
 * own test calling this, so dropping systemMemoryInfo from that invocation's
 * --allow-sys goes red.
 */
function assertHostStateRead(evidence: Record<string, unknown>): void {
  const hostState = (evidence.evidence as Record<string, unknown>)
    ?.hostState as
      | { disk: string; memory: string }
      | undefined;
  assert(hostState, "the hard-kill record lacks hostState");
  assert(
    /^available=\d+ total=\d+$/.test(hostState.disk),
    `the reaper could not read the host disk: ${hostState.disk}`,
  );
  assert(
    /^level=(?:ok|high)(?: available=\d+ total=\d+)?$/.test(
      hostState.memory,
    ),
    `the reaper could not read the host memory: ${hostState.memory}`,
  );
}

Deno.test("run.sh - reaps a silent guest that stops answering before the watchdog deadline (Issue #5161)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RUN_SLEEP: "900",
    STUB_EXEC_EXIT: "1",
    VIBE_CONTAINER_WATCHDOG_SECONDS: "120",
    VIBE_CONTAINER_REAP_GRACE_SECONDS: "2",
    VIBE_HOST_DISK_HARD_FLOOR_GB: "0",
    VIBE_GUEST_SILENCE_CHECK_SECONDS: "1",
    VIBE_GUEST_SILENCE_SECONDS: "1",
  });
  try {
    await Deno.mkdir(harness.logDir, { recursive: true });
    const log = `${harness.logDir}/worker-1.log`;
    await Deno.writeTextFile(log, "last line before the guest wedged\n");
    const past = new Date(Date.now() - 10 * 60 * 1000);
    await Deno.utime(log, past, past);

    const outcome = await runLauncher(harness);
    assertEquals(
      outcome.code,
      CONTAINER_WEDGED_EXIT_STATUS,
      outcome.stderr,
    );
    assertStringIncludes(outcome.stderr, "stopped answering");

    const args = await recorded(harness, "run");
    assert(args, "the container never started");
    const name = args[args.indexOf("--name") + 1]!;
    assertEquals(
      await containerExists(harness, name),
      false,
      `the silent guest is still in the runtime's table: ${outcome.stderr}`,
    );

    // The deadline path writes a different reason, so this proves the early
    // path did the reaping.
    const records = await hardKillRecords(
      harness.logDir,
      `hard-kill-${name}-`,
    );
    assertEquals(records.length, 1, outcome.stderr);
    const evidence: Record<string, unknown> = JSON.parse(
      await Deno.readTextFile(records[0]!),
    );
    assert(
      /^the launcher's watchdog found the guest silent for \d+s and not answering$/
        .test(String(evidence.reason)),
      `unexpected reason: ${String(evidence.reason)}`,
    );
    assertEquals(evidence.trigger, "watchdog");
    // The early `--if-silent` reap is a separate container-reap invocation
    // with its own --allow-sys grant, so its record is checked on its own.
    assertHostStateRead(evidence);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - an early reap cut short by the deadline is finished, not trusted (Issue #5161)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RUN_SLEEP: "900",
    STUB_EXEC_EXIT: "1",
    // The first evidence read stalls past the early command's remaining-deadline
    // bound; the probes fail at once, so the reap is already authorised.
    STUB_LOGS_FIRST_SLEEP: "30",
    VIBE_CONTAINER_WATCHDOG_SECONDS: "8",
    VIBE_CONTAINER_REAP_GRACE_SECONDS: "2",
    VIBE_HOST_DISK_HARD_FLOOR_GB: "0",
    VIBE_GUEST_SILENCE_CHECK_SECONDS: "1",
    VIBE_GUEST_SILENCE_SECONDS: "1",
  });
  try {
    await Deno.mkdir(harness.logDir, { recursive: true });
    const log = `${harness.logDir}/worker-1.log`;
    await Deno.writeTextFile(log, "last line before the guest wedged\n");
    const past = new Date(Date.now() - 10 * 60 * 1000);
    await Deno.utime(log, past, past);

    const outcome = await runLauncher(harness);
    assertEquals(
      outcome.code,
      CONTAINER_WEDGED_EXIT_STATUS,
      outcome.stderr,
    );
    assertStringIncludes(outcome.stderr, "before it finished");

    const args = await recorded(harness, "run");
    assert(args, "the container never started");
    const name = args[args.indexOf("--name") + 1]!;
    assertEquals(
      await containerExists(harness, name),
      false,
      `the interrupted early reap left the container standing: ${outcome.stderr}`,
    );

    // The reap that finished the job wrote the only evidence record: the
    // interrupted early command died inside its capture, before writing one.
    const records = await hardKillRecords(
      harness.logDir,
      `hard-kill-${name}-`,
    );
    assertEquals(records.length, 1, outcome.stderr);
    const evidence: Record<string, unknown> = JSON.parse(
      await Deno.readTextFile(records[0]!),
    );
    assert(
      /^the launcher's early silent-guest reap exited \d+ before it finished$/
        .test(String(evidence.reason)),
      `unexpected reason: ${String(evidence.reason)}`,
    );
    // The hard-kill report must be able to read the record, or it is kept
    // for ever and never filed (PR #5266 review).
    const parsed = parseHardKillEvidence(await Deno.readTextFile(records[0]!));
    assertEquals(parsed.trigger, "watchdog");
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - interrupted reap finishes helper cleanup after client death (Issue #5161)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RUN_SLEEP: "900",
    STUB_EXEC_EXIT: "1",
    STUB_KILL_FIRST_EXIT: "1",
    VIBE_CONTAINER_WATCHDOG_SECONDS: "8",
    VIBE_CONTAINER_REAP_GRACE_SECONDS: "1",
    VIBE_HOST_DISK_HARD_FLOOR_GB: "0",
    VIBE_GUEST_SILENCE_CHECK_SECONDS: "1",
    VIBE_GUEST_SILENCE_SECONDS: "1",
  });
  const helper = new Deno.Command("sleep", {
    args: ["900"],
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).spawn();
  const helperStatus = helper.status;
  try {
    // Only the process-table boundary is simulated. The real reaper kills the
    // attached client, stalls while discovering the helper, then must resume
    // cleanup in the launcher's completing reap. Never expose real host PIDs.
    await Deno.writeTextFile(
      `${harness.tmpDir}/bin/ps`,
      `#!/bin/bash
set -eu
r="$VIBE_STUB_RECORD"
[[ -f "$r/run.pid" ]] || exit 0
runtime=$(cat "$r/runtime.path")
if [[ ! -f "$r/helper-name" ]]; then
  for state in "$r"/containers/*; do
    [[ -f "$state" ]] || continue
    basename "$state" > "$r/helper-name"
  done
fi
client=$(cat "$r/run.pid")
if ! kill -0 "$client" 2>/dev/null && [[ ! -e "$r/scan-interrupted" ]]; then
  : > "$r/scan-interrupted"
  sleep 30 >/dev/null 2>&1
fi
[[ -f "$r/helper-name" ]] || exit 0
printf '%s %s-helper --name %s\n' '${helper.pid}' "$runtime" "$(cat "$r/helper-name")"
`,
    );
    await Deno.chmod(`${harness.tmpDir}/bin/ps`, 0o755);
    await Deno.mkdir(harness.logDir, { recursive: true });
    const log = `${harness.logDir}/worker-1.log`;
    await Deno.writeTextFile(log, "last line before the guest wedged\n");
    const past = new Date(Date.now() - 10 * 60 * 1000);
    await Deno.utime(log, past, past);
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, CONTAINER_WEDGED_EXIT_STATUS, outcome.stderr);
    await Deno.stat(`${harness.recordDir}/scan-interrupted`);
    const args = await recorded(harness, "run");
    assert(args);
    const name = args[args.indexOf("--name") + 1]!;
    assertEquals(await containerExists(harness, name), false, outcome.stderr);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const status = await Promise.race([
        helperStatus,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("helper survived cleanup")),
            1000,
          );
        }),
      ]);
      assertEquals(status.signal, "SIGKILL", outcome.stderr);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    try {
      helper.kill("SIGKILL");
    } catch { /* already reaped */ }
    await helperStatus;
    await harness.cleanup();
  }
});

/**
 * Give the launcher's watchdog a clock the test moves (Issue #5748).
 *
 * bash sources `BASH_ENV` before it runs run.sh. Unsetting `SECONDS` there drops
 * its special meaning, so the watchdog's elapsed time is a plain variable that
 * changes only when a `sleep` returns, to whatever the test last set. How slowly
 * the host runs the launcher or the reaper then cannot move the deadline.
 * `BASH_ENV` is unset as well, so the stubs keep the real clock. Leave the clock
 * at 0 until the container's `run` is recorded: the watchdog takes its start time
 * from it just after that.
 *
 * @param harness - The harness the launcher will run under
 * @returns Sets the clock, in seconds since the launcher started
 */
async function installWatchdogClock(
  harness: Harness,
): Promise<(seconds: number) => Promise<void>> {
  const clock = `${harness.tmpDir}/watchdog.clock`;
  const hook = `${harness.tmpDir}/watchdog-clock.sh`;
  // Renamed into place, so the launcher never reads a half-written clock.
  const setClock = async (seconds: number): Promise<void> => {
    await Deno.writeTextFile(`${clock}.next`, `${seconds}\n`);
    await Deno.rename(`${clock}.next`, clock);
  };
  await setClock(0);
  await Deno.writeTextFile(
    hook,
    `unset BASH_ENV SECONDS
SECONDS=0
sleep() {
  command sleep "$@" || return $?
  SECONDS=$(cat '${clock}')
}
`,
  );
  harness.env.BASH_ENV = hook;
  return setClock;
}

/** Collect a running launcher's stderr, so a test can wait for what it says (Issue #5748). */
function followStderr(child: Deno.ChildProcess): {
  text: () => string;
  waitFor: (needle: string) => Promise<void>;
  drained: Promise<void>;
} {
  let collected = "";
  let ended = false;
  const drained = (async () => {
    try {
      for await (
        const chunk of child.stderr.pipeThrough(new TextDecoderStream())
      ) {
        collected += chunk;
      }
    } finally {
      ended = true;
    }
  })();
  const waitFor = async (needle: string): Promise<void> => {
    // A bound against a hang, not an expectation of speed.
    const giveUpAt = Date.now() + 120_000;
    while (!collected.includes(needle)) {
      if (ended || Date.now() > giveUpAt) {
        throw new Error(
          `the launcher never said "${needle}"; its stderr was:\n${collected}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  return { text: () => collected, waitFor, drained };
}

Deno.test("run.sh - a silent guest that still answers is left to the deadline (Issue #5161)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RUN_SLEEP: "900",
    STUB_KILL_EXIT: "1",
    STUB_EXEC_EXIT: "0",
    VIBE_CONTAINER_WATCHDOG_SECONDS: "600",
    VIBE_CONTAINER_REAP_GRACE_SECONDS: "2",
    VIBE_HOST_DISK_HARD_FLOOR_GB: "0",
    VIBE_GUEST_SILENCE_CHECK_SECONDS: "1",
    VIBE_GUEST_SILENCE_SECONDS: "1",
    // The suspension credit has its own tests (Issue #5544).
    VIBE_WATCHDOG_SUSPEND_MIN_SECONDS: "0",
  });
  try {
    await Deno.mkdir(harness.logDir, { recursive: true });
    const log = `${harness.logDir}/worker-1.log`;
    await Deno.writeTextFile(log, "last line before the silence\n");
    const past = new Date(Date.now() - 10 * 60 * 1000);
    await Deno.utime(log, past, past);

    const setClock = await installWatchdogClock(harness);
    const child = spawnLauncher(harness);
    const stderr = followStderr(child);
    // Drained so the launcher never blocks on it.
    const stdout = new Response(child.stdout).text();
    try {
      // The clock may move only once the container runs: an egress readiness
      // poll sleeps before that, and would hand the watchdog a late start.
      await waitForRecord(harness, "run", () => stderr.text());

      // First check: 599 seconds of deadline remain, and the guest answers.
      await setClock(1);
      await stderr.waitFor("the guest answered");

      // Second check: the probe stalls with five seconds of the deadline left,
      // so the check must be cut short there and not run on until the probe
      // fails.
      await Deno.writeTextFile(`${harness.recordDir}/exec.stall`, "");
      await setClock(595);
      await stderr.waitFor("without reaping");
      assertEquals(
        await hardKillRecords(harness.logDir, "hard-kill-"),
        [],
        "the guest was reaped before the deadline",
      );

      // The deadline itself: the guest answers again, so the evidence capture
      // is quick.
      await Deno.remove(`${harness.recordDir}/exec.stall`);
      await setClock(600);
      const status = await child.status;
      await stderr.drained;

      assertEquals(status.code, CONTAINER_WEDGED_EXIT_STATUS, stderr.text());
      assertEquals(
        stderr.text().includes("stopped answering"),
        false,
        "an answering guest must not be reaped early",
      );

      const args = await recorded(harness, "run");
      assert(args, "the container never started");
      const name = args[args.indexOf("--name") + 1]!;
      const records = await hardKillRecords(
        harness.logDir,
        `hard-kill-${name}-`,
      );
      assertEquals(records.length, 1, stderr.text());
      const evidence: Record<string, unknown> = JSON.parse(
        await Deno.readTextFile(records[0]!),
      );
      assertEquals(
        evidence.reason,
        "the launcher's 600s watchdog deadline expired",
      );
    } finally {
      try {
        child.kill("SIGTERM");
      } catch { /* already exited */ }
      await child.status;
      await stderr.drained;
      await stdout;
    }
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a guest the host suspended gets its lost time back before the deadline (Issue #5544)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    // Longer than the six-second deadline but shorter than the extended one,
    // so the container exits on its own once the lost time is given back.
    STUB_RUN_SLEEP: "10",
    STUB_KILL_EXIT: "1",
    VIBE_CONTAINER_WATCHDOG_SECONDS: "6",
    VIBE_CONTAINER_REAP_GRACE_SECONDS: "2",
    VIBE_HOST_DISK_HARD_FLOOR_GB: "0",
    VIBE_GUEST_SILENCE_CHECK_SECONDS: "0",
    VIBE_WATCHDOG_SUSPEND_MIN_SECONDS: "1",
    // An uptime of zero: the host held the VM suspended for the whole run, so
    // every elapsed second is lost time the guest never spent.
    STUB_GUEST_UPTIME: "0",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);
    assertStringIncludes(
      outcome.stderr,
      "was suspended for",
      "the watchdog must say it credited the lost time",
    );
    assertEquals(
      await recorded(harness, "kill"),
      null,
      "a guest that finished inside its extended deadline must not be killed",
    );
    assertEquals(
      await hardKillRecords(harness.logDir, "hard-kill-"),
      [],
      "a guest that finished must leave no hard-kill record",
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a guest whose uptime covers the elapsed time is reaped at the deadline (Issue #5544)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RUN_SLEEP: "900",
    STUB_KILL_EXIT: "1",
    VIBE_CONTAINER_WATCHDOG_SECONDS: "6",
    VIBE_CONTAINER_REAP_GRACE_SECONDS: "2",
    VIBE_HOST_DISK_HARD_FLOOR_GB: "0",
    VIBE_GUEST_SILENCE_CHECK_SECONDS: "0",
    VIBE_WATCHDOG_SUSPEND_MIN_SECONDS: "1",
    // The guest has been up for longer than the launcher has existed, so
    // nothing was suspended and nothing is credited.
    STUB_GUEST_UPTIME: "99999",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(
      outcome.code,
      CONTAINER_WEDGED_EXIT_STATUS,
      outcome.stderr,
    );
    assertEquals(
      outcome.stderr.includes("was suspended for"),
      false,
      "a guest that was not suspended must get no extension",
    );

    const args = await recorded(harness, "run");
    assert(args, "the container never started");
    const name = args[args.indexOf("--name") + 1]!;
    const records = await hardKillRecords(
      harness.logDir,
      `hard-kill-${name}-`,
    );
    assertEquals(records.length, 1, outcome.stderr);
    const evidence: Record<string, unknown> = JSON.parse(
      await Deno.readTextFile(records[0]!),
    );
    assertEquals(
      evidence.reason,
      "the launcher's 6s watchdog deadline expired",
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a guest suspended for ever is still reaped after one extra deadline (Issue #5544)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RUN_SLEEP: "900",
    STUB_KILL_EXIT: "1",
    VIBE_CONTAINER_WATCHDOG_SECONDS: "4",
    VIBE_CONTAINER_REAP_GRACE_SECONDS: "2",
    VIBE_HOST_DISK_HARD_FLOOR_GB: "0",
    VIBE_GUEST_SILENCE_CHECK_SECONDS: "0",
    VIBE_WATCHDOG_SUSPEND_MIN_SECONDS: "1",
    // Suspended for ever: the uptime never moves, so the first deadline's
    // worth of lost time is credited and the second deadline must still end
    // the wait.
    STUB_GUEST_UPTIME: "0",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(
      outcome.code,
      CONTAINER_WEDGED_EXIT_STATUS,
      outcome.stderr,
    );

    const args = await recorded(harness, "run");
    assert(args, "the container never started");
    const name = args[args.indexOf("--name") + 1]!;
    const records = await hardKillRecords(
      harness.logDir,
      `hard-kill-${name}-`,
    );
    assertEquals(records.length, 1, outcome.stderr);
    const evidence: Record<string, unknown> = JSON.parse(
      await Deno.readTextFile(records[0]!),
    );
    assertEquals(
      evidence.reason,
      "the launcher's 8s watchdog deadline expired, 4s of it credited for guest suspension",
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a deadline shorter than the suspension minimum reaps without probing the guest (Issue #5544)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RUN_SLEEP: "900",
    STUB_KILL_EXIT: "1",
    VIBE_CONTAINER_WATCHDOG_SECONDS: "6",
    VIBE_CONTAINER_REAP_GRACE_SECONDS: "2",
    VIBE_HOST_DISK_HARD_FLOOR_GB: "0",
    VIBE_GUEST_SILENCE_CHECK_SECONDS: "0",
    // No VIBE_WATCHDOG_SUSPEND_MIN_SECONDS: the default minimum (120s) is
    // longer than this six-second deadline, so no credit is ever considered.
    STUB_GUEST_UPTIME: "0",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(
      outcome.code,
      CONTAINER_WEDGED_EXIT_STATUS,
      outcome.stderr,
    );
    assertEquals(
      outcome.stderr.includes("was suspended for"),
      false,
      "a deadline shorter than the minimum must not be extended",
    );

    const args = await recorded(harness, "run");
    assert(args, "the container never started");
    const name = args[args.indexOf("--name") + 1]!;
    const records = await hardKillRecords(
      harness.logDir,
      `hard-kill-${name}-`,
    );
    assertEquals(records.length, 1, outcome.stderr);
    const evidence: Record<string, unknown> = JSON.parse(
      await Deno.readTextFile(records[0]!),
    );
    assertEquals(
      evidence.reason,
      "the launcher's 6s watchdog deadline expired",
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a TERM-resistant uptime probe cannot strand the watchdog (Issue #5544)", async () => {
  if (!await hasTimeoutCommand()) return;
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RUN_SLEEP: "900",
    STUB_KILL_EXIT: "1",
    STUB_UPTIME_IGNORE_TERM: "1",
    VIBE_CONTAINER_WATCHDOG_SECONDS: "4",
    VIBE_CONTAINER_REAP_GRACE_SECONDS: "2",
    VIBE_HOST_DISK_HARD_FLOOR_GB: "0",
    VIBE_GUEST_SILENCE_CHECK_SECONDS: "0",
    VIBE_WATCHDOG_SUSPEND_MIN_SECONDS: "1",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, CONTAINER_WEDGED_EXIT_STATUS, outcome.stderr);
    assert(
      await recorded(harness, "kill"),
      "the watchdog must reach the reaper",
    );
    assertEquals(
      outcome.stderr.includes("was suspended for"),
      false,
      "partial output from a timed-out probe must not earn credit",
    );
    const entries = [];
    for await (const entry of Deno.readDir(harness.recordDir)) {
      entries.push(entry.name);
    }
    assert(
      entries.includes("uptime-probe-started"),
      "the TERM-resistant probe must actually run",
    );
    assertEquals(
      entries.includes("uptime-probe-returned"),
      false,
      "the probe must be killed before its fallback return",
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a healthy run is never reaped", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    VIBE_CONTAINER_WATCHDOG_SECONDS: "600",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    // The pre-launch scan runs, finds nothing leaked, and kills nothing.
    assert(
      await listing(harness),
      `the pre-launch scan never listed the containers: ${outcome.stderr}`,
    );
    assertEquals(
      await recorded(harness, "kill"),
      null,
      "a container that exits on its own must never be killed",
    );

    // No evidence is captured for a container nobody reaped (Issue #4253).
    assertEquals(
      await hardKillRecords(harness.logDir, "hard-kill-"),
      [],
      "a healthy run must leave no hard-kill record",
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - refuses to launch when another worker is already running on this host (Issue #26)", async () => {
  // A worker container whose launcher is alive: this very test process.
  const live = `vibe-coder-${Deno.pid}`;
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_LIST_JSON: JSON.stringify([{ Names: live }]),
  });
  try {
    const outcome = await runLauncher(harness);

    // Loud, early, and plain: exit on the reaper's own status naming the
    // container and the launcher pid, before anything is built or launched -
    // never the runtime's storage-attachment error a second worker would die
    // on. The status is ANOTHER_WORKER_RUNNING_EXIT and not a bare 1
    // (Issue #1056): 1 is "the worker reported a failure itself", which is a
    // healthy host describing itself as a crashed one.
    assertEquals(
      outcome.code,
      ANOTHER_WORKER_RUNNING_EXIT,
      `a second worker must not launch, and must say why: ${outcome.stderr}`,
    );
    assertStringIncludes(outcome.stderr, "another worker is already running");
    assertStringIncludes(outcome.stderr, live);
    assertStringIncludes(outcome.stderr, `launcher pid ${Deno.pid}`);
    assertEquals(
      await recorded(harness, "kill"),
      null,
      "a live worker is never reaped",
    );
    assertEquals(await recorded(harness, "build"), null);

    // Issue #1550: the one thing this tick still does for the running worker
    // is hand it a fresh host-disk reading, in the log directory the
    // container mounts read-write. Shape as `parseHostDiskRefresh` expects.
    const reading = JSON.parse(
      await Deno.readTextFile(`${harness.logDir}/host-disk.json`),
    ) as Record<string, unknown>;
    assertEquals(typeof reading.availableBytes, "number");
    assertEquals(typeof reading.totalBytes, "number");
    assertEquals(typeof reading.measuredAt, "number");
    // Issue #2080: a launch whose init did not report a refused trim says so.
    assertEquals(reading.workVolumeTrimRefused, false);
    assert((reading.totalBytes as number) > 0, "a measured total");
    assert(
      Math.abs((reading.measuredAt as number) - Date.now() / 1000) < 300,
      "measured now, not copied from anywhere",
    );
    assertEquals(await recorded(harness, "run"), null);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - the attached launcher refreshes host-disk.json while the container runs (Issue #1691)", async () => {
  // Under launchd the launcher is one long-lived job attached to its
  // container, so the "another worker is already running" tick that #1550
  // relied on never fires: the reading stood at its launch value for a whole
  // run while the host freed 23 GB. The refresher runs inside this launcher
  // and rewrites the file every interval for as long as the client is alive.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RUN_SLEEP: "12",
    STUB_RUN_EXIT: "0",
    [HOST_DISK_REFRESH_INTERVAL_ENV]: "1",
  });
  const file = `${harness.logDir}/${HOST_DISK_REFRESH_FILE}`;
  try {
    const child = spawnLauncher(harness);
    await waitForRecord(harness, "run");
    // The launch itself wrote one reading. Remove it: only the refresher can
    // put it back while the client is still running.
    await Deno.remove(file).catch(() => undefined);

    const started = Date.now();
    let reading: Record<string, unknown> | null = null;
    while (Date.now() - started < 8_000) {
      try {
        reading = JSON.parse(await Deno.readTextFile(file));
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
    assert(reading !== null, "host-disk.json was not rewritten mid-run");
    assertEquals(typeof reading.availableBytes, "number");
    assertEquals(typeof reading.totalBytes, "number");
    assert(
      Math.abs((reading.measuredAt as number) - Date.now() / 1000) < 60,
      "the rewrite carries a fresh measurement",
    );

    const output = await child.output();
    assertEquals(output.code, 0, new TextDecoder().decode(output.stderr));
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a disk refusal records what the container store holds, and says unknown when it cannot (Issue #6114)", async () => {
  for (
    const [df, expected] of [
      [
        "Images\\t9GB\\nContainers\\t62GB\\nLocal Volumes\\t30GB\\n",
        "container-store at refusal: images=9000000000 containers=62000000000 volumes=30000000000 (bytes)",
      ],
      [
        "",
        "container-store at refusal: images=unknown containers=unknown volumes=unknown (bytes)",
      ],
    ] as const
  ) {
    const harness = await setupHarness({
      STUB_IMAGE_INSPECT_EXIT: "0",
      STUB_SYSTEM_DF: df,
      VIBE_HOST_DISK_HARD_FLOOR_GB: "999999",
    });
    try {
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 1, outcome.stderr);
      assertStringIncludes(outcome.stderr, "hard floor");
      assertStringIncludes(await runCoreLog(harness), expected);
    } finally {
      await harness.cleanup();
    }
  }
});

Deno.test("run.sh - below the claiming floor the attached launcher hands the worker the container store's sizes (Issue #6114)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RUN_SLEEP: "14",
    STUB_RUN_EXIT: "0",
    STUB_SYSTEM_DF: "Images\\t9GB\\nContainers\\t62GB\\n",
    // A floor no host can clear; the hard floor is far lower, so it launches.
    VIBE_HOST_DISK_LOW_FLOOR_GB: "999999",
    VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
    VIBE_HOST_DISK_HARD_FLOOR_GB: "0",
    [HOST_DISK_REFRESH_INTERVAL_ENV]: "1",
  });
  const file = `${harness.logDir}/${HOST_DISK_REFRESH_FILE}`;
  try {
    const child = spawnLauncher(harness);
    await waitForRecord(harness, "run");
    const started = Date.now();
    let store: Record<string, unknown> | undefined;
    while (store === undefined && Date.now() - started < 12_000) {
      try {
        store = parseHostDiskRefresh(await Deno.readTextFile(file))
          ?.containerStore as Record<string, unknown> | undefined;
      } catch {
        // Between the rename and the read there may be no file yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert(store, "the reading never carried the container store");
    assertEquals(store.images, 9e9);
    assertEquals(store.containers, 62e9);
    assertEquals("volumes" in store, false, "an unread kind is left out");

    const output = await child.output();
    assertEquals(output.code, 0, new TextDecoder().decode(output.stderr));
    const samples = (await runCoreLog(harness)).split("\n")
      .filter((l) => l.includes("container-store at low host disk"));
    assertEquals(samples.length, 1, "one sample, not one per refresh");
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - reaps a leaked worker container before launching (Issue #4173)", async () => {
  const orphan = `vibe-coder-${await deadPid()}`;
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    // A worker container left behind by a launcher that is no longer running —
    // including one that outlived a host reboot.
    STUB_LIST_JSON: JSON.stringify([{ Names: orphan }]),
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    const killed = await recorded(harness, "kill");
    assert(killed, `the leaked container was never killed: ${outcome.stderr}`);
    assertEquals(killed, ["kill", orphan]);

    // The launch itself still happens — reaping a previous cycle's leak must
    // not cost this cycle.
    assert(await recorded(harness, "run"), "the launch must still proceed");

    const events = await Deno.readTextFile(
      `${harness.tmpDir}/work/logs/self-heal.jsonl`,
    );
    assertStringIncludes(events, "container_wedged");
    assertStringIncludes(events, orphan);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - propagates SIGTERM to the container and reports its status", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RUN_SLEEP: "60",
    STUB_RUN_SIGNAL_EXIT: "143",
  });
  try {
    const child = spawnLauncher(harness);
    await waitForRecord(harness, "run");

    child.kill("SIGTERM");
    const output = await child.output();

    assertEquals(
      await Deno.readTextFile(`${harness.recordDir}/terminated`),
      "terminated",
      "the container must receive the termination signal",
    );
    assertEquals(
      output.code,
      143,
      new TextDecoder().decode(output.stderr),
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a signalled run declares the stop so it is not counted as a failure (Issue #1072)", async () => {
  // The launcher exits with the runtime client's own status — 255 on the
  // fleet's macOS hosts when the container is stopped under it — so the status
  // cannot say "somebody stopped this". The stub reproduces exactly that: it
  // exits 255 on the forwarded signal, the shape Issues #879 and #1072 both
  // reported as three consecutive `worker_run` failures.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RUN_SLEEP: "60",
    STUB_RUN_SIGNAL_EXIT: "255",
  });
  const markerPath =
    `${harness.tmpDir}/home/.vibe-coder/last-launch-termination`;
  const workDir = `${harness.tmpDir}/work`;
  try {
    // End to end through the real outcome recorder run.sh invokes on its way
    // out: the declaration is worth nothing if the recorder does not act on it.
    await Deno.mkdir(`${workDir}/logs`, { recursive: true });

    const child = spawnLauncher(harness);
    await waitForRecord(harness, "run");

    child.kill("SIGTERM");
    const output = await child.output();
    // Which status arrives is itself unreliable — the client's own 255 when
    // the wait reaped it, or 143 when the trap interrupted the wait first —
    // and that is exactly why the classification cannot rest on it.
    assert(
      [143, 255].includes(output.code),
      `expected the client's status, got ${output.code}: ` +
        new TextDecoder().decode(output.stderr),
    );

    const state = JSON.parse(
      await Deno.readTextFile(`${workDir}/.container_restart_state.json`),
    );
    assertEquals(
      state.consecutiveFailures,
      0,
      "a stopped run must not climb the failure ladder (Issue #1072)",
    );
    assertEquals(state.lastPhase, null);

    const events = await Deno.readTextFile(`${workDir}/logs/self-heal.jsonl`);
    assertStringIncludes(events, "terminated");
    assertStringIncludes(events, "SIGTERM");

    // Consumed by the outcome it explained, so the next run is judged on its
    // own evidence.
    assertEquals(await consumeLaunchTerminationMarker(markerPath), null);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a launch that ends on its own leaves no termination marker (Issue #1072)", async () => {
  // Belt and braces on the marker's own staleness: a clean launch clears any
  // leftover, so a stop can never be inherited by the run after it.
  const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "0" });
  const stateDir = `${harness.tmpDir}/home/.vibe-coder`;
  try {
    await Deno.mkdir(stateDir, { recursive: true });
    await Deno.writeTextFile(
      `${stateDir}/last-launch-termination`,
      JSON.stringify({ signal: "TERM", declaredAtMs: Date.now() }),
    );

    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);
    assertEquals(
      await consumeLaunchTerminationMarker(
        `${stateDir}/last-launch-termination`,
      ),
      null,
      "a launch that was never signalled must not leave a stop behind",
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - exits non-zero with an actionable message when no runtime is available", async () => {
  const harness = await setupHarness({ STUB_PROBE_EXIT: "1" }, {
    denoStub: true,
  });
  try {
    const outcome = await runLauncher(harness);
    assert(outcome.code !== 0, "an unavailable runtime must fail the launch");
    assertStringIncludes(outcome.stderr, "No supported container runtime");
    assertStringIncludes(outcome.stderr, "no host fallback");
    assertEquals(await recorded(harness, "run"), null);
    // There is no host mode to fall back to (Issue #4), and an absent
    // runtime must never invent one.
    assertEquals(
      await recorded(harness, "run-entrypoint"),
      null,
      "a missing container runtime must not fall back to a host run",
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - fails loud when the credential directory is absent", async () => {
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
});
