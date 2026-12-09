/**
 * Release-age verification for the `bump-deps.sh` path (Issue #3659).
 *
 * The quarantine window was advisory: `runBumpDeps` exported
 * `VIBE_BUMP_QUARANTINE_HOURS` into a **repo-supplied** `bump-deps.sh`
 * and never checked that the script honoured it. A managed repository's
 * own script therefore decided whether to respect the worker's
 * supply-chain policy, which inverts the trust relationship.
 *
 * This module verifies the versions a bump actually produced: it reads
 * the added lines of the bump diff, resolves each new external
 * `name@version` publish time from its registry, and blocks the bump
 * when one was published inside the window.
 *
 * Two deliberate boundaries:
 *
 *  - **Internal `@stsoftware/*` packages bypass the window** (0h), the
 *    same internal/external split as Issue #1613.
 *  - **An unverifiable age refuses the optional refresh.** Registry failures
 *    and unknown dates are indeterminate, never evidence of an eligible graph.
 *    The saved pre-refresh graph still goes through the required quality gate.
 *  - **An unrecognised dependency change fails closed.** An open-ended range,
 *    tag or unreadable diff is refused rather than passed unchecked.
 *  - **Security fixes skip the window.** A version an OSV advisory names as
 *    its fix, or one that replaces a yanked crates.io release, is adopted
 *    straight away; the window guards against supply-chain attacks on
 *    routine bumps, not against fixing a vulnerability
 *    (see `quarantine_exemption.ts`).
 *
 * Pure and fully injectable so it unit-tests with no network access.
 *
 * Australian English used throughout (behaviour, organisation, etc.).
 */

import {
  DEFAULT_FETCH_TIMEOUT_MS,
  discardBody,
  readTextBounded,
  withRequestTimeout,
} from "./bounded_fetch.ts";
import { fetchNpmTimeData } from "./npm_package_age.ts";
import { isValidDependencyAgeHours } from "./deno_minimum_dependency_age.ts";
import { scanBumpDiff } from "./bump_diff_scan.ts";
import { parseCargoLockInventory } from "./cargo_lock_inventory.ts";
import {
  defaultQuarantineExemptionDeps,
  describeQuarantineExemption,
  type ExemptEcosystem,
  findQuarantineExemption,
  type QuarantineExemption,
} from "./quarantine_exemption.ts";
import type {
  BumpedSpecifier,
  UnverifiableBumpLine,
} from "./bump_diff_scan.ts";

export type {
  BumpDiffScan,
  BumpedSpecifier,
  BumpRegistry,
  UnverifiableBumpLine,
} from "./bump_diff_scan.ts";
export { parseBumpedSpecifiers, scanBumpDiff } from "./bump_diff_scan.ts";

/** Age verdict for a single specifier. */
export interface BumpAgeVerdict {
  specifier: BumpedSpecifier;
  /** True when the version has aged past the quarantine window. */
  eligible: boolean;
  /** True when the publish time could not be determined. */
  indeterminate: boolean;
  /** Age in hours since publication, or `null` when indeterminate. */
  ageHours: number | null;
  /** ISO publish timestamp, or `null` when indeterminate. */
  publishedAt: string | null;
  /** Human-readable explanation suitable for a log line or PR comment. */
  reason: string;
  /** Set when a too-young version was admitted as a security fix. */
  exemption?: QuarantineExemption;
}

/** Aggregate outcome for one bump. */
export interface BumpAgeAuditResult {
  /** All verdicts, in input order (internal packages excluded). */
  verdicts: BumpAgeVerdict[];
  /** Verdicts that are definitively too new. */
  blocked: BumpAgeVerdict[];
  /** Verdicts whose age could not be verified. */
  indeterminate: BumpAgeVerdict[];
  /**
   * Dependency-shaped changes the scanner could not pin to a release
   * (Issue #3951). Non-empty means the bump is refused: the embargo
   * never got to look at these, so they must not pass by silence.
   */
  unverifiable: UnverifiableBumpLine[];
  /**
   * True only when every external specifier is verified as eligible and
   * no dependency change is unverifiable.
   */
  ok: boolean;
  /** Rejection reason when `ok` is false; empty string otherwise. */
  reason: string;
}

