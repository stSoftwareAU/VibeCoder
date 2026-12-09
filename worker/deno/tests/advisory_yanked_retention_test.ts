/**
 * Tests for advisory_yanked_retention.ts (Issue #5717): the check on yanked
 * crates that the base and the candidate both keep. Fakes answer by input and
 * nothing touches the network. Each failure has a control in which the only
 * difference is the probed value made legal.
 */
import { assertEquals, assertStringIncludes } from "@std/assert";
import { parseManifestRequirements } from "../lib/cargo_requirements.ts";
import {
  checkRetainedYankedCrates,
  type RequirementEvidence,
  retainedCrates,
  type RetentionSide,
  type YankedRetentionDeps,
} from "../lib/advisory_yanked_retention.ts";
import type { CargoDependent } from "../lib/cargo_lock_inventory.ts";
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
              {
                checksum: SUM,
                yanked: info.yanked,
                dependencies: [],
                features: {},
              },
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

const manifestOf = (requirement: string) =>
  parseManifestRequirements(
    `[package]\nname = "app"\n[dependencies]\nsmallvec = ${requirement}\n`,
  );
/** The lockfile's dependents of smallvec 1.6.0: one repository crate, `app`. */
const APP: RequirementEvidence["dependents"] = new Map([[
  "smallvec@1.6.0",
  [{ name: "app", version: "0.1.0", origin: "path" as const }],
]]); /** No other crate is locked, so a candidate that needs a dependency is unknown. */
const NO_LOCKED: RequirementEvidence["locked"] = new Map();
/** The evidence of a repository crate `app` that asks smallvec for `requirement`. */
const evidenceFor = (requirement: string): RequirementEvidence => ({
  dependents: APP,
  manifests: [manifestOf(requirement)],
  locked: NO_LOCKED,
});
const EVIDENCE_1 = evidenceFor('"1"');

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
    EVIDENCE_1,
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
    EVIDENCE_1,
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
    EVIDENCE_1,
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
    EVIDENCE_1,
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
    EVIDENCE_1,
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
    EVIDENCE_1,
  );
  assertEquals(ignored, { failures: [], tracked: [NO_PATCH] });
  const control = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(YANKED, listing("1.6.1")),
    EVIDENCE_1,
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
    EVIDENCE_1,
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
    EVIDENCE_1,
  );
  assertEquals(control, {
    failures: [
      "retained yanked crates.io:smallvec@1.6.0 has an eligible replacement 1.6.1 published 2026-12-01T00:00:00.000Z: update to it",
    ],
    tracked: [],
  });
});

/** smallvec 1.6.0 is yanked; 1.5.1 is an older unyanked release of age `publishedAt`. */
const olderListing = (publishedAt: string) =>
  versions({
    smallvec: {
      "1.6.0": { publishedAt: OLD, yanked: true },
      "1.5.1": { publishedAt, yanked: false },
    },
  });
const UNRESOLVED_1_5_1 =
  "cannot confirm whether retained yanked crates.io:smallvec@1.6.0 has an eligible replacement: Cargo requirements not resolved for candidate 1.5.1: ";

Deno.test("an older unyanked release is unknown while no Cargo requirements are given", async () => {
  const r = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(YANKED, olderListing(OLD)),
  );
  assertEquals(r, {
    failures: [`${UNRESOLVED_1_5_1}no Cargo requirements given`],
    tracked: [],
  });
});

Deno.test("a newer release is unknown while no Cargo requirements are given, and is judged by the requirement once they are", async () => {
  const listing = versions({
    smallvec: {
      "1.6.0": { publishedAt: OLD, yanked: true },
      "1.6.1": { publishedAt: OLD, yanked: false },
    },
  });
  const run = (evidence?: RequirementEvidence) =>
    checkRetainedYankedCrates(
      RETAINED,
      sides("1.6.0"),
      MIN_AGE,
      deps(YANKED, listing),
      evidence,
    );
  // The pinned version's major and minor do not make 1.6.1 eligible.
  assertEquals(await run(), {
    failures: [
      "cannot confirm whether retained yanked crates.io:smallvec@1.6.0 has an eligible replacement: Cargo requirements not resolved for candidate 1.6.1: no Cargo requirements given",
    ],
    tracked: [],
  });
  // An exact requirement excludes it; a caret requirement allows it.
  assertEquals((await run(evidenceFor('"=1.6.0"'))).failures, []);
  assertEquals((await run(evidenceFor('"1"'))).failures, [
    "retained yanked crates.io:smallvec@1.6.0 has an eligible replacement 1.6.1 published 2026-12-01T00:00:00.000Z: update to it",
  ]);
});

