/**
 * Registry check of the package versions a pull request introduces
 * (Issue #5717). A version is introduced when the candidate lockfile has it
 * and the base lockfile does not. Each one must clear the repository's minimum
 * dependency age, unless it is a security fix (an advisory names it as the
 * fix, or it replaces a yanked crates.io release; see quarantine_exemption.ts),
 * and, on crates.io, must not be yanked. The check fails
 * closed: a failed lookup, a version the registry has no record of, or an
 * unparseable publication time is a failure, never a pass. Packages already on
 * the base are never rechecked by this check, so it makes no lookups of its own
 * for an unchanged lockfile (the retained-crate check in
 * advisory_yanked_retention.ts does look retained crates up).
 *
 * The package key, the sorted de-duplication and the bounded per-name lookup
 * are shared with advisory_yanked_retention.ts.
 */
import { inline } from "./advisory_lifecycle.ts";
import { errorText } from "./default_branch_ancestry.ts";
import type { LockPackage } from "./deno_lock_inventory.ts";
import {
  fetchRegistryVersions,
  type OsvScanDeps,
} from "./osv_advisory_scan.ts";
import {
  clearsMinimumAge,
  minimumAgeEligibleAtMs,
} from "./tool_release_age.ts";
import {
  describeQuarantineExemption,
  type QuarantineExemption,
} from "./quarantine_exemption.ts";

/** How {@link checkIntroducedPackages} learns a young version is a security fix. */
export interface IntroducedExemptionOptions {
  /** Must not reject; null means the version waits out the minimum age. */
  exemption?: (pkg: LockPackage) => Promise<QuarantineExemption | null>;
  /** Receives one line per young version admitted as a security fix. */
  admitted?: string[];
}

export type IntroducedPackageDeps = Pick<
  OsvScanDeps,
  "fetchTimeData" | "fetchCrateVersions" | "now"
>;

/** Lookups are made this many at a time. */
const LOOKUP_CONCURRENCY = 8;

/** The outcome of one keyed lookup: its data, or the text of its failure. */
export type LookupResult<T> = { data: T } | { error: string };

/** A package's identity: ecosystem, name and version. */
export const packageKey = (p: LockPackage): string =>
  `${p.ecosystem}:${p.name}@${p.version}`;

/** Packages de-duplicated by {@link packageKey}, sorted by key. */
export function sortedDistinctPackages(
  packages: readonly LockPackage[],
): LockPackage[] {
  const found = new Map<string, LockPackage>();
  for (const pkg of packages) found.set(packageKey(pkg), pkg);
  return [...found.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([, pkg]) => pkg);
}

/**
 * Run `fetchOne` for each of the distinct `keys`, {@link LOOKUP_CONCURRENCY} at
 * a time. A rejection is recorded as that key's error, never thrown.
 */
export async function lookupEach<T>(
  keys: readonly string[],
  fetchOne: (key: string) => Promise<T>,
): Promise<Map<string, LookupResult<T>>> {
  const lookups = new Map<string, LookupResult<T>>();
  for (let i = 0; i < keys.length; i += LOOKUP_CONCURRENCY) {
    const slice = keys.slice(i, i + LOOKUP_CONCURRENCY);
    const results = await Promise.all(
      slice.map(async (key): Promise<LookupResult<T>> => {
        try {
          return { data: await fetchOne(key) };
        } catch (error: unknown) {
          return { error: errorText(error) };
        }
      }),
    );
    slice.forEach((key, j) => lookups.set(key, results[j]!));
  }
  return lookups;
}

/** Candidate package versions not on the base: de-duplicated, sorted by key. */
export function introducedPackages(
  base: readonly LockPackage[],
  candidate: readonly LockPackage[],
): LockPackage[] {
  const onBase = new Set(base.map((p) => packageKey(p)));
  return sortedDistinctPackages(
    candidate.filter((p) => !onBase.has(packageKey(p))),
  );
}

/**
 * One failure reason per introduced package version that does not qualify;
 * empty when all qualify. `minimumAgeHoursFor` is the age in hours for an npm
 * or crate name, or null/0 for none.
 */
export async function checkIntroducedPackages(
  packages: readonly LockPackage[],
  minimumAgeHoursFor: (name: string) => number | null,
  deps: IntroducedPackageDeps,
  options: IntroducedExemptionOptions = {},
): Promise<string[]> {
  const ageOf = (pkg: LockPackage): number => {
    const hours = minimumAgeHoursFor(pkg.name);
    return hours !== null && hours > 0 ? hours : 0;
  };
  // npm with no age requirement needs no registry data at all.
  const needed = packages.filter((p) =>
    p.ecosystem === "crates.io" || ageOf(p) > 0
  );
  const targets = new Map<string, LockPackage>();
  for (const pkg of needed) {
    targets.set(`${pkg.ecosystem}:${pkg.name}`, pkg);
  }
  const lookups = await lookupEach(
    [...targets.keys()],
    (key) => fetchRegistryVersions(targets.get(key)!, deps),
  );

  const reasons: string[] = [];
  for (const pkg of needed) {
    const label = inline(packageKey(pkg));
    const lookup = lookups.get(`${pkg.ecosystem}:${pkg.name}`)!;
    if ("error" in lookup) {
      reasons.push(
        `registry lookup failed for ${label}: ${inline(lookup.error)}`,
      );
      continue;
    }
    const info = Object.hasOwn(lookup.data, pkg.version)
      ? lookup.data[pkg.version]
      : undefined;
    if (info === undefined) {
      reasons.push(`registry has no record of ${label}`);
      continue;
    }
    if (pkg.ecosystem === "crates.io" && info.yanked === true) {
      reasons.push(`${label} is yanked on crates.io`);
      continue;
    }
    const hours = ageOf(pkg);
    if (hours <= 0) continue;
    const publishedMs = Date.parse(info.publishedAt);
    if (Number.isNaN(publishedMs)) {
      reasons.push(
        `registry publication time for ${label} is not a valid timestamp`,
      );
      continue;
    }
    if (!clearsMinimumAge(publishedMs, deps.now.getTime(), hours)) {
      const exemption = options.exemption
        ? await options.exemption(pkg).catch(() => null)
        : null;
      if (exemption !== null) {
        options.admitted?.push(
          `admitted inside the ${hours}h minimum dependency age: ${
            describeQuarantineExemption(label, exemption)
          }`,
        );
        continue;
      }
      reasons.push(
        `newly introduced ${label} is younger than the ${hours}h minimum dependency age: published ${
          new Date(publishedMs).toISOString()
        }, eligible ${
          new Date(minimumAgeEligibleAtMs(publishedMs, hours)).toISOString()
        }`,
      );
    }
  }
  return reasons.sort();
}
