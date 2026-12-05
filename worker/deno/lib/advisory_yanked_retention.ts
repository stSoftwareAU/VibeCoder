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
 *  - unchanged exposure: every candidate exposure token (the dependency paths
 *    and instances the lockfile records for it) is on the base, and both sides
 *    record exposure for it; new or increased exposure is a failure;
 *  - no eligible replacement: a strictly newer, non-prerelease version that is
 *    compatible and clears the minimum dependency age. One that exists is a
 *    failure naming it; when none exists the crate passes as a tracked finding
 *    carrying a recheck date: the too-young candidate's eligible time, else one
 *    default review interval on (the same rule as a deferred tracking issue).
 * A failed lookup, a version the index has no record of, or an answer that
 * cannot confirm the replacement state is a failure, never a pass.
 *
 * Replacement selection is delegated to {@link assessFixSuitability} and the
 * compatibility rule to {@link fixCandidateCompatible}. All I/O is injected
 * through {@link YankedRetentionDeps}.
 */
import {
  assessFixSuitability,
  type PatchCandidate,
} from "./advisory_fix_suitability.ts";
import {
  lookupEach,
  packageKey,
  sortedDistinctPackages,
} from "./advisory_introduced_packages.ts";
import {
  DEFAULT_REVIEW_INTERVAL_HOURS,
  exposureNotIncreased,
  inline,
  recheckFor,
} from "./advisory_lifecycle.ts";
import type { CrateIndexEntry } from "./crates_sparse_index.ts";
import { errorText } from "./default_branch_ancestry.ts";
import type { LockPackage } from "./deno_lock_inventory.ts";
import {
  compareSemver,
  fetchRegistryVersions,
  fixCandidateCompatible,
  type OsvScanDeps,
  parseSemver,
  type RegistryVersionInfo,
} from "./osv_advisory_scan.ts";

export type YankedRetentionDeps =
  & Pick<OsvScanDeps, "fetchTimeData" | "fetchCrateVersions" | "now">
  & {
    /** The crates.io sparse index entries of a crate, by version. */
    fetchCrateIndex: (name: string) => Promise<Record<string, CrateIndexEntry>>;
  };

/** One lockfile side's facts about the retained crates, keyed by `name@version`. */
export interface RetentionSide {
  /** The Cargo.lock checksum, null when absent. */
  checksums: Map<string, string | null>;
  /** The exposure tokens; a key with no entry means none was recorded. */
  exposure: Map<string, string[]>;
}

/**
 * crates.io packages that the base and the candidate both keep at the same
 * version: de-duplicated, sorted by key.
 */
export function retainedCrates(
  base: readonly LockPackage[],
  candidate: readonly LockPackage[],
): LockPackage[] {
  const onBase = new Set(
    base.filter((p) => p.ecosystem === "crates.io").map((p) => packageKey(p)),
  );
  return sortedDistinctPackages(
    candidate.filter((p) =>
      p.ecosystem === "crates.io" && onBase.has(packageKey(p))
    ),
  );
}

/**
 * The failures (blocking) and tracked lines (passing, not a clean scan) for
 * the retained crates. `sides` gives each lockfile side's checksums and
 * exposure. `minimumAgeHoursFor` gives a crate's minimum age in hours, or null
 * for none.
 */
export async function checkRetainedYankedCrates(
  retained: readonly LockPackage[],
  sides: { base: RetentionSide; candidate: RetentionSide },
  minimumAgeHoursFor: (name: string) => number | null,
  deps: YankedRetentionDeps,
): Promise<{ failures: string[]; tracked: string[] }> {
  const names = [...new Set(retained.map((p) => p.name))];
  const lookups = await lookupEach(names, (name) => deps.fetchCrateIndex(name));

  const failures: string[] = [];
  const tracked: string[] = [];
  for (const pkg of retained) {
    const label = inline(packageKey(pkg));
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
    const baseSum = sides.base.checksums.get(key) ?? null;
    const candidateSum = sides.candidate.checksums.get(key) ?? null;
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

    const baseExposure = sides.base.exposure.get(key);
    const candidateExposure = sides.candidate.exposure.get(key);
    if (baseExposure === undefined || candidateExposure === undefined) {
      failures.push(
        `retained yanked ${label} has no recorded exposure, so its exposure cannot be compared`,
      );
      continue;
    }
    if (!exposureNotIncreased(candidateExposure, baseExposure)) {
      failures.push(
        `retained yanked ${label} has new or increased exposure in the candidate`,
      );
      continue;
    }

    let listed: Record<string, RegistryVersionInfo>;
    try {
      listed = await fetchRegistryVersions(pkg, deps);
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
      // SIMPLE-ON-PURPOSE: newer versions only, since Cargo.toml requirements are not read and a downgrade may break them — upgrade when the check reads Cargo.toml version requirements.
      if (
        parsed === null || parsed.pre.length > 0 ||
        compareSemver(parsed, pinned) <= 0
      ) {
        continue;
      }
      candidates.push({
        version,
        publishedAt: info.publishedAt,
        compatible: fixCandidateCompatible(pkg, pinned, version, info),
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
        `tracked registry finding (passes, not a clean scan): ${label} is yanked on crates.io and retained unchanged from the base with a verified checksum and unchanged exposure — no eligible newer replacement: ${suitability.reason}, candidate ${
          inline(suitability.candidate ?? "none")
        } published ${
          inline(suitability.candidatePublishedAt ?? "n/a")
        }, eligible ${inline(suitability.eligibleAt ?? "n/a")}, recheck ${
          // Non-null: recheckFor returns null only when the kind is not no-suitable-fix.
          inline(
            recheckFor(suitability, deps.now, DEFAULT_REVIEW_INTERVAL_HOURS)!,
          )}`,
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
