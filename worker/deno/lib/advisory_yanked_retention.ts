/**
 * Retention check for yanked crates (Issue #5717). A crates.io package that the
 * base lockfile and the candidate both keep at the same version is not an
 * introduction, so {@link checkIntroducedPackages} never sees it. Yanking is the
 * registry's signal that a release is bad, so an existing yanked pin is a
 * separate registry finding. SECURITY.md's owner rule: it is retained only with
 * verified exact base identity, evidence of no eligible replacement, and no
 * evidence of compromise. Unknown integrity or suspected compromise stays
 * blocking and escalated.
 *
 * For each retained crate that the index lists as yanked, the check requires,
 * in order:
 *  - an identity: the same Cargo.lock checksum on the base and the candidate,
 *    present on both, that matches the crates.io sparse index;
 *  - no eligible replacement: a strictly newer, non-prerelease version that is
 *    compatible and clears the minimum dependency age. One that exists is a
 *    failure naming it; when none exists the crate passes as a tracked finding.
 * A failed lookup, a version the index has no record of, or an answer that
 * cannot confirm the replacement state is a failure, never a pass.
 *
 * Replacement selection is delegated to {@link assessFixSuitability}. All I/O
 * is injected through {@link YankedRetentionDeps}.
 */
import {
  assessFixSuitability,
  type PatchCandidate,
} from "./advisory_fix_suitability.ts";
import { inline } from "./advisory_lifecycle.ts";
import type { CrateIndexEntry } from "./crates_sparse_index.ts";
import type { LockPackage } from "./deno_lock_inventory.ts";
import {
  compareSemver,
  isCompatible,
  type OsvScanDeps,
  parseSemver,
  type RegistryVersionInfo,
} from "./osv_advisory_scan.ts";

export type YankedRetentionDeps = {
  /** The crates.io sparse index entries of a crate, by version. */
  fetchCrateIndex: (name: string) => Promise<Record<string, CrateIndexEntry>>;
  /** crates.io versions of a crate: publication time and yanked flag by version. */
  fetchCrateVersions: OsvScanDeps["fetchCrateVersions"];
  now: Date;
};

/** Index lookups are made this many at a time. */
const LOOKUP_CONCURRENCY = 8;

const keyOf = (p: LockPackage): string =>
  `${p.ecosystem}:${p.name}@${p.version}`;

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * crates.io packages that the base and the candidate both keep at the same
 * version: de-duplicated, sorted by key.
 */
export function retainedCrates(
  base: readonly LockPackage[],
  candidate: readonly LockPackage[],
): LockPackage[] {
  const onBase = new Set(
    base.filter((p) => p.ecosystem === "crates.io").map(keyOf),
  );
  const found = new Map<string, LockPackage>();
  for (const pkg of candidate) {
    const key = keyOf(pkg);
    if (pkg.ecosystem === "crates.io" && onBase.has(key)) found.set(key, pkg);
  }
  return [...found.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([, pkg]) => pkg);
}

type IndexLookup =
  | { data: Record<string, CrateIndexEntry> }
  | { error: string };

/**
 * The failures (blocking) and tracked lines (passing, not a clean scan) for
 * the retained crates. `checksums` maps `name@version` to the Cargo.lock
 * checksum (null when absent) on each side. `minimumAgeHoursFor` gives a
 * crate's minimum age in hours, or null for none.
 */