Deno.test("an older release the manifest allows is an eligible replacement; one it excludes is not", async () => {
  const withManifest = (requirement: string) =>
    checkRetainedYankedCrates(
      RETAINED,
      sides("1.6.0"),
      MIN_AGE,
      deps(YANKED, olderListing(OLD)),
      evidenceFor(requirement),
    );
  // The requirement "1" allows 1.5.1: it replaces the yanked pin.
  assertEquals(await withManifest('"1"'), {
    failures: [
      "retained yanked crates.io:smallvec@1.6.0 has an eligible replacement 1.5.1 published 2026-12-01T00:00:00.000Z: update to it",
    ],
    tracked: [],
  });
  // The same listing with a requirement that excludes 1.5.1 still qualifies.
  assertEquals(await withManifest('">=1.6.0, <2"'), {
    failures: [],
    tracked: [NO_PATCH.replace(
      "no-patch, candidate none published n/a, eligible n/a",
      "incompatible, candidate 1.5.1 published 2026-12-01T00:00:00.000Z, eligible n/a",
    )],
  });
});

Deno.test("an allowed older release that is too young is tracked with its eligible time", async () => {
  const r = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(YANKED, olderListing(RECENT)),
    EVIDENCE_1,
  );
  assertEquals(r.failures, []);
  assertEquals(r.tracked.length, 1);
  assertStringIncludes(
    r.tracked[0]!,
    "too-young, candidate 1.5.1 published 2026-12-02T23:00:00.000Z, eligible 2026-12-03T23:00:00.000Z, recheck 2026-12-03T23:00:00.000Z",
  );
});

Deno.test("an older release is judged by every dependent: a registry parent's index requirement can exclude it", async () => {
  const dependents: RequirementEvidence["dependents"] = new Map([[
    "smallvec@1.6.0",
    [
      { name: "app", version: "0.1.0", origin: "path" as const },
      { name: "widget", version: "2.0.0", origin: "crates.io" as const },
    ],
  ]]);
  const parent = (req: string): CrateIndexEntry => ({
    checksum: SUM,
    yanked: false,
    dependencies: [{ name: "smallvec", req, kind: "normal", package: null }],
    features: {},
  });
  const check = (req: string) =>
    checkRetainedYankedCrates(
      RETAINED,
      sides("1.6.0"),
      MIN_AGE,
      deps(
        index({
          smallvec: { "1.6.0": { checksum: SUM, yanked: true } },
          widget: { "2.0.0": parent(req) },
        }),
        versions({
          ...{
            smallvec: {
              "1.6.0": { publishedAt: OLD, yanked: true },
              "1.5.1": { publishedAt: OLD, yanked: false },
            },
          },
          widget: { "2.0.0": { publishedAt: OLD, yanked: false } },
        }),
      ),
      { ...EVIDENCE_1, dependents },
    );
  // The parent allows 1.5.1 too, so it is a replacement.
  assertEquals((await check("^1.5")).failures.length, 1);
  assertStringIncludes(
    (await check("^1.5")).failures[0]!,
    "eligible replacement 1.5.1",
  );
  // The parent needs 1.6 or later: 1.5.1 would break it.
  const excluded = await check("^1.6");
  assertEquals(excluded.failures, []);
  assertEquals(excluded.tracked.length, 1);
});

