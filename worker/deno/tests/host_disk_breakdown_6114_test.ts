/**
 * What used the space, recorded when a run is parked for host disk (Issue
 * #6114). Sizes are synthetic throughout: no directory is walked and no host
 * figure is read.
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import { storeUsage } from "../commands/container_store_usage.ts";
import {
  BREAKDOWN_PARTS,
  type BreakdownProbes,
  type BreakdownSources,
  createBreakdownProbes,
  HostDiskBreakdown,
} from "../lib/host_disk_breakdown.ts";
import {
  HOST_DISK_AVAIL_ENV,
  HOST_DISK_TOTAL_ENV,
  HostDiskMonitor,
  parseHostDiskRefresh,
} from "../lib/host_disk.ts";
import {
  HOST_PARK_RECORD_FILE,
  hostParkDiskFacts,
  readHostParkRecord,
  recordHostParkOutcome,
} from "../lib/host_park_record.ts";

const GIB = 1_073_741_824;
const HOST = 460 * GIB;

const reading = (usedGb: number, totalBytes: number) => ({
  availableBytes: 1,
  usedBytes: usedGb * GIB,
  totalBytes,
});

/** Sources that all answer, with the container's layer at `layerGb()`. */
function sources(
  over: Partial<BreakdownSources> & { layerGb?: () => number } = {},
): BreakdownSources {
  const { layerGb = () => 12, ...rest } = over;
  return {
    workDir: "/work",
    monitoredRepos: [],
    hostTotalBytes: () => HOST,
    launcherStore: () => ({ images: 9 * GIB, measuredAt: 100 }),
    probe: (path) =>
      Promise.resolve(
        path === "/" ? reading(layerGb(), 500 * GIB) : reading(30, 504 * GIB),
      ),
    cargoRoot: () => Promise.resolve({ bytes: 6 * GIB, dirs: [], error: null }),
    scan: async (o) => {
      const bytes = await o.sizeOf!("/work/app/target");
      return {
        artefacts: { bytes: bytes ?? 0, count: 1, entries: [] },
        errors: [],
        truncated: false,
        // deno-lint-ignore no-explicit-any
      } as any;
    },
    sizeOf: () => Promise.resolve(4 * GIB),
    now: () => 160_000,
    ...rest,
  };
}

async function breakdownOf(s: BreakdownSources): Promise<string> {
  const b = new HostDiskBreakdown({
    probes: createBreakdownProbes(s),
    now: () => 0,
  });
  b.noteLow();
  await b.settled();
  return b.text!;
}

/** Probes that all read 1 GB, except those given. */
const probes = (over: Partial<BreakdownProbes> = {}): BreakdownProbes => ({
  ...Object.fromEntries(
    BREAKDOWN_PARTS.map((p) => [p, () => Promise.resolve({ bytes: GIB })]),
  ) as BreakdownProbes,
  ...over,
});

Deno.test("breakdown: growth in the container's own layer is named (Issue #6114)", async () => {
  let layer = 12;
  const made = createBreakdownProbes(sources({ layerGb: () => layer }));
  await Promise.resolve();
  layer = 74;
  const b = new HostDiskBreakdown({ probes: made, now: () => 0 });
  b.noteLow();
  await b.settled();
  assertEquals(
    b.text,
    "host disk used by: container layer 74.0 GB (image included, up 62.0 GB since this worker started) · " +
      "cargo root 6.0 GB · target caches 4.0 GB · work volume 30.0 GB · " +
      "image store 9.0 GB (on the host, by the launcher 1m 0s ago); measured 0s ago",
  );
});

