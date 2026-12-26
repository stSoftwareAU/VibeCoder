/**
 * Tests for run.sh as a launcher: the egress sidecar and its network, and the
 * macOS idle-sleep assertion, against the recording stubs
 * `run_sh_launcher_test.ts` describes.
 *
 * Australian English spelling throughout (behaviour, colour, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  AGENT_STATE_VOLUME_NAME,
  APPROVAL_STATE_VOLUME_NAME,
  WORK_VOLUME_NAME,
} from "../lib/container_launch.ts";
import {
  type Harness,
  initCount,
  invocationOrder,
  recorded,
  removedVolumes,
  setupHarness,
  waitForRecord,
} from "./fixtures/launcher_harness.ts";
import { runLauncher, spawnLauncher } from "./fixtures/run_sh_launcher.ts";

/**
 * Check the sidecar's order from the `from`-th invocation on (Issue #4417).
 * The invocation log is cumulative across launches on one harness, so a retry
 * passes the count taken before it started.
 */
async function assertEgressSidecarOrder(
  harness: Harness,
  from = 0,
): Promise<void> {
  const order = (await invocationOrder(harness)).slice(from);
  const removed = order.indexOf("network-rm");
  const created = order.indexOf("network-create");
  const proxy = order.indexOf("run-proxy");
  const connect = order.indexOf("network-connect");
  const worker = order.lastIndexOf("run");
  assert(
    removed >= 0 && removed < created,
    `stale network was not removed first: ${order.join(",")}`,
  );
  assert(
    created < proxy,
    `network was not created before the proxy: ${order.join(",")}`,
  );
  assert(
    proxy < connect && connect < worker,
    `proxy was not connected before the worker: ${order.join(",")}`,
  );
  assert(
    order.lastIndexOf("network-rm") > worker,
    `network was not removed on exit: ${order.join(",")}`,
  );
  assert(
    order.lastIndexOf("rm") > worker,
    `proxy was not removed on exit: ${order.join(",")}`,
  );
  const log = await Deno.readTextFile(`${harness.logDir}/egress-proxy.log`);
  assertStringIncludes(log, "[EGRESS_PROXY] listening");
}

/** A tiny tree the launcher can pack. The proxy stub never reads the archive. */
async function tinyEgressBundle(): Promise<string> {
  const bundle = await Deno.makeTempDir({ prefix: "vibe_egress_bundle_" });
  await Deno.mkdir(`${bundle}/worker/deno`, { recursive: true });
  await Deno.writeTextFile(
    `${bundle}/worker/deno/egress_proxy_main.ts`,
    "export {};\n",
  );
  return bundle;
}

Deno.test("run.sh - creates the egress network before the proxy and the proxy before the worker (Issue #4047)", async () => {
  const bundle = await tinyEgressBundle();
  const harness = await setupHarness({
    STUB_INJECT_EGRESS_PLAN: "1",
    STUB_EGRESS_BUNDLE: bundle,
  }, { denoStub: true });
  try {
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);
    await assertEgressSidecarOrder(harness);
  } finally {
    await harness.cleanup();
    await Deno.remove(bundle, { recursive: true });
  }
});

