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
 *  - no eligible replacement: the registry listing must agree with the sparse
 *    index. Every stable unyanked version, newer or older, is judged from the
 *    actual Cargo requirements, requested features and dependencies
 *    ({@link judgeCandidate}). A replacement for a yanked release need not
 *    wait out the minimum age: the quarantine guards routine bumps, not the
 *    move off a yanked release. Without that evidence, retention fails
 *    closed. An eligible replacement is a failure naming it; when none exists
 *    the crate passes as a tracked finding carrying a recheck date one default
 *    review interval on (the same rule as a deferred tracking issue).
 * A failed lookup, a version the index has no record of, or an answer that
 * cannot confirm the replacement state is a failure, never a pass.
 *
 * Replacement selection is delegated to {@link assessFixSuitability}. All I/O is injected
 * through {@link YankedRetentionDeps}.
 */
import {
  assessFixSuitability,
  type PatchCandidate,
} from "./advisory_fix_suitability.ts";
import {
  lookupEach,
  type LookupResult,
  packageKey,
  sortedDistinctPackages,
} from "./advisory_introduced_packages.ts";
import {
  DEFAULT_REVIEW_INTERVAL_HOURS,
  exposureNotIncreased,
  inline,
  recheckFor,
} from "./advisory_lifecycle.ts";
import type { CargoDependent } from "./cargo_lock_inventory.ts";
import {
  type CombinedRequests,
  enabledFeatures,
  judgeCandidate,
  type LockedVersions,
} from "./cargo_candidate_eligibility.ts";
import {
  type CrateRequest,
  type IndexDependency,
  manifestRequests,
  type ManifestRequirements,
  normaliseCrateName,
  requestsOfPinned,
  versionMatchesRequirement,
} from "./cargo_requirements.ts";
import type { CrateIndexEntry } from "./crates_sparse_index.ts";
import { errorText } from "./default_branch_ancestry.ts";
import type { LockPackage } from "./deno_lock_inventory.ts";
import {
  fetchRegistryVersions,
  type OsvScanDeps,
  parseSemver,
  type RegistryVersionInfo,
} from "./osv_advisory_scan.ts";

/**
 * What the retention check knows of the Cargo requirements on a retained crate:
 * the candidate lockfile's dependents of it, and the `Cargo.toml` manifests of
 * the repository's own crates.
 */
export interface RequirementEvidence {
  /** The candidate lockfile's direct dependents, keyed `name@version`. */
  dependents: ReadonlyMap<string, readonly CargoDependent[]>;
  manifests: readonly ManifestRequirements[];
  /** The candidate lockfile's crates.io versions, by normalised crate name. */
  locked: LockedVersions;
  /**
   * The crates.io names the lockfile uses, by normalised name: the index is
   * looked up by the real name. Without it a locked dependency's index entry
   * is unavailable.
   */
  lockedNames?: ReadonlyMap<string, string>;
}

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
 * for none. `evidence` is what the replacement check reads (see
 * {@link RequirementEvidence}); without it a replacement is unknown.
 */