export async function checkRetainedYankedCrates(
  retained: readonly LockPackage[],
  checksums: {
    base: Map<string, string | null>;
    candidate: Map<string, string | null>;
  },
  minimumAgeHoursFor: (name: string) => number | null,
  deps: YankedRetentionDeps,
): Promise<{ failures: string[]; tracked: string[] }> {
  const names = [...new Set(retained.map((p) => p.name))];
  const lookups = new Map<string, IndexLookup>();
  for (let i = 0; i < names.length; i += LOOKUP_CONCURRENCY) {
    const slice = names.slice(i, i + LOOKUP_CONCURRENCY);
    const results = await Promise.all(
      slice.map(async (name): Promise<IndexLookup> => {
        try {
          return { data: await deps.fetchCrateIndex(name) };
        } catch (error: unknown) {
          return { error: errorText(error) };
        }
      }),
    );
    slice.forEach((name, j) => lookups.set(name, results[j]!));
  }

  const failures: string[] = [];
  const tracked: string[] = [];
  for (const pkg of retained) {
    const label = inline(`crates.io:${pkg.name}@${pkg.version}`);
    const lookup = lookups.get(pkg.name)!;
    if ("error" in lookup) {
      failures.push(
        `crates.io index lookup failed for ${label}: ${inline(lookup.error)}`,
      );
      continue;
    }
    const entry = Object.hasOwn(lookup.data, pkg.version)
      ? lookup.data[pkg.version]
      : undefined;
    if (entry === undefined) {
      failures.push(`crates.io index has no record of ${label}`);
      continue;
    }
    if (!entry.yanked) continue;

    const key = `${pkg.name}@${pkg.version}`;
    const baseSum = checksums.base.get(key) ?? null;
    const candidateSum = checksums.candidate.get(key) ?? null;
    if (baseSum === null || candidateSum === null) {
      failures.push(
        `retained yanked ${label} has no Cargo.lock checksum, so its identity cannot be verified`,
      );
      continue;
    }
    if (baseSum !== candidateSum) {
      failures.push(
        `retained yanked ${label} has a different checksum on the base and the candidate`,
      );
      continue;
    }
    if (candidateSum !== entry.checksum) {
      failures.push(
        `retained yanked ${label} checksum does not match the crates.io index: possible compromise, escalate`,
      );
      continue;
    }

    let listed: Record<string, RegistryVersionInfo>;
    try {
      listed = (await deps.fetchCrateVersions(pkg.name)) ?? {};
    } catch (error: unknown) {
      failures.push(
        `replacement lookup failed for retained yanked ${label}: ${
          inline(errorText(error))
        }`,
      );
      continue;
    }
    const pinned = parseSemver(pkg.version);
    if (pinned === null) {
      failures.push(
        `cannot confirm whether retained yanked ${label} has an eligible replacement: version is not semver`,
      );
      continue;
    }
    const candidates: PatchCandidate[] = [];
    for (const [version, info] of Object.entries(listed)) {
      const parsed = parseSemver(version);
      if (
        parsed === null || parsed.pre.length > 0 ||
        compareSemver(parsed, pinned) <= 0
      ) {
        continue;
      }
      candidates.push({
        version,
        publishedAt: info.publishedAt,
        compatible: info.yanked ? false : isCompatible(pinned, parsed),
      });
    }
    const suitability = assessFixSuitability({
      dependencyKey: `crates.io:${pkg.name}`,
      patchStatus: candidates.length > 0 ? "patched" : "no-patch",
      candidates,
      minimumAgeHours: minimumAgeHoursFor(pkg.name),
      now: deps.now,
    });
    if (suitability.kind === "suitable") {
      failures.push(
        `retained yanked ${label} has an eligible replacement ${
          inline(suitability.version)
        } published ${inline(suitability.publishedAt ?? "n/a")}: update to it`,
      );
    } else if (suitability.kind === "no-suitable-fix") {
      tracked.push(
        `tracked registry finding (passes, not a clean scan): ${label} is yanked on crates.io and retained unchanged from the base with a verified checksum — no eligible replacement: ${suitability.reason}, candidate ${
          inline(suitability.candidate ?? "none")
        } published ${
          inline(suitability.candidatePublishedAt ?? "n/a")
        }, eligible ${suitability.eligibleAt ?? "n/a"}`,
      );
    } else {
      failures.push(
        `cannot confirm whether retained yanked ${label} has an eligible replacement: ${
          inline(suitability.reason)
        }`,
      );
    }
  }
  return { failures: failures.sort(), tracked: tracked.sort() };
}
