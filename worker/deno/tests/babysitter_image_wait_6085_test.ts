/**
 * Issue #6085: a worker image the launcher has yet to build is a wait, not a
 * failed pass. A host with no worker image, or one that waits too long, still
 * fails. A rebuild is not suggested for an isolation refusal.
 */
import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import {
  babysitterChromiumSelfCheck,
  startBabysitterFailure,
} from "../commands/fleet_pr_babysitter.ts";
import {
  assessMissingImage,
  BABYSITTER_IMAGE_WAIT_MAX_MS,
  babysitterImageWaitFile,
} from "../lib/babysitter_image_wait.ts";
import {
  BabysitterFailure,
  BabysitterParked,
} from "../lib/babysitter_retry_state.ts";
import { buildContainerLaunchPlan } from "../lib/container_launch.ts";
import { PROVIDER_ISOLATION_FAILED_MARKER } from "../lib/failure_diagnosis.ts";
import {
  type BabysitterContainerDeps,
  BabysitterImagePark,
  checkBabysitterContainerChromium,
  preflightBabysitterContainer,
  runBabysitterRepairContainer,
} from "../lib/fleet_babysitter_container.ts";
import { launchInputs } from "./support/container_launch_fixture.ts";

const OLD_IMAGE = "vibe-coder:aaaaaaaaaaaa\n";

/** A host whose needed image is missing, and what its runtime lists instead. */
async function host(listing: string) {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "babysitter-image-6085-" }),
  );
  for (const name of ["clone", "scratch", "home", "key"]) {
    await Deno.mkdir(`${root}/${name}`);
  }
  const state = { present: false, exit: 0, stderr: "", spawned: 0 };
  const env = (name: string) =>
    ({ HOME: `${root}/home`, PATH: "/usr/bin" })[name];
  const deps: Partial<BabysitterContainerDeps> = {
    env,
    onPath: () => Promise.resolve(true),
    // No mounts and no egress: neither is what these tests are about.
    buildPlan: () => {
      const plan = buildContainerLaunchPlan(launchInputs(`${root}/pool`));
      return Promise.resolve({
        ...plan,
        mounts: [],
        runArgs: ["run", "--rm", plan.image],
        egressEnforced: false,
        proxyName: "",
      });
    },
    imageExists: () => Promise.resolve(state.present),
    listImages: () => Promise.resolve(listing),
    hostDiskAdmission: () =>
      Promise.resolve({ release: () => Promise.resolve() }),
    spawn: () => {
      state.spawned++;
      return Promise.resolve({
        success: state.exit === 0,
        code: state.exit,
        stdout: "<html></html>",
        stderr: state.stderr,
        timedOut: false,
      });
    },
    log: () => {},
  };
  return {
    state,
    deps,
    waitFile: babysitterImageWaitFile(env)!,
    check: () => checkBabysitterContainerChromium({ baseDir: root }, deps),
    repair: () =>
      runBabysitterRepairContainer({
        baseDir: root,
        clone: `${root}/clone`,
        scratch: `${root}/scratch`,
        privateKeyPath: `${root}/key/app.pem`,
        token: "synthetic-token",
      }, deps),
    root,
    cleanup: () => Deno.remove(root, { recursive: true }),
  };
}

Deno.test("Issue #6085: an image the launcher will build parks the self-check and the repair quietly, then clears", async () => {
  const h = await host(OLD_IMAGE);
  const saved = { log: console.log, warn: console.warn, error: console.error };
  const lines: string[] = [];
  try {
    console.log = (...args: unknown[]) => lines.push(`log ${args.join(" ")}`);
    console.warn = (...args: unknown[]) => lines.push(`warn ${args.join(" ")}`);
    console.error = (...args: unknown[]) =>
      lines.push(`error ${args.join(" ")}`);
    assertEquals(await babysitterChromiumSelfCheck(h.check), false);
    Object.assign(console, saved);
    assertEquals(lines.length, 1);
    assert(lines[0]!.startsWith("log "));
    assertStringIncludes(lines[0]!, "retried next pass");

    const parked = await assertRejects(h.repair, BabysitterImagePark);
    assertInstanceOf(startBabysitterFailure(parked), BabysitterParked);
    assertEquals(h.state.spawned, 0);

    // Setup is run by a person, so it still says to start the worker.
    await assertRejects(
      () => preflightBabysitterContainer({ baseDir: h.root }, h.deps),
      Error,
      "the worker image is not built",
    );

    await Deno.stat(h.waitFile);
    h.state.present = true;
    await h.check();
    await assertRejects(() => Deno.stat(h.waitFile), Deno.errors.NotFound);
  } finally {
    Object.assign(console, saved);
    await h.cleanup();
  }
});

Deno.test("Issue #6085: a host with no worker image is reported, not parked", async () => {
  for (const listing of ["", "alpine:3.20\nregistry.example/vibe-coder:1\n"]) {
    const h = await host(listing);
    try {
      for (const run of [h.check, h.repair]) {
        const error = await assertRejects(
          run,
          Error,
          "the worker image is not built",
        );
        assert(!(error instanceof BabysitterImagePark));
        const failure = startBabysitterFailure(error);
        assert(!(failure instanceof BabysitterParked));
        assertInstanceOf(failure, BabysitterFailure);
        assertEquals(failure.blockerClass, "capability");
      }
      await assertRejects(() => babysitterChromiumSelfCheck(h.check));
    } finally {
      await h.cleanup();
    }
  }
});

Deno.test("Issue #6085: the wait is bounded, and a further image change does not restart it", async () => {
  const dir = await Deno.makeTempDir();
  const start = 1_800_000_000_000;
  const at = (now: number, image = "vibe-coder:bbbbbbbbbbbb") =>
    assessMissingImage({
      runtime: "docker",
      image,
      runtimeEnv: {},
      stateFile: `${dir}/state/image-wait.json`,
      now,
      listImages: () => Promise.resolve(OLD_IMAGE),
    });
  try {
    assertEquals((await at(start)).wait, true);
    assertEquals(
      (await at(
        start + BABYSITTER_IMAGE_WAIT_MAX_MS - 1,
        "vibe-coder:cccccccccccc",
      )).wait,
      true,
    );
    const over = await at(
      start + BABYSITTER_IMAGE_WAIT_MAX_MS,
      "vibe-coder:cccccccccccc",
    );
    assertEquals(over.wait, false);
    assertStringIncludes(over.reason, "6 hours");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Issue #6085: an unreadable image listing is reported with its cause", async () => {
  const outcome = await assessMissingImage({
    runtime: "docker",
    image: "vibe-coder:bbbbbbbbbbbb",
    runtimeEnv: {},
    stateFile: undefined,
    now: 0,
    listImages: () => Promise.reject(new Error("the runtime is not running")),
  });
  assertEquals(outcome.wait, false);
  assertStringIncludes(outcome.reason, "the runtime is not running");
});

Deno.test("Issue #6085: the rebuild hint is left off an isolation refusal only", async () => {
  const h = await host("");
  try {
    h.state.present = true;
    h.state.exit = 1;
    h.state.stderr =
      `agent run failed: ${PROVIDER_ISOLATION_FAILED_MARKER} no namespace`;
    const refused = await assertRejects(h.repair, Error, "no namespace");
    assert(!refused.message.includes("rebuild it"));
    h.state.stderr = "unknown command";
    await assertRejects(
      h.repair,
      Error,
      "relaunch with ./run.sh to rebuild it",
    );
  } finally {
    await h.cleanup();
  }
});