/** An audit that examined nothing and blocks nothing. */
export function emptyBumpAgeAudit(): BumpAgeAuditResult {
  return {
    verdicts: [],
    blocked: [],
    indeterminate: [],
    unverifiable: [],
    ok: true,
    reason: "",
  };
}

/**
 * An audit that could not run at all — the bump diff was unreadable
 * (Issue #3951).
 *
 * This fails **closed**. A bump the worker cannot inspect is a bump
 * whose quarantine it cannot vouch for, and reporting that as `ok: true`
 * is exactly the silent pass #3234 forbids.
 */
export function unreadableBumpAgeAudit(detail: string): BumpAgeAuditResult {
  const reason = `The bump diff could not be read, so the release-age ` +
    `quarantine could not be verified for any of the versions the bump ` +
    `introduced: ${detail}`;
  return {
    verdicts: [],
    blocked: [],
    indeterminate: [],
    unverifiable: [{ file: "", line: "", reason }],
    ok: false,
    reason,
  };
}

/** Injectable side-effects for {@link auditBumpedSpecifiers}. */
export interface BumpAgeDeps {
  /**
   * Return the ISO publish timestamp for a specifier, or `undefined`
   * when it cannot be determined. May reject — callers treat a thrown
   * error as indeterminate.
   */
  fetchPublishTime: (spec: BumpedSpecifier) => Promise<string | undefined>;
  /** Current wall-clock time. */
  now: () => Date;
  /**
   * Whether a version published inside the window may skip it as a security
   * fix; `replaced` lists the versions of the package the bump drops. Absent
   * means no exemption is ever granted. Must not reject.
   */
  exemption?: (
    spec: BumpedSpecifier,
    replaced: readonly string[],
  ) => Promise<QuarantineExemption | null>;
}

/**
 * Versions a bump replaced, keyed by {@link replacedKey}. Only crates.io
 * yanks are tracked, so only Cargo entries need it.
 */
export type ReplacedVersions = ReadonlyMap<string, readonly string[]>;

/** Key of a package in {@link ReplacedVersions}. */
export function replacedKey(
  registry: BumpedSpecifier["registry"],
  name: string,
) {
  return `${registry}:${name}`;
}

/**
 * Crates.io versions the base Cargo.lock had that the bumped one dropped,
 * merged into `into`. Pure; a lockfile that does not parse throws.
 */
export function addReplacedCrateVersions(
  baseLock: string,
  bumpedLock: string,
  into: Map<string, string[]>,
): void {
  const kept = new Set(
    parseCargoLockInventory(bumpedLock).packages.map((p) =>
      `${p.name}@${p.version}`
    ),
  );
  for (const pkg of parseCargoLockInventory(baseLock).packages) {
    if (pkg.ecosystem !== "crates.io") continue;
    if (kept.has(`${pkg.name}@${pkg.version}`)) continue;
    const key = replacedKey("crates", pkg.name);
    const list = into.get(key) ?? [];
    if (!list.includes(pkg.version)) list.push(pkg.version);
    into.set(key, list);
  }
}

/** The advisory ecosystem of a specifier, or null when none is covered. */
export function exemptEcosystem(spec: BumpedSpecifier): ExemptEcosystem | null {
  if (spec.registry === "crates") return "crates.io";
  if (spec.registry === "npm") return "npm";
  // An unknown-registry lockfile entry without a scope can only be npm.
  if (spec.registry === "unknown" && !spec.name.startsWith("@")) return "npm";
  return null;
}

/** Scope of internal packages, which are exempt from the window (#1613). */
const INTERNAL_SCOPE = "@stsoftware/";

/** True when a package is an internal `stSoftwareAU` one. */
export function isInternalPackage(name: string): boolean {
  return name.startsWith(INTERNAL_SCOPE);
}

/** Format a specifier as `name@version` for messages. */
function label(spec: BumpedSpecifier): string {
  return `${spec.name}@${spec.version}`;
}