Deno.test("run.sh - refuses an enforcing plan missing a network or proxy key (Issue #4047)", async () => {
  for (
    const key of ["network-create", "network-remove", "proxy-run", "proxy-stop"]
  ) {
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
});

Deno.test("run.sh - a failed egress network create does not start the worker (Issue #4047)", async () => {
  const bundle = await tinyEgressBundle();
  const harness = await setupHarness({
    STUB_INJECT_EGRESS_PLAN: "1",
    STUB_EGRESS_BUNDLE: bundle,
    STUB_NETWORK_CREATE_EXIT: "1",
  }, { denoStub: true });
  try {
    const outcome = await runLauncher(harness);
    assert(outcome.code !== 0, outcome.stderr);
    assertStringIncludes(outcome.stderr, "could not create the egress network");
    assertEquals(await recorded(harness, "run"), null);
    assertEquals(await recorded(harness, "run-proxy"), null);
  } finally {
    await harness.cleanup();
    await Deno.remove(bundle, { recursive: true });
  }
});

/**
 * Each way the egress sidecar fails before the worker starts (Issue #4417).
 * The proxy case exits at once and its logs never print the listening line,
 * so the launcher's poll gives up at "did not start listening".
 */
const SIDECAR_FAILURES: {
  label: string;
  env: Record<string, string>;
  refusal: string;
}[] = [
  {
    label: "network create refused",
    env: { STUB_NETWORK_CREATE_EXIT: "1" },
    refusal: "could not create the egress network",
  },
  {
    label: "proxy never listening",
    env: { STUB_PROXY_EXIT: "1", STUB_PROXY_LOGS: "[EGRESS_PROXY] booting" },
    refusal: "egress proxy did not start listening",
  },
  {
    label: "proxy not connected",
    env: { STUB_NETWORK_CONNECT_EXIT: "1" },
    refusal: "could not connect the egress proxy",
  },
];

/**
 * The environment of an egress-enforced launch (Issue #4417). Host disk is
 * pinned so two launches read the same free space and their worker argv can
 * be compared.
 */
function egressEnv(bundle: string): Record<string, string> {
  return {
    STUB_INJECT_EGRESS_PLAN: "1",
    STUB_EGRESS_BUNDLE: bundle,
    STUB_DF_TOTAL_KB: "500000000",
    STUB_DF_AVAIL_KB: "400000000",
  };
}

/**
 * Remove failure knobs from a harness, so the next launch on it runs clean
 * (Issue #4417). The launch environment is read at each spawn.
 */
function clearKnobs(harness: Harness, names: string[]): void {
  for (const name of names) delete harness.env[name];
}

/**
 * A worker `run` argv with only what is new on every launch by design
 * replaced (Issue #4417): the random container name and the `-net`/`-proxy`
 * names built from it, this harness's own temporary directory, and the
 * hard-kill epoch (launch time plus watchdog). Everything else - every mount,
 * flag, network value and environment name - is compared exactly.
 */
function workerArgvShape(args: string[], harness: Harness): string[] {
  const nameAt = args.indexOf("--name");
  const name = nameAt >= 0 ? args[nameAt + 1] ?? "" : "";
  return args.map((arg) => {
    let shaped = arg.split(harness.tmpDir).join("<TMP>");
    if (name !== "") shaped = shaped.split(name).join("<NAME>");
    return shaped.replace(
      /^VIBE_HARD_KILL_AT_EPOCH=\d+$/,
      "VIBE_HARD_KILL_AT_EPOCH=<EPOCH>",
    );
  });
}

/** The worker argv the last launch recorded, failing the test when none. */
async function lastWorkerRun(
  harness: Harness,
  label: string,
): Promise<string[]> {
  const run = await recorded(harness, "run");
  assert(run, `${label}: no worker run was recorded`);
  return run;
}

/**
 * The last launch's worker is on the network its plan gives it, and the
 * sidecar network that launch created is internal (Issue #4417). The worker's
 * `--network` is `<container>-net`, the name lib/container_launch.ts derives
 * for the internal network. The injected sidecar is `vibe-test-net`, so the
 * fixture checks the two by that convention rather than by name.
 */
async function assertWorkerOnInternalNetwork(
  harness: Harness,
  label: string,
): Promise<void> {
  const run = await lastWorkerRun(harness, label);
  const at = run.indexOf("--network");
  assert(at >= 0, `${label}: the worker run has no --network`);
  assertEquals(
    run[at + 1],
    `${run[run.indexOf("--name") + 1]}-net`,
    `${label}: the worker is not on the internal network its plan names`,
  );
  const create = await recorded(harness, "network-create");
  assert(
    create?.includes("--internal"),
    `${label}: the sidecar network was not created --internal: ${create}`,
  );
}

Deno.test("run.sh - a retry after the egress sidecar fails starts the worker with the argv a clean launch gets (Issue #4417)", async () => {
  for (const failure of SIDECAR_FAILURES) {
    const bundle = await tinyEgressBundle();
    const clean = await setupHarness(egressEnv(bundle), { denoStub: true });
    const harness = await setupHarness(
      { ...egressEnv(bundle), ...failure.env },
      { denoStub: true },
    );
    try {
      const baseline = await runLauncher(clean);
      assertEquals(baseline.code, 0, `${failure.label}: ${baseline.stderr}`);
      const cleanRun = await lastWorkerRun(clean, `${failure.label} (clean)`);

      const refused = await runLauncher(harness);
      assert(
        refused.code !== 0,
        `${failure.label}: the launch must be refused`,
      );
      assertStringIncludes(refused.stderr, failure.refusal);
      assert(
        !(await invocationOrder(harness)).includes("run"),
        `${failure.label}: a worker ran after the sidecar was refused`,
      );

      // The same harness and state; only the failure is cleared.
      clearKnobs(harness, Object.keys(failure.env));
      const from = (await invocationOrder(harness)).length;
      const retried = await runLauncher(harness);
      assertEquals(retried.code, 0, `${failure.label}: ${retried.stderr}`);
      await assertEgressSidecarOrder(harness, from);
      assertEquals(
        workerArgvShape(await lastWorkerRun(harness, failure.label), harness),
        workerArgvShape(cleanRun, clean),
        `${failure.label}: the retried worker argv differs from a clean launch`,
      );
    } finally {
      await clean.cleanup();
      await harness.cleanup();
      await Deno.remove(bundle, { recursive: true });
    }
  }
});

Deno.test("run.sh - a denied worker run and its clean retry both carry the clean launch's argv (Issue #4417)", async () => {
  const bundle = await tinyEgressBundle();
  const clean = await setupHarness(egressEnv(bundle), { denoStub: true });
  const harness = await setupHarness(
    { ...egressEnv(bundle), STUB_RUN_EXIT: "1" },
    { denoStub: true },
  );
  try {
    const baseline = await runLauncher(clean);
    assertEquals(baseline.code, 0, baseline.stderr);
    const cleanShape = workerArgvShape(
      await lastWorkerRun(clean, "clean launch"),
      clean,
    );

    const denied = await runLauncher(harness);
    assertEquals(denied.code, 1, denied.stderr);
    assertEquals(
      workerArgvShape(await lastWorkerRun(harness, "denied launch"), harness),
      cleanShape,
      "a denied worker run changed the argv the next launch is planned from",
    );

    clearKnobs(harness, ["STUB_RUN_EXIT"]);
    const retried = await runLauncher(harness);
    assertEquals(retried.code, 0, retried.stderr);
    assertEquals(
      workerArgvShape(await lastWorkerRun(harness, "retried launch"), harness),
      cleanShape,
      "the retried worker argv differs from a clean launch",
    );
  } finally {
    await clean.cleanup();
    await harness.cleanup();
    await Deno.remove(bundle, { recursive: true });
  }
});

Deno.test("run.sh - enforcement holds through a denied run and its retry, and the worker never starts with the sidecar down (Issue #4417)", async () => {
  const bundle = await tinyEgressBundle();
  const harness = await setupHarness(
    { ...egressEnv(bundle), STUB_RUN_EXIT: "1" },
    { denoStub: true },
  );
  const sidecarDown = await setupHarness(
    { ...egressEnv(bundle), STUB_NETWORK_CREATE_EXIT: "1" },
    { denoStub: true },
  );
  try {
    const denied = await runLauncher(harness);
    assertEquals(denied.code, 1, denied.stderr);
    await assertWorkerOnInternalNetwork(harness, "the denied launch");

    clearKnobs(harness, ["STUB_RUN_EXIT"]);
    const retried = await runLauncher(harness);
    assertEquals(retried.code, 0, retried.stderr);
    await assertWorkerOnInternalNetwork(harness, "the retried launch");

    // Negative control: the sidecar never comes up, on either attempt.
    for (let attempt = 1; attempt <= 2; attempt++) {
      const outcome = await runLauncher(sidecarDown);
      assert(outcome.code !== 0, `attempt ${attempt} must be refused`);
      assertStringIncludes(
        outcome.stderr,
        "could not create the egress network",
      );
    }
    assertEquals(
      await recorded(sidecarDown, "run"),
      null,
      "a worker ran with the sidecar down",
    );
    assertEquals(
      await recorded(sidecarDown, "run-proxy"),
      null,
      "a proxy started with its network down",
    );
    assertEquals(
      (await invocationOrder(sidecarDown)).filter((s) => s === "network-create")
        .length,
      2,
      "both attempts must have tried the network",
    );
  } finally {
    await harness.cleanup();
    await sidecarDown.cleanup();
    await Deno.remove(bundle, { recursive: true });
  }
});

Deno.test("run.sh - a failed egress sidecar and its retry leave the work volumes alone (Issue #4417)", async () => {
  const volumes = [
    WORK_VOLUME_NAME,
    APPROVAL_STATE_VOLUME_NAME,
    AGENT_STATE_VOLUME_NAME,
  ];
  for (const failure of SIDECAR_FAILURES) {
    const bundle = await tinyEgressBundle();
    const harness = await setupHarness(
      { ...egressEnv(bundle), ...failure.env },
      { denoStub: true },
    );
    try {
      const refused = await runLauncher(harness);
      assert(
        refused.code !== 0,
        `${failure.label}: the launch must be refused`,
      );
      // The volumes are ensured before the sidecar starts, so the refused
      // launch has already ensured every one of them.
      for (const volume of volumes) {
        assertStringIncludes(refused.stderr, `creating volume ${volume}`);
      }

      // The retry sees the volumes that now exist, as on a real host.
      clearKnobs(harness, Object.keys(failure.env));
      harness.env.STUB_VOLUME_INSPECT_EXIT = "0";
      const from = (await invocationOrder(harness)).length;
      const retried = await runLauncher(harness);
      assertEquals(retried.code, 0, `${failure.label}: ${retried.stderr}`);
      assertEquals(
        retried.stderr.includes("creating volume"),
        false,
        `${failure.label}: the retry recreated a work volume`,
      );
      const retryOrder = (await invocationOrder(harness)).slice(from);
      assertEquals(
        retryOrder.filter((s) => s === "volume-inspect").length,
        volumes.length,
        `${failure.label}: the retry did not ensure every volume`,
      );
      assertEquals(
        retryOrder.includes("volume-create"),
        false,
        `${failure.label}: the retry created a volume`,
      );

      const order = await invocationOrder(harness);
      assertEquals(
        order.filter((s) => /^volume-(rm|remove|delete)$/.test(s)).length,
        0,
        `${failure.label}: a volume delete ran`,
      );
      assertEquals(
        await removedVolumes(harness),
        [],
        `${failure.label}: a work volume was removed`,
      );
      assertEquals(
        await initCount(harness),
        2,
        `${failure.label}: the ownership init must run on both launches`,
      );
    } finally {
      await harness.cleanup();
      await Deno.remove(bundle, { recursive: true });
    }
  }
});

/** A stand-in caffeinate that records its arguments, then exits with `status`. */
async function installCaffeinateStub(harness: Harness, status: number) {
  const path = `${harness.tmpDir}/bin/caffeinate`;
  await Deno.writeTextFile(
    path,
    "#!/bin/sh\n" +
      'printf "%s\\0" "$@" > "$VIBE_STUB_RECORD/caffeinate.args"\n' +
      `exit ${status}\n`,
  );
  await Deno.chmod(path, 0o755);
}

Deno.test("run.sh - holds an idle-sleep assertion tied to its own PID (Issue #5738)", async () => {
  // GRQ-23 slept through its hourly runs: macOS idle sleep suspended the
  // container mid-run, so every run reached its deadline before the issue
  // scan. `caffeinate -i -w <launcher PID>` keeps the host awake for exactly
  // the launch's lifetime and ends by itself when the launcher does.
  const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "0" });
  try {
    await installCaffeinateStub(harness, 0);
    const child = spawnLauncher(harness);
    const output = await child.output();
    const stderr = new TextDecoder().decode(output.stderr);
    assertEquals(output.code, 0, stderr);
    await waitForRecord(harness, "caffeinate", () => stderr);
    assertEquals(await recorded(harness, "caffeinate"), [
      "-i",
      "-w",
      String(child.pid),
    ]);
    assertStringIncludes(
      new TextDecoder().decode(output.stdout) + stderr,
      "idle-sleep assertion",
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("run.sh - a failing caffeinate never changes the launch (Issue #5738)", async () => {
  // Best-effort: the assertion is a convenience, so a caffeinate that fails
  // must neither stop the launch nor change its exit status.
  const harness = await setupHarness({
    STUB_IMAGE_INSPECT_EXIT: "0",
    STUB_RUN_EXIT: "0",
  });
  try {
    await installCaffeinateStub(harness, 1);
    const outcome = await runLauncher(harness);
    assertEquals(outcome.code, 0, outcome.stderr);
    assert(await recorded(harness, "run"), "the container must still launch");
  } finally {
    await harness.cleanup();
  }
});

Deno.test({
  name:
    "run.sh - the real caffeinate assertion ends with the launcher (Issue #5738)",
  ignore: Deno.build.os !== "darwin",
  fn: async () => {
    // No stub: the host's own caffeinate runs, and must be gone once the
    // launcher has exited, so an owner's laptop sleeps normally between runs.
    const harness = await setupHarness({ STUB_IMAGE_INSPECT_EXIT: "0" });
    try {
      const child = spawnLauncher(harness);
      const output = await child.output();
      assertEquals(
        output.code,
        0,
        new TextDecoder().decode(output.stderr),
      );
      const pattern = `caffeinate -i -w ${child.pid}$`;
      let alive = true;
      for (let attempt = 0; attempt < 50 && alive; attempt++) {
        const probe = await new Deno.Command("pgrep", {
          args: ["-f", pattern],
          stdout: "null",
          stderr: "null",
        }).output();
        alive = probe.code === 0;
        if (alive) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assertEquals(alive, false, "caffeinate outlived the launcher");
    } finally {
      await harness.cleanup();
    }
  },
});
