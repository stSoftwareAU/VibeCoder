/** Bounded native Cargo resolution of age-eligible graphs (Issue #5751). */
import { parseCargoLockInventory } from "./cargo_lock_inventory.ts";
import type { LockPackage } from "./deno_lock_inventory.ts";
import type { AdvisoryQualifyResult } from "./advisory_qualify.ts";
import {
  compareSemver,
  parseSemver,
  type RegistryVersionInfo,
} from "./osv_advisory_scan.ts";
import {
  clearsMinimumAge,
  minimumAgeEligibleAtMs,
} from "./tool_release_age.ts";

export interface CargoAgeSelectionDeps {
  readLock: () => Promise<string>;
  writeLock: (text: string) => Promise<void>;
  /** Runs cargo update -p name@lockedVersion --precise candidate. */
  resolve: (
    name: string,
    lockedVersion: string,
    candidate: string,
  ) => Promise<{ code: number; output: string }>;
  versions: (name: string) => Promise<Record<string, RegistryVersionInfo>>;
  /** The shared fix-aware qualification, including fresh scans of both graphs. */
  qualify: (
    candidate: string,
  ) => Promise<AdvisoryQualifyResult>;
  /**
   * Whether a release still inside the window may be adopted as a security
   * fix (an advisory names it, or it replaces a yanked release). Absent means
   * never. Must not reject.
   */
  exempt?: (name: string, version: string) => Promise<boolean>;
}

export interface CargoAgeSelectionOptions {
  baseline: string;
  hours: number;
  now: Date;
  cutoffMs?: number;
  maxAttempts: number;
}

export interface CargoAgeSelectionResult {
  kind: "qualified" | "exhausted" | "unknown";
  reason: string;
  eligibleAt: string | null;
}

const key = (p: Pick<LockPackage, "name" | "version">) =>
  `${p.name}@${p.version}`;

/**
 * The registry supplies candidate versions; Cargo alone decides whether each
 * replacement resolves with the manifests and enabled features. Search the
 * offending crate then its ancestors, newest eligible stable releases first. The
 * complete resulting lock graph must qualify before it is retained.
 *
 * Failure restores the graph supplied on entry. A budget or unknown registry,
 * resolver or scanner result is unknown, never proof that no graph exists.
 */
