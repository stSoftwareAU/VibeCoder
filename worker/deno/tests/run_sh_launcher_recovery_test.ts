/**
 * Tests for run.sh as a launcher: everything that happens around the container
 * start, against the recording stubs `run_sh_launcher_test.ts` describes.
 *
 * Covers the host-side checkout update, the release notice, the run mode, the
 * image build and its self-healing, the disk floor, work-volume recovery,
 * outcome evidence and the operator's private image layer.
 *
 * Australian English spelling throughout (behaviour, colour, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  APPROVAL_STATE_VOLUME_NAME,
  WORK_VOLUME_NAME,
} from "../lib/container_launch.ts";
import { CONTAINER_RUNTIMES } from "../lib/container_runtime.ts";
import { executableLines } from "../lib/launcher_source.ts";
import {
  CONTAINER_START_EXIT_CODES,
  isNetworkUnavailableLaunch,
} from "../lib/container_restart_backoff.ts";
import { NETWORK_UNAVAILABLE_MARKER } from "../lib/github_user_resolution.ts";
import { resolveContainerImageReference } from "../lib/container_image_hash.ts";
import { releaseNoticeLine } from "./support/release_notice_line.ts";
import {
  buildCount,
  builderHealed,
  buildFailureLogDir,
  buildFailureLogs,
  declareContainerExtension,
  denoInvocationOrder,
  type Harness,
  initCount,
  invocationOrder,
  recorded,
  recordedBuild,
  recordedLaunchLog,
  removedVolumes,
  REPO_ROOT,
  runCoreLog,
  runErrFifoModes,
  runLauncher as runHarnessLauncher,
  setupHarness,
  vibecoderArgs,
} from "./fixtures/launcher_harness.ts";
import {
  argAfter,
  hasTimeoutCommand,
  IMAGE,
  PERMISSIVE_UMASK_LAUNCHER,
  RUN_SH,
  runLauncher,
  spawnLauncher,
  TARGETS,
} from "./fixtures/run_sh_launcher.ts";

// ---------------------------------------------------------------------------
// Host-side checkout update (Issue #512)
// ---------------------------------------------------------------------------

Deno.test("run.sh - updates the worker checkout before it builds the launch plan (Issue #512)", async () => {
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

    // Order matters: the plan - and the image reference it derives from the
    // checkout's own contents - must be built from the updated tree.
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
});

Deno.test("run.sh - restarts a review runner whose passes keep failing, after updating the checkout, and launches either way (Issue #6556)", async () => {
  for (const restartExit of [0, 1]) {
    const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "0" });
    try {
      // The host's service manager, whichever this system has.
      for (const name of ["launchctl", "systemctl"]) {
        const path = `${harness.tmpDir}/bin/${name}`;
        await Deno.writeTextFile(
          path,
          `#!/bin/sh
case "$*" in
  *review-fleet-prs*) ;;
  *) exit 0 ;;
esac
case "$*" in
  print*|*is-active*) exit 0 ;;
esac
cp "$VIBE_STUB_RECORD/deno-order.log" "$VIBE_STUB_RECORD/order-at-restart"
exit ${restartExit}
`,
        );
        await Deno.chmod(path, 0o755);
      }
      await Deno.mkdir(`${harness.logDir}/review-fleet-prs`, {
        recursive: true,
      });
      await Deno.writeTextFile(
        `${harness.logDir}/review-fleet-prs/failures.json`,
        JSON.stringify({ consecutive: 76 }),
      );
      const outcome = await runLauncher(harness);
      assertEquals(outcome.code, 0, outcome.stderr);
      assert(await recorded(harness, "run"), "the container must launch");
      assertStringIncludes(
        await Deno.readTextFile(`${harness.recordDir}/order-at-restart`),
        "worker-checkout-update",
      );
      assertStringIncludes(
        await runCoreLog(harness),
        restartExit === 0
          ? "restarted the review-fleet-prs runner after 76 failed passes"
          : "could not restart the failing review-fleet-prs runner",
      );
    } finally {
      await harness.cleanup();
    }
  }
});

Deno.test("run.sh - a failed checkout update warns and launches on the existing checkout (Issue #512)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_CHECKOUT_UPDATE_EXIT: "1",
  });
  try {
    const outcome = await runLauncher(harness);
    // Not fatal by design: a host that cannot reach GitHub still works.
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
    // Loud, not quiet: the failure reaches the host log too (Issue #3234).
    assertStringIncludes(await runCoreLog(harness), "worker-checkout-update");
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// New-release notice (Issue #690)
// ---------------------------------------------------------------------------

Deno.test("run.sh - prints the new-release notice once, on stderr and in the run-core log (Issue #690)", async () => {
  const notice = releaseNoticeLine("1.0.4", "1.0.5");
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RELEASE_NOTICE_STDOUT: notice,
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    // The check is asked about this checkout, beside the checkout update.
    const args = await vibecoderArgs(harness, "release-notice");
    assert(args, `the release check never ran: ${outcome.stderr}`);
    assertEquals(args[args.indexOf("--base-dir") + 1], REPO_ROOT);

    // Once, on stderr, so an operator watching a launch sees it...
    assertStringIncludes(outcome.stderr, notice);
    assertEquals(outcome.stderr.split(notice).length - 1, 1);
    // ...and in the run-core log, so a non-interactive host's notice is not
    // lost. Same wording in both places.
    assertStringIncludes(await runCoreLog(harness), notice);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - the new-release notice is a WARNING line on stderr (Issue #4119)", async () => {
  const notice = releaseNoticeLine("1.0.4", "1.0.5");
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RELEASE_NOTICE_STDOUT: notice,
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    // A degraded host (pinned behind the newest release) is logged at WARNING,
    // so the line leads with the run.sh WARNING prefix. The wording is the
    // notice itself, unchanged.
    const lines = outcome.stderr.split("\n");
    assert(
      lines.some((line) =>
        line.startsWith("[run.sh] WARNING: A new release of Vibe Coder")
      ),
      `the notice must be a WARNING line on stderr: ${outcome.stderr}`,
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - the new-release notice is one WARNING line in run_core.log per launch (Issue #4119)", async () => {
  const notice = releaseNoticeLine("1.0.4", "1.0.5");
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RELEASE_NOTICE_STDOUT: notice,
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    // Once per launch: exactly one run-core line carries the WARNING notice.
    const warningLines = (await runCoreLog(harness)).split("\n").filter((
      line,
    ) => line.includes("WARNING: A new release of Vibe Coder"));
    assertEquals(
      warningLines.length,
      1,
      `run_core.log must hold exactly one WARNING notice line: ${warningLines}`,
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - says nothing when the release check has nothing to say (Issue #690)", async () => {
  const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "0" });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    assert(
      await vibecoderArgs(harness, "release-notice"),
      "the release check must still run",
    );
    // A dynamic host, a host on the newest release, a commit-SHA pin: the
    // command prints nothing, and so does the launcher.
    assertEquals(outcome.stderr.includes("A new release of Vibe Coder"), false);
    assertEquals(
      (await runCoreLog(harness)).includes("A new release of Vibe Coder"),
      false,
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a failed release check warns and the launch proceeds (Issue #690)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RELEASE_NOTICE_EXIT: "1",
    STUB_RELEASE_NOTICE_STDOUT: "gh release list failed: no network",
  });
  try {
    const outcome = await runLauncher(harness);
    // Never blocks the launch: the exit status is the container's.
    assertEquals(
      outcome.code,
      0,
      `a failed release check must not abort the launch: ${outcome.stderr}`,
    );
    assert(
      await recorded(harness, "run"),
      "the container must still be launched",
    );

    // Warned in the same shape as the checkout-update failure path, and never
    // mistaken for a notice.
    assertStringIncludes(outcome.stderr, "could not check for a newer release");
    assertEquals(outcome.stderr.includes("A new release of Vibe Coder"), false);
    assertStringIncludes(await runCoreLog(harness), "release-notice: failed");
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a failed release check quotes the reason the check gave (Issue #1020)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RELEASE_NOTICE_EXIT: "1",
    // Where the real command's account of a failure goes: a configuration
    // error, an unresolvable GitHub, an uncaught throw.
    STUB_RELEASE_NOTICE_STDERR:
      "Configuration error: could not resolve host github.com",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    // The words the check itself wrote, in the log an operator reads - not
    // the "no explanation given" that was the only answer this warning could
    // ever give while stdout was the only stream captured.
    const log = await runCoreLog(harness);
    assertStringIncludes(log, "release-notice: failed (status 1)");
    assertStringIncludes(log, "could not resolve host github.com");
    assertEquals(log.includes("no explanation given"), false);
    assertStringIncludes(outcome.stderr, "could not resolve host github.com");
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a release check that says nothing at all still falls back (Issue #1020)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RELEASE_NOTICE_EXIT: "1",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    // The fix must not be "always print stderr", which would leave a warning
    // trailing off into nothing. The fallback survives, and now means what it
    // says: the command really did write no words.
    const log = await runCoreLog(harness);
    assertStringIncludes(
      log,
      "release-notice: failed (status 1) - no explanation given",
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a release check the bound killed is logged as a timeout (Issue #1020)", async () => {
  // 124 is what `timeout` reports when its SIGTERM expired the run. Driven
  // through the stub's status rather than by really hanging for the launcher's
  // 120s bound, which would spend a whole test budget proving one log line.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RELEASE_NOTICE_EXIT: "124",
    // Deliberately loud: a killed check's own stderr is not the reason it
    // ended, so it must not be reported as though it were.
    STUB_RELEASE_NOTICE_STDERR: "checking releases...",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    const log = await runCoreLog(harness);
    assertStringIncludes(log, "release-notice: failed (status 124)");
    if (await hasTimeoutCommand()) {
      // The bound is what ended it, and the log says so rather than quoting
      // words the check never got to finish.
      assertStringIncludes(log, "timed out after 120s");
      assertEquals(log.includes("checking releases..."), false);
    } else {
      // No `timeout` on this host, so nothing bounded the check: 124 is the
      // command's own status and means whatever the command meant by it.
      assertStringIncludes(log, "checking releases...");
    }
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - carries no release logic of its own (Issue #690)", async () => {
  const source = await Deno.readTextFile(RUN_SH);

  // The shell captures what the host program printed and prints it; it must
  // not compare versions, list releases or name a release tag itself.
  assertStringIncludes(source, "release-notice");
  for (const logic of ["gh release", "semver", "1.0."]) {
    assertEquals(
      source.includes(logic),
      false,
      `run.sh must leave release logic to the Deno command, found: ${logic}`,
    );
  }
});

Deno.test("run.sh - carries no host-execution path at all (Issue #4)", async () => {
  const source = await Deno.readTextFile(RUN_SH);

  // The launcher still asks the run-mode resolver — so a removed mode fails
  // loud in one place — but there is nothing for the answer to select: no
  // run-entrypoint, no sandbox-exec, no Seatbelt profile.
  assertStringIncludes(source, "run-mode");
  for (const gone of ["run-entrypoint", "sandbox-exec", "seatbelt-profile"]) {
    assertEquals(
      source.includes(gone),
      false,
      `run.sh must not contain the host-execution marker ${gone}`,
    );
  }
  for (
    const forbidden of [
      "--privileged",
      "docker.sock",
      "podman.sock",
      "--network host",
      "--network=host",
      "--publish",
    ]
  ) {
    assertEquals(
      source.includes(forbidden),
      false,
      `run.sh must not contain ${forbidden}`,
    );
  }
  // The launch plan - not the shell - decides the mounts and the flags.
  assertStringIncludes(source, "container-launch-plan");
});

// ---------------------------------------------------------------------------
// Run mode (Issues #4146, #4) - container, and only container
// ---------------------------------------------------------------------------

Deno.test("run.sh - launches the container when no run mode is configured", async () => {
  const harness = await setupHarness(
    { STUB_IMAGE_INSPECT_EXIT: "0" },
    { denoStub: true },
  );
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    assert(
      await recorded(harness, "run"),
      "the default launch is the container",
    );
    assertEquals(
      await recorded(harness, "run-entrypoint"),
      null,
      "the worker driver never runs on the host",
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - fails loud on an unrecognised run mode rather than choosing one", async () => {
  const harness = await setupHarness(
    { VIBE_RUN_MODE: "Native", STUB_IMAGE_INSPECT_EXIT: "0" },
    { denoStub: true },
  );
  try {
    const outcome = await runLauncher(harness);
    assert(outcome.code !== 0, "an unrecognised run mode must fail the launch");
    assertStringIncludes(outcome.stderr, "run mode");
    assertEquals(await recorded(harness, "run"), null);
    assertEquals(await recorded(harness, "run-entrypoint"), null);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a removed run mode fails loud with the removal explained, and launches nothing (Issue #4)", async () => {
  for (const removed of ["native", "seatbelt"]) {
    const harness = await setupHarness(
      { VIBE_RUN_MODE: removed, STUB_IMAGE_INSPECT_EXIT: "0" },
      { denoStub: true },
    );
    try {
      const outcome = await runLauncher(harness);
      assert(outcome.code !== 0, `${removed} must fail the launch`);
      assertStringIncludes(outcome.stderr, "removed");
      assertStringIncludes(outcome.stderr, "Issue #4");
      assertEquals(await recorded(harness, "run"), null);
      assertEquals(await recorded(harness, "build"), null);
      assertEquals(await recorded(harness, "run-entrypoint"), null);
    } finally {
      await harness.cleanup();
    }
  }
});

// ---------------------------------------------------------------------------
// Builder helper stop after the image exists (Issue #4331)
// ---------------------------------------------------------------------------

Deno.test("run.sh - stops the runtime's builder helper on Apple container, and asks nothing of Docker/Podman (Issue #4331)", async () => {
  const harness = await setupHarness({ STUB_RUN_EXIT: "0" });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);
    const stop = await recorded(harness, "builder-stop");
    if (Deno.build.os === "darwin") {
      // Apple container: the buildkit VM outlives the build; the launcher
      // stops it once the image exists.
      assert(
        stop,
        `expected a builder stop on Apple container: ${outcome.stderr}`,
      );
      assertEquals(stop.slice(0, 2), ["builder", "stop"]);
    } else {
      // Docker/Podman have no builder container: the plan carries no
      // arguments and the launcher must not invent a call.
      assertEquals(stop, null);
    }
  } finally {
    await harness.cleanup();
  }
});

/** What Apple container prints when the buildkit VM is not there. */
const BUILDER_ABSENT_STDERR =
  'Error: failed to stop container (cause: "notFound: "container with ID ' +
  'buildkit not found"")';

