/**
 * Tests for advisory_yanked_retention.ts (Issue #5717): the check on yanked
 * crates that the base and the candidate both keep. Fakes answer by input and
 * nothing touches the network. Each failure has a control in which the only
 * difference is the probed value made legal.
 */
import { assertEquals } from "@std/assert";
import {
  checkRetainedYankedCrates,
  retainedCrates,
  type RetentionSide,
  type YankedRetentionDeps,
} from "../lib/advisory_yanked_retention.ts";
import type { CrateIndexEntry } from "../lib/crates_sparse_index.ts";
import type { LockPackage } from "../lib/deno_lock_inventory.ts";
import type { RegistryVersionInfo } from "../lib/osv_advisory_scan.ts";

const NOW = new Date("2026-12-03T00:00:00.000Z");
/** 48 hours before NOW. */
const OLD = "2026-12-01T00:00:00.000Z";
/** 1 hour before NOW. */
const RECENT = "2026-12-02T23:00:00.000Z";
const SUM = "a".repeat(64);
const OTHER = "b".repeat(64);
const MIN_AGE = () => 24;
const RETAINED = [crate("smallvec", "1.6.0")];
/** The exposure tokens smallvec 1.6.0 has on both sides unless a test changes them. */
const EXPOSURE = ['["dependencies","app","smallvec"]'];
/** A token for a new dependency path to smallvec. */
const NEW_TOKEN = '["dependencies","tool","smallvec"]';

const NO_PATCH =
  "tracked registry finding (passes, not a clean scan): crates.io:smallvec@1.6.0 is yanked on crates.io and retained unchanged from the base with a verified checksum and unchanged exposure — no eligible replacement: no-patch, candidate none published n/a, eligible n/a, recheck 2026-12-10T00:00:00.000Z";

function crate(name: string, version: string): LockPackage {
  return { ecosystem: "crates.io", name, version };
}

/** A crates.io index answering by crate name; any other name rejects, naming it. */
function index(
  crates: Record<string, Record<string, CrateIndexEntry>>,
): YankedRetentionDeps["fetchCrateIndex"] {
  return (name) =>
    Object.hasOwn(crates, name)
      ? Promise.resolve(crates[name]!)
      : Promise.reject(new Error(`no fake index for ${name}`));
}

/** crates.io versions answering by crate name; any other name rejects, naming it. */
function versions(
  listed: Record<string, Record<string, RegistryVersionInfo>>,
): YankedRetentionDeps["fetchCrateVersions"] {
  return (name) =>
    Object.hasOwn(listed, name)
      ? Promise.resolve(listed[name]!)
      : Promise.reject(new Error(`no fake versions for ${name}`));
}

const noLookup: YankedRetentionDeps["fetchCrateVersions"] = () =>
  Promise.reject(new Error("unexpected crates.io versions lookup"));

const noNpmLookup: YankedRetentionDeps["fetchTimeData"] = () =>
  Promise.reject(new Error("unexpected npm time lookup"));

function deps(
  fetchCrateIndex: YankedRetentionDeps["fetchCrateIndex"],
  fetchCrateVersions: YankedRetentionDeps["fetchCrateVersions"] = noLookup,
): YankedRetentionDeps {
  return {
    // Keep ordinary fixtures complete; tests of contradictory feeds override
    // this dependency explicitly rather than using this fixture convenience.
    fetchCrateIndex: async (name) => {
      const entries = await fetchCrateIndex(name);
      if (fetchCrateVersions === noLookup) return entries;
      try {
        const listed = await fetchCrateVersions(name);
        return {
          ...Object.fromEntries(
            Object.entries(listed).map(([version, info]) => [
              version,
              { checksum: SUM, yanked: info.yanked },
            ]),
          ),
          ...entries,
        };
      } catch {
        return entries;
      }
    },
    fetchCrateVersions,
    fetchTimeData: noNpmLookup,
    now: NOW,
  };
}

