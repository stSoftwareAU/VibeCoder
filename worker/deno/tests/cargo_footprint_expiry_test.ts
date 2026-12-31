/** Cargo headroom follows the last week's builds, so a host can recover. */
import { assertEquals } from "@std/assert";
import {
  CARGO_BUILD_FOOTPRINT_FILE,
  CARGO_FOOTPRINT_WINDOW_MS,
  readCargoBuildFootprints,
  recordDurableCargoBuildFootprint,
} from "../lib/cargo_build_footprints.ts";
import {
  cargoBuildHeadroomBytes,
  EPHEMERAL_CARGO_HEADROOM_BYTES,
  MINIMUM_CARGO_HEADROOM_BYTES,
} from "../lib/heavy_build_gate.ts";

const GIB = 1024 ** 3;
const NOW = 1_798_000_000_000;
const DAY = 24 * 60 * 60_000;
const REPO = "/work/worktrees/s1/Repo";

async function withLogDir(body: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "cargo-expiry-" });
  try {
    await body(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const record = (dir: string, gib: number, measuredAt: number) =>
  recordDurableCargoBuildFootprint(dir, {
    repository: "Repo",
    bytes: gib * GIB,
    measuredAt,
  });

Deno.test("cargo headroom - a record from before readings expired stops counting after a week", async () => {
  await withLogDir(async (dir) => {
    await Deno.writeTextFile(
      `${dir}/${CARGO_BUILD_FOOTPRINT_FILE}`,
      JSON.stringify([{
        repository: "Repo",
        bytes: 78 * GIB,
        measuredAt: NOW,
      }]),
    );
    const last = NOW + CARGO_FOOTPRINT_WINDOW_MS;
    assertEquals(cargoBuildHeadroomBytes(REPO, dir, last), 78 * GIB);
    assertEquals(cargoBuildHeadroomBytes(undefined, dir, last), 78 * GIB);
    for (const checkout of [REPO, undefined]) {
      assertEquals(
        cargoBuildHeadroomBytes(checkout, dir, last + 1),
        EPHEMERAL_CARGO_HEADROOM_BYTES,
      );
    }
  });
});

Deno.test("cargo headroom - later small builds neither erase a current large one nor keep an old one", async () => {
  await withLogDir(async (dir) => {
    await record(dir, 60, NOW);
    for (let i = 1; i <= 30; i++) await record(dir, 2, NOW + i * 60_000);
    assertEquals(cargoBuildHeadroomBytes(REPO, dir, NOW + DAY), 60 * GIB);
    await record(dir, 2, NOW + 8 * DAY);
    assertEquals(readCargoBuildFootprints(dir)[0]?.bytes, 2 * GIB);
  });
});

Deno.test("cargo headroom - three small builds reserve less than the default, never below the minimum", async () => {
  for (
    const [gib, expected] of [
      [1, MINIMUM_CARGO_HEADROOM_BYTES],
      [10, 20 * GIB],
      [20, EPHEMERAL_CARGO_HEADROOM_BYTES],
    ] as const
  ) {
    await withLogDir(async (dir) => {
      await record(dir, gib, NOW);
      await record(dir, gib, NOW + 1);
      await record(dir, 0, NOW + 2); // No build ran: says nothing about size.
      assertEquals(
        cargoBuildHeadroomBytes(REPO, dir, NOW + 3),
        EPHEMERAL_CARGO_HEADROOM_BYTES,
      );
      await record(dir, gib, NOW + 3);
      assertEquals(cargoBuildHeadroomBytes(REPO, dir, NOW + 4), expected);
      // The host's own reclaim target stays at the default or more.
      assertEquals(
        cargoBuildHeadroomBytes(undefined, dir, NOW + 4),
        EPHEMERAL_CARGO_HEADROOM_BYTES,
      );
    });
  }
});