/** Human-readable registry name for messages. */
function registryLabel(registry: BumpedSpecifier["registry"]): string {
  if (registry === "unknown") return "npm or JSR";
  if (registry === "crates") return "crates.io";
  return registry;
}

/**
 * Pure age evaluator: decide whether a specifier clears the window.
 *
 * `publishedAt` of `undefined` (unknown) or an unparseable timestamp
 * yields an indeterminate verdict, which refuses the optional refresh.
 *
 * A definitively too-young version's `reason` also names its
 * `earliest eligibility <ISO>` (publish time + floor, ISO-8601 UTC), the one
 * phrase the CI recheck parser reads, so the wait is stated at selection time
 * (Issue #5751).
 */
export function evaluateSpecifierAge(
  spec: BumpedSpecifier,
  publishedAt: string | undefined,
  quarantineHours: number,
  now: Date,
  cutoffMs?: number,
): BumpAgeVerdict {
  const floor = quarantineHours;
  if (
    !isValidDependencyAgeHours(floor) || floor === 0 ||
    !Number.isFinite(now.getTime()) ||
    (cutoffMs !== undefined && !Number.isFinite(new Date(cutoffMs).getTime()))
  ) {
    return {
      specifier: spec,
      eligible: false,
      indeterminate: false,
      ageHours: null,
      publishedAt: publishedAt ?? null,
      reason: `Invalid release-age quarantine or clock for ${label(spec)}.`,
    };
  }

  const publishedMs = publishedAt ? Date.parse(publishedAt) : Number.NaN;
  if (Number.isNaN(publishedMs)) {
    return {
      specifier: spec,
      eligible: false,
      indeterminate: true,
      ageHours: null,
      publishedAt: publishedAt ?? null,
      reason: `Could not resolve a ${registryLabel(spec.registry)} publish ` +
        `time for ${label(spec)}; the ${floor}h quarantine could not be ` +
        `verified.`,
    };
  }

  const ageHours = (now.getTime() - publishedMs) / 3_600_000;
  const afterCutoff = cutoffMs !== undefined && publishedMs > cutoffMs;
  const eligible = ageHours >= floor && !afterCutoff;
  const ageText = `${ageHours.toFixed(1)}h old`;
  const eligibility = new Date(publishedMs + floor * 3_600_000);
  return {
    specifier: spec,
    eligible,
    indeterminate: false,
    ageHours,
    publishedAt: publishedAt ?? null,
    reason: eligible
      ? `${label(spec)} is ${ageText} (>= ${floor}h quarantine).`
      : afterCutoff
      ? `${label(spec)} was published after the configured absolute cutoff ${
        new Date(cutoffMs!).toISOString()
      }; this version is ineligible while that cutoff remains configured.`
      : `${label(spec)} is only ${ageText} (< ${floor}h quarantine); ` +
        (Number.isFinite(eligibility.getTime())
          ? `earliest eligibility ${eligibility.toISOString()}.`
          : "earliest eligibility is outside the supported date range."),
  };
}

/**
 * Verify every specifier a bump introduced against the window.
 *
 * Internal `@stsoftware/*` packages are skipped outright (no lookup).
 * `ok` is false when a specifier is too young or its publication date
 * cannot be resolved. Unknown registry evidence cannot qualify a new pin.
 */
export async function auditBumpedSpecifiers(
  specifiers: readonly BumpedSpecifier[],
  quarantineHours: number,
  deps: BumpAgeDeps,
  cutoffMs?: number,
  replaced: ReplacedVersions = new Map(),
): Promise<BumpAgeAuditResult> {
  const verdicts: BumpAgeVerdict[] = [];
  for (const spec of specifiers) {
    if (isInternalPackage(spec.name)) continue;
    let publishedAt: string | undefined;
    try {
      publishedAt = await deps.fetchPublishTime(spec);
    } catch {
      publishedAt = undefined;
    }
    const verdict = evaluateSpecifierAge(
      spec,
      publishedAt,
      quarantineHours,
      deps.now(),
      cutoffMs,
    );
    verdicts.push(
      await admitSecurityFix(verdict, deps, replaced, cutoffMs),
    );
  }

  const blocked = verdicts.filter((v) => !v.eligible && !v.indeterminate);
  const indeterminate = verdicts.filter((v) => v.indeterminate);
  const deferred = indeterminate;
  return {
    verdicts,
    blocked,
    indeterminate,
    unverifiable: [],
    ok: blocked.length === 0 && deferred.length === 0,
    reason: buildAuditReason(blocked, [], quarantineHours, deferred),
  };
}