export async function checkRetainedYankedCrates(
  retained: readonly LockPackage[],
  sides: { base: RetentionSide; candidate: RetentionSide },
  minimumAgeHoursFor: (name: string) => number | null,
  deps: YankedRetentionDeps,
  evidence?: RequirementEvidence,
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
    // Neither feed alone proves absence: require the same versions and yank flags.
    if (
      Object.keys(listed).length !== Object.keys(lookup.data).length ||
      Object.entries(lookup.data).some(([version, indexed]) =>
        !Object.hasOwn(listed, version) ||
        listed[version]!.yanked !== indexed.yanked
      )
    ) {
      failures.push(
        `cannot confirm whether retained yanked ${label} has an eligible replacement: versions listing disagrees with crates.io index`,
      );
      continue;
    }
    const candidates: PatchCandidate[] = [];
    let invalidVersion: string | undefined;
    let allowedBy: Promise<AllowedVersions> | undefined;
    const unresolved = new Map<string, string>();
    for (const [version, info] of Object.entries(listed)) {
      const parsed = parseSemver(version);
      if (parsed === null) {
        invalidVersion = version;
        break;
      }
      if (parsed.pre.length > 0 || version === pkg.version) continue;
      // A release, newer or older, is a replacement only where the Cargo
      // requirements, requested features and dependencies of the actual graph
      // allow it. A yanked one never is.
      let compatible: boolean | null = false;
      if (!info.yanked) {
        allowedBy ??= allowedVersions(pkg, evidence, lookups, deps);
        const allowed = await allowedBy;
        if ("reason" in allowed) {
          compatible = null;
          unresolved.set(version, allowed.reason);
        } else {
          const entry = Object.hasOwn(lookup.data, version)
            ? lookup.data[version]
            : undefined;
          const judged = await judgeWithRegistry(
            version,
            entry,
            allowed,
            evidence,
            lookups,
            deps,
          );
          compatible = judged.usable;
          if (judged.reason !== undefined) {
            unresolved.set(version, judged.reason);
          }
        }
      }
      candidates.push({ version, publishedAt: info.publishedAt, compatible });
    }
    if (invalidVersion !== undefined) {
      failures.push(
        `cannot confirm whether retained yanked ${label} has an eligible replacement: invalid registry version ${
          inline(invalidVersion)
        }`,
      );
      continue;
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
    } else if (suitability.kind === "unknown" && unresolved.size > 0) {
      const [version, reason] = [...unresolved][0]!;
      failures.push(
        `cannot confirm whether retained yanked ${label} has an eligible replacement: Cargo requirements not resolved for candidate ${
          inline(version)
        }: ${inline(reason)}`,
      );
    } else if (suitability.kind === "no-suitable-fix") {
      tracked.push(
        `tracked registry finding (passes, not a clean scan): ${label} is yanked on crates.io and retained unchanged from the base with a verified checksum and unchanged exposure — no eligible replacement: ${suitability.reason}, candidate ${
          inline(suitability.candidate ?? "none")
        } published ${
          inline(suitability.candidatePublishedAt ?? "n/a")
        }, recheck ${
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

/**
 * {@link judgeCandidate}, fetching the index entry of each locked dependency
 * the release asks features of. A fetch that fails leaves that entry
 * unavailable, which judges the release unknown.
 */
async function judgeWithRegistry(
  version: string,
  entry: CrateIndexEntry | undefined,
  allowed: CombinedRequests,
  evidence: RequirementEvidence | undefined,
  lookups: Map<string, LookupResult<Record<string, CrateIndexEntry>>>,
  deps: YankedRetentionDeps,
) {
  const names = evidence?.lockedNames ?? new Map<string, string>();
  const missing = new Set<string>();
  const registry = (crate: string, locked: string) => {
    const name = names.get(crate);
    if (name === undefined) return undefined;
    const found = lookups.get(name);
    if (found === undefined) {
      missing.add(name);
      return undefined;
    }
    if ("error" in found) return undefined;
    return Object.hasOwn(found.data, locked) ? found.data[locked] : undefined;
  };
  // Each pass may reach crates that the one before could not see.
  for (let pass = 0; pass <= names.size; pass++) {
    missing.clear();
    const judged = judgeCandidate(
      version,
      entry,
      allowed,
      evidence?.locked ?? new Map(),
      registry,
    );
    if (missing.size === 0) return judged;
    for (
      const [name, found] of await lookupEach(
        [...missing],
        (n) => deps.fetchCrateIndex(n),
      )
    ) {
      lookups.set(name, found);
    }
  }
  return judgeCandidate(
    version,
    entry,
    allowed,
    evidence?.locked ?? new Map(),
    registry,
  );
}

type AllowedVersions = CombinedRequests | { reason: string };

/**
 * What every dependent of `pkg` asks of it, each request's features including
 * the ones its dependent's own `[features]` table asks. A repository crate's
 * come from its `Cargo.toml`, a crates.io crate's from its sparse-index entry.
 * Any dependent whose requirement is not available makes the result a reason.
 */
async function requestsOn(
  pkg: LockPackage,
  evidence: RequirementEvidence | undefined,
  lookups: Map<string, LookupResult<Record<string, CrateIndexEntry>>>,
  deps: YankedRetentionDeps,
  visiting: ReadonlySet<string> = new Set(),
): Promise<{ requests: CrateRequest[] } | { reason: string }> {
  if (evidence === undefined) return { reason: "no Cargo requirements given" };
  const dependents = evidence.dependents.get(`${pkg.name}@${pkg.version}`) ??
    [];
  if (dependents.length === 0) {
    return { reason: "the lockfile records no dependent of it" };
  }
  const registry = [
    ...new Set(
      dependents.filter((d) => d.origin === "crates.io").map((d) => d.name),
    ),
  ].filter((name) => !lookups.has(name));
  for (
    const [name, found] of await lookupEach(
      registry,
      (n) => deps.fetchCrateIndex(n),
    )
  ) {
    lookups.set(name, found);
  }

  const requests: CrateRequest[] = [];
  for (const dependent of dependents) {
    const who = `${dependent.name}@${dependent.version}`;
    let stated: CrateRequest[] | null;
    if (dependent.origin === "path") {
      stated = manifestRequests(evidence.manifests, dependent.name, pkg.name);
      if (stated === null) {
        return { reason: `no Cargo.toml requirement on it from ${who}` };
      }
    } else if (dependent.origin === "crates.io") {
      const found = lookups.get(dependent.name)!;
      if ("error" in found) {
        return {
          reason: `index lookup failed for ${who}: ${found.error}`,
        };
      }
      const entry = Object.hasOwn(found.data, dependent.version)
        ? found.data[dependent.version]
        : undefined;
      const viaFeatures = await registryRequests(
        {
          ecosystem: "crates.io",
          name: dependent.name,
          version: dependent.version,
        },
        pkg,
        entry,
        evidence,
        lookups,
        deps,
        visiting,
      );
      if ("reason" in viaFeatures) {
        return { reason: `${who}: ${viaFeatures.reason}` };
      }
      stated = viaFeatures.requests;
      if (stated === null) {
        return { reason: `no index requirement on it from ${who}` };
      }
    } else {
      return {
        reason: `${who} is from a source whose requirements are unavailable`,
      };
    }
    const own = requestsOfPinned(stated, pkg.version);
    if (own === null) {
      return {
        reason:
          `${who} states no readable requirement the lockfile version meets`,
      };
    }
    requests.push(...own);
  }
  return { requests };
}

/**
 * The requests a locked crates.io crate's index entry makes of `pkg`: each
 * dependency entry's own features plus the ones the crate's `[features]` table
 * asks of it (`key/feature`, `key?/feature`) through the features that are
 * active for it in the lockfile's graph. Those are what its own dependents
 * request ({@link requestsOn}), so the table is resolved only when it names the
 * dependency. `requests` is null when the entry has no dependency on `pkg`.
 */
async function registryRequests(
  parent: LockPackage,
  pkg: LockPackage,
  entry: CrateIndexEntry | undefined,
  evidence: RequirementEvidence,
  lookups: Map<string, LookupResult<Record<string, CrateIndexEntry>>>,
  deps: YankedRetentionDeps,
  visiting: ReadonlySet<string>,
): Promise<{ requests: CrateRequest[] | null } | { reason: string }> {
  const wanted = normaliseCrateName(pkg.name);
  const edges = (entry?.dependencies ?? []).filter((d) =>
    d.kind !== "dev" && normaliseCrateName(d.package ?? d.name) === wanted
  );
  if (entry?.dependencies === undefined || edges.length === 0) {
    return { requests: null };
  }
  const table = entry.features;
  const namesEdge = (item: string) =>
    edges.some((e) =>
      item.startsWith(`${e.name}/`) || item.startsWith(`${e.name}?/`)
    );
  const named = table !== undefined &&
    Object.values(table).some((items) => items.some(namesEdge));
  const none = (e: IndexDependency): CrateRequest => ({
    requirement: e.req,
    features: e.features ?? [],
    defaultFeatures: e.defaultFeatures ?? true,
  });
  if (!named) {
    // Without a feature table nothing is known of what the crate asks.
    return table === undefined
      ? { requests: edges.map((e) => ({ ...none(e), features: null })) }
      : { requests: edges.map(none) };
  }
  const key = `${parent.name}@${parent.version}`;
  if (visiting.has(key)) return { reason: "its dependents form a cycle" };
  const active = await requestsOn(
    parent,
    evidence,
    lookups,
    deps,
    new Set([...visiting, key]),
  );
  if ("reason" in active) {
    return {
      reason:
        `features of it that ask for ${pkg.name} are not established: ${active.reason}`,
    };
  }
  if (active.requests.some((r) => r.features === null)) {
    return {
      reason:
        `features of it that ask for ${pkg.name} are not established: a dependent's requested features cannot be read`,
    };
  }
  const { asked } = enabledFeatures(
    table!,
    new Set(
      entry.dependencies.filter((d) => d.optional && d.kind !== "dev").map((
        d,
      ) => d.name),
    ),
    [...new Set(active.requests.flatMap((r) => r.features ?? []))],
    active.requests.some((r) => r.defaultFeatures),
  );
  return {
    requests: edges.map((e) => ({
      ...none(e),
      features: [
        ...new Set([...(e.features ?? []), ...(asked.get(e.name) ?? [])]),
      ],
    })),
  };
}