export async function selectCargoGraph(
  options: CargoAgeSelectionOptions,
  deps: CargoAgeSelectionDeps,
): Promise<CargoAgeSelectionResult> {
  const initial = await deps.readLock();
  const baseline = new Set(
    parseCargoLockInventory(options.baseline).packages.map(key),
  );
  const cache = new Map<string, Promise<Record<string, RegistryVersionInfo>>>();
  const seen = new Set<string>();
  let attempts = 0;
  let earliest = Infinity;
  let unknown: string | null = null;
  let unsearchedCandidates: string | null = null;
  const versions = (name: string) => {
    let found = cache.get(name);
    if (!found) {
      found = deps.versions(name);
      cache.set(name, found);
    }
    return found;
  };
  const eligible = (info: RegistryVersionInfo) => {
    const time = Date.parse(info.publishedAt);
    return !info.yanked && Number.isFinite(time) &&
      clearsMinimumAge(time, options.now.getTime(), options.hours) &&
      (options.cutoffMs === undefined || time <= options.cutoffMs);
  };
  // A security fix skips the rolling window, never a yank or absolute cutoff.
  const securityFix = async (
    name: string,
    version: string,
    info: RegistryVersionInfo,
  ) => {
    const time = Date.parse(info.publishedAt);
    return deps.exempt !== undefined && !info.yanked &&
      Number.isFinite(time) &&
      (options.cutoffMs === undefined || time <= options.cutoffMs) &&
      await deps.exempt(name, version).catch(() => false);
  };
  const admissible = async (
    name: string,
    version: string,
    info: RegistryVersionInfo,
  ) => eligible(info) || await securityFix(name, version, info);
  const visit = async (text: string): Promise<boolean> => {
    if (seen.has(text)) return false;
    seen.add(text);
    const graph = parseCargoLockInventory(text);
    let bad: LockPackage | undefined;
    for (const pkg of graph.packages) {
      if (baseline.has(key(pkg))) continue;
      const info = (await versions(pkg.name))[pkg.version];
      if (!info || !Number.isFinite(Date.parse(info.publishedAt))) {
        unknown = `Registry publication data is unknown for ${key(pkg)}`;
        return false;
      }
      if (!(await admissible(pkg.name, pkg.version, info))) {
        bad = pkg;
        break;
      }
    }
    if (!bad) {
      const qualification = await deps.qualify(text);
      if (qualification.success) return true;
      bad = graph.packages.find((pkg) =>
        qualification.retryPackages?.some((rejected) =>
          key(rejected) === key(pkg)
        )
      );
      if (!bad) {
        unknown =
          `Graph qualification refused the candidate: ${qualification.message}`;
        return false;
      }
    }

    // Include every registry ancestor: a parent's minimum can preclude every
    // aged child even when another parent's eligible predecessor permits it.
    const targets = new Map<string, LockPackage>([[key(bad), bad]]);
    const queue = [bad];
    for (let i = 0; i < queue.length; i++) {
      for (
        const parent of graph.dependentsByPackage.get(key(queue[i]!)) ?? []
      ) {
        if (parent.origin !== "crates.io" || targets.has(key(parent))) continue;
        const pkg = graph.packages.find((p) =>
          p.name === parent.name && p.version === parent.version
        );
        if (pkg) {
          targets.set(key(pkg), pkg);
          queue.push(pkg);
        }
      }
    }
    for (const target of targets.values()) {
      const registry = await versions(target.name);
      const current = registry[target.version];
      if (!current || !Number.isFinite(Date.parse(current.publishedAt))) {
        unknown = `Registry publication data is unknown for ${key(target)}`;
        return false;
      }
      let unknownDate = false;
      const candidates = Object.entries(registry).filter(([version, info]) => {
        const parsed = parseSemver(version);
        const time = Date.parse(info.publishedAt);
        if (parsed && parsed.pre.length > 0 && eligible(info)) {
          unsearchedCandidates =
            "Eligible prerelease candidates require native prerelease constraints; stable selection did not prove exhaustion";
        }
        if (
          parsed && parsed.pre.length === 0 && !info.yanked &&
          !Number.isFinite(time)
        ) unknownDate = true;
        if (
          parsed && parsed.pre.length === 0 && !info.yanked &&
          Number.isFinite(time) && !eligible(info)
        ) {
          const due = minimumAgeEligibleAtMs(time, options.hours);
          if (due > options.now.getTime() && options.cutoffMs === undefined) {
            earliest = Math.min(earliest, due);
          }
        }
        return version !== target.version && parsed &&
          parsed.pre.length === 0 && !info.yanked;
      });
      const admitted: [string, RegistryVersionInfo][] = [];
      for (const [version, info] of candidates) {
        if (await admissible(target.name, version, info)) {
          admitted.push([version, info]);
        }
      }
      admitted.sort(([a], [b]) =>
        compareSemver(parseSemver(b)!, parseSemver(a)!)
      );
      if (unknownDate) {
        unsearchedCandidates =
          "Registry publication data is unknown for candidate releases";
      }
      for (const [version] of admitted) {
        if (attempts >= options.maxAttempts) {
          unknown =
            `Native resolution reached its ${options.maxAttempts}-attempt bound`;
          return false;
        }
        await deps.writeLock(text);
        attempts++;
        const resolved = await deps.resolve(
          target.name,
          target.version,
          version,
        );
        if (resolved.code !== 0) {
          // Cargo's resolver reports requirement/feature incompatibility in
          // this diagnostic. Network and tool faults must remain unknown.
          if (!resolved.output.includes("failed to select a version for")) {
            unknown = `Native Cargo resolution failed: ${resolved.output}`;
            return false;
          }
          continue;
        }
        if (await visit(await deps.readLock())) return true;
        if (unknown) return false;
      }
    }
    return false;
  };
  let qualified = false;
  try {
    if (
      !Number.isSafeInteger(options.maxAttempts) || options.maxAttempts < 1 ||
      !Number.isFinite(options.hours) || options.hours <= 0 ||
      !Number.isFinite(options.now.getTime()) ||
      (options.cutoffMs !== undefined && !Number.isFinite(options.cutoffMs))
    ) {
      throw new Error("Invalid Cargo age-selection budget, window or clock");
    }
    qualified = await visit(initial);
  } catch (error) {
    unknown = error instanceof Error ? error.message : String(error);
  }
  if (!qualified && unknown === null) {
    unknown = unsearchedCandidates;
  }
  if (!qualified) await deps.writeLock(initial);
  return {
    kind: qualified ? "qualified" : unknown ? "unknown" : "exhausted",
    reason: qualified ? "Native Cargo graph passed qualification" : unknown ??
      "No eligible graph resolves under the verified registry and manifest constraints",
    eligibleAt: Number.isFinite(earliest)
      ? new Date(earliest).toISOString()
      : null,
  };
}
