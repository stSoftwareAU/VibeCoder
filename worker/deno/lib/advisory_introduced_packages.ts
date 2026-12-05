/**
 * Registry check of the package versions a pull request introduces
 * (Issue #5717). A version is introduced when the candidate lockfile has it
 * and the base lockfile does not. Each one must clear the repository's minimum
 * dependency age and, on crates.io, must not be yanked. The check fails
 * closed: a failed lookup, a version the registry has no record of, or an
 * unparseable publication time is a failure, never a pass. Packages already on
 * the base are never rechecked, so an unchanged lockfile costs no lookups.
 */
import { inline } from "./advisory_lifecycle.ts";
import type { LockPackage } from "./deno_lock_inventory.ts";
import type { OsvScanDeps } from "./osv_advisory_scan.ts";
import { clearsMinimumAge } from "./tool_release_age.ts";

export type IntroducedPackageDeps = Pick<
  OsvScanDeps,
  "fetchTimeData" | "fetchCrateVersions" | "now"
>;

/** Registry names are looked up this many at a time. */
const LOOKUP_CONCURRENCY = 8;

const keyOf = (p: LockPackage): string =>
  `${p.ecosystem}:${p.name}@${p.version}`;

/** Candidate package versions not on the base: de-duplicated, sorted by key. */
export function introducedPackages(
  base: readonly LockPackage[],
  candidate: readonly LockPackage[],
): LockPackage[] {
  const onBase = new Set(base.map(keyOf));
  const found = new Map<string, LockPackage>();
  for (const pkg of candidate) {
    const key = keyOf(pkg);
    if (!onBase.has(key)) found.set(key, pkg);
  }
  return [...found.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([, pkg]) => pkg);
}

type VersionInfo = { publishedAt: string; yanked: boolean };
type Lookup = { data: Record<string, VersionInfo> } | { error: string };

/**
 * One failure reason per introduced package version that does not qualify;
 * empty when all qualify. `minimumAgeHoursFor` is the age in hours for an npm
 * or crate name, or null/0 for none.
 */
export async function checkIntroducedPackages(
  packages: readonly LockPackage[],
  minimumAgeHoursFor: (name: string) => number | null,
  deps: IntroducedPackageDeps,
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
  const lookups = new Map<string, Lookup>();
  const entries = [...targets.entries()];
  for (let i = 0; i < entries.length; i += LOOKUP_CONCURRENCY) {
    const slice = entries.slice(i, i + LOOKUP_CONCURRENCY);
    const results = await Promise.all(
      slice.map(async ([, pkg]): Promise<Lookup> => {
        try {
          if (pkg.ecosystem === "crates.io") {
            return { data: (await deps.fetchCrateVersions(pkg.name)) ?? {} };
          }
          const times = (await deps.fetchTimeData(pkg.name)) ?? {};
          return {
            data: Object.fromEntries(
              Object.entries(times).map((
                [version, publishedAt],
              ) => [version, { publishedAt, yanked: false }]),
            ),
          };
        } catch (error: unknown) {
          return {
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );
    slice.forEach(([key], j) => lookups.set(key, results[j]!));
  }

  const reasons: string[] = [];
  for (const pkg of needed) {
    const label = inline(keyOf(pkg));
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
    if (info === undefined || info === null) {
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
      reasons.push(
        `newly introduced ${label} is younger than the ${hours}h minimum dependency age: published ${
          new Date(publishedMs).toISOString()
        }, eligible ${new Date(publishedMs + hours * 3_600_000).toISOString()}`,
      );
    }
  }
  return reasons.sort();
}
