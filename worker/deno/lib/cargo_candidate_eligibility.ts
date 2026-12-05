/**
 * Whether a release of a crate can stand in for the version a lockfile pins
 * (Issue #5717), judged from Cargo's own inputs rather than from the pinned
 * version's major and minor:
 *
 *  - every dependent's version requirement allows it;
 *  - it offers every feature the dependents request;
 *  - the dependencies it needs (those of the features that end up enabled,
 *    including the defaults its edges keep on a locked package) are already
 *    met by a version in the lockfile, so replacing it would not add or move
 *    another package.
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

/** The sparse-index entry of a locked crate version, when it is known. */
export type RegistryEntries = (
  crate: string,
  version: string,
) => CrateIndexEntry | undefined;

/** One dependency edge a version needs, with the features asked of it. */
interface NeededDependency {
  dependency: IndexDependency;
  features: string[];
  defaultFeatures: boolean;
}

/**
 * The closure of the requested features (plus `default` when kept): the
 * optional dependencies it switches on, and the features it asks of each
 * dependency through `dep/feature` (`dep?/feature` only once `dep` is on).
 */
export function enabledFeatures(
  features: Record<string, string[]>,
  optionalKeys: ReadonlySet<string>,
  requested: readonly string[],
  withDefault: boolean,
): { enabled: Set<string>; asked: Map<string, Set<string>> } {
  const enabled = new Set<string>();
  const asked = new Map<string, Set<string>>();
  const weak: [string, string][] = [];
  const ask = (key: string, feature: string) =>
    asked.set(key, (asked.get(key) ?? new Set()).add(feature));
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
      const at = item.indexOf("/");
      const key = item.slice(0, at);
      if (key.endsWith("?")) weak.push([key.slice(0, -1), item.slice(at + 1)]);
      else {
        enabled.add(key);
        ask(key, item.slice(at + 1));
      }
    } else if (optionalKeys.has(item)) {
      // An optional dependency is its own implicit feature.
      enabled.add(item);
    }
  }
  for (const [key, feature] of weak) {
    if (enabled.has(key) || !optionalKeys.has(key)) ask(key, feature);
  }
  return { enabled, asked };
}

/**
 * The dependencies a version needs given the features that end up enabled,
 * each with the features its entry and the enabled features ask of it.
 */
function neededDependencies(
  dependencies: readonly IndexDependency[],
  features: Record<string, string[]> | undefined,
  requested: readonly string[],
  withDefault: boolean,
): NeededDependency[] | null {
  const live = dependencies.filter((d) => d.kind !== "dev");
  // Which dependencies the features switch on, and what they ask of them,
  // needs the table.
  if (features === undefined) {
    return live.some((d) => d.optional) ? null : live.map((d) => ({
      dependency: d,
      features: d.features ?? [],
      defaultFeatures: d.defaultFeatures ?? true,
    }));
  }
  const { enabled, asked } = enabledFeatures(
    features,
    new Set(live.filter((d) => d.optional).map((d) => d.name)),
    requested,
    withDefault,
  );
  return live.filter((d) => !d.optional || enabled.has(d.name)).map((d) => ({
    dependency: d,
    features: [
      ...new Set([...(d.features ?? []), ...(asked.get(d.name) ?? [])]),
    ],
    defaultFeatures: d.defaultFeatures ?? true,
  }));
}

/** Cargo hides an optional dependency's implicit feature when any entry names dep:<key>. */
function offeredFeatures(entry: CrateIndexEntry): Set<string> {
  const table = entry.features ?? {};
  const offered = new Set(Object.keys(table));
  const members = new Set(Object.values(table).flat());
  for (const dependency of entry.dependencies ?? []) {
    if (dependency.optional && !members.has(`dep:${dependency.name}`)) {
      offered.add(dependency.name);
    }
  }
  return offered;
}

/**
 * Whether the dependencies `needed` are met by the lockfile, with the features
 * they ask of locked versions offered. A reason when not or unknown, else null.
 */
function unmetDependency(
  needed: readonly NeededDependency[],
  locked: LockedVersions,
  registry: RegistryEntries,
  visited: Set<string>,
): string | null {
  for (const { dependency, features, defaultFeatures } of needed) {
    const crate = normaliseCrateName(dependency.package ?? dependency.name);
    const versions = locked.get(crate) ?? [];
    const results = versions.map((v) =>
      versionMatchesRequirement(dependency.req, v)
    );
    const matching = versions.filter((_, i) => results[i] === true);
    if (matching.length === 0) {
      return results.includes(null) || versions.length === 0
        ? `its dependency ${crate} ${dependency.req} cannot be matched to the lockfile`
        : `its dependency ${crate} ${dependency.req} is not met by the lockfile's ${
          versions.join(", ")
        }`;
    }
    // This release's edge may switch on features of a locked package (its
    // defaults, or ones it names) that another dependent turned off, so the
    // dependencies those features need must be in the lockfile too. Only an
    // edge that asks for no features at all adds nothing.
    if (features.length === 0 && !defaultFeatures) continue;
    const reasons: string[] = [];
    const usable = matching.some((version) => {
      const mark = `${crate}@${version}|${
        [...features].sort().join(",")
      }|${defaultFeatures}`;
      if (visited.has(mark)) return true;
      visited.add(mark);
      const found = registry(crate, version);
      if (found === undefined) {
        reasons.push(
          `the index entry of its dependency ${crate} ${version} is unavailable`,
        );
        return false;
      }
      if (found.features === undefined || found.dependencies === undefined) {
        reasons.push(
          `the feature table of its dependency ${crate} ${version} is unavailable`,
        );
        return false;
      }
      const offered = offeredFeatures(found);
      const absent = features.find((f) => !offered.has(f));
      if (absent !== undefined) {
        reasons.push(
          `its dependency ${crate} ${version} does not offer feature ${absent}`,
        );
        return false;
      }
      const inner = neededDependencies(
        found.dependencies,
        found.features,
        features,
        defaultFeatures,
      );
      if (inner === null) {
        reasons.push(
          `the feature table of its dependency ${crate} ${version} is unavailable`,
        );
        return false;
      }
      const reason = unmetDependency(inner, locked, registry, visited);
      if (reason !== null) reasons.push(`${crate} ${version}: ${reason}`);
      return reason === null;
    });
    if (!usable) return reasons[0]!;
  }
  return null;
}

/**
 * Judge one non-yanked, stable release of the crate. `entry` is the release's
 * sparse-index entry, `locked` the candidate lockfile's versions by crate name
 * and `registry` the index entry of a locked version (needed once the release
 * asks a locked dependency for features).
 */
export function judgeCandidate(
  version: string,
  entry: CrateIndexEntry | undefined,
  asked: CombinedRequests,
  locked: LockedVersions,
  registry: RegistryEntries = () => undefined,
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
    const offered = offeredFeatures(entry);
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
  const reason = unmetDependency(needed, locked, registry, new Set());
  return reason === null ? { usable: true } : unknown(reason);
}
