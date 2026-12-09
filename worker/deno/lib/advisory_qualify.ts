/**
 * Read-only merge qualification of a pull request's lockfile against its base
 * (Issue #5717). Scans both lockfiles through OSV, then asks
 * {@link qualifyMergeCandidate} for the verdict. A scan that cannot complete,
 * on either side, fails the gate rather than reading as clean. It also checks
 * every package version the candidate introduces (absent from the base)
 * against the registry: too young for the minimum dependency age, yanked on
 * crates.io, or unconfirmable all fail the gate. For Cargo.lock, every
 * crates.io crate the base and the candidate both keep is looked up in the
 * crates.io sparse index; a failed lookup or a version the index has no record
 * of fails the gate. One the index lists as yanked must also have the same
 * Cargo.lock checksum on both sides matching the index, exposure that does not
 * grow, and no eligible replacement; with no replacement it passes as a
 * tracked registry finding. Other base packages are not rechecked.
 *
 * All I/O is injected through {@link AdvisoryQualifyDeps}.
 */
import {
  checkIntroducedPackages,
  introducedPackages,
} from "./advisory_introduced_packages.ts";
import {
  isUnchangedExposure,
  type QualificationScan,
  qualifyMergeCandidate,
  type TrackedRisk,
} from "./advisory_lifecycle.ts";
import {
  checkRetainedYankedCrates,
  lockedNames,
  lockedVersions,
  retainedCrates,
} from "./advisory_yanked_retention.ts";
import type { LockPackage } from "./deno_lock_inventory.ts";
import type { CrateIndexEntry } from "./crates_sparse_index.ts";
import {
  type CargoDependent,
  parseCargoLockInventory,
} from "./cargo_lock_inventory.ts";
import {
  type ManifestRequirements,
  parseManifestRequirements,
} from "./cargo_requirements.ts";
import { parseDenoLockInventory } from "./deno_lock_inventory.ts";
import {
  isValidExcludeEntry,
  parseMinimumDependencyAgeHours,
} from "./deno_minimum_dependency_age.ts";
import { type OsvScanDeps, scanPackagesWithOsv } from "./osv_advisory_scan.ts";
import {
  findQuarantineExemption,
  type QuarantineExemption,
  type QuarantineExemptionDeps,
  quarantineExemptionDepsFrom,
} from "./quarantine_exemption.ts";
import { errorText } from "./default_branch_ancestry.ts";
import { redactSecrets } from "./secret_redaction.ts";

export interface AdvisoryQualifyOptions {
  baseLock?: string;
  candidateLock?: string;
  /**
   * The base checkout's deno.json (deno.lock only), read for the minimum
   * dependency age; the caller passes the base's file so a PR cannot set its
   * own minimum age.
   */
  config?: string;
  /**
   * Minimum dependency age in hours (Cargo.lock only). Cargo has no native
   * setting, so the caller passes it explicitly; there is no default.
   */
  minimumAgeHours?: string;
  /**
   * Comma-separated `Cargo.toml` paths of the candidate checkout (Cargo.lock
   * only): the repository's own crates, whose requirements decide whether an
   * older release of a retained yanked crate is an eligible replacement.
   */
  manifests?: string;
  /** Inventory label recorded on findings. */
  inventory?: string;
  /**
   * A Markdown file to append the report to (`$GITHUB_STEP_SUMMARY`); the
   * report is passed through `redactSecrets` before it is written.
   */
  summaryFile?: string;
}

export interface AdvisoryQualifyDeps {
  readTextFile: (path: string) => Promise<string>;
  appendTextFile: (path: string, text: string) => Promise<void>;
  osv: OsvScanDeps;
  /**
   * The crates.io sparse index of a crate: checksum and yanked flag by version.
   * Consulted for each crate both lockfiles retain (Cargo.lock only).
   */
  fetchCrateIndex: (name: string) => Promise<Record<string, CrateIndexEntry>>;
  /**
   * Advisory and yank lookups that let an introduced security fix skip the
   * minimum age. Defaults to the OSV and crates.io access in `osv`.
   */
  exemption?: QuarantineExemptionDeps;
}

