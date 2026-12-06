/**
 * Tests for cargo_candidate_eligibility.ts (Issue #5717): whether a release can
 * stand in for a locked version given the requirements, requested features and
 * dependencies. Each unusable or unknown outcome has a control that differs only
 * in the probed value.
 */
import { assertEquals } from "@std/assert";
import {
  type CombinedRequests,
  judgeCandidate,
  type LockedVersions,
} from "../lib/cargo_candidate_eligibility.ts";
import type { IndexDependency } from "../lib/cargo_requirements.ts";
import type { CrateIndexEntry } from "../lib/crates_sparse_index.ts";

const SUM = "a".repeat(64);
const NONE: LockedVersions = new Map();

const asking = (
  requirement: string,
  features: string[] | null = [],
  defaultFeatures = true,
): CombinedRequests => ({
  matches: (version) =>
    requirement === "?"
      ? null
      : requirement === "1"
      ? version.startsWith("1.")
      : false,
  features,
  defaultFeatures,
});

const dep = (
  name: string,
  extra: Partial<IndexDependency> = {},
): IndexDependency => ({
  name,
  req: "^1.5",
  kind: "normal",
  package: null,
  optional: false,
  ...extra,
});

const entry = (
  dependencies: IndexDependency[] | undefined,
  features: Record<string, string[]> | null = {},
): CrateIndexEntry => ({
  checksum: SUM,
  yanked: false,
  ...(dependencies === undefined ? {} : { dependencies }),
  ...(features === null ? {} : { features }),
});

/** A locked crate whose index entry has no dependencies and no features. */
const BARE = () => entry([], {});

const judge = (
  e: CrateIndexEntry | undefined,
  asked: CombinedRequests = asking("1"),
  locked: LockedVersions = NONE,
) => judgeCandidate("1.5.1", e, asked, locked, BARE);

Deno.test("a release the requirement excludes is unusable and one it cannot read is unknown", () => {
  assertEquals(judge(entry([]), asking("2")), { usable: false });
  assertEquals(judge(entry([])), { usable: true });
  assertEquals(judge(entry([]), asking("?")), {
    usable: null,
    reason: "a requirement cannot be evaluated",
  });
  assertEquals(judge(undefined), {
    usable: null,
    reason: "the index has no entry for it",
  });
});

Deno.test("a release must offer every requested feature, an optional dependency counting as one", () => {
  const asked = asking("1", ["union"]);
  assertEquals(judge(entry([]), asked), { usable: false });
  assertEquals(judge(entry([], { union: [] }), asked), { usable: true });
  // An optional dependency is its own implicit feature.
  assertEquals(
    judge(
      entry([dep("union", { optional: true })], {}),
      asked,
      new Map([[
        "union",
        ["1.5.0"],
      ]]),
    ),
    { usable: true },
  );
  // No table to read: unknown, not "no feature".
  assertEquals(judge(entry([], null), asked), {
    usable: null,
    reason: "its feature table is unavailable",
  });
  assertEquals(judge(entry([]), asking("1", null)), {
    usable: null,
    reason: "a dependent's requested features cannot be read",
  });
  assertEquals(judge(entry(undefined, { union: [] }), asked), {
    usable: null,
    reason: "its dependency list is unavailable",
  });
  // With no feature requested the table is not needed.
  assertEquals(judge(entry([], null)), { usable: true });
});

Deno.test("a release's needed dependencies must be met by a locked version", () => {
  const needs = entry([dep("bytes")]);
  const unmet = (versions: string[]) =>
    judge(needs, asking("1"), new Map([["bytes", versions]]));
  assertEquals(unmet(["1.5.0"]), { usable: true });
  // One locked version meeting it is enough, whatever else is locked.
  assertEquals(unmet(["1.4.0", "1.6.0"]), { usable: true });
  assertEquals(unmet(["1.4.0"]), {
    usable: null,
    reason: "its dependency bytes ^1.5 is not met by the lockfile's 1.4.0",
  });
  assertEquals(unmet([]), {
    usable: null,
    reason: "its dependency bytes ^1.5 cannot be matched to the lockfile",
  });
  // A renamed dependency is looked up by its real name; a dev one is not needed.
  assertEquals(
    judge(
      entry([dep("b", { package: "bytes" }), dep("tokio", { kind: "dev" })]),
      asking("1"),
      new Map([["bytes", ["1.5.0"]]]),
    ),
    { usable: true },
  );
  assertEquals(judge(needs, asking("1"), NONE).usable, null);
});