/**
 * Both sides' facts for smallvec at `version`. Checksums default to SUM on both
 * sides and exposure to EXPOSURE; a null checksum or exposure is recorded as
 * absent (a null checksum is kept with no entry, as Cargo.lock would read it).
 */
function sides(
  version: string,
  base: string | null = SUM,
  candidate: string | null = SUM,
  exposure: { base?: string[] | null; candidate?: string[] | null } = {},
): { base: RetentionSide; candidate: RetentionSide } {
  const key = `smallvec@${version}`;
  const side = (
    checksum: string | null,
    tokens: string[] | null | undefined,
  ): RetentionSide => ({
    checksums: new Map([[key, checksum]]),
    exposure: tokens === null
      ? new Map()
      : new Map([[key, tokens ?? EXPOSURE]]),
  });
  return {
    base: side(base, exposure.base),
    candidate: side(candidate, exposure.candidate),
  };
}

const YANKED = index({
  smallvec: { "1.6.0": { checksum: SUM, yanked: true } },
});
const LISTED_1_6_0_YANKED = versions({
  smallvec: { "1.6.0": { publishedAt: OLD, yanked: true } },
});

Deno.test("retainedCrates keeps crates.io name@version pairs on both sides, de-duplicated and sorted", () => {
  const base: LockPackage[] = [
    crate("smallvec", "1.6.0"),
    crate("serde", "1.0.0"),
    crate("serde", "1.0.0"),
    crate("zeta", "0.1.0"),
    { ecosystem: "npm", name: "lodash", version: "4.17.20" },
  ];
  const candidate: LockPackage[] = [
    crate("zeta", "0.1.0"),
    crate("serde", "1.0.0"),
    crate("serde", "1.0.0"),
    crate("smallvec", "1.6.0"),
    crate("serde", "1.0.1"),
    crate("new", "2.0.0"),
    { ecosystem: "npm", name: "lodash", version: "4.17.20" },
  ];
  assertEquals(
    retainedCrates(base, candidate).map((p) =>
      `${p.ecosystem}:${p.name}@${p.version}`
    ),
    [
      "crates.io:serde@1.0.0",
      "crates.io:smallvec@1.6.0",
      "crates.io:zeta@0.1.0",
    ],
  );
});

Deno.test("an unyanked retained crate yields nothing and makes no replacement lookup", async () => {
  const r = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(index({ smallvec: { "1.6.0": { checksum: SUM, yanked: false } } })),
  );
  assertEquals(r, { failures: [], tracked: [] });
});

Deno.test("a yanked crate with no newer version is a tracked registry finding with no-patch", async () => {
  const r = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(YANKED, LISTED_1_6_0_YANKED),
  );
  assertEquals({ failures: [], tracked: [NO_PATCH] }, r);
});

Deno.test("a 48h-old compatible replacement past the minimum age fails naming it", async () => {
  const r = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(
      YANKED,
      versions({
        smallvec: {
          "1.6.0": { publishedAt: OLD, yanked: true },
          "1.6.1": { publishedAt: OLD, yanked: false },
        },
      }),
    ),
  );
  assertEquals(r, {
    failures: [
      "retained yanked crates.io:smallvec@1.6.0 has an eligible replacement 1.6.1 published 2026-12-01T00:00:00.000Z: update to it",
    ],
    tracked: [],
  });
});

Deno.test("a 1h-old compatible replacement is too young and tracked with its eligible time", async () => {
  const r = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(
      YANKED,
      versions({
        smallvec: {
          "1.6.0": { publishedAt: OLD, yanked: true },
          "1.6.1": { publishedAt: RECENT, yanked: false },
        },
      }),
    ),
  );
  assertEquals(r, {
    failures: [],
    tracked: [
      "tracked registry finding (passes, not a clean scan): crates.io:smallvec@1.6.0 is yanked on crates.io and retained unchanged from the base with a verified checksum and unchanged exposure — no eligible replacement: too-young, candidate 1.6.1 published 2026-12-02T23:00:00.000Z, eligible 2026-12-03T23:00:00.000Z, recheck 2026-12-03T23:00:00.000Z",
    ],
  });
});