export interface AdvisoryQualifyResult {
  success: boolean;
  message: string;
  /** Cargo alternatives may be tried only after complete scans and known exposure refusals. */
  retryPackages?: Pick<LockPackage, "name" | "version">[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A glob where only `*` is a wildcard, anchored at both ends. Matched by
 * segments (prefix, ordered middles, suffix) rather than a built regular
 * expression, so config text never becomes a pattern.
 */
function globMatcher(glob: string): (name: string) => boolean {
  const parts = glob.split("*");
  if (parts.length === 1) return (name) => name === glob;
  const first = parts[0]!;
  const last = parts[parts.length - 1]!;
  const middles = parts.slice(1, -1);
  return (name) => {
    if (name.length < first.length + last.length) return false;
    if (!name.startsWith(first) || !name.endsWith(last)) return false;
    let at = first.length;
    const end = name.length - last.length;
    for (const middle of middles) {
      const found = name.indexOf(middle, at);
      if (found === -1 || found + middle.length > end) return false;
      at = found + middle.length;
    }
    return true;
  };
}

/**
 * Build the per-package minimum age (hours) from deno.json text. No setting
 * means no minimum (null). Anything unparseable throws so the caller fails closed.
 */
export function minimumAgeResolverFromConfig(
  configText: string,
): (packageName: string) => number | null {
  let config: unknown;
  try {
    config = JSON.parse(configText);
  } catch (error: unknown) {
    throw new Error(`deno.json is not valid JSON: ${errorText(error)}`);
  }
  if (!isRecord(config)) throw new Error("deno.json is not a JSON object");
  const setting = config.minimumDependencyAge;
  if (setting === undefined) return () => null;

  let ageValue: unknown = setting;
  let excludes: ((name: string) => boolean)[] = [];
  if (isRecord(setting)) {
    ageValue = setting.age;
    const exclude = setting.exclude ?? [];
    if (
      !Array.isArray(exclude) ||
      !exclude.every((e: unknown) =>
        typeof e === "string" && isValidExcludeEntry(e)
      )
    ) {
      throw new Error(
        "deno.json minimumDependencyAge.exclude must be a list of npm:/jsr: globs",
      );
    }
    excludes = (exclude as string[]).map(globMatcher);
  }
  if (typeof ageValue !== "string" && typeof ageValue !== "number") {
    throw new Error("deno.json minimumDependencyAge age is missing or invalid");
  }
  const hours = parseMinimumDependencyAgeHours(ageValue);
  if (hours === null) {
    throw new Error(
      `deno.json minimumDependencyAge age is not a supported duration: ${
        JSON.stringify(ageValue)
      }`,
    );
  }
  return (packageName) =>
    excludes.some((matches) => matches(`npm:${packageName}`)) ? 0 : hours;
}

export type LockKind = "deno.lock" | "Cargo.lock";

/** The supported lockfile kind of a path, by basename, or null. */
export function lockKind(path: string): LockKind | null {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return name === "deno.lock" || name === "Cargo.lock" ? name : null;
}

/** The one refusal message for a lockfile that is not a supported kind. */
export const unsupportedLockMessage = (path: string): string =>
  `unsupported lockfile ${path}: expected deno.lock or Cargo.lock`;

/** The one refusal for a `--minimum-age-hours` value that is not usable. */
export const MINIMUM_AGE_HOURS_REFUSAL =
  "--minimum-age-hours must be a non-negative number of hours";

/**
 * A numeric flag as `mod.ts` `parseArgs` delivers it, as text. The parser
 * JSON-parses every value, so `--minimum-age-hours 24` arrives as the number
 * 24, while a quoted or non-JSON value stays a string. Returns undefined when
 * the flag is absent and null for any other type (such as `true` for a flag
 * given no value), which the caller refuses by naming the flag.
 */
export function numericFlagText(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return value.trim();
  return null;
}

/**
 * Parse a minimum age in hours: a non-negative finite number from trimmed
 * text, else null.
 */
export function parseMinimumAgeHours(raw: string): number | null {
  const text = raw.trim();
  if (text === "") return null;
  const hours = Number(text);
  return Number.isFinite(hours) && hours >= 0 ? hours : null;
}

interface ScanResult {
  scan: QualificationScan;
  uncovered: string[];
  /** The parsed packages; empty when the lockfile could not be parsed. */
  packages: LockPackage[];
  /**
   * Cargo.lock checksums by `name@version` (null when absent); empty for
   * deno.lock and for a failed scan.
   */
  checksums: Map<string, string | null>;
  /**
   * Exposure tokens by `name@version`; empty for a failed scan. The parsed
   * lockfile's exposure, as the retention check compares it.
   */
  exposure: Map<string, string[]>;
  /** Cargo.lock dependents by `name@version`; empty otherwise. */
  dependents: Map<string, CargoDependent[]>;
}

/**
 * Scan one lockfile text, choosing the parser by the lock path's basename
 * (`deno.lock` or `Cargo.lock`). A parse problem is a failed scan, never a
 * clean one.
 */
export async function scanLockText(
  lockText: string,
  lockPath: string,
  inventory: string,
  minimumAgeHoursFor: (packageName: string) => number | null,
  osv: OsvScanDeps,
): Promise<ScanResult> {
  const failed = (reason: string) => ({
    scan: { kind: "failed" as const, reason },
    uncovered: [] as string[],
    packages: [] as LockPackage[],
    checksums: new Map<string, string | null>(),
    exposure: new Map<string, string[]>(),
    dependents: new Map<string, CargoDependent[]>(),
  });
  let parsed: {
    packages: LockPackage[];
    exposureByPackage: Map<string, string[]>;
    uncovered: string[];
    checksums: Map<string, string | null>;
    dependents: Map<string, CargoDependent[]>;
  };
  try {
    const kind = lockKind(lockPath);
    if (kind === "deno.lock") {
      const deno = parseDenoLockInventory(lockText);
      parsed = {
        packages: deno.packages,
        exposureByPackage: deno.exposureByPackage,
        uncovered: deno.uncoveredJsr,
        checksums: new Map<string, string | null>(),
        dependents: new Map<string, CargoDependent[]>(),
      };
    } else if (kind === "Cargo.lock") {
      const cargo = parseCargoLockInventory(lockText);
      parsed = {
        packages: cargo.packages,
        exposureByPackage: cargo.exposureByPackage,
        uncovered: cargo.uncovered,
        checksums: cargo.checksumByPackage,
        dependents: cargo.dependentsByPackage,
      };
    } else {
      return failed(unsupportedLockMessage(lockPath));
    }
  } catch (error: unknown) {
    return failed(errorText(error));
  }
  const scan = await scanPackagesWithOsv(
    parsed.packages,
    { inventory, minimumAgeHoursFor },
    osv,
  );
  if (scan.kind !== "complete") {
    return {
      scan,
      uncovered: parsed.uncovered,
      packages: parsed.packages,
      checksums: parsed.checksums,
      exposure: new Map<string, string[]>(),
      dependents: parsed.dependents,
    };
  }
  const findings = [];
  for (const finding of scan.findings) {
    // dependencyKey is `${ecosystem}:${name}`; the name has no leading ':'.
    const key = finding.group.dependencyKey;
    const name = key.slice(key.indexOf(":") + 1);
    const exposure = new Set<string>();
    for (const version of finding.group.resolvedVersions) {
      const found = parsed.exposureByPackage.get(`${name}@${version}`);
      if (found === undefined) {
        // Both parsers record exposure for every scanned package, so this only
        // fires if that invariant breaks; fail closed rather than drop exposure.
        return failed(
          `no exposure recorded for ${key}@${version} in ${lockPath}`,
        );
      }
      for (const e of found) exposure.add(e);
    }
    findings.push({ ...finding, exposure: [...exposure].sort() });
  }
  return {
    scan: { kind: "complete", findings },
    uncovered: parsed.uncovered,
    packages: parsed.packages,
    checksums: parsed.checksums,
    exposure: parsed.exposureByPackage,
    dependents: parsed.dependents,
  };
}

async function readScan(
  path: string,
  what: string,
  inventory: string,
  resolver: (packageName: string) => number | null,
  deps: AdvisoryQualifyDeps,
): Promise<ScanResult> {
  let text: string;
  try {
    text = await deps.readTextFile(path);
  } catch (error: unknown) {
    return {
      scan: {
        kind: "failed",
        reason: `cannot read ${what} lockfile ${path}: ${errorText(error)}`,
      },
      uncovered: [],
      packages: [],
      checksums: new Map(),
      exposure: new Map(),
      dependents: new Map(),
    };
  }
  const result = await scanLockText(text, path, inventory, resolver, deps.osv);
  if (result.scan.kind === "failed") {
    return {
      scan: {
        kind: "failed",
        reason: `${what} lockfile ${path}: ${result.scan.reason}`,
      },
      uncovered: [],
      packages: [],
      checksums: new Map(),
      exposure: new Map(),
      dependents: new Map(),
    };
  }
  return result;
}

/**
 * Whether a package version the candidate introduces is a security fix: the
 * versions of the same package the base had and the candidate dropped are
 * what it replaces.
 */
export function securityFixExemption(
  basePackages: readonly LockPackage[],
  candidatePackages: readonly LockPackage[],
  deps: QuarantineExemptionDeps,
): (pkg: LockPackage) => Promise<QuarantineExemption | null> {
  const kept = new Set(
    candidatePackages.map((p) => `${p.ecosystem}:${p.name}@${p.version}`),
  );
  return (pkg) => {
    if (pkg.ecosystem !== "npm" && pkg.ecosystem !== "crates.io") {
      return Promise.resolve(null);
    }
    const replaced = basePackages.filter((p) =>
      p.ecosystem === pkg.ecosystem && p.name === pkg.name &&
      !kept.has(`${p.ecosystem}:${p.name}@${p.version}`)
    ).map((p) => p.version);
    return findQuarantineExemption(
      {
        ecosystem: pkg.ecosystem,
        name: pkg.name,
        version: pkg.version,
        replaced,
      },
      deps,
    );
  };
}

function describeRisk(risk: TrackedRisk): string {
  const s = risk.suitability;
  const subject = `${risk.dependencyKey} ${risk.aliases.join(",")} ${
    risk.resolvedVersions.join(",")
  }`;
  const detail = s.kind === "suitable"
    ? `suitable fix ${s.version} available, not yet due — no remediation deadline is defined by policy; the tracking issue is promoted to actionable`
    : `no suitable fix: ${s.reason}, candidate ${
      s.candidate ?? "none"
    } published ${s.candidatePublishedAt ?? "n/a"}`;
  return `tracked risk (passes, not a clean scan): ${subject} — ${detail}`;
}

/** Run the read-only merge gate. */
export async function runAdvisoryQualify(
  options: AdvisoryQualifyOptions,
  deps: AdvisoryQualifyDeps,
): Promise<AdvisoryQualifyResult> {
  const { baseLock, candidateLock, config, inventory } = options;
  for (
    const [flag, value] of [
      ["--base-lock", baseLock],
      ["--candidate-lock", candidateLock],
      ["--inventory", inventory],
    ] as const
  ) {
    if (value === undefined || value.trim() === "") {
      return {
        success: false,
        message: `advisory-qualify: ${flag} is required`,
      };
    }
  }
  const refuse = (message: string): AdvisoryQualifyResult => ({
    success: false,
    message: `advisory-qualify: ${message}`,
  });
  const kind = lockKind(candidateLock!);
  if (kind === null) return refuse(unsupportedLockMessage(candidateLock!));
  const baseKind = lockKind(baseLock!);
  if (baseKind === null) return refuse(unsupportedLockMessage(baseLock!));
  if (baseKind !== kind) {
    return refuse(
      `--base-lock and --candidate-lock must be the same kind of lockfile (${baseKind} vs ${kind})`,
    );
  }
  const hasConfig = config !== undefined && config.trim() !== "";
  const hasAge = options.minimumAgeHours !== undefined &&
    options.minimumAgeHours.trim() !== "";

  const manifestPaths = (options.manifests ?? "").split(",").map((p) =>
    p.trim()
  ).filter((p) => p !== "");
  const hasManifests = manifestPaths.length > 0;

  let resolver: (packageName: string) => number | null;
  if (kind === "deno.lock") {
    if (hasAge) {
      return refuse(
        "--minimum-age-hours is not allowed with deno.lock; the minimum age comes from deno.json (--config)",
      );
    }
    if (!hasConfig) return refuse("--config is required for deno.lock");
    if (hasManifests) {
      return refuse(
        "--manifest is not allowed with deno.lock; it names Cargo.toml files",
      );
    }
    try {
      resolver = minimumAgeResolverFromConfig(
        await deps.readTextFile(config!),
      );
    } catch (error: unknown) {
      return refuse(
        `cannot determine the minimum dependency age from ${config}: ${
          errorText(error)
        }`,
      );
    }
  } else {
    if (hasConfig) {
      return refuse(
        "--config is not allowed with Cargo.lock; pass --minimum-age-hours instead",
      );
    }
    if (!hasAge) {
      return refuse("--minimum-age-hours is required for Cargo.lock");
    }
    const hours = parseMinimumAgeHours(options.minimumAgeHours!);
    if (hours === null) {
      return refuse(MINIMUM_AGE_HOURS_REFUSAL);
    }
    resolver = () => hours;
  }

  // A manifest that cannot be read is a refusal, not a missing requirement.
  const manifests: ManifestRequirements[] = [];
  for (const path of manifestPaths) {
    try {
      manifests.push(parseManifestRequirements(await deps.readTextFile(path)));
    } catch (error: unknown) {
      return refuse(`cannot read Cargo manifest ${path}: ${errorText(error)}`);
    }
  }

  const [base, candidate] = await Promise.all([
    readScan(baseLock!, "base", inventory!, resolver, deps),
    readScan(candidateLock!, "candidate", inventory!, resolver, deps),
  ]);
  const verdict = qualifyMergeCandidate({
    base: base.scan,
    candidate: candidate.scan,
  });

  // Only when both scans completed: a failed scan already fails the verdict.
  const admitted: string[] = [];
  let introducedReasons: string[] = [];
  let retention: { failures: string[]; tracked: string[] } = {
    failures: [],
    tracked: [],
  };
  if (base.scan.kind === "complete" && candidate.scan.kind === "complete") {
    [introducedReasons, retention] = await Promise.all([
      checkIntroducedPackages(
        introducedPackages(base.packages, candidate.packages),
        resolver,
        deps.osv,
        {
          exemption: securityFixExemption(
            base.packages,
            candidate.packages,
            deps.exemption ?? quarantineExemptionDepsFrom(deps.osv),
          ),
          admitted,
        },
      ),
      kind === "Cargo.lock"
        ? checkRetainedYankedCrates(
          retainedCrates(base.packages, candidate.packages),
          {
            base: { checksums: base.checksums, exposure: base.exposure },
            candidate: {
              checksums: candidate.checksums,
              exposure: candidate.exposure,
            },
          },
          resolver,
          {
            fetchCrateIndex: deps.fetchCrateIndex,
            fetchTimeData: deps.osv.fetchTimeData,
            fetchCrateVersions: deps.osv.fetchCrateVersions,
            now: deps.osv.now,
          },
          {
            dependents: candidate.dependents,
            manifests,
            locked: lockedVersions(candidate.packages),
            lockedNames: lockedNames(candidate.packages),
          },
        )
        : { failures: [], tracked: [] },
    ]);
  }
  const pass = verdict.verdict === "pass" &&
    introducedReasons.length === 0 && retention.failures.length === 0;

  const lines = [`advisory-qualify verdict: ${pass ? "pass" : "fail"}`];
  if (verdict.verdict === "fail") {
    lines.push(...verdict.reasons.map((r) => `failure: ${r}`));
  }
  lines.push(...introducedReasons.map((r) => `failure: ${r}`));
  lines.push(...retention.failures.map((r) => `failure: ${r}`));
  lines.push(...admitted.sort());
  lines.push(...verdict.trackedRisks.map(describeRisk));
  lines.push(...retention.tracked);
  if (candidate.uncovered.length > 0) {
    lines.push(
      `${candidate.uncovered.length} packages are not covered by any advisory feed and were not scanned (JSR, or git and non-crates.io registry crates)`,
    );
  }

  if (options.summaryFile !== undefined && options.summaryFile !== "") {
    const report = redactSecrets(
      `### Advisory qualification (${inventory})\n\n${
        lines.map((l) => `- ${l}`).join("\n")
      }\n`,
    );
    try {
      await deps.appendTextFile(options.summaryFile, report);
    } catch (error: unknown) {
      lines.push(
        `could not write summary ${options.summaryFile}: ${errorText(error)}`,
      );
    }
  }
  const retryPackages = !pass && kind === "Cargo.lock" &&
      base.scan.kind === "complete" && candidate.scan.kind === "complete" &&
      candidate.scan.findings.every((f) => f.suitability.kind !== "unknown") &&
      introducedReasons.length === 0 && retention.failures.length === 0
    ? candidate.packages.filter((pkg) =>
      candidate.scan.kind === "complete" &&
      candidate.scan.findings.some((f) =>
        f.group.dependencyKey === `crates.io:${pkg.name}` &&
        f.group.resolvedVersions.includes(pkg.version) &&
        base.scan.kind === "complete" &&
        !isUnchangedExposure(f.group, f.exposure, base.scan.findings)
      )
    ).map(({ name, version }) => ({ name, version }))
    : [];
  return {
    success: pass,
    message: lines.join("\n"),
    ...(retryPackages.length > 0 ? { retryPackages } : {}),
  };
}