/**
 * Turn a too-young verdict into an eligible one when the version is a
 * security fix. Indeterminate ages, invalid windows and versions published
 * after a configured absolute cutoff keep their verdict: the exemption lifts
 * the rolling age window only.
 */
async function admitSecurityFix(
  verdict: BumpAgeVerdict,
  deps: BumpAgeDeps,
  replaced: ReplacedVersions,
  cutoffMs: number | undefined,
): Promise<BumpAgeVerdict> {
  const publishedMs = verdict.publishedAt === null
    ? Number.NaN
    : Date.parse(verdict.publishedAt);
  if (
    verdict.eligible || verdict.indeterminate || verdict.ageHours === null ||
    (cutoffMs !== undefined && !(publishedMs <= cutoffMs)) ||
    deps.exemption === undefined
  ) {
    return verdict;
  }
  const spec = verdict.specifier;
  let exemption: QuarantineExemption | null = null;
  try {
    exemption = await deps.exemption(
      spec,
      replaced.get(replacedKey(spec.registry, spec.name)) ?? [],
    );
  } catch {
    exemption = null;
  }
  if (exemption === null) return verdict;
  return {
    ...verdict,
    eligible: true,
    exemption,
    reason: `${describeQuarantineExemption(label(spec), exemption)} (${
      verdict.ageHours.toFixed(1)
    }h old).`,
  };
}

/** Compose the rejection reason from the failure modes. */
function buildAuditReason(
  blocked: readonly BumpAgeVerdict[],
  unverifiable: readonly UnverifiableBumpLine[],
  quarantineHours: number,
  deferred: readonly BumpAgeVerdict[] = [],
): string {
  const parts: string[] = [];
  if (blocked.length > 0) {
    parts.push(
      `The bump introduced ${blocked.length} dependency ` +
        `version(s) published inside the ${quarantineHours}h quarantine ` +
        `window, so \`bump-deps.sh\` did not honour ` +
        `\`VIBE_BUMP_QUARANTINE_HOURS\`: ${
          blocked.map((v) => v.reason).join(" ")
        }`,
    );
  }
  if (unverifiable.length > 0) {
    parts.push(
      `The bump introduced ${unverifiable.length} dependency change(s) the ` +
        `${quarantineHours}h release-age quarantine cannot verify, so the ` +
        `bump is refused rather than passed unchecked: ${
          unverifiable.map((u) => u.reason).join(" ")
        }`,
    );
  }
  if (deferred.length > 0) {
    parts.push(
      `The bump is deferred to the next cycle because a registry publish ` +
        `time could not be resolved for ${deferred.length} dependency ` +
        `version(s): ${deferred.map((v) => v.reason).join(" ")}`,
    );
  }
  return parts.join(" ");
}

/**
 * Audit a whole bump diff: scan it, verify the ages it can, and refuse
 * the dependency changes it cannot (Issue #3951).
 *
 * This is the entry point callers making a pass/fail decision must use.
 * `auditBumpedSpecifiers` alone sees only the verifiable half of a diff,
 * so a diff whose every dependency line is unrecognised would audit
 * clean — the silent pass this issue closed.
 */