Deno.test("breakdown: a part that cannot be measured is unknown, never 0 (Issue #6114)", async () => {
  const cases: [string, Partial<BreakdownSources>, string][] = [
    [
      "cargo root",
      {
        cargoRoot: () =>
          Promise.resolve({ bytes: 0, dirs: [], error: "du timed out" }),
      },
      "cargo root unknown (du timed out)",
    ],
    [
      "a target directory du could not size",
      { sizeOf: () => Promise.resolve(null) },
      "target caches unknown (1 of them could not be sized)",
    ],
    [
      "a probe that throws",
      { probe: () => Promise.reject(new Error("no df")) },
      "work volume unknown (no df)",
    ],
    [
      "nothing from the launcher",
      { launcherStore: () => undefined },
      "image store unknown (the launcher has not reported it)",
    ],
    [
      "a kind the launcher could not read",
      { launcherStore: () => ({ containers: GIB, measuredAt: 100 }) },
      "image store unknown (the launcher has not reported it)",
    ],
    [
      "df that measures the whole host",
      { probe: () => Promise.resolve(reading(400, HOST)) },
      "container layer unknown (the launcher has not reported it)",
    ],
  ];
  for (const [label, over, expected] of cases) {
    const text = await breakdownOf(sources(over));
    assertStringIncludes(text, expected, label);
    // A size directly after a part's name; the growth note may truly be 0.0.
    assertEquals(
      BREAKDOWN_PARTS.some((p) => text.includes(`${p} 0.0 GB`)),
      false,
      `${label}: ${text}`,
    );
  }
});

Deno.test("breakdown: on a runtime that shares the host's filesystem the launcher's figure names the layer (Issue #6114)", async () => {
  const text = await breakdownOf(sources({
    probe: () => Promise.resolve(reading(400, HOST)),
    launcherStore: () => ({ containers: 41 * GIB, measuredAt: 100 }),
  }));
  assertStringIncludes(text, "container layer 41.0 GB (on the host");
});

Deno.test("breakdown: a slow part times out as unknown and the rest are kept (Issue #6114)", async () => {
  const logged: string[] = [];
  const b = new HostDiskBreakdown({
    probes: probes({ "cargo root": () => new Promise(() => {}) }),
    timeoutMs: 20,
    log: (m) => logged.push(m),
  });
  b.noteLow();
  assertStringIncludes(b.text!, "cargo root unknown (still measuring)");
  // The bound is an unref'd timer, so the test holds the event loop itself.
  const hold = setInterval(() => {}, 5);
  await b.settled();
  clearInterval(hold);
  assertStringIncludes(b.text!, "cargo root unknown (not measured within");
  assertStringIncludes(b.text!, "work volume 1.0 GB");
  assertEquals(logged.length, 1);
});

Deno.test("breakdown: a stale figure is dropped before it is measured again (Issue #6114)", async () => {
  let t = 0;
  let calls = 0;
  const b = new HostDiskBreakdown({
    probes: probes({
      "cargo root": () => {
        calls++;
        return calls === 1
          ? Promise.resolve({ bytes: 2 * GIB })
          : Promise.reject(new Error("du failed"));
      },
    }),
    now: () => t,
    refreshMs: 600_000,
  });
  assertEquals(b.text, undefined);
  b.noteLow();
  await b.settled();
  t = 599_000;
  b.noteLow();
  assertEquals(calls, 1, "a recent breakdown stands");
  assertStringIncludes(b.text!, "cargo root 2.0 GB");
  t = 600_000;
  b.noteLow();
  assertStringIncludes(b.text!, "cargo root unknown (still measuring)");
  await b.settled();
  assertStringIncludes(b.text!, "cargo root unknown (du failed)");
});

/** A monitor on a separate work volume, below its floor. */
const lowMonitor = (onLow: () => void, log: (m: string) => void = () => {}) =>
  new HostDiskMonitor({
    workDir: "/work",
    env: (n) =>
      n === HOST_DISK_AVAIL_ENV
        ? String(5 * GIB)
        : n === HOST_DISK_TOTAL_ENV
        ? String(HOST)
        : undefined,
    probe: () => Promise.resolve(reading(1, 504 * GIB)),
    onLow,
    log,
  });

