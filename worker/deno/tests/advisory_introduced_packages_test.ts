/**
 * Tests for advisory_introduced_packages.ts — the registry check of package
 * versions a pull request introduces (Issue #5717).
 */
import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  checkIntroducedPackages,
  type IntroducedPackageDeps,
  introducedPackages,
} from "../lib/advisory_introduced_packages.ts";
import type { LockPackage } from "../lib/deno_lock_inventory.ts";

const NOW = new Date("2026-12-03T00:00:00.000Z");
const hoursBefore = (h: number): string =>
  new Date(NOW.getTime() - h * 3_600_000).toISOString();

const crate = (name: string, version: string): LockPackage => ({
  ecosystem: "crates.io",
  name,
  version,
});
const npm = (name: string, version: string): LockPackage => ({
  ecosystem: "npm",
  name,
  version,
});

function fakeDeps(
  crates: Record<
    string,
    Record<string, { publishedAt: string; yanked: boolean }>
  > = {},
  times: Record<string, Record<string, string>> = {},
): IntroducedPackageDeps {
  return {
    now: NOW,
    fetchCrateVersions: (name) => {
      return name in crates
        ? Promise.resolve(crates[name]!)
        : Promise.reject(new Error("crates.io down"));
    },
    fetchTimeData: (name) => {
      return name in times
        ? Promise.resolve(times[name]!)
        : Promise.reject(new Error("registry down"));
    },
  };
}

Deno.test("introducedPackages returns candidate versions not on the base, de-duplicated and sorted", () => {
  const base = [crate("a", "1.0.0"), npm("b", "1.0.0")];
  const candidate = [
    npm("z", "1.0.0"),
    crate("a", "1.0.0"),
    crate("a", "1.1.0"),
    npm("z", "1.0.0"),
    npm("b", "1.0.0"),
  ];
  assertEquals(introducedPackages(base, candidate), [
    crate("a", "1.1.0"),
    npm("z", "1.0.0"),
  ]);
  assertEquals(introducedPackages(candidate, candidate), []);
});

Deno.test("a version bump of an existing package name is introduced", () => {
  assertEquals(
    introducedPackages([crate("a", "1.0.0")], [crate("a", "1.0.1")]),
    [crate("a", "1.0.1")],
  );
});

Deno.test("an old, unyanked crate qualifies", async () => {
  const deps = fakeDeps({
    a: { "1.0.0": { publishedAt: hoursBefore(48), yanked: false } },
  });
  assertEquals(
    await checkIntroducedPackages([crate("a", "1.0.0")], () => 24, deps),
    [],
  );
});

Deno.test("a crate younger than the minimum age fails with the eligibility time", async () => {
  const deps = fakeDeps({
    a: { "1.0.0": { publishedAt: hoursBefore(1), yanked: false } },
  });
  assertEquals(
    await checkIntroducedPackages([crate("a", "1.0.0")], () => 24, deps),
    [
      `newly introduced crates.io:a@1.0.0 is younger than the 24h minimum dependency age: published ${
        hoursBefore(1)
      }, eligible ${hoursBefore(-23)}`,
    ],
  );
});

Deno.test("a release published exactly the minimum age ago passes", async () => {
  const deps = fakeDeps({
    a: { "1.0.0": { publishedAt: hoursBefore(24), yanked: false } },
  });
  assertEquals(
    await checkIntroducedPackages([crate("a", "1.0.0")], () => 24, deps),
    [],
  );
});

Deno.test("a yanked crate fails even with no age requirement", async () => {
  const deps = fakeDeps({
    a: { "1.0.0": { publishedAt: hoursBefore(500), yanked: true } },
  });
  for (const hours of [24, 0, null]) {
    assertEquals(
      await checkIntroducedPackages([crate("a", "1.0.0")], () => hours, deps),
      ["crates.io:a@1.0.0 is yanked on crates.io"],
    );
  }
});