export async function auditBumpDiff(
  diff: string,
  quarantineHours: number,
  deps: BumpAgeDeps,
  cutoffMs?: number,
  replaced: ReplacedVersions = new Map(),
): Promise<BumpAgeAuditResult> {
  const scan = scanBumpDiff(diff);
  const aged = await auditBumpedSpecifiers(
    scan.specifiers,
    quarantineHours,
    deps,
    cutoffMs,
    replaced,
  );
  const deferred = aged.indeterminate;
  return {
    ...aged,
    unverifiable: scan.unverifiable,
    ok: aged.blocked.length === 0 && scan.unverifiable.length === 0 &&
      deferred.length === 0,
    reason: buildAuditReason(
      aged.blocked,
      scan.unverifiable,
      quarantineHours,
      deferred,
    ),
  };
}

/**
 * User-Agent crates.io requires. A request without one is rejected.
 */
const CRATES_IO_USER_AGENT = "vibecoder (github.com/stSoftwareAU/VibeCoder)";

/**
 * Publish time (`created_at`) for one crates.io version, or `undefined`
 * when the registry cannot answer. Never throws: an unreachable API
 * defers the bump to the next cycle (Issue #4325).
 */
export async function fetchCratesPublishTime(
  name: string,
  version: string,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<string | undefined> {
  try {
    const resp = await fetchFn(
      `https://crates.io/api/v1/crates/${encodeURIComponent(name)}/${
        encodeURIComponent(version)
      }`,
      withRequestTimeout({
        method: "GET",
        headers: {
          accept: "application/json",
          "user-agent": CRATES_IO_USER_AGENT,
        },
      }, DEFAULT_FETCH_TIMEOUT_MS),
    );
    if (!resp.ok) {
      await discardBody(resp);
      return undefined;
    }
    const bodyResult = await readTextBounded(resp);
    if (!bodyResult.ok) return undefined;
    const body = JSON.parse(bodyResult.value);
    const created = (body as { version?: { created_at?: unknown } })?.version
      ?.created_at;
    return typeof created === "string" ? created : undefined;
  } catch {
    return undefined;
  }
}

/** Publish time from the JSR API, or `undefined`. Never throws. */
async function fetchJsrPublishTime(
  name: string,
  version: string,
): Promise<string | undefined> {
  const match = /^@([^/]+)\/(.+)$/.exec(name);
  if (!match) return undefined;
  try {
    // Issue #3710: bounded in time and in memory so a hung or hostile JSR
    // cannot wedge the worker.
    const resp = await fetch(
      `https://api.jsr.io/scopes/${encodeURIComponent(match[1]!)}/packages/${
        encodeURIComponent(match[2]!)
      }/versions/${encodeURIComponent(version)}`,
      withRequestTimeout({ method: "GET" }, DEFAULT_FETCH_TIMEOUT_MS),
    );
    if (!resp.ok) {
      await discardBody(resp);
      return undefined;
    }
    const bodyResult = await readTextBounded(resp);
    if (!bodyResult.ok) return undefined;
    const body = JSON.parse(bodyResult.value);
    const created = (body as { createdAt?: unknown })?.createdAt;
    return typeof created === "string" ? created : undefined;
  } catch {
    return undefined;
  }
}

/** Default production deps: real registry lookups + system clock. */
export function defaultBumpAgeDeps(): BumpAgeDeps {
  const exemptionDeps = defaultQuarantineExemptionDeps();
  return {
    exemption: async (spec, replaced) => {
      const ecosystem = exemptEcosystem(spec);
      return ecosystem === null ? null : await findQuarantineExemption(
        { ecosystem, name: spec.name, version: spec.version, replaced },
        exemptionDeps,
      );
    },
    fetchPublishTime: async (spec) => {
      if (spec.registry === "crates") {
        return await fetchCratesPublishTime(spec.name, spec.version);
      }
      // A lockfile entry names a package and version but not always the
      // registry (Issue #3951): try JSR first for scoped names, then npm.
      const tryJsr = spec.registry === "jsr" ||
        (spec.registry === "unknown" && spec.name.startsWith("@"));
      if (tryJsr) {
        const jsr = await fetchJsrPublishTime(spec.name, spec.version);
        if (jsr || spec.registry === "jsr") return jsr;
      }
      const times = await fetchNpmTimeData(spec.name);
      return times?.[spec.version];
    },
    now: () => new Date(),
  };
}