Deno.test("a next-major-only replacement is tracked as incompatible", async () => {
  const r = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(
      YANKED,
      versions({
        smallvec: {
          "1.6.0": { publishedAt: OLD, yanked: true },
          "2.0.0": { publishedAt: OLD, yanked: false },
        },
      }),
    ),
  );
  assertEquals({
    failures: [],
    tracked: [
      "tracked registry finding (passes, not a clean scan): crates.io:smallvec@1.6.0 is yanked on crates.io and retained unchanged from the base with a verified checksum and unchanged exposure — no eligible replacement: incompatible, candidate 2.0.0 published 2026-12-01T00:00:00.000Z, eligible n/a, recheck 2026-12-10T00:00:00.000Z",
    ],
  }, r);
});

Deno.test("a yanked newer version is ignored, so it is tracked rather than offered as a replacement", async () => {
  const listing = (yanked: boolean) =>
    versions({
      smallvec: {
        "1.6.0": { publishedAt: OLD, yanked: true },
        "1.6.1": { publishedAt: OLD, yanked },
      },
    });
  const ignored = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(YANKED, listing(true)),
  );
  assertEquals(ignored, {
    failures: [],
    tracked: [
      "tracked registry finding (passes, not a clean scan): crates.io:smallvec@1.6.0 is yanked on crates.io and retained unchanged from the base with a verified checksum and unchanged exposure — no eligible replacement: incompatible, candidate 1.6.1 published 2026-12-01T00:00:00.000Z, eligible n/a, recheck 2026-12-10T00:00:00.000Z",
    ],
  });
  const control = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(YANKED, listing(false)),
  );
  assertEquals(control, {
    failures: [
      "retained yanked crates.io:smallvec@1.6.0 has an eligible replacement 1.6.1 published 2026-12-01T00:00:00.000Z: update to it",
    ],
    tracked: [],
  });
});

Deno.test("a prerelease is ignored as a replacement", async () => {
  const listing = (version: string) =>
    versions({
      smallvec: {
        "1.6.0": { publishedAt: OLD, yanked: true },
        [version]: { publishedAt: OLD, yanked: false },
      },
    });
  const ignored = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(YANKED, listing("1.6.1-rc.1")),
  );
  assertEquals(ignored, { failures: [], tracked: [NO_PATCH] });
  const control = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(YANKED, listing("1.6.1")),
  );
  assertEquals(control, {
    failures: [
      "retained yanked crates.io:smallvec@1.6.0 has an eligible replacement 1.6.1 published 2026-12-01T00:00:00.000Z: update to it",
    ],
    tracked: [],
  });
});

Deno.test("a retained yanked crate with no Cargo.lock checksum on the base fails identity", async () => {
  const r = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0", null, SUM),
    MIN_AGE,
    deps(YANKED),
  );
  assertEquals(r, {
    failures: [
      "retained yanked crates.io:smallvec@1.6.0 has no Cargo.lock checksum, so its identity cannot be verified",
    ],
    tracked: [],
  });
  const control = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0", SUM, SUM),
    MIN_AGE,
    deps(YANKED, LISTED_1_6_0_YANKED),
  );
  assertEquals(control, { failures: [], tracked: [NO_PATCH] });
});

Deno.test("a retained yanked crate with no Cargo.lock checksum on the candidate fails identity", async () => {
  const r = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0", SUM, null),
    MIN_AGE,
    deps(YANKED),
  );
  assertEquals(r, {
    failures: [
      "retained yanked crates.io:smallvec@1.6.0 has no Cargo.lock checksum, so its identity cannot be verified",
    ],
    tracked: [],
  });
  const control = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0", SUM, SUM),
    MIN_AGE,
    deps(YANKED, LISTED_1_6_0_YANKED),
  );
  assertEquals(control, { failures: [], tracked: [NO_PATCH] });
});

