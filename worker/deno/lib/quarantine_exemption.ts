/**
 * Security fixes skip the release-age quarantine.
 *
 * The 24-hour quarantine guards against supply-chain attacks: a compromised
 * release is usually detected and yanked within a day, so a routine bump
 * waits that long before adopting a new version. It is not meant to hold back
 * a fix for a known vulnerability, which only prolongs the exposure. A
 * version therefore skips the window when either:
 *
 *  - **advisory-fix** — an OSV advisory (GHSA, RustSec, CVE) affecting the
 *    package names this exact version as its fix; or
 *  - **yanked-replacement** — it replaces a crates.io release that has been
 *    yanked.
 *
 * Every other check still applies: a version that is itself yanked never
 * qualifies, and integrity, advisory and quality gates are unchanged.
 *
 * The exemption needs positive evidence. When the advisory feed or the
 * registry cannot answer, no exemption is granted and the ordinary
 * quarantine applies, so an outage can never widen the exemption.
 *
 * Australian English used throughout (behaviour, organisation, etc.).
 */
import {
  fetchAdvisoryFixedVersions,
  fetchCrateVersions,
  type OsvScanDeps,
  type RegistryVersionInfo,
} from "./osv_advisory_scan.ts";

/** Ecosystems whose advisories and yanks the exemption can verify. */
export type ExemptEcosystem = "npm" | "crates.io";

/** Why a version may skip the release-age quarantine. */
export type QuarantineExemption =
  | { kind: "advisory-fix"; advisories: string[] }
  | { kind: "yanked-replacement"; replaced: string[] };

/** The version being adopted, and the versions of it the change replaces. */
export interface ExemptionSubject {
  ecosystem: ExemptEcosystem;
  name: string;
  version: string;
  /** Versions of the same package the base had and the change drops. */
  replaced: readonly string[];
}

/** Registry and advisory lookups; either may reject. */
export interface QuarantineExemptionDeps {
  advisoryFixes: (
    ecosystem: ExemptEcosystem,
    name: string,
  ) => Promise<Map<string, string[]>>;
  crateVersions: (name: string) => Promise<Record<string, RegistryVersionInfo>>;
}

/** The exemption lookups over an advisory scan's own OSV and crates.io access. */
export function quarantineExemptionDepsFrom(
  osv: Pick<OsvScanDeps, "fetch" | "fetchCrateVersions">,
): QuarantineExemptionDeps {
  return {
    advisoryFixes: (ecosystem, name) =>
      fetchAdvisoryFixedVersions(ecosystem, name, osv),
    crateVersions: (name) => osv.fetchCrateVersions(name),
  };
}

/** Production lookups: api.osv.dev and the crates.io versions API. */
export function defaultQuarantineExemptionDeps(): QuarantineExemptionDeps {
  return quarantineExemptionDepsFrom({
    fetch: globalThis.fetch,
    fetchCrateVersions: (name) => fetchCrateVersions(name),
  });
}

/**
 * The exemption a version qualifies for, or null when it must wait out the
 * quarantine like any routine bump. Never rejects: a failed lookup is no
 * exemption.
 */
export async function findQuarantineExemption(
  subject: ExemptionSubject,
  deps: QuarantineExemptionDeps,
): Promise<QuarantineExemption | null> {
  if (subject.ecosystem === "crates.io") {
    let listed: Record<string, RegistryVersionInfo>;
    try {
      listed = await deps.crateVersions(subject.name);
    } catch {
      return null;
    }
    const own = Object.hasOwn(listed, subject.version)
      ? listed[subject.version]
      : undefined;
    // A yanked or unlisted release is never a fix.
    if (own === undefined || own.yanked) return null;
    const yanked = subject.replaced.filter((v) =>
      v !== subject.version && Object.hasOwn(listed, v) &&
      listed[v]!.yanked === true
    );
    if (yanked.length > 0) {
      return { kind: "yanked-replacement", replaced: [...yanked].sort() };
    }
  }
  try {
    const fixes = await deps.advisoryFixes(subject.ecosystem, subject.name);
    const advisories = fixes.get(subject.version) ?? [];
    return advisories.length > 0
      ? { kind: "advisory-fix", advisories: [...advisories].sort() }
      : null;
  } catch {
    return null;
  }
}

/** One-line explanation for logs, gate output and PR comments. */
export function describeQuarantineExemption(
  label: string,
  exemption: QuarantineExemption,
): string {
  return exemption.kind === "advisory-fix"
    ? `${label} is the fix named by ${
      exemption.advisories.join(", ")
    }, so it skips the release-age quarantine as a security fix`
    : `${label} replaces yanked ${
      exemption.replaced.join(", ")
    }, so it skips the release-age quarantine as a yanked-release replacement`;
}