/** What every dependent of a retained crate asks of its replacement. */
async function allowedVersions(
  pkg: LockPackage,
  evidence: RequirementEvidence | undefined,
  lookups: Map<string, LookupResult<Record<string, CrateIndexEntry>>>,
  deps: YankedRetentionDeps,
): Promise<AllowedVersions> {
  const found = await requestsOn(pkg, evidence, lookups, deps);
  if ("reason" in found) return found;
  const { requests } = found;
  const features = requests.some((r) => r.features === null)
    ? null
    : [...new Set(requests.flatMap((r) => r.features ?? []))];
  return {
    features,
    defaultFeatures: requests.some((r) => r.defaultFeatures),
    matches: (version) => {
      let all: boolean | null = true;
      for (const { requirement } of requests) {
        const matches = versionMatchesRequirement(requirement, version);
        if (matches === null) return null;
        if (!matches) all = false;
      }
      return all;
    },
  };
}

/** The crates.io names of a candidate lockfile's packages, by normalised name. */
export function lockedNames(
  packages: readonly LockPackage[],
): Map<string, string> {
  return new Map(
    packages.filter((p) => p.ecosystem === "crates.io").map((
      p,
    ) => [normaliseCrateName(p.name), p.name]),
  );
}

/** The crates.io versions of a candidate lockfile's packages, by normalised name. */
export function lockedVersions(
  packages: readonly LockPackage[],
): LockedVersions {
  const out = new Map<string, string[]>();
  for (const pkg of packages) {
    if (pkg.ecosystem !== "crates.io") continue;
    const name = normaliseCrateName(pkg.name);
    out.set(name, [...(out.get(name) ?? []), pkg.version]);
  }
  return out;
}