Deno.test("a retained yanked crate with different checksums on base and candidate fails identity", async () => {
  const r = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0", SUM, OTHER),
    MIN_AGE,
    deps(YANKED),
  );
  assertEquals(r, {
    failures: [
      "retained yanked crates.io:smallvec@1.6.0 has a different checksum on the base and the candidate",
    ],
    tracked: [],
  });
  const control = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0", SUM, SUM),
    MIN_AGE,
    deps(YANKED, LISTED_1_6_0_YANKED),
  );
  assertEquals(control, { failures: [], tracked: [NO_PATCH] });
});

Deno.test("a retained yanked crate whose checksum differs from the index fails as possible compromise", async () => {
  const r = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(index({ smallvec: { "1.6.0": { checksum: OTHER, yanked: true } } })),
  );
  assertEquals(r, {
    failures: [
      "retained yanked crates.io:smallvec@1.6.0 checksum does not match the crates.io index: possible compromise, escalate",
    ],
    tracked: [],
  });
  const control = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(YANKED, LISTED_1_6_0_YANKED),
  );
  assertEquals(control, { failures: [], tracked: [NO_PATCH] });
});

Deno.test("a retained yanked crate that adds a new exposure token on the candidate fails", async () => {
  const r = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0", SUM, SUM, { candidate: [...EXPOSURE, NEW_TOKEN] }),
    MIN_AGE,
    deps(YANKED, LISTED_1_6_0_YANKED),
  );
  assertEquals(r, {
    failures: [
      "retained yanked crates.io:smallvec@1.6.0 has new or increased exposure in the candidate",
    ],
    tracked: [],
  });
  const control = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(YANKED, LISTED_1_6_0_YANKED),
  );
  assertEquals(control, { failures: [], tracked: [NO_PATCH] });
});

Deno.test("a retained yanked crate whose candidate exposure is a subset of the base proceeds", async () => {
  const r = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0", SUM, SUM, {
      base: [...EXPOSURE, NEW_TOKEN],
      candidate: EXPOSURE,
    }),
    MIN_AGE,
    deps(YANKED, LISTED_1_6_0_YANKED),
  );
  assertEquals(r, { failures: [], tracked: [NO_PATCH] });
});

Deno.test("a retained yanked crate with no recorded exposure on either side fails rather than being compared", async () => {
  for (const exposure of [{ base: null }, { candidate: null }]) {
    const r = await checkRetainedYankedCrates(
      RETAINED,
      sides("1.6.0", SUM, SUM, exposure),
      MIN_AGE,
      deps(YANKED, LISTED_1_6_0_YANKED),
    );
    assertEquals(r, {
      failures: [
        "retained yanked crates.io:smallvec@1.6.0 has no recorded exposure, so its exposure cannot be compared",
      ],
      tracked: [],
    });
  }
  const control = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(YANKED, LISTED_1_6_0_YANKED),
  );
  assertEquals(control, { failures: [], tracked: [NO_PATCH] });
});

Deno.test("a crates.io index rejection fails the crate, naming the cause", async () => {
  const r = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(() => Promise.reject(new Error("connection reset by peer"))),
  );
  assertEquals(r, {
    failures: [
      "crates.io index lookup failed for crates.io:smallvec@1.6.0: connection reset by peer",
    ],
    tracked: [],
  });
});

Deno.test("a version the crates.io index has no record of fails", async () => {
  const r = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(index({ smallvec: { "1.6.1": { checksum: SUM, yanked: true } } })),
  );
  assertEquals(r, {
    failures: ["crates.io index has no record of crates.io:smallvec@1.6.0"],
    tracked: [],
  });
  const control = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(YANKED, LISTED_1_6_0_YANKED),
  );
  assertEquals(control, { failures: [], tracked: [NO_PATCH] });
});

