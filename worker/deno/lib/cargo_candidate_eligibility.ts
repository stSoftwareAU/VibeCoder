/**
 * Whether a release of a crate can stand in for the version a lockfile pins
 * (Issue #5717), judged from Cargo's own inputs rather than from the pinned
 * version's major and minor:
 *
 *  - every dependent's version requirement allows it;
 *  - it offers every feature the dependents request;
 *  - the dependencies it needs (those of the features that end up enabled)
 *    are already met by a version in the lockfile, so replacing it would not
 *    add or move another package.
 *
 * The result is `false` only when one of those definitely excludes the
 * release, `true` only when all are verified, and `null` (with a reason) when
 * the evidence is missing or unreadable, so that a caller never reports an
 * unusable release as eligible or a usable one as excluded.
 *
 * Pure: no I/O and no env reads.
 */
import {
  type IndexDependency,
  normaliseCrateName,
  versionMatchesRequirement,
} from "./cargo_requirements.ts";
import type { CrateIndexEntry } from "./crates_sparse_index.ts";

/** What every dependent of the pinned version asks of the crate, combined. */
export interface CombinedRequests {
  /** Whether every dependent's requirement allows `version`; null when unreadable. */
  matches: (version: string) => boolean | null;
  /** The features requested; null when any request's list is unreadable. */
  features: string[] | null;
  /** Whether any dependent keeps the crate's default features. */
  defaultFeatures: boolean;
}

export type Eligibility = { usable: boolean; reason?: undefined } | {
  usable: null;
  reason: string;
};

/** The locked versions of each crate (by normalised name) in the lockfile. */
export type LockedVersions = ReadonlyMap<string, readonly string[]>;

const unknown = (reason: string): Eligibility => ({ usable: null, reason });

/**
 * The optional dependencies (by dependency key) the enabled features switch
 * on: the closure of the requested features, plus `default` when kept.
 */
function enabledOptionalDependencies(
  features: Record<string, string[]>,
  optionalKeys: ReadonlySet<string>,
  requested: readonly string[],
  withDefault: boolean,
): Set<string> {
  const enabled = new Set<string>();
  const seen = new Set<string>();
  const queue = [...requested];
  if (withDefault && Object.hasOwn(features, "default")) queue.push("default");
  while (queue.length > 0) {
    const item = queue.pop()!;
    if (item.startsWith("dep:")) {
      enabled.add(item.slice(4));
    } else if (Object.hasOwn(features, item)) {
      if (!seen.has(item)) {
        seen.add(item);
        queue.push(...features[item]!);
      }
    } else if (item.includes("/")) {
      // `dep/feature` switches the dependency on; `dep?/feature` does not.
      const key = item.slice(0, item.indexOf("/"));
      if (!key.endsWith("?")) enabled.add(key);
    } else if (optionalKeys.has(item)) {
      // An optional dependency is its own implicit feature.
      enabled.add(item);
    }
  }
  return enabled;
}

/** The dependencies a version needs given the features that end up enabled. */
function neededDependencies(
  dependencies: readonly IndexDependency[],
  features: Record<string, string[]> | undefined,
  requested: readonly string[],
  withDefault: boolean,
): IndexDependency[] | null {
  const optional = dependencies.filter((d) => d.kind !== "dev" && d.optional);
  let enabled = new Set<string>();
  if (optional.length > 0) {
    // Which optional dependencies the features switch on needs the table.
    if (features === undefined) return null;
    enabled = enabledOptionalDependencies(
      features,
      new Set(optional.map((d) => d.name)),
      requested,
      withDefault,
    );
  }
  return dependencies.filter((d) =>
    d.kind !== "dev" && (!d.optional || enabled.has(d.name))
  );
}

/**
 * Judge one non-yanked, stable release of the crate. `entry` is the release's
 * sparse-index entry, `locked` the candidate lockfile's versions by crate name.
 */
export function judgeCandidate(
  version: string,
  entry: CrateIndexEntry | undefined,
  asked: CombinedRequests,
  locked: LockedVersions,
): Eligibility {
  const allowed = asked.matches(version);
  if (allowed === false) return { usable: false };
  if (allowed === null) return unknown("a requirement cannot be evaluated");
  if (entry === undefined) return unknown("the index has no entry for it");

  const requested = asked.features;
  if (requested === null) {
    return unknown("a dependent's requested features cannot be read");
  }
  if (requested.length > 0) {
    if (entry.features === undefined) {
      return unknown("its feature table is unavailable");
    }
    // An optional dependency is its own implicit feature.
    const offered = new Set([
      ...Object.keys(entry.features),
      ...(entry.dependencies ?? []).filter((d) => d.optional).map((d) =>
        d.name
      ),
    ]);
    if (requested.some((f) => !offered.has(f))) {
      // Without the dependency list an implicit feature cannot be ruled out.
      return entry.dependencies === undefined
        ? unknown("its dependency list is unavailable")
        : { usable: false };
    }
  }

  if (entry.dependencies === undefined) {
    return unknown("its dependency list is unavailable");
  }
  const needed = neededDependencies(
    entry.dependencies,
    entry.features,
    requested,
    asked.defaultFeatures,
  );
  if (needed === null) return unknown("its feature table is unavailable");
  for (const dependency of needed) {
    const crate = normaliseCrateName(dependency.package ?? dependency.name);
    const versions = locked.get(crate) ?? [];
    const results = versions.map((v) =>
      versionMatchesRequirement(dependency.req, v)
    );
    if (!results.includes(true)) {
      return unknown(
        results.includes(null) || versions.length === 0
          ? `its dependency ${crate} ${dependency.req} cannot be matched to the lockfile`
          : `its dependency ${crate} ${dependency.req} is not met by the lockfile's ${
            versions.join(", ")
          }`,
      );
    }
  }
  return { usable: true };
}