Deno.test("run.sh - a builder that is not there is not a failure (Issue #492)", async () => {
  const harness = await setupHarness({
    STUB_RUN_EXIT: "0",
    STUB_BUILDER_STOP_EXIT: "1",
    STUB_BUILDER_STOP_STDERR: BUILDER_ABSENT_STDERR,
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);
    if (Deno.build.os !== "darwin") return; // no builder helper to stop
    assert(
      !outcome.stderr.includes("could not stop"),
      `a builder that was never running must not warn: ${outcome.stderr}`,
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a genuine builder stop failure warns and names the cause (Issue #492)", async () => {
  const harness = await setupHarness({
    STUB_RUN_EXIT: "0",
    STUB_BUILDER_STOP_EXIT: "1",
    STUB_BUILDER_STOP_STDERR: "Error: builder is wedged and will not stop",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, "a stop failure must not fail the launch");
    if (Deno.build.os !== "darwin") return; // no builder helper to stop
    assertStringIncludes(outcome.stderr, "could not stop");
    // The previous implementation discarded the runtime's stderr, leaving a
    // warning that named no cause at all.
    assertStringIncludes(outcome.stderr, "builder is wedged");
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - the builder stop runs after the store prune, never before it (Issue #492)", async () => {
  const harness = await setupHarness({ STUB_RUN_EXIT: "0" });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);
    if (Deno.build.os !== "darwin") return; // no builder helper to stop

    const order = await invocationOrder(harness);
    const stop = order.indexOf("builder-stop");
    // The store prune reclaims dangling layers and can delete the builder
    // outright; stopping something it is about to delete was pointless work
    // that also guaranteed the next launch found nothing to stop.
    const prune = order.lastIndexOf("image-prune");
    assert(stop > -1, `no builder stop recorded: ${order.join(", ")}`);
    assert(prune > -1, `no store prune recorded: ${order.join(", ")}`);
    assert(
      stop > prune,
      `builder stop ran before the store prune: ${order.join(", ")}`,
    );
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Builder self-heal after a storage failure (Issue #4441)
// ---------------------------------------------------------------------------

/** The ENOSPC export failure host-23 produced, mid-build. */
const ENOSPC_BUILD_FAILURE =
  'Error: resourceExhausted: "failed to solve: write ' +
  "/var/lib/container-builder-shim/exports/abc/out.tar: no space left on " +
  'device"';

Deno.test("run.sh - heals the builder and retries once when the build dies on storage (Issue #4441)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_BUILD_EXIT: "1",
    STUB_BUILD_STDERR: ENOSPC_BUILD_FAILURE,
    // The retry succeeds, exactly as the hand-run builder restart did.
    STUB_BUILD_RETRY_EXIT: "0",
  });
  try {
    const outcome = await runLauncher(harness);

    // The launch continued: the retry built the image and the worker ran.
    assertEquals(outcome.code, 0, outcome.stderr);
    assertEquals(await buildCount(harness), 2);
    assert(await builderHealed(harness), `no builder heal: ${outcome.stderr}`);
    assert(await recorded(harness, "run"), "the worker must still be launched");

    // The outcome is on the worker's own host log, not only stderr.
    const log = await runCoreLog(harness);
    assertStringIncludes(log, "container-build-heal");
    assertStringIncludes(log, "succeeded");
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a build that failed for its own reasons is not healed or retried (Issue #4441)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_BUILD_EXIT: "1",
    STUB_BUILD_STDERR: "E: Unable to locate package nosuchpackage",
  });
  try {
    const outcome = await runLauncher(harness);

    assert(outcome.code !== 0, "an unhealable build failure must still fail");
    assertEquals(await buildCount(harness), 1);
    assertEquals(await builderHealed(harness), false);
    assertEquals(await recorded(harness, "run"), null);
    assertStringIncludes(outcome.stderr, "failed to build");
    assertStringIncludes(
      await runCoreLog(harness),
      "does not cover",
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - escalates to a builder recreate when the retry fails too, and never loops (Issue #4441)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_BUILD_EXIT: "1",
    STUB_BUILD_RETRY_EXIT: "1",
    STUB_BUILD_STDERR: ENOSPC_BUILD_FAILURE,
  });
  try {
    const outcome = await runLauncher(harness);

    assert(outcome.code !== 0, "a build that never succeeded must fail");
    // Exactly one retry - the launcher must not loop on a broken builder.
    assertEquals(await buildCount(harness), 2);
    assertEquals(await recorded(harness, "run"), null);

    // Apple container escalates to `builder delete`; Docker/Podman have no
    // builder VM to recreate and repeat the cache prune.
    if (Deno.build.os === "darwin") {
      const deleted = await recorded(harness, "builder-delete");
      assert(deleted, `no builder recreate: ${outcome.stderr}`);
      assertEquals(deleted.slice(0, 2), ["builder", "delete"]);
    } else {
      assert(await recorded(harness, "builder-prune"));
    }
    assertStringIncludes(await runCoreLog(harness), "recreating the builder");
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a build that never returns is stopped, the builder healed and the build retried", async () => {
  if (!(await hasTimeoutCommand())) return; // Nothing on this host can bound it.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_BUILD_STDERR: "#46 sending tarball",
    STUB_BUILD_HANG_UNTIL: "1",
    VIBE_IMAGE_BUILD_TIMEOUT_SECONDS: "1",
  });
  try {
    const outcome = await runLauncher(harness);

    assertEquals(outcome.code, 0, outcome.stderr);
    assertEquals(await buildCount(harness), 2);
    assert(await builderHealed(harness), `no builder heal: ${outcome.stderr}`);
    assert(await recorded(harness, "run"), "the worker must still be launched");
    assertStringIncludes(
      await runCoreLog(harness),
      "build stopped after 1s without finishing",
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a build that hangs twice ends the launch, so the next one can start", async () => {
  if (!(await hasTimeoutCommand())) return;
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_BUILD_HANG_UNTIL: "2",
    VIBE_IMAGE_BUILD_TIMEOUT_SECONDS: "1",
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
});

// ---------------------------------------------------------------------------
// The build log that says WHY (Issue #1019)
// ---------------------------------------------------------------------------

/** A build failure with a line no classifier covers and no reader can miss. */
const UNCOVERED_BUILD_FAILURE =
  "E: Unable to locate package libgrq23-dev — apt could not resolve the index";

Deno.test("run.sh - a not-healable build failure records the build's own words, not only the classification (Issue #1019)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_BUILD_EXIT: "1",
    STUB_BUILD_STDERR: UNCOVERED_BUILD_FAILURE,
  });
  try {
    const outcome = await runLauncher(harness);
    assert(outcome.code !== 0, "an unhealable build failure must still fail");

    // The host log carried the reason it was NOT, seven times in four hours,
    // and never the reason it was.
    const log = await runCoreLog(harness);
    assertStringIncludes(log, "does not cover");
    assertStringIncludes(log, UNCOVERED_BUILD_FAILURE);

    // The full output outlives the run at a named path, and the log line
    // names it — the mktemp capture used to be reaped with nothing kept.
    const kept = await buildFailureLogs(harness);
    assertEquals(kept.length, 1, `preserved logs: ${kept.join(", ")}`);
    const preserved = `${buildFailureLogDir(harness)}/${kept[0]}`;
    assertStringIncludes(log, preserved);
    assertStringIncludes(
      await Deno.readTextFile(preserved),
      UNCOVERED_BUILD_FAILURE,
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a heal that fails records the heal's own output (Issue #1019)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_BUILD_EXIT: "1",
    // Healable, so the heal is attempted...
    STUB_BUILD_STDERR: ENOSPC_BUILD_FAILURE,
    // ...and the step that would leave a usable builder behind fails.
    STUB_BUILDER_HEAL_EXIT: "1",
    STUB_BUILDER_HEAL_STDERR: "Error: the builder VM is read-only",
  });
  try {
    const outcome = await runLauncher(harness);
    assert(outcome.code !== 0, "a build that never succeeded must fail");
    // Not healed, so never retried.
    assertEquals(await buildCount(harness), 1);

    const log = await runCoreLog(harness);
    assertStringIncludes(log, "could not heal");
    // The heal attempt's own account of why, which the status code is not.
    assertStringIncludes(log, "the builder VM is read-only");

    // Both accounts are kept: the heal's, and the build's underneath it.
    const kept = await buildFailureLogs(harness);
    const healLog = kept.find((name) => name.includes("heal-output"));
    assert(healLog, `no preserved heal output: ${kept.join(", ")}`);
    const preserved = `${buildFailureLogDir(harness)}/${healLog}`;
    assertStringIncludes(log, preserved);
    assertStringIncludes(
      await Deno.readTextFile(preserved),
      "the builder VM is read-only",
    );
    assert(
      kept.some((name) => name.includes("build-output")),
      `no preserved build output: ${kept.join(", ")}`,
    );

    // And the escalation carries it too, rather than a bare status (#709).
    assertStringIncludes(outcome.stderr, "the builder VM is read-only");
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a build that failed silently is recorded as having said nothing (Issue #1019)", async () => {
  // The stub prints nothing at all, so the capture is empty. Emptiness is
  // evidence — the build died before it reached anything that reports — and
  // an omitted section would be indistinguishable from a log nobody read.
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
    // Nothing to preserve means nothing preserved — not an empty file kept
    // under a name that promises evidence.
    assertEquals(await buildFailureLogs(harness), []);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a preserve that cannot be made says why, and the launch still fails loud (Issue #1019)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_BUILD_EXIT: "1",
    STUB_BUILD_STDERR: UNCOVERED_BUILD_FAILURE,
  });
  try {
    // A regular file where the directory must go: the copy cannot be made,
    // and the launcher must name that cause rather than going quiet.
    await Deno.mkdir(harness.logDir, { recursive: true });
    await Deno.writeTextFile(buildFailureLogDir(harness), "not a directory\n");

    const outcome = await runLauncher(harness);
    assert(outcome.code !== 0, "a failed build must still fail");
    assertStringIncludes(outcome.stderr, "cannot create");

    const log = await runCoreLog(harness);
    assertStringIncludes(log, "no output could be preserved");
    // The excerpt is independent of the copy, so the reason survives even
    // when the full log could not be kept.
    assertStringIncludes(log, UNCOVERED_BUILD_FAILURE);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - the image_build escalation carries the heal's words, not just the build's (Issue #1019)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_BUILD_EXIT: "1",
    STUB_BUILD_STDERR: ENOSPC_BUILD_FAILURE,
    STUB_BUILDER_HEAL_EXIT: "1",
    STUB_BUILDER_HEAL_STDERR: "Error: the builder VM is read-only",
  }, { denoStub: true });
  try {
    const outcome = await runLauncher(harness);
    assert(outcome.code !== 0, "a build that never succeeded must fail");

    const log = await recordedLaunchLog(harness);
    assert(log !== null, "the build log was deleted before it was reported");
    // The auto-filed image_build issues (#991, #1014) arrived with a status
    // code where the heal's own account of the fault should have been.
    assertStringIncludes(log, ENOSPC_BUILD_FAILURE);
    assertStringIncludes(log, "the builder VM is read-only");
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - preserved build logs are bounded, and the newest is never the one dropped (Issue #1019)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_BUILD_EXIT: "1",
    STUB_BUILD_STDERR: UNCOVERED_BUILD_FAILURE,
  });
  try {
    // A host that has been failing for days. An unbounded directory here
    // would be its own incident on a host already fighting disk (#478).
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
    // The oldest went; this run's own log — the newest — stayed.
    assertEquals(kept.includes(seeded[0]!), false);
    const newest = kept[kept.length - 1]!;
    assertStringIncludes(
      await Deno.readTextFile(`${directory}/${newest}`),
      UNCOVERED_BUILD_FAILURE,
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - carries the container_tools spec into the build (Issue #72)", async () => {
  // STUB_IMAGE_INSPECT_EXIT=1 makes the image absent, so a build is recorded.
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
    // The JSON spec survives the plan → run.sh → runtime hand-off verbatim.
    assertEquals(build[at + 1], `VIBE_CONTAINER_TOOLS=${JSON.stringify(spec)}`);
    // Options precede the build-context path (the last argument).
    assert(
      at + 1 < build.length - 1,
      "the --build-arg must precede the context",
    );
    assertEquals(build.at(-1), `${REPO_ROOT}/container`);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - no container_tools means no extra build arg (Issue #72)", async () => {
  const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "1" });
  try {
    // The default harness config selects no tools.
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);
    const build = await recorded(harness, "build");
    assert(build, "an absent image reference must trigger a build");
    assertEquals(
      build.some((a) => a.startsWith("VIBE_CONTAINER_TOOLS=")),
      false,
      "the default build must carry no tool spec",
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a malformed container_tools spec fails the launch loudly (Issue #72)", async () => {
  const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "1" });
  try {
    // Missing the required `version` — the #69 validator must reject it at
    // plan time so a bad spec never reaches the build.
    await Deno.writeTextFile(
      `${harness.tmpDir}/config.json`,
      JSON.stringify({
        repos: ["org/repo1"],
        container_tools: [{
          id: "java",
          url: { noarch: "https://x/y.tar.gz" },
        }],
      }),
    );
    const outcome = await runLauncher(harness);
    assert(outcome.code !== 0, "a malformed spec must fail the launch");
    assertStringIncludes(outcome.stderr, "container_tools");
    // Nothing was built from the bad spec.
    assertEquals(await recorded(harness, "build"), null);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - the work volume is trimmed before the hard disk floor can refuse the launch (Issue #384)", async () => {
  // A floor no host can clear stands in for GRQ-23 sitting below it for days.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    VIBE_HOST_DISK_HARD_FLOOR_GB: "999999",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 1, outcome.stderr);
    assertStringIncludes(outcome.stderr, "hard floor");

    // The init is what runs fstrim on the volume, so it must already have
    // run: gating first left the image holding every block it was ever
    // allocated and the floor unreachable by construction.
    const init = await recorded(harness, "run-init");
    assert(init, `the volume init must run before the gate: ${outcome.stderr}`);
    assert(
      init.includes("/usr/local/bin/vibe-volume-init"),
      init.join(" "),
    );
    // The refusal still holds: no worker container was started.
    assertEquals(await recorded(harness, "run"), null);
  } finally {
    await harness.cleanup();
  }
});

// --- Self-healing a volume the runtime will not trim (Issue #478) -----------

/** The `VOLUME_TRIM_REFUSED` lines container/volume-init.sh writes. */
const TRIM_REFUSED_STDOUT = [
  `VOLUME_TRIM_REFUSED ${TARGETS.work}`,
  `VOLUME_TRIM_REFUSED ${TARGETS.approvalState}`,
].join("\\n");

Deno.test("run.sh - a refused trim below the claiming floor recreates the volumes and re-runs the init (Issue #478)", async () => {
  // GRQ-23: FITRIM refused on every launch, ~14 GB of dead space, three days
  // below the floor claiming nothing, and a remedy only a human could apply.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_INIT_STDOUT: TRIM_REFUSED_STDOUT,
    // A claiming floor no host can clear: the launcher is below it.
    VIBE_HOST_DISK_LOW_FLOOR_GB: "999999",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    // The untrimmable work volume was recreated — no operator incantation.
    // The approval store is untouched however unmeasurable it is: since
    // Issue #2216 the plan, not `du`, says which volumes a reset may destroy.
    assertEquals(await removedVolumes(harness), [WORK_VOLUME_NAME]);
    assert(
      await recorded(harness, "volume-create"),
      "a recreated volume must be created again",
    );
    // A fresh volume is root-owned, so the init must have run a second time.
    assertEquals(await initCount(harness), 2);

    const log = await runCoreLog(harness);
    // The refusal is recorded as a refusal, not as a successful trim.
    assertStringIncludes(log, "the runtime refused to trim");
    assertStringIncludes(log, `recreating ${WORK_VOLUME_NAME}`);
    // The floor is unreachable here, so the launcher must not claim a fix.
    assertStringIncludes(log, "[WORK_VOLUME_UNRECOVERED]");
    assertStringIncludes(outcome.stderr, "[WORK_VOLUME_UNRECOVERED]");

    // The worker still launched: a host that cannot claim must still run and
    // report (Issue #477). Only the hard floor stops a launch.
    assert(await recorded(harness, "run"), "the worker must still start");

    // Issue #2080: the reading handed to that worker says the trim was
    // refused, so its disk-low pass leaves the guest alone.
    const reading = JSON.parse(
      await Deno.readTextFile(`${harness.logDir}/host-disk.json`),
    ) as Record<string, unknown>;
    assertEquals(reading.workVolumeTrimRefused, true);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a refused trim below the floor resets only volumes big enough to matter, never the approval store (Issue #2117)", async () => {
  // GRQ-23: the heal recreated the 67 MB content-approval store alongside
  // a 44 GB work volume, and the worker refused 59 issues for the run.
  //
  // The floor was once unreachable here (999999 GB). Since Issue #2313 a
  // reset must cover the host's shortfall, and no volume covers that one, so
  // the host is 32 MB short of a reachable floor instead — the reset still
  // happens, and this test still asks which volumes it touches.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_INIT_STDOUT: TRIM_REFUSED_STDOUT,
    STUB_DF_AVAIL_KB: String(15 * 1024 * 1024 - 32 * 1024),
    STUB_DF_TOTAL_KB: String(460 * 1024 * 1024),
    VIBE_HOST_DISK_LOW_FLOOR_GB: "15",
    VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
    // 32 MB: the 64 MB work volume is worth resetting, the 8 MB store is not.
    VIBE_WORK_VOLUME_HEAL_MIN_KB: String(32 * 1024),
  });
  try {
    const store =
      `${harness.tmpDir}/home/Library/Application Support/com.apple.container`;
    for (
      const [name, mb] of [
        [WORK_VOLUME_NAME, 64],
        [APPROVAL_STATE_VOLUME_NAME, 8],
      ] as const
    ) {
      await Deno.mkdir(`${store}/volumes/${name}`, { recursive: true });
      await Deno.writeFile(
        `${store}/volumes/${name}/volume.img`,
        new Uint8Array(mb * 1024 * 1024),
      );
    }

    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    assertEquals(await removedVolumes(harness), [WORK_VOLUME_NAME]);
    const log = await runCoreLog(harness);
    assertStringIncludes(log, `leaving ${APPROVAL_STATE_VOLUME_NAME} alone`);
    assertStringIncludes(log, `recreating ${WORK_VOLUME_NAME}`);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a refused trim below the floor spares the approval store when its size cannot be measured (Issue #2216)", async () => {
  // The size guard (Issue #2117) can only spare a volume it can measure, and
  // no container store exists here — which is every Docker and Podman host,
  // where the volumes live somewhere this launcher never looks. The tamper
  // baseline must survive that, so the plan's role list decides, not `du`.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_INIT_STDOUT: TRIM_REFUSED_STDOUT,
    VIBE_HOST_DISK_LOW_FLOOR_GB: "999999",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    assertEquals(
      await removedVolumes(harness),
      [WORK_VOLUME_NAME],
      "an unmeasurable approval store must still be spared",
    );
    const log = await runCoreLog(harness);
    assertStringIncludes(log, `leaving ${APPROVAL_STATE_VOLUME_NAME} alone`);
    assertStringIncludes(log, "Issue #2216");
    assertStringIncludes(log, `recreating ${WORK_VOLUME_NAME}`);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - the pre-build reset spares the approval store however much it holds (Issue #2216)", async () => {
  // The #2092 reset runs before the build and measured size alone decided
  // it: an approval store above the minimum was recreated for disk exactly
  // as the work volume was. Role decides here too.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_BUILD_EXIT: "1",
    STUB_BUILD_STDERR: "Error: failed to build",
    STUB_DF_AVAIL_KB: String(15 * 1024 * 1024 - 32 * 1024),
    STUB_DF_TOTAL_KB: String(460 * 1024 * 1024),
    VIBE_HOST_DISK_LOW_FLOOR_GB: "15",
    VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
    VIBE_WORK_VOLUME_HEAL_MIN_GB: "0",
  });
  try {
    const store =
      `${harness.tmpDir}/home/Library/Application Support/com.apple.container`;
    for (const name of [WORK_VOLUME_NAME, APPROVAL_STATE_VOLUME_NAME]) {
      await Deno.mkdir(`${store}/volumes/${name}`, { recursive: true });
      await Deno.writeFile(
        `${store}/volumes/${name}/volume.img`,
        new Uint8Array(64 * 1024 * 1024),
      );
    }

    const outcome = await runLauncher(harness);
    assert(outcome.code !== 0, "the stubbed build must still fail");

    assertEquals(
      await removedVolumes(harness),
      [WORK_VOLUME_NAME],
      "only the volumes the plan lists may be reset for disk",
    );
    const log = await runCoreLog(harness);
    assertStringIncludes(log, `pre-build reset of ${WORK_VOLUME_NAME}`);
    assertStringIncludes(log, `leaving ${APPROVAL_STATE_VOLUME_NAME} alone`);
  } finally {
    await harness.cleanup();
  }
});

// --- Reclaiming regenerable host build caches before a volume is touched (#4498)

Deno.test("run.sh - a host below its floor reclaims its build caches before any work volume is recreated (Issue #4498)", async () => {
  // A developer host below its floor is mostly stale cargo `target` trees. The
  // work volume here could cover the shortfall, so without the reclaim the
  // pre-build reset would destroy it. Once the reclaim brings the host back
  // above the floor, the reset has nothing to do and the volume survives.
  const floorKb = 15 * 1024 * 1024;
  const availKb = floorKb - 32 * 1024;
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_DF_AVAIL_KB: String(availKb),
    STUB_DF_TOTAL_KB: String(460 * 1024 * 1024),
    VIBE_HOST_DISK_LOW_FLOOR_GB: "15",
    VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
    VIBE_WORK_VOLUME_HEAL_MIN_GB: "0",
    STUB_RECLAIM_STDOUT: [
      "[HOST_CACHE_RECLAIM] removed /home/tester/src/old-project/target (2048.0 MB, idle 960.0 h)",
      "[HOST_CACHE_RECLAIM] freed 2048.0 MB; est. free 17408.0 MB vs floor 15360.0 MB",
    ].join("\n"),
    STUB_RECLAIM_AVAIL_KB_AFTER: String(17 * 1024 * 1024),
  });
  try {
    const store =
      `${harness.tmpDir}/home/Library/Application Support/com.apple.container`;
    await Deno.mkdir(`${store}/volumes/${WORK_VOLUME_NAME}`, {
      recursive: true,
    });
    await Deno.writeFile(
      `${store}/volumes/${WORK_VOLUME_NAME}/volume.img`,
      new Uint8Array(64 * 1024 * 1024),
    );

    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    // The command ran with the contract's arguments.
    const args = await recorded(harness, "reclaim-host-caches");
    assert(args, "a host below its floor must run reclaim-host-caches");
    assertEquals(argAfter(args, "--free-kb"), String(availKb));
    assertEquals(argAfter(args, "--floor-kb"), String(floorKb));
    // The command resolves the host config itself from the checkout, so a
    // host that moved it with CONFIG_FILE / CONFIG_PATH is honoured (#750).
    assertEquals(argAfter(args, "--base-dir"), REPO_ROOT);
    assertEquals(
      args.includes("--config"),
      false,
      `the launcher must not pin the checkout's .config.json, got ${args}`,
    );
    assert(args.includes("--protect"), `--protect missing from ${args}`);

    // The reclaim comes before the build, and no volume is removed by any
    // step of this launch.
    const order = await invocationOrder(harness);
    assert(
      order.indexOf("reclaim-host-caches") >= 0 &&
        order.indexOf("reclaim-host-caches") < order.indexOf("build"),
      `the reclaim must run before the image build, got ${order}`,
    );
    assertEquals(
      order.filter((step) => /^volume-(rm|delete|remove)$/.test(step)),
      [],
      "the work volume must survive a reclaim that recovers the host",
    );
    assertEquals(await removedVolumes(harness), []);

    // The worker still launched, and the reclaim's lines reached the console.
    assert(await recorded(harness, "run"), "the worker must still start");
    assertStringIncludes(
      outcome.stderr,
      "[HOST_CACHE_RECLAIM] removed /home/tester/src/old-project/target",
    );
    assertEquals(
      outcome.stderr.includes("[WORK_VOLUME_UNRECOVERED]"),
      false,
      outcome.stderr,
    );

    // A recovered host reports no declined recreate and no largest list.
    const reading = JSON.parse(
      await Deno.readTextFile(`${harness.logDir}/host-disk.json`),
    ) as Record<string, unknown>;
    assertEquals(reading.workVolumeRecreateDeclined, false);
    assertEquals("largestHostDirectories" in reading, false);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a host still short after the reclaim names its largest directories, and an unchanged list is reported briefly (Issue #4498)", async () => {
  // Still 4 GB short after the reclaim, with a 64 MB work volume that cannot
  // make up the difference: the recreate is declined, and the alert says where
  // the space went.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_DF_AVAIL_KB: String(10 * 1024 * 1024),
    STUB_DF_TOTAL_KB: String(460 * 1024 * 1024),
    VIBE_HOST_DISK_LOW_FLOOR_GB: "15",
    VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
    STUB_RECLAIM_STDOUT: [
      "[HOST_CACHE_RECLAIM] removed /home/tester/src/old-project/target (1024.0 MB, idle 960.0 h)",
      "[HOST_CACHE_RECLAIM] freed 1024.0 MB; est. free 11264.0 MB vs floor 15360.0 MB",
      "[HOST_CACHE_RECLAIM] largest host directories: /home/tester/src/big-project/target (8.2 GB); /tmp/vibe-cache (1.1 GB)",
    ].join("\n"),
    STUB_RECLAIM_AVAIL_KB_AFTER: String(11 * 1024 * 1024),
  });
  const largest =
    "/home/tester/src/big-project/target (8.2 GB); /tmp/vibe-cache (1.1 GB)";
  const unrecoveredLines = (stderr: string) =>
    stderr.split("\n").filter((line) =>
      line.includes("[WORK_VOLUME_UNRECOVERED]")
    );
  try {
    const store =
      `${harness.tmpDir}/home/Library/Application Support/com.apple.container`;
    await Deno.mkdir(`${store}/volumes/${WORK_VOLUME_NAME}`, {
      recursive: true,
    });
    await Deno.writeFile(
      `${store}/volumes/${WORK_VOLUME_NAME}/volume.img`,
      new Uint8Array(64 * 1024 * 1024),
    );

    // First launch: the full alert, with the largest directories, on stderr.
    const first = await runLauncher(harness);
    assertEquals(first.code, 0, first.stderr);
    const firstLines = unrecoveredLines(first.stderr);
    assertEquals(firstLines.length, 1, first.stderr);
    assertStringIncludes(
      firstLines[0] ?? "",
      `largest host directories: ${largest}`,
    );
    assertEquals(await removedVolumes(harness), [], "the recreate is declined");

    const reading = JSON.parse(
      await Deno.readTextFile(`${harness.logDir}/host-disk.json`),
    ) as Record<string, unknown>;
    assertEquals(reading.workVolumeRecreateDeclined, true);
    assertEquals(reading.largestHostDirectories, largest);

    // Second, identical launch: the same paths, so the alert is one short line
    // on stderr, and the full message stays in the run log.
    const second = await runLauncher(harness);
    assertEquals(second.code, 0, second.stderr);
    assertEquals(
      unrecoveredLines(second.stderr),
      [
        "[run.sh] [WORK_VOLUME_UNRECOVERED] unchanged since the last launch (details in the run log)",
      ],
    );
    assertStringIncludes(
      await runCoreLog(harness),
      `largest host directories: ${largest}`,
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a host above its claiming floor but short of the cargo build headroom runs the cache reclaim (Issue #4540)", async () => {
  // 30 GB free against a 15 GB floor: above the floor, short of the floor
  // plus the 25 GB cargo headroom, where every cargo claim would be parked.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_DF_AVAIL_KB: String(30 * 1024 * 1024),
    STUB_DF_TOTAL_KB: String(460 * 1024 * 1024),
    VIBE_HOST_DISK_LOW_FLOOR_GB: "15",
    VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);
    const args = await recorded(harness, "reclaim-host-caches");
    assert(args, "short of the cargo headroom, the reclaim must run");
    assertStringIncludes(
      await runCoreLog(harness),
      "plus the 25600 MB cargo build headroom",
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a host well above its claiming floor still runs the cache reclaim for its routine sweep (Issue #5744)", async () => {
  // Above the floor plus the cargo headroom nothing is short, but the reclaim
  // still runs every launch: its routine sweep removes caches idle past the
  // routine age before they pile up into the next disk-floor wedge.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_DF_AVAIL_KB: String(100 * 1024 * 1024),
    STUB_DF_TOTAL_KB: String(460 * 1024 * 1024),
    VIBE_HOST_DISK_LOW_FLOOR_GB: "15",
    VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);
    const args = await recorded(harness, "reclaim-host-caches");
    assert(args, "every launch must run the routine sweep");
    assertEquals(argAfter(args, "--floor-kb"), String(15 * 1024 * 1024));
    assertStringIncludes(await runCoreLog(harness), "routine sweep");
  } finally {
    await harness.cleanup();
  }
});

/** A 64 MB work-volume image in the Apple store, so a recreate has something to hold. */
async function seedWorkVolume(harness: { tmpDir: string }): Promise<void> {
  const store =
    `${harness.tmpDir}/home/Library/Application Support/com.apple.container`;
  await Deno.mkdir(`${store}/volumes/${WORK_VOLUME_NAME}`, { recursive: true });
  await Deno.writeFile(
    `${store}/volumes/${WORK_VOLUME_NAME}/volume.img`,
    new Uint8Array(64 * 1024 * 1024),
  );
}

/** 32 MB below a 15 GB floor on a 460 GB disk, with the trim refused. */
const SHORT_HOST_STEADY_STATE = {
  // The image already exists: the steady-state path, heal_untrimmable_volumes.
  STUB_IMAGE_INSPECT_EXIT: "0",
  STUB_INIT_STDOUT: `VOLUME_TRIM_REFUSED ${TARGETS.work}`,
  STUB_DF_AVAIL_KB: String(15 * 1024 * 1024 - 32 * 1024),
  STUB_DF_TOTAL_KB: String(460 * 1024 * 1024),
  VIBE_HOST_DISK_LOW_FLOOR_GB: "15",
  VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
  VIBE_WORK_VOLUME_HEAL_MIN_GB: "0",
};

Deno.test("run.sh - with the image built, the cache reclaim runs before a trim-refused volume is touched, and a recovered host keeps it (#4500 review)", async () => {
  const harness = await setupHarness({
    ...SHORT_HOST_STEADY_STATE,
    STUB_RECLAIM_STDOUT:
      "[HOST_CACHE_RECLAIM] freed 2048.0 MB; est. free 17408.0 MB vs floor 15360.0 MB",
    STUB_RECLAIM_AVAIL_KB_AFTER: String(17 * 1024 * 1024),
  });
  try {
    await seedWorkVolume(harness);
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);
    const order = await invocationOrder(harness);
    assert(
      order.includes("reclaim-host-caches"),
      `the heal step must run the reclaim, got ${order}`,
    );
    assertEquals(order.includes("build"), false, "the image already exists");
    assertEquals(
      order.filter((step) => /^volume-(rm|delete|remove)$/.test(step)),
      [],
      "a reclaim that recovers the host leaves the volume intact",
    );
    assertEquals(await removedVolumes(harness), []);
    assert(await recorded(harness, "run"), "the worker must still start");
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - with the image built, a reclaim that does not recover the host still runs before the volume removal (#4500 review)", async () => {
  // Same host, but the reclaim frees nothing: the volume is then recreated,
  // and the reclaim must have been asked first.
  const harness = await setupHarness(SHORT_HOST_STEADY_STATE);
  try {
    await seedWorkVolume(harness);
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);
    const order = await invocationOrder(harness);
    const reclaimAt = order.indexOf("reclaim-host-caches");
    const removeAt = order.findIndex((step) =>
      /^volume-(rm|delete|remove)$/.test(step)
    );
    assert(reclaimAt >= 0, `the reclaim must run, got ${order}`);
    assert(removeAt >= 0, `the volume must then be recreated, got ${order}`);
    assert(reclaimAt < removeAt, `reclaim before removal, got ${order}`);
    assertEquals(await removedVolumes(harness), [WORK_VOLUME_NAME]);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a failed cache reclaim is reported and the launch carries on (#4500 review)", async () => {
  const harness = await setupHarness({
    ...SHORT_HOST_STEADY_STATE,
    STUB_RECLAIM_EXIT: "3",
  });
  try {
    await seedWorkVolume(harness);
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);
    assertStringIncludes(
      outcome.stderr + (await runCoreLog(harness)),
      "[HOST_CACHE_RECLAIM] failed - reclaim-host-caches exited 3",
    );
    assert(await recorded(harness, "run"), "the worker must still start");
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a recreate the runtime fails is not reported as a declined one (#4500 review)", async () => {
  // The volume could cover the shortfall, so the launcher tries the recreate;
  // the runtime fails the removal and the volume is still there. The next
  // launch tries again, so host-disk.json must not tell the worker the
  // launcher declined.
  const harness = await setupHarness({
    ...SHORT_HOST_STEADY_STATE,
    STUB_VOLUME_DELETE_EXIT: "1",
    STUB_VOLUME_INSPECT_EXIT: "0",
  });
  try {
    await seedWorkVolume(harness);
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);
    const log = await runCoreLog(harness);
    assertStringIncludes(log, `${WORK_VOLUME_NAME} could not be recreated`);
    const reading = JSON.parse(
      await Deno.readTextFile(`${harness.logDir}/host-disk.json`),
    ) as Record<string, unknown>;
    assertEquals(reading.workVolumeRecreateDeclined, false);
    // The recreate failed, so nothing was recorded and nothing is promised.
    assertEquals("workVolumeRecreateUnrecovered" in reading, false);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a recreate that leaves the host short is flagged as tried, and the next launch declines it (#4500 review)", async () => {
  // The volume can cover the shortfall, so the launcher recreates it; the
  // stubbed host stays 32 MB short, so the recreate returned nothing. The
  // reading must say the recreate ran (not that it was declined), and the
  // next launch must decline against the recorded reading.
  const harness = await setupHarness(SHORT_HOST_STEADY_STATE);
  const readReading = async () =>
    JSON.parse(
      await Deno.readTextFile(`${harness.logDir}/host-disk.json`),
    ) as Record<string, unknown>;
  try {
    await seedWorkVolume(harness);
    const first = await runLauncher(harness);
    assertEquals(first.code, 0, first.stderr);
    assertEquals(await removedVolumes(harness), [WORK_VOLUME_NAME]);
    const afterRecreate = await readReading();
    assertEquals(afterRecreate.workVolumeRecreateUnrecovered, true);
    assertEquals(afterRecreate.workVolumeRecreateDeclined, false);

    // The promise matches the behaviour: the next launch recreates nothing.
    const second = await runLauncher(harness);
    assertEquals(second.code, 0, second.stderr);
    assertEquals(await removedVolumes(harness), [WORK_VOLUME_NAME]);
    const afterDecline = await readReading();
    assertEquals(afterDecline.workVolumeRecreateDeclined, true);
    assertEquals("workVolumeRecreateUnrecovered" in afterDecline, false);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a refused trim on a host with room to spare destroys nothing (Issue #478)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_INIT_STDOUT: TRIM_REFUSED_STDOUT,
    // Floors of zero: whatever this host has free is above them.
    VIBE_HOST_DISK_LOW_FLOOR_GB: "0",
    VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    assertEquals(
      await removedVolumes(harness),
      [],
      "a host above its floor must keep its clones",
    );
    assertEquals(await initCount(harness), 1);

    const log = await runCoreLog(harness);
    // Still recorded — the ratchet is real, the host just is not short yet.
    assertStringIncludes(log, "the runtime refused to trim");
    assertStringIncludes(log, "above the");
    assertEquals(log.includes("[WORK_VOLUME_UNRECOVERED]"), false, log);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a host below its floor resets the volume however recent the last reset (Issue #2077)", async () => {
  // GRQ-23: recreated eleven hours earlier, 45 GB re-ratcheted with 1.2 GB
  // live, 14 GB free against a 46 GB floor — and told by a 24 h interval to
  // wait out the remaining thirteen hours claiming nothing. The volume is
  // disposable and the host is not: a reset one minute ago holds nothing
  // back. Here: 32 MB below a 15 GB floor, a work volume holding 64 MB.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_INIT_STDOUT: `VOLUME_TRIM_REFUSED ${TARGETS.work}`,
    // 15 GB floor, 32 MB below it, on a 460 GB disk (percent floor off).
    STUB_DF_AVAIL_KB: String(15 * 1024 * 1024 - 32 * 1024),
    STUB_DF_TOTAL_KB: String(460 * 1024 * 1024),
    VIBE_HOST_DISK_LOW_FLOOR_GB: "15",
    VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
    // The fixture is megabytes, not the gigabytes the real guard asks for.
    VIBE_WORK_VOLUME_HEAL_MIN_GB: "0",
  });
  try {
    await Deno.mkdir(`${harness.tmpDir}/home/.vibe-coder`, { recursive: true });
    await Deno.writeTextFile(
      `${harness.tmpDir}/home/.vibe-coder/work-volume-heal`,
      `${Math.floor(Date.now() / 1000) - 60}\n`,
    );
    const store =
      `${harness.tmpDir}/home/Library/Application Support/com.apple.container`;
    await Deno.mkdir(`${store}/volumes/${WORK_VOLUME_NAME}`, {
      recursive: true,
    });
    await Deno.writeFile(
      `${store}/volumes/${WORK_VOLUME_NAME}/volume.img`,
      new Uint8Array(64 * 1024 * 1024),
    );

    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);
    const log = await runCoreLog(harness);
    assertEquals(await removedVolumes(harness), [WORK_VOLUME_NAME]);
    assertEquals(await initCount(harness), 2);
    assertStringIncludes(log, "the last reset was");
    assertStringIncludes(log, `recreating ${WORK_VOLUME_NAME}`);
    assertEquals(
      log.includes("recreating again would destroy the clones"),
      false,
      log,
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a reset that cannot clear the floor still runs, and is reported as unrecovered (Issues #2077, #2313)", async () => {
  // The same host, 32 MB short, with 64 MB in the work volume: the reset can
  // cover the missing space, so low on disk means the volume goes. That the
  // host was still below its floor afterwards — the df stub does not move —
  // is then reported as unrecovered, never as a fix, and the reading is
  // remembered so the next launch does not destroy the clones again.
  //
  // The volume held 8 MB here until Issue #2313: a reset that cannot cover
  // the shortfall no longer runs at all, which the case below asserts.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_INIT_STDOUT: `VOLUME_TRIM_REFUSED ${TARGETS.work}`,
    // 15 GB floor, 32 MB below it, on a 460 GB disk (percent floor off).
    STUB_DF_AVAIL_KB: String(15 * 1024 * 1024 - 32 * 1024),
    STUB_DF_TOTAL_KB: String(460 * 1024 * 1024),
    VIBE_HOST_DISK_LOW_FLOOR_GB: "15",
    VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
    VIBE_WORK_VOLUME_HEAL_MIN_GB: "0",
  });
  try {
    await Deno.mkdir(`${harness.tmpDir}/home/.vibe-coder`, { recursive: true });
    await Deno.writeTextFile(
      `${harness.tmpDir}/home/.vibe-coder/work-volume-heal`,
      `${Math.floor(Date.now() / 1000) - 60}\n`,
    );
    const store =
      `${harness.tmpDir}/home/Library/Application Support/com.apple.container`;
    await Deno.mkdir(`${store}/volumes/${WORK_VOLUME_NAME}`, {
      recursive: true,
    });
    await Deno.writeFile(
      `${store}/volumes/${WORK_VOLUME_NAME}/volume.img`,
      new Uint8Array(64 * 1024 * 1024),
    );

    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);
    const log = await runCoreLog(harness);
    assertEquals(await removedVolumes(harness), [WORK_VOLUME_NAME]);
    assertStringIncludes(log, `recreating ${WORK_VOLUME_NAME}`);
    assertStringIncludes(log, "the recreate left");
    assertStringIncludes(log, "[WORK_VOLUME_UNRECOVERED]");

    // Issue #2313: the free-space reading the recreate failed to move is
    // recorded, so the next launch can tell "still short" from "short again".
    assertEquals(
      (await Deno.readTextFile(
        `${harness.tmpDir}/home/.vibe-coder/work-volume-heal-unrecovered`,
      )).trim(),
      String(15 * 1024 * 1024 - 32 * 1024),
    );
  } finally {
    await harness.cleanup();
  }
});

// --- A reset that cannot return the missing space is never made (#2313) ----
//
// GRQ-23 sat just under its 47 GB claiming floor for 30 hours because the
// Mac's own data had grown — 185 GB under ~/src, 37 GB of Cursor cache — and
// the launcher recreated `vibe-work` six times anyway, destroying every
// clone, every lane worktree and every Graft graph for a volume holding
// 364 MB against a 10–20 GB shortfall. What a reset can return is now
// measured against what the host is actually missing.

Deno.test("run.sh - a volume that cannot cover the shortfall is reported, not destroyed (Issue #2313)", async () => {
  // 256 MB short of the floor, 64 MB in the work volume: recreating it
  // cannot clear the floor, so the clones stay and the operator is told
  // where the host's space actually went.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_INIT_STDOUT: `VOLUME_TRIM_REFUSED ${TARGETS.work}`,
    STUB_DF_AVAIL_KB: String(15 * 1024 * 1024 - 256 * 1024),
    STUB_DF_TOTAL_KB: String(460 * 1024 * 1024),
    VIBE_HOST_DISK_LOW_FLOOR_GB: "15",
    VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
    VIBE_WORK_VOLUME_HEAL_MIN_GB: "0",
  });
  try {
    const store =
      `${harness.tmpDir}/home/Library/Application Support/com.apple.container`;
    await Deno.mkdir(`${store}/volumes/${WORK_VOLUME_NAME}`, {
      recursive: true,
    });
    await Deno.writeFile(
      `${store}/volumes/${WORK_VOLUME_NAME}/volume.img`,
      new Uint8Array(64 * 1024 * 1024),
    );

    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    assertEquals(
      await removedVolumes(harness),
      [],
      "a volume that cannot cover the shortfall must survive",
    );
    // The fresh-volume re-init never happened either.
    assertEquals(await initCount(harness), 1);
    const log = await runCoreLog(harness);
    assertStringIncludes(log, "[WORK_VOLUME_UNRECOVERED]");
    assertStringIncludes(log, "256 MB shortfall");
    assertStringIncludes(log, "the host's missing space is somewhere else");
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - the shortfall share a reset must return is an operator knob (Issue #2313)", async () => {
  // The same 256 MB shortfall and 64 MB volume, with the gate lowered to a
  // fifth: a host whose operator accepts partial recovery still resets.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_INIT_STDOUT: `VOLUME_TRIM_REFUSED ${TARGETS.work}`,
    STUB_DF_AVAIL_KB: String(15 * 1024 * 1024 - 256 * 1024),
    STUB_DF_TOTAL_KB: String(460 * 1024 * 1024),
    VIBE_HOST_DISK_LOW_FLOOR_GB: "15",
    VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
    VIBE_WORK_VOLUME_HEAL_MIN_GB: "0",
    VIBE_WORK_VOLUME_HEAL_SHORTFALL_PERCENT: "20",
  });
  try {
    const store =
      `${harness.tmpDir}/home/Library/Application Support/com.apple.container`;
    await Deno.mkdir(`${store}/volumes/${WORK_VOLUME_NAME}`, {
      recursive: true,
    });
    await Deno.writeFile(
      `${store}/volumes/${WORK_VOLUME_NAME}/volume.img`,
      new Uint8Array(64 * 1024 * 1024),
    );

    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    assertEquals(await removedVolumes(harness), [WORK_VOLUME_NAME]);
    assertStringIncludes(
      await runCoreLog(harness),
      `recreating ${WORK_VOLUME_NAME}`,
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a recreate that did not clear the floor is not repeated on an unchanged host (Issue #2313)", async () => {
  // The six-recreates-in-30-hours loop: each launch found the host below its
  // floor, recreated the volume, and left the host below its floor again.
  // The recorded reading is what stops the second one.
  const availKb = 15 * 1024 * 1024 - 32 * 1024;
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_INIT_STDOUT: `VOLUME_TRIM_REFUSED ${TARGETS.work}`,
    STUB_DF_AVAIL_KB: String(availKb),
    STUB_DF_TOTAL_KB: String(460 * 1024 * 1024),
    VIBE_HOST_DISK_LOW_FLOOR_GB: "15",
    VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
    // 16 MB is both the reset minimum and how far free space must move
    // before an unrecovered reading is stale.
    VIBE_WORK_VOLUME_HEAL_MIN_KB: String(16 * 1024),
  });
  try {
    await Deno.mkdir(`${harness.tmpDir}/home/.vibe-coder`, { recursive: true });
    // The previous launch's recreate left the host 8 MB from where it is now.
    await Deno.writeTextFile(
      `${harness.tmpDir}/home/.vibe-coder/work-volume-heal-unrecovered`,
      `${availKb - 8 * 1024}\n`,
    );
    const store =
      `${harness.tmpDir}/home/Library/Application Support/com.apple.container`;
    await Deno.mkdir(`${store}/volumes/${WORK_VOLUME_NAME}`, {
      recursive: true,
    });
    await Deno.writeFile(
      `${store}/volumes/${WORK_VOLUME_NAME}/volume.img`,
      new Uint8Array(64 * 1024 * 1024),
    );

    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    assertEquals(
      await removedVolumes(harness),
      [],
      "an unchanged host must not pay for the same recreate twice",
    );
    const log = await runCoreLog(harness);
    assertStringIncludes(log, "a previous recreate already left");
    assertStringIncludes(log, "[WORK_VOLUME_UNRECOVERED]");
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - free space that has actually moved retries the recreate (Issue #2313)", async () => {
  // The memory above is a record of one reading, not a permanent refusal: a
  // host whose free space has moved is a different host, so the reset runs.
  const availKb = 15 * 1024 * 1024 - 32 * 1024;
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_INIT_STDOUT: `VOLUME_TRIM_REFUSED ${TARGETS.work}`,
    STUB_DF_AVAIL_KB: String(availKb),
    STUB_DF_TOTAL_KB: String(460 * 1024 * 1024),
    VIBE_HOST_DISK_LOW_FLOOR_GB: "15",
    VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
    VIBE_WORK_VOLUME_HEAL_MIN_KB: String(16 * 1024),
  });
  try {
    await Deno.mkdir(`${harness.tmpDir}/home/.vibe-coder`, { recursive: true });
    // 64 MB away from the reading that failed: well past the 16 MB minimum.
    await Deno.writeTextFile(
      `${harness.tmpDir}/home/.vibe-coder/work-volume-heal-unrecovered`,
      `${availKb - 64 * 1024}\n`,
    );
    const store =
      `${harness.tmpDir}/home/Library/Application Support/com.apple.container`;
    await Deno.mkdir(`${store}/volumes/${WORK_VOLUME_NAME}`, {
      recursive: true,
    });
    await Deno.writeFile(
      `${store}/volumes/${WORK_VOLUME_NAME}/volume.img`,
      new Uint8Array(64 * 1024 * 1024),
    );

    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    assertEquals(await removedVolumes(harness), [WORK_VOLUME_NAME]);
    assertStringIncludes(
      await runCoreLog(harness),
      `recreating ${WORK_VOLUME_NAME}`,
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - the pre-build reset leaves a volume that cannot cover the shortfall alone (Issue #2313)", async () => {
  // The same decision on the pre-build path (Issue #2092), which measures the
  // volumes before the image build: 256 MB short, 64 MB held, nothing to gain.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_BUILD_EXIT: "1",
    STUB_BUILD_STDERR: "Error: failed to build",
    STUB_DF_AVAIL_KB: String(15 * 1024 * 1024 - 256 * 1024),
    STUB_DF_TOTAL_KB: String(460 * 1024 * 1024),
    VIBE_HOST_DISK_LOW_FLOOR_GB: "15",
    VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
    VIBE_WORK_VOLUME_HEAL_MIN_GB: "0",
  });
  try {
    const store =
      `${harness.tmpDir}/home/Library/Application Support/com.apple.container`;
    await Deno.mkdir(`${store}/volumes/${WORK_VOLUME_NAME}`, {
      recursive: true,
    });
    await Deno.writeFile(
      `${store}/volumes/${WORK_VOLUME_NAME}/volume.img`,
      new Uint8Array(64 * 1024 * 1024),
    );

    const outcome = await runLauncher(harness);
    assert(outcome.code !== 0, "the stubbed build must still fail");

    assertEquals(await removedVolumes(harness), []);
    const log = await runCoreLog(harness);
    assertEquals(log.includes("pre-build reset"), false, log);
    assertStringIncludes(log, "[WORK_VOLUME_UNRECOVERED]");
    assertStringIncludes(log, "the host's missing space is somewhere else");
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a host below its floor resets the work volume before the build, even one that fails (Issue #2092)", async () => {
  // GRQ-23: the build was failing every launch, the reset lives after the
  // volume init, and the init runs inside the image — so the host fell from
  // 24 GB free to 11 GB while loop.sh retried, and a human deleted the
  // volume. The measurement is made before the build now.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_BUILD_EXIT: "1",
    STUB_BUILD_STDERR: "Error: failed to build",
    STUB_DF_AVAIL_KB: String(15 * 1024 * 1024 - 32 * 1024),
    STUB_DF_TOTAL_KB: String(460 * 1024 * 1024),
    VIBE_HOST_DISK_LOW_FLOOR_GB: "15",
    VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
    VIBE_WORK_VOLUME_HEAL_MIN_GB: "0",
  });
  try {
    const store =
      `${harness.tmpDir}/home/Library/Application Support/com.apple.container`;
    await Deno.mkdir(`${store}/volumes/${WORK_VOLUME_NAME}`, {
      recursive: true,
    });
    await Deno.writeFile(
      `${store}/volumes/${WORK_VOLUME_NAME}/volume.img`,
      new Uint8Array(64 * 1024 * 1024),
    );

    const outcome = await runLauncher(harness);
    assert(outcome.code !== 0, "the stubbed build must still fail");

    assertEquals(await removedVolumes(harness), [WORK_VOLUME_NAME]);
    assert(
      await recorded(harness, "volume-create"),
      "recreated, not just removed",
    );
    const log = await runCoreLog(harness);
    assertStringIncludes(log, `pre-build reset of ${WORK_VOLUME_NAME}`);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a trim-refused host within its volume's own size of the floor resets it before the build (Issue #2253)", async () => {
  // GRQ-23 16:50Z: 430 MB above the floor with a 22 GB image over 6 GB of
  // live data; the pool drained minutes later and the cycle was lost.
  const floorKb = 15 * 1024 * 1024;
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_BUILD_EXIT: "1",
    STUB_BUILD_STDERR: "Error: failed to build",
    // 32 MB above the floor, under the 64 MB the image holds.
    STUB_DF_AVAIL_KB: String(floorKb + 32 * 1024),
    STUB_DF_TOTAL_KB: String(460 * 1024 * 1024),
    VIBE_HOST_DISK_LOW_FLOOR_GB: "15",
    VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
    VIBE_WORK_VOLUME_HEAL_MIN_GB: "0",
  });
  try {
    const store =
      `${harness.tmpDir}/home/Library/Application Support/com.apple.container`;
    await Deno.mkdir(`${store}/volumes/${WORK_VOLUME_NAME}`, {
      recursive: true,
    });
    await Deno.writeFile(
      `${store}/volumes/${WORK_VOLUME_NAME}/volume.img`,
      new Uint8Array(64 * 1024 * 1024),
    );
    // The previous launch's own reading: this runtime refused the trim.
    await Deno.mkdir(harness.logDir, { recursive: true });
    await Deno.writeTextFile(
      `${harness.logDir}/host-disk.json`,
      JSON.stringify({
        availableBytes: 1,
        totalBytes: 2,
        measuredAt: 0,
        path: store,
        workVolumeTrimRefused: true,
      }),
    );

    const outcome = await runLauncher(harness);
    assert(outcome.code !== 0, "the stubbed build must still fail");
    assertEquals(await removedVolumes(harness), [WORK_VOLUME_NAME]);
    const log = await runCoreLog(harness);
    assertStringIncludes(log, `pre-build reset of ${WORK_VOLUME_NAME}`);
    assertStringIncludes(log, "is within 64 MB of the claiming");
    assertStringIncludes(log, "Issue #2253");
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a trim-refused host within its volume's own size of the floor resets it when reusing the worker image", async () => {
  // GRQ-23 16:50Z: 430 MB above the floor with a 22 GB image over 6 GB of
  // live data; the pool drained minutes later and the cycle was lost.
  const floorKb = 15 * 1024 * 1024;
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    // 32 MB above the floor, under the 64 MB the image holds.
    STUB_DF_AVAIL_KB: String(floorKb + 32 * 1024),
    STUB_DF_TOTAL_KB: String(460 * 1024 * 1024),
    VIBE_HOST_DISK_LOW_FLOOR_GB: "15",
    VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
    VIBE_WORK_VOLUME_HEAL_MIN_GB: "0",
  });
  try {
    const store =
      `${harness.tmpDir}/home/Library/Application Support/com.apple.container`;
    await Deno.mkdir(`${store}/volumes/${WORK_VOLUME_NAME}`, {
      recursive: true,
    });
    await Deno.writeFile(
      `${store}/volumes/${WORK_VOLUME_NAME}/volume.img`,
      new Uint8Array(64 * 1024 * 1024),
    );
    // The previous launch's own reading: this runtime refused the trim.
    await Deno.mkdir(harness.logDir, { recursive: true });
    await Deno.writeTextFile(
      `${harness.logDir}/host-disk.json`,
      JSON.stringify({
        availableBytes: 1,
        totalBytes: 2,
        measuredAt: 0,
        path: store,
        workVolumeTrimRefused: true,
      }),
    );

    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);
    assertEquals(await buildCount(harness), 0);
    assert(await recorded(harness, "run"));
    assertEquals(await removedVolumes(harness), [WORK_VOLUME_NAME]);
    const order = await invocationOrder(harness);
    const removal = order.findIndex((step) =>
      /^volume-(rm|delete|remove)$/.test(step)
    );
    assert(removal >= 0 && removal < order.indexOf("run-init"), String(order));
    const log = await runCoreLog(harness);
    assertStringIncludes(log, `pre-launch reset of ${WORK_VOLUME_NAME}`);
    assertStringIncludes(log, "is within 64 MB of the claiming");
    assertStringIncludes(log, "Issue #2253");
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - the same margin on a runtime that honours the trim resets nothing (Issue #2253)", async () => {
  const floorKb = 15 * 1024 * 1024;
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_BUILD_EXIT: "1",
    STUB_BUILD_STDERR: "Error: failed to build",
    STUB_DF_AVAIL_KB: String(floorKb + 32 * 1024),
    STUB_DF_TOTAL_KB: String(460 * 1024 * 1024),
    VIBE_HOST_DISK_LOW_FLOOR_GB: "15",
    VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
    VIBE_WORK_VOLUME_HEAL_MIN_GB: "0",
  });
  try {
    const store =
      `${harness.tmpDir}/home/Library/Application Support/com.apple.container`;
    await Deno.mkdir(`${store}/volumes/${WORK_VOLUME_NAME}`, {
      recursive: true,
    });
    await Deno.writeFile(
      `${store}/volumes/${WORK_VOLUME_NAME}/volume.img`,
      new Uint8Array(64 * 1024 * 1024),
    );
    await Deno.mkdir(harness.logDir, { recursive: true });
    await Deno.writeTextFile(
      `${harness.logDir}/host-disk.json`,
      JSON.stringify({
        availableBytes: 1,
        totalBytes: 2,
        measuredAt: 0,
        path: store,
        workVolumeTrimRefused: false,
      }),
    );

    const outcome = await runLauncher(harness);
    assert(outcome.code !== 0, "the stubbed build must still fail");
    assertEquals(await removedVolumes(harness), []);
    assertEquals(
      (await runCoreLog(harness)).includes("pre-build reset"),
      false,
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a trim-refused host clear of the floor by more than its volume holds resets nothing (Issue #2253)", async () => {
  const floorKb = 15 * 1024 * 1024;
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_BUILD_EXIT: "1",
    STUB_BUILD_STDERR: "Error: failed to build",
    // 256 MB above the floor: more than the 64 MB image could allocate again.
    STUB_DF_AVAIL_KB: String(floorKb + 256 * 1024),
    STUB_DF_TOTAL_KB: String(460 * 1024 * 1024),
    VIBE_HOST_DISK_LOW_FLOOR_GB: "15",
    VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
    VIBE_WORK_VOLUME_HEAL_MIN_GB: "0",
  });
  try {
    const store =
      `${harness.tmpDir}/home/Library/Application Support/com.apple.container`;
    await Deno.mkdir(`${store}/volumes/${WORK_VOLUME_NAME}`, {
      recursive: true,
    });
    await Deno.writeFile(
      `${store}/volumes/${WORK_VOLUME_NAME}/volume.img`,
      new Uint8Array(64 * 1024 * 1024),
    );
    await Deno.mkdir(harness.logDir, { recursive: true });
    await Deno.writeTextFile(
      `${harness.logDir}/host-disk.json`,
      JSON.stringify({
        availableBytes: 1,
        totalBytes: 2,
        measuredAt: 0,
        path: store,
        workVolumeTrimRefused: true,
      }),
    );

    const outcome = await runLauncher(harness);
    assert(outcome.code !== 0, "the stubbed build must still fail");
    assertEquals(await removedVolumes(harness), []);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - above its floor nothing is reset before the build (Issue #2092)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_BUILD_EXIT: "1",
    STUB_BUILD_STDERR: "Error: failed to build",
    STUB_DF_AVAIL_KB: String(100 * 1024 * 1024),
    STUB_DF_TOTAL_KB: String(460 * 1024 * 1024),
    VIBE_HOST_DISK_LOW_FLOOR_GB: "15",
    VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
    VIBE_WORK_VOLUME_HEAL_MIN_GB: "0",
  });
  try {
    const store =
      `${harness.tmpDir}/home/Library/Application Support/com.apple.container`;
    await Deno.mkdir(`${store}/volumes/${WORK_VOLUME_NAME}`, {
      recursive: true,
    });
    await Deno.writeFile(
      `${store}/volumes/${WORK_VOLUME_NAME}/volume.img`,
      new Uint8Array(64 * 1024 * 1024),
    );

    const outcome = await runLauncher(harness);
    assert(outcome.code !== 0, "the stubbed build must still fail");
    assertEquals(await removedVolumes(harness), []);
    assertEquals(
      (await runCoreLog(harness)).includes("pre-build reset"),
      false,
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - volumes too small to hold the missing space are escalated, not destroyed (Issue #478)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_INIT_STDOUT: `VOLUME_TRIM_REFUSED ${TARGETS.work}`,
    VIBE_HOST_DISK_LOW_FLOOR_GB: "999999",
  });
  try {
    // A container store whose work volume holds a few kilobytes: the host's
    // space went somewhere else, so recreating it would achieve nothing.
    const store =
      `${harness.tmpDir}/home/Library/Application Support/com.apple.container`;
    await Deno.mkdir(`${store}/volumes/${WORK_VOLUME_NAME}`, {
      recursive: true,
    });
    await Deno.writeTextFile(
      `${store}/volumes/${WORK_VOLUME_NAME}/volume.img`,
      "small",
    );

    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    assertEquals(await removedVolumes(harness), []);
    assertStringIncludes(
      await runCoreLog(harness),
      "the host's missing space is somewhere else",
    );
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// The outcome record run.sh makes on its own way out (Issue #709)
// ---------------------------------------------------------------------------
//
// Under cron / launchd / Task Scheduler there is no supervisor, so run.sh
// records its own launcher outcome — and that record is what escalates. Two
// things it hands the recorder decide whether the resulting GitHub issue is
// actionable: permission to read the hostname, and the failing build's own
// log. Issue #709 is the report that arrived without either: it was titled
// `unknown-host`, said `Host: unknown`, and named no cause for the build
// failure it was reporting.

Deno.test("run.sh - lets the outcome recorder read the hostname, so its escalation names the machine (Issue #709)", async () => {
  const harness = await setupHarness(
    { STUB_IMAGE_INSPECT_EXIT: "0" },
    { denoStub: true },
  );
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    const args = await recorded(harness, "container-restart-backoff");
    assert(args, "run.sh must record its own launcher outcome");
    assert(
      args.includes("--allow-sys=hostname"),
      "without --allow-sys=hostname Deno.hostname() throws and every host " +
        `files its escalation as "unknown-host": ${args.join(" ")}`,
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a failed image build hands its own log to the outcome recorder (Issue #709)", async () => {
  const buildFailure = "Error: unable to prepare context: no such file or " +
    "directory";
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_BUILD_EXIT: "1",
    STUB_BUILD_STDERR: buildFailure,
  }, { denoStub: true });
  try {
    const outcome = await runLauncher(harness);
    assert(outcome.code !== 0, "a build that never succeeded must fail");

    const args = await recorded(harness, "container-restart-backoff");
    assert(args, "a failed build must still record its outcome");
    assert(
      args.includes("--launch-log"),
      `an image_build escalation with no evidence: ${args.join(" ")}`,
    );

    // The launcher deletes the build log on its way out; handing it over
    // before that deletion is the behaviour, not merely naming the path.
    const log = await recordedLaunchLog(harness);
    assert(log !== null, "the build log was deleted before it was reported");
    assertStringIncludes(log, buildFailure);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a build that succeeded is not quoted as failure evidence (Issue #709)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_BUILD_EXIT: "0",
  }, { denoStub: true });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    const args = await recorded(harness, "container-restart-backoff");
    assert(args, "run.sh must record its own launcher outcome");
    assertEquals(
      args.includes("--launch-log"),
      false,
      `a successful build must not be reported as a failure's log: ${
        args.join(" ")
      }`,
    );
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// The container start the runtime client refused (Issue #711)
// ---------------------------------------------------------------------------
//
// Issue #711 is the third report of the same shape: `Failure phase:
// container_start`, `Last launcher exit status: 125`, and not one word about
// why the runtime refused. The client's own explanation went to the console
// and nowhere else, so the escalation could not carry it. The launcher now
// keeps a copy of that stderr and hands it over as `--launch-log`, exactly as
// a failed build hands over its build log (Issue #709).

Deno.test("run.sh - a refused container start quotes the runtime client's own stderr (Issue #711)", async () => {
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
});

Deno.test("run.sh - the client's stderr reaches the console while the container is still running (Issue #711)", async () => {
  // Capturing the output must not take it away from the console, and must not
  // hold it back until the container exits: the container's output IS this
  // run's console, so an operator watching a launch has to see it as it is
  // produced. The stub prints its line and then stalls, so a console line read
  // before the launcher returns can only have been streamed.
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
    const deadline = Date.now() + 30_000;
    while (!console_.includes(line) && Date.now() < deadline) {
      const read = await Promise.race([
        reader.read(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000)),
      ]);
      if (read === null || read.done) break;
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
});

// ---------------------------------------------------------------------------
// The worker that stopped itself inside a container that started (Issue #1029)
// ---------------------------------------------------------------------------
//
// Issue #711 read exit 1 as "a container that started, so its output says
// nothing about the launch" and withheld the capture for it. Issue #1029 is
// what that costs: `aerx` failed nine consecutive runs in `worker_run` and the
// report carried the phase, the status and not one word of the worker's own
// account — which was sitting in this capture the whole time. #994, #995 and
// #996 are the same report from three more hosts; #945 is the same failure on
// a host running loop.sh, whose supervisor passes its cycle log
// unconditionally, and it named the cause.
//
// These two tests replace the Issue #711 assertion that the capture is
// withheld for exit 1. The behaviour it pinned is the defect.

Deno.test("run.sh - a worker that failed inside a started container is quoted as evidence (Issue #1029)", async () => {
  // Exit status 1 is the worker reporting its own bootstrap, config,
  // credential or loop failure — the lines saying which one are on the stream
  // this capture holds, so they are exactly what the escalation is about.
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
    assert(args, "run.sh must record its own launcher outcome");
    assert(
      args.includes("--launch-log"),
      `a worker_run escalation with no evidence: ${args.join(" ")}`,
    );

    // The launcher deletes the capture on its way out, so handing it over
    // while it is still readable — with the worker's own words in it — is the
    // behaviour, not naming the path.
    const log = await recordedLaunchLog(harness);
    assert(
      log !== null,
      "the run capture was deleted before the outcome was recorded",
    );
    assertStringIncludes(log, reason);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - the network-unavailable marker reaches the recorder (Issues #949, #1029)", async () => {
  // Issue #949 has the recorder classify an unreachable GitHub as "not this
  // host's fault" — and it reads that decision out of the log it is handed.
  // A launcher that hands over nothing can never make it, so every transient
  // outage climbs the failure ladder instead of re-probing at the base
  // cadence. That is how a host reaches nine consecutive failures over a link
  // that has since come back.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RUN_EXIT: "1",
    STUB_RUN_STDERR:
      `[run-worker] ${NETWORK_UNAVAILABLE_MARKER} — GitHub was unreachable ` +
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
});

Deno.test("run.sh - a launch that succeeded is never quoted as failure evidence (Issue #1029)", async () => {
  // The other half of the rule: a clean run has no failure for its output to
  // be the evidence of, and an alert is never filed for one anyway.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RUN_EXIT: "0",
    STUB_RUN_STDERR: "worker: nothing to do this cycle",
  }, { denoStub: true });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    const args = await recorded(harness, "container-restart-backoff");
    assert(args, "run.sh must record its own launcher outcome");
    assertEquals(
      args.includes("--launch-log"),
      false,
      `a successful launch must not be quoted as a failure: ${args.join(" ")}`,
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a failed launch records exactly one outcome (Issue #711)", async () => {
  // Bash runs an EXIT trap in asynchronous subshells too, so the launcher's
  // own background jobs — the watchdog, and the capture's drain guard — each
  // used to be able to run `on_exit` on their way out. That is not a tidiness
  // problem: the extra record was a status 0, which resets the consecutive
  // failure count the self-heal escalation is built on, and it deleted the
  // capture the real record was about to quote.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RUN_EXIT: "125",
    STUB_RUN_STDERR: "Error: no such image",
  }, { denoStub: true });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 125, outcome.stderr);

    const records = (await denoInvocationOrder(harness)).filter((command) =>
      command === "container-restart-backoff"
    );
    assertEquals(
      records.length,
      1,
      "one failed launch is one launcher outcome, never two",
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - carries no copy of the recorder's refused-start statuses (Issue #1029)", async () => {
  // The evidence rule is now one rule — a launch that failed hands its
  // capture over — so the launcher has no reason to know which statuses mean
  // "the runtime refused the start". That distinction still exists, once, in
  // CONTAINER_START_EXIT_CODES, where the recorder uses it to choose between
  // the container_start and worker_run phases. A copy reappearing here is the
  // special case coming back, and with it the empty worker_run reports
  // (#994, #995, #996, #1029) it produced.
  const source = executableLines(await Deno.readTextFile(RUN_SH), "bash")
    .join("\n");
  for (const status of CONTAINER_START_EXIT_CODES) {
    // Whole numbers only: a bound of 1250 seconds is not a copy of 125.
    assertEquals(
      new RegExp(`(?<!\\d)${status}(?!\\d)`).test(source),
      false,
      `run.sh must leave the refused-start statuses to the recorder, ` +
        `found ${status}`,
    );
  }
});

Deno.test("run.sh - the stderr capture leaves nothing behind in the temporary directory (Issue #711)", async () => {
  const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "0" });
  const tmp = `${harness.tmpDir}/tmp`;
  await Deno.mkdir(tmp, { recursive: true });
  harness.env.TMPDIR = tmp;
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    // The capture and the FIFO it streams through are both the launcher's, so
    // both go with it — a launcher that leaked a FIFO per launch would fill
    // the host it is meant to keep launching.
    const leftovers: string[] = [];
    for await (const entry of Deno.readDir(tmp)) leftovers.push(entry.name);
    assertEquals(leftovers, []);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - the stderr capture FIFO is private to this account (Issue #1299)", async () => {
  // `mktemp` gives the capture log 0600, but a FIFO created beside it takes
  // the umask instead — 0644 under the usual 022, which is world-readable.
  // Every byte the runtime client writes to stderr passes through it, and a
  // second reader is destructive as well as passive: bytes another process
  // consumes are bytes the capture never sees.
  const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "0" });
  const tmp = `${harness.tmpDir}/tmp`;
  await Deno.mkdir(tmp, { recursive: true });
  harness.env.TMPDIR = tmp;
  try {
    // Run under a permissive umask on purpose: a launcher that leaves the
    // mode to the umask is only distinguishable from one that sets it when
    // the umask would have allowed the wider mode through.
    const outcome = await runHarnessLauncher(
      harness,
      PERMISSIVE_UMASK_LAUNCHER,
    );
    assertEquals(outcome.code, 0, outcome.stderr);

    const modes = await runErrFifoModes(harness);
    assertEquals(
      modes.length,
      1,
      `capture FIFOs seen: ${JSON.stringify(modes)}`,
    );
    assertEquals(modes[0], "600", "the capture FIFO must be owner-only");
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Self-heal attribution (Issue #710)
// ---------------------------------------------------------------------------

/** The phase marker the launcher left behind, trimmed. */
async function launchPhase(harness: Harness): Promise<string> {
  const marker = await Deno.readTextFile(
    `${harness.tmpDir}/home/.vibe-coder/last-launch-phase`,
  );
  return marker.trim();
}

Deno.test("run.sh - attributes a failed volume init to volume preparation, not runtime detection (Issue #710)", async () => {
  // The reported alert: `Failure phase: runtime_detection` with exit status
  // 125, which only the runtime client produces. The volume init IS a
  // `run`, and it happens long after runtime detection succeeded.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_INIT_EXIT: "125",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 125, outcome.stderr);
    assertEquals(await launchPhase(harness), "volume_init");
    assertEquals(
      await recorded(harness, "run"),
      null,
      "the worker container must not start after a failed volume init",
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a clean launch still reaches the container_run phase (Issue #710)", async () => {
  const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "0" });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);
    assertEquals(await launchPhase(harness), "container_run");
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - the outcome recorder may read the hostname, so the alert can name the host (Issue #710)", async () => {
  // Issue #633 gave loop.sh `--allow-sys=hostname` for exactly this reason;
  // the launcher's own recorder (the cron/launchd path, where there is no
  // supervisor) was left without it, so every alert it filed was titled
  // `unknown-host` and said `Host: unknown`.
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
});

// --- The runtime's own volume-removal verb (Issue #731) --------------------
//
// `run.sh` hardcoded `volume delete`, which Podman does not have, and threw
// the error away with `2>&1 || true`: the volume survived, and the very next
// `volume create` failed with `volume with name vibe-work already exists` —
// a message describing neither the fault nor its cause. The verb now comes
// from the plan, and a removal that leaves the volume in place is reported.

Deno.test("run.sh - recreates a volume with the verb its runtime spells, never a hardcoded one (Issue #731)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_INIT_STDOUT: TRIM_REFUSED_STDOUT,
    VIBE_HOST_DISK_LOW_FLOOR_GB: "999999",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    // Which verb depends on the runtime this host probes — `volume rm` on
    // Docker and Podman, `volume delete` on Apple `container` — so what is
    // asserted is that the launcher used *a runtime's own* verb, with the
    // volume's name after it, and that the removal actually happened.
    const verbs = Object.values(CONTAINER_RUNTIMES).map((candidate) =>
      candidate.dialect.volumeRemoveArgs.join(" ")
    );
    const removals = (await invocationOrder(harness)).filter((invocation) =>
      invocation.startsWith("volume-") &&
      !["volume-inspect", "volume-create", "volume-ls"].includes(invocation)
    );
    assert(removals.length > 0, `no volume removal was recorded: ${verbs}`);
    for (const removal of removals) {
      assert(
        verbs.includes(removal.replace("volume-", "volume ")),
        `${removal} is no supported runtime's removal verb (${
          verbs.join(", ")
        })`,
      );
    }

    // The work volume alone: since Issue #2216 the approval store is not a
    // volume a disk reset may destroy, whatever its store measures.
    assertEquals(await removedVolumes(harness), [WORK_VOLUME_NAME]);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - names no volume verb of its own (Issue #731)", async () => {
  // The regression is a hardcoded verb, and a hardcoded verb is visible in
  // the source: every removal must go through the plan's `volume_remove_args`.
  const source = executableLines(
    await Deno.readTextFile(RUN_SH),
    "bash",
  ).join("\n");
  assertEquals(
    source.includes("volume delete"),
    false,
    "run.sh must not spell a removal verb itself",
  );
  assertEquals(
    source.includes("volume rm"),
    false,
    "run.sh must not spell a removal verb itself",
  );
  assertStringIncludes(source, '"${volume_remove_args[@]}"');
});

Deno.test("run.sh - a removal that leaves the volume in place is reported, not followed by a doomed create (Issue #731)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_INIT_STDOUT: TRIM_REFUSED_STDOUT,
    VIBE_HOST_DISK_LOW_FLOOR_GB: "999999",
    // The reported failure chain: the removal fails and the volume is still
    // there, so a `volume create` would fail with "already exists".
    STUB_VOLUME_DELETE_EXIT: "1",
    STUB_VOLUME_INSPECT_EXIT: "0",
  });
  try {
    const outcome = await runLauncher(harness);

    // The runtime's own words reach the operator, rather than /dev/null.
    assertStringIncludes(outcome.stderr, "could not remove volume");
    assertStringIncludes(outcome.stderr, WORK_VOLUME_NAME);
    const log = await runCoreLog(harness);
    assertStringIncludes(log, `removing ${WORK_VOLUME_NAME} failed`);
    // And the recovery says it did not recover, rather than claiming a fix.
    assertStringIncludes(log, "[WORK_VOLUME_UNRECOVERED]");

    // The worker still launches: a host that cannot claim must still run and
    // report (Issue #477).
    assert(await recorded(harness, "run"), "the worker must still start");
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - removing a volume that is not there is not a failure (Issue #731)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_INIT_STDOUT: TRIM_REFUSED_STDOUT,
    VIBE_HOST_DISK_LOW_FLOOR_GB: "999999",
    // The removal reports a failure, but the volume is gone — there was
    // nothing to remove, which is not a fault.
    STUB_VOLUME_DELETE_EXIT: "1",
    STUB_VOLUME_INSPECT_EXIT: "1",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    assertEquals(
      outcome.stderr.includes("could not remove volume"),
      false,
      `an absent volume must not be reported as a removal failure:\n${outcome.stderr}`,
    );
    assert(
      await recorded(harness, "volume-create"),
      "the recreate must go on to create the volume",
    );
    // A fresh volume is root-owned, so the init ran again.
    assertEquals(await initCount(harness), 2);
  } finally {
    await harness.cleanup();
  }
});

// --- A refused FITRIM is not, by itself, a work refusal (Issue #734) -------
//
// Report item 9 of #722: Podman refuses FITRIM on a named volume, and the
// refusal *appeared* to activate low-disk recovery. It does not: the heal
// needs the refusal **and** a host below its claiming floor, and the hard
// floor is a measurement of the host that no message can move. What the
// refusal does do is make the reading what it is — a runtime that cannot
// discard never gives the guest's freed blocks back — so any disk decision
// taken after one now says so, rather than leaving an unexplained refusal.

Deno.test("run.sh - a refused trim alone starts no recovery and stops no launch (Issue #734)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_INIT_STDOUT: TRIM_REFUSED_STDOUT,
    // Floors of zero: whatever this host has free is above them, so the only
    // thing that could act here is the refusal itself.
    VIBE_HOST_DISK_LOW_FLOOR_GB: "0",
    VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "0",
    VIBE_HOST_DISK_HARD_FLOOR_GB: "0",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    // Nothing was destroyed and nothing was recreated…
    assertEquals(await removedVolumes(harness), []);
    assertEquals(await initCount(harness), 1);
    // …and the launch went ahead.
    assert(await recorded(harness, "run"), "the worker must still start");
    assertEquals(
      outcome.stderr.includes("refusing to launch"),
      false,
      outcome.stderr,
    );

    // The refusal is still recorded as the fact it is.
    const log = await runCoreLog(harness);
    assertStringIncludes(log, "the runtime refused to trim");
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a disk refusal after a refused trim names the refusal (Issue #734)", async () => {
  // The reported host's real shape: the trim cannot return the space, so the
  // reading stays low and the floor fires on its own. An operator reading
  // "refusing to launch: N MB free" with no mention of the refused trim is
  // left with an unexplained work refusal.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_INIT_STDOUT: TRIM_REFUSED_STDOUT,
    VIBE_HOST_DISK_HARD_FLOOR_GB: "999999",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 1, outcome.stderr);

    assertStringIncludes(outcome.stderr, "hard floor");
    assertStringIncludes(outcome.stderr, "refused to trim");
    assertStringIncludes(outcome.stderr, WORK_VOLUME_NAME);
    const log = await runCoreLog(harness);
    assertStringIncludes(log, "refused launch");
    assertStringIncludes(log, "refused to trim");
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a disk reading with no refused trim says nothing about one (Issue #734)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    VIBE_HOST_DISK_HARD_FLOOR_GB: "999999",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 1, outcome.stderr);
    assertStringIncludes(outcome.stderr, "hard floor");
    assertEquals(
      outcome.stderr.includes("refused to trim"),
      false,
      `a host whose trim worked must not be told one was refused:\n${outcome.stderr}`,
    );
  } finally {
    await harness.cleanup();
  }
});

// --- The launcher names the floor that refused a claim (Issue #732) --------

Deno.test("run.sh - the disk reading names the claiming floor and where it came from (Issue #732)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    // A floor stated for this launch, so the origin is not "default".
    VIBE_HOST_DISK_LOW_FLOOR_GB: "1",
    VIBE_HOST_DISK_LOW_FLOOR_PERCENT: "1",
  });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    const log = await runCoreLog(harness);
    assertStringIncludes(log, "claiming floor");
    // The two terms, the filesystem they were taken against, and the knob
    // that set them — so a refused claim is self-explanatory.
    assertStringIncludes(log, "larger of 1 GB and 1% of");
    assertStringIncludes(log, "gb=env,percent=env");
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - an unconfigured host reports the default floor as default (Issue #732)", async () => {
  const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "0" });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    const log = await runCoreLog(harness);
    assertStringIncludes(log, "larger of 20 GB and 10% of");
    assertStringIncludes(log, "gb=default,percent=default");
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// The operator's private layer (Issue #980, parent #933)
// ---------------------------------------------------------------------------

Deno.test("run.sh - builds the operator's private layer after the standard image (Issue #980)", async () => {
  const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "1" });
  try {
    const directory = await declareContainerExtension(harness, {
      start: "start.sh",
    });
    const spec = {
      path: directory,
      containerfile: "Containerfile",
      start: "start.sh",
    };
    const extensionImage = await resolveContainerImageReference(REPO_ROOT, {
      containerExtension: spec,
    });

    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    // Two builds, in plan order: the standard image, then the layer.
    assertEquals(await buildCount(harness), 2);
    const standard = await recordedBuild(harness, 1);
    assert(standard, "the standard image must be built first");
    assertEquals(standard[standard.indexOf("--tag") + 1], IMAGE);
    assertEquals(standard.at(-1), `${REPO_ROOT}/container`);

    const layer = await recordedBuild(harness, 2);
    assert(layer, "the operator's layer must be built second");
    assertEquals(layer[0], "build");
    assertEquals(
      layer[layer.indexOf("--file") + 1],
      `${directory}/Containerfile`,
    );
    assertEquals(layer[layer.indexOf("--tag") + 1], extensionImage);
    // The layer names the tag the first build produced, exactly.
    assert(
      layer.includes(`VIBE_BASE_IMAGE=${IMAGE}`),
      `the layer must build FROM ${IMAGE}: ${layer.join(" ")}`,
    );
    assert(layer.includes("VIBE_EXTENSION_START=start.sh"));
    // The build context is the extension directory alone.
    assertEquals(layer.at(-1), directory);

    // ...and the container runs the layered tag, not the standard one.
    const run = await recorded(harness, "run");
    assert(run, `no container run was recorded: ${outcome.stderr}`);
    assertEquals(run.at(-1), extensionImage);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a failed standard build never reaches the extension build (Issue #980)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    STUB_BUILD_EXIT: "1",
  });
  try {
    await declareContainerExtension(harness);

    const outcome = await runLauncher(harness);
    assert(outcome.code !== 0, "a failed build must fail the launch");
    assertStringIncludes(outcome.stderr, "failed to build");

    // The layer builds `FROM` a tag that was never produced, so it must not
    // have been attempted — and nothing was launched.
    assertEquals(await buildCount(harness), 1);
    assertEquals(await recordedBuild(harness, 2), null);
    assertEquals(await recorded(harness, "run"), null);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a failed extension build fails the launch and starts nothing (Issue #980)", async () => {
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "1",
    // The standard build is the first invocation and succeeds; the layer is
    // the second, which is where the stub fails.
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
});

Deno.test("run.sh - an extension build that never returns is stopped, the builder healed and the build retried", async () => {
  if (!(await hasTimeoutCommand())) return;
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
    assert(await builderHealed(harness), `no builder heal: ${outcome.stderr}`);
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
});

Deno.test("run.sh - a Containerfile that is not FROM the standard image builds nothing (Issue #980)", async () => {
  const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "1" });
  try {
    await declareContainerExtension(harness, {
      containerfile: "FROM ubuntu:24.04\nRUN echo private\n",
    });

    const outcome = await runLauncher(harness);
    assert(outcome.code !== 0, "the launch must be refused");
    assertStringIncludes(outcome.stderr, "VIBE_BASE_IMAGE");
    // Refused while the plan was built: not one build ran, and nothing
    // started.
    assertEquals(await buildCount(harness), 0);
    assertEquals(await recorded(harness, "run"), null);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - no extension leaves the launch exactly as it was (Issue #980)", async () => {
  const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "1" });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);

    assertEquals(await buildCount(harness), 1);
    const build = await recordedBuild(harness, 1);
    assert(build, "the standard image must still be built");
    assertEquals(build[build.indexOf("--tag") + 1], IMAGE);
    const run = await recorded(harness, "run");
    assert(run, `no container run was recorded: ${outcome.stderr}`);
    assertEquals(run.at(-1), IMAGE);
  } finally {
    await harness.cleanup();
  }
});