Deno.test("a slow or failing measurement still parks, and the record says what is known (Issue #6114)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const b = new HostDiskBreakdown({
      probes: probes({ "cargo root": () => new Promise(() => {}) }),
    });
    const monitor = lowMonitor(() => b.noteLow());
    // The verdict arrives although one measurement never will.
    assertEquals((await monitor.check()).level, "low");
    await new Promise((r) => setTimeout(r, 0));
    await recordHostParkOutcome(
      dir,
      {
        result: "failure",
        outcome: {
          kind: "no_pr",
          category: "host_disk",
          phase: "execute",
        },
      },
      hostParkDiskFacts(
        monitor.status,
        (t) => monitor.floorBytesFor(t),
        b.text,
      ),
    );
    const record = await readHostParkRecord(dir);
    assertEquals(record?.freeBytes, 5 * GIB);
    assertStringIncludes(
      record!.breakdown!,
      "container layer 1.0 GB · cargo root unknown (still measuring) · target caches 1.0 GB",
    );
    // A record from before this change still reads.
    const old = JSON.parse(
      await Deno.readTextFile(`${dir}/${HOST_PARK_RECORD_FILE}`),
    );
    delete old.breakdown;
    await Deno.writeTextFile(
      `${dir}/${HOST_PARK_RECORD_FILE}`,
      JSON.stringify(old),
    );
    assertEquals((await readHostParkRecord(dir))?.breakdown, undefined);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a breakdown that cannot start never changes the verdict (Issue #6114)", async () => {
  const logged: string[] = [];
  const monitor = lowMonitor(
    () => {
      throw new Error("cannot start");
    },
    (m) => logged.push(m),
  );
  assertEquals((await monitor.check()).level, "low");
  assertStringIncludes(logged.join("\n"), "cannot start");
});

Deno.test("the launcher's container-store reading is kept, and a malformed one costs only itself (Issue #6114)", () => {
  const base = { availableBytes: 5, totalBytes: 10, measuredAt: 7 };
  const parse = (containerStore: unknown) =>
    parseHostDiskRefresh(JSON.stringify({ ...base, containerStore }));
  assertEquals(parse({ images: 3, volumes: 0, measuredAt: 6 }), {
    ...base,
    containerStore: { images: 3, volumes: 0, measuredAt: 6 },
  });
  assertEquals(parse({ images: -1, containers: "2", measuredAt: 6 }), {
    ...base,
    containerStore: { measuredAt: 6 },
  });
  for (const bad of [null, "x", {}, { images: 3 }]) {
    assertEquals(parse(bad), base);
  }
});

Deno.test("container-store-usage: Docker and Podman are asked, and a part they do not name is unknown (Issue #6114)", async () => {
  const seen: string[][] = [];
  const result = await storeUsage(
    { runtime: "/usr/bin/docker" },
    (exe, args) => {
      seen.push([exe, ...args]);
      return Promise.resolve(
        "Images\t12.5GB\nContainers\t512MB\nBuild Cache\t3GB\nLocal Volumes\tn/a\n",
      );
    },
  );
  assertEquals(seen, [[
    "/usr/bin/docker",
    "system",
    "df",
    "--format",
    "{{.Type}}\t{{.Size}}",
  ]]);
  assertEquals(
    result.message,
    "images=12500000000 containers=512000000 volumes=unknown",
  );
});

Deno.test("container-store-usage: Apple's store is sized by directory, and one unreadable directory hides no other (Issue #6114)", async () => {
  const kb: Record<string, string | null> = {
    "/s/content": "10",
    "/s/snapshots": "5",
    "/s/containers": "7",
    "/s/volumes": null,
  };
  const run = (exe: string, args: string[]) => {
    assertEquals([exe, args[0]], ["du", "-sk"]);
    const size = kb[args[1]!];
    return Promise.resolve(size === null ? null : `${size}\t${args[1]}\n`);
  };
  const usage = (over: Record<string, string | null> = {}) => {
    Object.assign(kb, over);
    return storeUsage({ runtime: "container", "store-path": "/s" }, run);
  };
  assertEquals(
    (await usage()).message,
    `images=${15 * 1024} containers=${7 * 1024} volumes=unknown`,
  );
  // Half of the image figure is not an image figure.
  assertEquals(
    (await usage({ "/s/snapshots": null })).message,
    `images=unknown containers=${7 * 1024} volumes=unknown`,
  );
  assertEquals((await storeUsage({})).success, false);
  assertEquals((await storeUsage({ runtime: "lxc" })).success, false);
});