Deno.test("an older release stays unknown when a dependent's requirement is not available", async () => {
  const run = (
    evidence: RequirementEvidence,
    index: YankedRetentionDeps["fetchCrateIndex"] = YANKED,
  ) =>
    checkRetainedYankedCrates(
      RETAINED,
      sides("1.6.0"),
      MIN_AGE,
      deps(index, olderListing(OLD)),
      evidence,
    );
  const unresolved = (reason: string) => ({
    failures: [`${UNRESOLVED_1_5_1}${reason}`],
    tracked: [],
  });
  assertEquals(
    await run({ ...EVIDENCE_1, manifests: [] }),
    unresolved("no Cargo.toml requirement on it from app@0.1.0"),
  );
  assertEquals(
    await run({ ...EVIDENCE_1, dependents: new Map() }),
    unresolved("the lockfile records no dependent of it"),
  );
  assertEquals(
    await run(evidenceFor('"2"')),
    unresolved(
      "app@0.1.0 states no readable requirement the lockfile version meets",
    ),
  );
  assertEquals(
    await run({
      ...EVIDENCE_1,
      dependents: new Map([[
        "smallvec@1.6.0",
        [{ name: "forked", version: "0.3.0", origin: "other" as const }],
      ]]),
      manifests: [],
    }),
    unresolved(
      "forked@0.3.0 is from a source whose requirements are unavailable",
    ),
  );
  const registry: RequirementEvidence = {
    ...EVIDENCE_1,
    dependents: new Map([[
      "smallvec@1.6.0",
      [{ name: "widget", version: "2.0.0", origin: "crates.io" as const }],
    ]]),
    manifests: [],
  };
  assertEquals(
    await run(registry),
    unresolved(
      "index lookup failed for widget@2.0.0: no fake index for widget",
    ),
  );
  assertEquals(
    await run(
      registry,
      index({
        smallvec: { "1.6.0": { checksum: SUM, yanked: true } },
        widget: { "2.0.0": { checksum: SUM, yanked: false } },
      }),
    ),
    unresolved("no index requirement on it from widget@2.0.0"),
  );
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

/** The index of smallvec: the yanked pin 1.6.0 and the older 1.5.1, as given. */
const smallvecIndex = (
  pin: Partial<CrateIndexEntry>,
  older: Partial<CrateIndexEntry>,
  extra: Record<string, Record<string, CrateIndexEntry>> = {},
) =>
  index({
    smallvec: {
      "1.6.0": {
        checksum: SUM,
        yanked: true,
        dependencies: [],
        features: {},
        ...pin,
      },
      "1.5.1": {
        checksum: SUM,
        yanked: false,
        dependencies: [],
        features: {},
        ...older,
      },
    },
    ...extra,
  });
const ELIGIBLE_1_5_1 =
  "retained yanked crates.io:smallvec@1.6.0 has an eligible replacement 1.5.1 published 2026-12-01T00:00:00.000Z: update to it";
const INCOMPATIBLE = NO_PATCH.replace(
  "no-patch, candidate none published n/a, eligible n/a",
  "incompatible, candidate 1.5.1 published 2026-12-01T00:00:00.000Z, eligible n/a",
);

Deno.test("a feature the repository crate's own [features] table requests of the pin can exclude an older release", async () => {
  const manifest = (features: string) =>
    parseManifestRequirements(
      `[package]\nname = "app"\n[dependencies]\nsmallvec = "1"\n[features]\n${features}\n`,
    );
  const run = (features: string, older: Partial<CrateIndexEntry>) =>
    checkRetainedYankedCrates(
      RETAINED,
      sides("1.6.0"),
      MIN_AGE,
      deps(
        smallvecIndex({ features: { new_feature: [] } }, older),
        olderListing(OLD),
      ),
      { ...EVIDENCE_1, manifests: [manifest(features)] },
    );
  const viaDefault = 'default = ["smallvec/new_feature"]';
  // 1.5.1 lacks the feature the default feature asks for: not a replacement.
  assertEquals(await run(viaDefault, {}), {
    failures: [],
    tracked: [INCOMPATIBLE],
  });
  // Control: the same request is met by 1.5.1, which then replaces the pin.
  assertEquals(
    await run(viaDefault, { features: { new_feature: [] } }),
    { failures: [ELIGIBLE_1_5_1], tracked: [] },
  );
  // The request reaches the pin through a chain, and over several lines.
  const chained =
    'default = [\n  "std", # on\n]\nstd = ["smallvec/new_feature"]';
  assertEquals((await run(chained, {})).tracked, [INCOMPATIBLE]);
  // A feature that is not on by default may or may not be active: unknown.
  const optional = 'default = []\nextra = ["smallvec/new_feature"]';
  assertEquals((await run(optional, {})).failures.length, 1);
  assertStringIncludes(
    (await run(optional, {})).failures[0]!,
    "Cargo requirements not resolved for candidate 1.5.1",
  );
});

Deno.test("a feature the replacement asks of a locked dependency must exist there", async () => {
  const dependsOnBytes = {
    dependencies: [{
      name: "bytes",
      req: "^1.5",
      kind: "normal",
      package: null,
      features: ["new_feature"],
    }],
  };
  const bytes = (features: Record<string, string[]>) => ({
    bytes: {
      "1.5.0": { checksum: SUM, yanked: false, dependencies: [], features },
    },
  });
  const run = (features: Record<string, string[]>) =>
    checkRetainedYankedCrates(
      RETAINED,
      sides("1.6.0"),
      MIN_AGE,
      deps(
        smallvecIndex({}, dependsOnBytes, bytes(features)),
        olderListing(OLD),
      ),
      {
        ...EVIDENCE_1,
        locked: new Map([["bytes", ["1.5.0"]]]),
        lockedNames: new Map([["bytes", "bytes"]]),
      },
    );
  // bytes 1.5.0 does not offer the feature: 1.5.1 is not shown to be usable.
  assertEquals(await run({}), {
    failures: [
      `${UNRESOLVED_1_5_1}its dependency bytes 1.5.0 does not offer feature new_feature`,
    ],
    tracked: [],
  });
  // Control: it offers the feature, so 1.5.1 replaces the pin.
  assertEquals(await run({ new_feature: [] }), {
    failures: [ELIGIBLE_1_5_1],
    tracked: [],
  });
  // Without the lockfile's crate names the dependency's entry is unavailable.
  const unnamed = await checkRetainedYankedCrates(
    RETAINED,
    sides("1.6.0"),
    MIN_AGE,
    deps(
      smallvecIndex({}, dependsOnBytes, bytes({ new_feature: [] })),
      olderListing(OLD),
    ),
    { ...EVIDENCE_1, locked: new Map([["bytes", ["1.5.0"]]]) },
  );
  assertEquals(unnamed.failures.length, 1);
  assertStringIncludes(unnamed.failures[0]!, "index entry of its dependency");
});

Deno.test("a feature a registry parent's [features] table asks of the pin is resolved through the parent's own activation", async () => {
  // app -> widget 1.0.0 -> smallvec; widget's default feature asks smallvec for new_feature.
  const widget = (features: Record<string, string[]>): CrateIndexEntry => ({
    checksum: SUM,
    yanked: false,
    dependencies: [{
      name: "smallvec",
      req: "1",
      kind: "normal",
      package: null,
    }],
    features,
  });
  const dependents = (
    recordsApp = true,
  ): RequirementEvidence["dependents"] => {
    const map = new Map<string, CargoDependent[]>([[
      "smallvec@1.6.0",
      [{ name: "widget", version: "1.0.0", origin: "crates.io" as const }],
    ]]);
    if (recordsApp) {
      map.set("widget@1.0.0", [
        { name: "app", version: "0.1.0", origin: "path" as const },
      ]);
    }
    return map;
  };
  const app = (requirement: string) =>
    parseManifestRequirements(
      `[package]\nname = "app"\n[dependencies]\nwidget = ${requirement}\n`,
    );
  const run = (
    older: Partial<CrateIndexEntry>,
    features: Record<string, string[]>,
    options: { manifest?: string; dependents?: boolean } = {},
  ) =>
    checkRetainedYankedCrates(
      RETAINED,
      sides("1.6.0"),
      MIN_AGE,
      deps(
        smallvecIndex({ features: { new_feature: [] } }, older, {
          widget: { "1.0.0": widget(features) },
        }),
        olderListing(OLD),
      ),
      {
        ...EVIDENCE_1,
        dependents: dependents(options.dependents),
        manifests: [app(options.manifest ?? '"1"')],
      },
    );
  const viaDefault = { default: ["smallvec/new_feature"] };
  // The parent's defaults are on and ask for a feature 1.5.1 lacks.
  assertEquals(await run({}, viaDefault), {
    failures: [],
    tracked: [INCOMPATIBLE],
  });
  // Control: 1.5.1 offers it, so it replaces the pin.
  assertEquals(await run({ features: { new_feature: [] } }, viaDefault), {
    failures: [ELIGIBLE_1_5_1],
    tracked: [],
  });
  // Control: app turns the parent's defaults off, so nothing asks for the feature.
  assertEquals(
    await run({}, viaDefault, {
      manifest: '{ version = "1", default-features = false }',
    }),
    { failures: [ELIGIBLE_1_5_1], tracked: [] },
  );
  // A parent feature that app enables explicitly asks for it too.
  assertEquals(
    await run({}, { net: ["smallvec/new_feature"] }, {
      manifest:
        '{ version = "1", default-features = false, features = ["net"] }',
    }),
    { failures: [], tracked: [INCOMPATIBLE] },
  );
  // Without a record of the parent's own dependents its activation is unknown.
  const unknown = await run({}, viaDefault, { dependents: false });
  assertEquals(unknown.tracked, []);
  assertStringIncludes(
    unknown.failures[0]!,
    "widget@1.0.0: features of it that ask for smallvec are not established: the lockfile records no dependent of it",
  );
  // A parent whose table names smallvec nowhere needs no activation record.
  assertEquals(await run({}, {}, { dependents: false }), {
    failures: [ELIGIBLE_1_5_1],
    tracked: [],
  });
});

Deno.test("the default features a replacement asks of a locked dependency need the packages those defaults switch on", async () => {
  const bytes = (edge: { defaultFeatures?: boolean }) =>
    smallvecIndex({}, {
      dependencies: [{
        name: "bytes",
        req: "^1.5",
        kind: "normal",
        package: null,
        ...edge,
      }],
    }, {
      bytes: {
        "1.5.0": {
          checksum: SUM,
          yanked: false,
          dependencies: [{
            name: "extra",
            req: "1",
            kind: "normal",
            package: null,
            optional: true,
          }],
          features: { default: ["extra"] },
        },
      },
      extra: {
        "1.0.0": {
          checksum: SUM,
          yanked: false,
          dependencies: [],
          features: {},
        },
      },
    });
  const run = (
    edge: { defaultFeatures?: boolean },
    locked: [string, string[]][],
  ) =>
    checkRetainedYankedCrates(
      RETAINED,
      sides("1.6.0"),
      MIN_AGE,
      deps(bytes(edge), olderListing(OLD)),
      {
        ...EVIDENCE_1,
        locked: new Map([["bytes", ["1.5.0"]], ...locked]),
        lockedNames: new Map([["bytes", "bytes"], ["extra", "extra"]]),
      },
    );
  // bytes is locked without `extra`, which its default feature would switch on.
  const lacking = await run({}, []);
  assertEquals(lacking.tracked, []);
  assertEquals(lacking.failures.length, 1);
  assertStringIncludes(lacking.failures[0]!, UNRESOLVED_1_5_1);
  assertStringIncludes(
    lacking.failures[0]!,
    "bytes 1.5.0: its dependency extra 1 cannot be matched to the lockfile",
  );
  // Controls: the edge turns defaults off, or `extra` is locked.
  assertEquals(await run({ defaultFeatures: false }, []), {
    failures: [ELIGIBLE_1_5_1],
    tracked: [],
  });
  assertEquals(await run({}, [["extra", ["1.0.0"]]]), {
    failures: [ELIGIBLE_1_5_1],
    tracked: [],
  });
});