Deno.test("an optional dependency is needed only when an enabled feature switches it on", () => {
  const optional = dep("bytes", { optional: true });
  const locked: LockedVersions = NONE;
  const table = {
    default: ["std"],
    std: ["dep:bytes"],
    net: ["bytes/serde"],
    weak: ["bytes?/serde"],
    chain: ["net"],
    bytes2: ["bytes"],
  };
  const e = entry([optional], table);
  // Default features turn it on through `std`, unless they are disabled.
  assertEquals(judge(e, asking("1"), locked).usable, null);
  assertEquals(judge(e, asking("1", [], false), locked), { usable: true });
  // `dep/feature` switches the dependency on, also through a chain.
  assertEquals(judge(e, asking("1", ["net"], false), locked).usable, null);
  assertEquals(judge(e, asking("1", ["chain"], false), locked).usable, null);
  // `dep?/feature` does not.
  assertEquals(judge(e, asking("1", ["weak"], false), locked), {
    usable: true,
  });
  // The implicit feature of the optional dependency itself does.
  assertEquals(
    judge(entry([optional], {}), asking("1", ["bytes"], false), locked).usable,
    null,
  );
  // Its feature table is needed to tell, once an optional dependency exists.
  assertEquals(judge(entry([optional], null), asking("1")), {
    usable: null,
    reason: "its feature table is unavailable",
  });
  // Met by the lockfile, the enabled dependency no longer blocks, once the
  // locked version is known to offer the feature `net` asks of it.
  const lockedBytes = new Map([["bytes", ["1.5.0"]]]);
  assertEquals(
    judgeCandidate(
      "1.5.1",
      e,
      asking("1", ["net"], false),
      lockedBytes,
      () => entry([], { serde: [] }),
    ),
    { usable: true },
  );
  // Without that entry the request cannot be checked: unknown.
  assertEquals(
    judgeCandidate("1.5.1", e, asking("1", ["net"], false), lockedBytes).usable,
    null,
  );
  // An edge that keeps the dependency's defaults needs its entry, even when it
  // names no feature; one that turns them off and names none does not.
  assertEquals(
    judgeCandidate("1.5.1", e, asking("1", ["bytes2"], false), lockedBytes)
      .usable,
    null,
  );
  assertEquals(
    judgeCandidate(
      "1.5.1",
      entry([dep("bytes", { optional: true, defaultFeatures: false })], table),
      asking("1", ["bytes2"], false),
      lockedBytes,
    ),
    { usable: true },
  );
});

Deno.test("the default features a release asks of a locked dependency can need a package the lockfile lacks", () => {
  const extra = dep("extra", { optional: true, req: "^1" });
  const bytes = (dependencies: IndexDependency[]) => () =>
    entry(dependencies, { default: ["extra"] });
  const judgeWith = (
    edge: Partial<IndexDependency>,
    locked: LockedVersions,
    registry: () => CrateIndexEntry,
  ) =>
    judgeCandidate(
      "1.5.1",
      entry([dep("bytes", edge)]),
      asking("1"),
      locked,
      registry,
    );
  const lockedBytes: LockedVersions = new Map([["bytes", ["1.5.0"]]]);
  // bytes' default feature switches on `extra`, which the lockfile lacks.
  assertEquals(judgeWith({}, lockedBytes, bytes([extra])).usable, null);
  // Controls: defaults off on the edge, or `extra` locked, or no `extra` at all.
  assertEquals(
    judgeWith({ defaultFeatures: false }, lockedBytes, bytes([extra])),
    { usable: true },
  );
  assertEquals(
    judgeWith(
      {},
      new Map([["bytes", ["1.5.0"]], ["extra", ["1.0.0"]]]),
      bytes([extra]),
    ),
    { usable: true },
  );
  assertEquals(judgeWith({}, lockedBytes, bytes([])), { usable: true });
});

Deno.test("features asked of a locked dependency must be offered by a locked version meeting the requirement", () => {
  const asksBytes = (extra: Partial<IndexDependency> = {}) =>
    entry([dep("bytes", { features: ["new_feature"], ...extra })]);
  const locked: LockedVersions = new Map([["bytes", ["1.4.0", "1.5.0"]]]);
  const registryOf = (
    byVersion: Record<string, CrateIndexEntry>,
  ) =>
  (crate: string, version: string) =>
    crate === "bytes"
      ? byVersion[version]
      : crate === "inner"
      ? entry([], {})
      : undefined;
  const judgeWith = (
    e: CrateIndexEntry,
    byVersion: Record<string, CrateIndexEntry>,
  ) => judgeCandidate("1.5.1", e, asking("1"), locked, registryOf(byVersion));
  const offering = entry([], { new_feature: [] });
  assertEquals(judgeWith(asksBytes(), { "1.5.0": offering }), {
    usable: true,
  });
  // The feature is absent where the requirement is met: unknown, not usable.
  assertEquals(judgeWith(asksBytes(), { "1.5.0": entry([]) }), {
    usable: null,
    reason: "its dependency bytes 1.5.0 does not offer feature new_feature",
  });
  // A version the requirement does not allow cannot supply it.
  assertEquals(judgeWith(asksBytes(), { "1.4.0": offering }).usable, null);
  // No entry, or no table, for the locked version is unknown.
  assertEquals(judgeWith(asksBytes(), {}).usable, null);
  assertEquals(
    judgeWith(asksBytes(), { "1.5.0": entry([], null) }).usable,
    null,
  );
  // Without a registry the entry is unavailable.
  assertEquals(
    judgeCandidate("1.5.1", asksBytes(), asking("1"), locked).usable,
    null,
  );
  // A feature of this release that asks the dependency for one counts too.
  const viaFeature = entry([dep("bytes")], { default: ["bytes/new_feature"] });
  assertEquals(judgeWith(viaFeature, { "1.5.0": offering }), { usable: true });
  assertEquals(judgeWith(viaFeature, { "1.5.0": entry([]) }).usable, null);
  // The weak form asks only when the dependency is on anyway.
  const weak = entry([dep("bytes", { optional: true })], {
    default: ["bytes?/new_feature"],
  });
  assertEquals(judgeWith(weak, { "1.5.0": entry([]) }), { usable: true });
  // The dependency's own enabled dependencies must be met in turn.
  const deep = entry([], {
    new_feature: ["dep:inner"],
  });
  deep.dependencies = [dep("inner", { optional: true })];
  assertEquals(judgeWith(asksBytes(), { "1.5.0": deep }).usable, null);
  assertEquals(
    judgeCandidate(
      "1.5.1",
      asksBytes(),
      asking("1"),
      new Map([["bytes", ["1.5.0"]], ["inner", ["1.5.2"]]]),
      registryOf({ "1.5.0": deep }),
    ),
    { usable: true },
  );
});