Deno.test("a rejected lookup fails closed naming the cause", async () => {
  assertEquals(
    await checkIntroducedPackages([crate("a", "1.0.0")], () => 24, fakeDeps()),
    ["registry lookup failed for crates.io:a@1.0.0: crates.io down"],
  );
});

Deno.test("a version absent from the registry data fails closed", async () => {
  const deps = fakeDeps({
    a: { "9.9.9": { publishedAt: hoursBefore(48), yanked: false } },
  });
  assertEquals(
    await checkIntroducedPackages([crate("a", "1.0.0")], () => 24, deps),
    ["registry has no record of crates.io:a@1.0.0"],
  );
});

Deno.test("an unparseable publication time fails closed when an age is required", async () => {
  const deps = fakeDeps({}, { p: { "1.0.0": "not-a-date" } });
  assertEquals(
    await checkIntroducedPackages([npm("p", "1.0.0")], () => 24, deps),
    [
      "registry publication time for npm:p@1.0.0 is not a valid timestamp",
    ],
  );
});

Deno.test("npm with no age requirement is not looked up", async () => {
  for (const hours of [null, 0]) {
    const deps = fakeDeps();
    assertEquals(
      await checkIntroducedPackages([npm("p", "1.0.0")], () => hours, deps),
      [],
    );
  }
});

Deno.test("a young npm package fails while an older version of the same name passes", async () => {
  const deps = fakeDeps({}, {
    p: { "1.0.0": hoursBefore(1), "1.0.1": hoursBefore(100) },
  });
  const reasons = await checkIntroducedPackages(
    [npm("p", "1.0.1"), npm("p", "1.0.0")],
    () => 24,
    deps,
  );
  assertEquals(reasons.length, 1);
  assertEquals(
    reasons[0]!.startsWith(
      "newly introduced npm:p@1.0.0 is younger than the 24h minimum dependency age",
    ),
    true,
  );
});

Deno.test("free text in the cause is scrubbed onto one line", async () => {
  const deps = fakeDeps();
  deps.fetchCrateVersions = () => Promise.reject(new Error("bad\nline"));
  const [reason] = await checkIntroducedPackages(
    [crate("a", "1.0.0")],
    () => 24,
    deps,
  );
  assertEquals(reason!.includes("\n"), false);
});

Deno.test("a young introduced version that is a security fix is admitted and reported; others still fail", async () => {
  const deps = fakeDeps({
    a: { "1.0.1": { publishedAt: hoursBefore(1), yanked: false } },
    b: { "2.0.1": { publishedAt: hoursBefore(1), yanked: false } },
  });
  const admitted: string[] = [];
  const reasons = await checkIntroducedPackages(
    [crate("a", "1.0.1"), crate("b", "2.0.1")],
    () => 24,
    deps,
    {
      exemption: (pkg) =>
        Promise.resolve(
          pkg.name === "a"
            ? { kind: "yanked-replacement", replaced: ["1.0.0"] }
            : null,
        ),
      admitted,
    },
  );
  assertEquals(reasons.length, 1);
  assertStringIncludes(reasons[0]!, "newly introduced crates.io:b@2.0.1");
  assertEquals(admitted, [
    "admitted inside the 24h minimum dependency age: crates.io:a@1.0.1 replaces yanked 1.0.0, so it skips the release-age quarantine as a yanked-release replacement",
  ]);
});

Deno.test("a security fix that is itself yanked still fails", async () => {
  const deps = fakeDeps({
    a: { "1.0.1": { publishedAt: hoursBefore(1), yanked: true } },
  });
  const reasons = await checkIntroducedPackages(
    [crate("a", "1.0.1")],
    () => 24,
    deps,
    {
      exemption: () =>
        Promise.resolve({ kind: "advisory-fix", advisories: ["RUSTSEC-1"] }),
    },
  );
  assertEquals(reasons, ["crates.io:a@1.0.1 is yanked on crates.io"]);
});