Deno.test("a replacement lookup rejection fails the crate, naming the cause", async () => {
  const r = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(YANKED, () => Promise.reject(new Error("crates.io returned 503"))),
  );
  assertEquals(r, {
    failures: [
      "replacement lookup failed for retained yanked crates.io:smallvec@1.6.0: crates.io returned 503",
    ],
    tracked: [],
  });
  const control = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(YANKED, LISTED_1_6_0_YANKED),
  );
  assertEquals(control, { failures: [], tracked: [NO_PATCH] });
});

Deno.test("a pinned version that is not semver cannot be confirmed", async () => {
  const r = await checkRetainedYankedCrates(
    [crate("smallvec", "1.6")],
    sides("1.6"),
    MIN_AGE,
    deps(
      index({ smallvec: { "1.6": { checksum: SUM, yanked: true } } }),
      versions({ smallvec: {} }),
    ),
  );
  assertEquals(r, {
    failures: [
      "cannot confirm whether retained yanked crates.io:smallvec@1.6 has an eligible replacement: version is not semver",
    ],
    tracked: [],
  });
  const control = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(YANKED, LISTED_1_6_0_YANKED),
  );
  assertEquals(control, { failures: [], tracked: [NO_PATCH] });
});

Deno.test("a compatible replacement with an unknown publication date cannot be confirmed", async () => {
  const listing = (publishedAt: string) =>
    versions({
      smallvec: {
        "1.6.0": { publishedAt: OLD, yanked: true },
        "1.6.1": { publishedAt, yanked: false },
      },
    });
  const r = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(YANKED, listing("not-a-date")),
  );
  assertEquals(r, {
    failures: [
      "cannot confirm whether retained yanked crates.io:smallvec@1.6.0 has an eligible replacement: compatibility or publication date unknown for 1.6.1",
    ],
    tracked: [],
  });
  const control = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(YANKED, listing(OLD)),
  );
  assertEquals(control, {
    failures: [
      "retained yanked crates.io:smallvec@1.6.0 has an eligible replacement 1.6.1 published 2026-12-01T00:00:00.000Z: update to it",
    ],
    tracked: [],
  });
});

Deno.test("an older unyanked release is not proof of no eligible replacement", async () => {
  const r = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(
      YANKED,
      versions({
        smallvec: {
          "1.6.0": { publishedAt: OLD, yanked: true },
          "1.5.1": { publishedAt: OLD, yanked: false },
        },
      }),
    ),
  );
  assertEquals(r, {
    failures: [
      "cannot confirm whether retained yanked crates.io:smallvec@1.6.0 has an eligible replacement: Cargo requirements not resolved for older version 1.5.1",
    ],
    tracked: [],
  });
});

Deno.test("an omitted index version or inconsistent yank flag cannot qualify retention", async () => {
  const listings: Record<string, RegistryVersionInfo>[] = [
    { "1.6.0": { publishedAt: OLD, yanked: true } },
    {
      "1.6.0": { publishedAt: OLD, yanked: false },
      "1.6.1": { publishedAt: OLD, yanked: true },
    },
  ];
  for (const listed of listings) {
    const r = await checkRetainedYankedCrates(
      RETAINED,
      sides("1.6.0"),
      MIN_AGE,
      {
        ...deps(YANKED, versions({ smallvec: listed })),
        fetchCrateIndex: index({
          smallvec: {
            "1.6.0": { checksum: SUM, yanked: true },
            "1.6.1": { checksum: SUM, yanked: true },
          },
        }),
      },
    );
    assertEquals(r, {
      failures: [
        "cannot confirm whether retained yanked crates.io:smallvec@1.6.0 has an eligible replacement: versions listing disagrees with crates.io index",
      ],
      tracked: [],
    });
  }
});
