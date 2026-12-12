/**
 * Dependabot alerts fetcher (Issue #3392, part of #3386).
 *
 * Reads a repository's **open Dependabot alerts** at every documented severity
 * (low, medium, high and critical) and returns a normalised, typed list. An
 * alert whose severity is not one of those four is an error, never silently
 * dropped. This is a pure fetch-and-normalise library — it files no issues and
 * takes no side effects beyond the injected `gh` call.
 *
 * Three outcomes are distinguished explicitly and must never be collapsed
 * into one another (fail-loud, Issue #3234):
 *
 *   - `alerts`            — 0..n normalised alerts, at any documented severity.
 *   - `feed-unavailable`  — HTTP 403/404: the caller has no access, or
 *                           Dependabot alerts are disabled for the repo.
 *                           This is NOT the same as "zero alerts"; the
 *                           downstream fail-loud sub-issue (#3396-scope)
 *                           surfaces it as an explicit signal rather than a
 *                           silent zero-findings pass.
 *   - `error`             — any other hard failure (network, 5xx, malformed
 *                           response, or an unrecognised severity). Surfaced,
 *                           never swallowed.
 *
 * Each alert also carries `firstPatchedVersion` and `vulnerableVersionRange`
 * so the fix status is visible downstream (Issue #5717).
 *
 * Free-text advisory fields (e.g. `summary`) are carried verbatim as data,
 * never interpreted as instructions.
 *
 * The `gh` runner is dependency-injected so tests never hit the network,
 * matching the DI convention used across `idle_task_templates/`.
 *
 * Australian English throughout (behaviour, normalise, authorised).
 */

import { normaliseAdvisoryId } from "../advisory_identity.ts";
import { runGhCommand } from "../github.ts";

/** Every severity this feed reports: the four GitHub documents (Issue #5717). */
export type AlertSeverity = "low" | "medium" | "high" | "critical";

/** The four documented severities. Any other value is an error, not a drop. */
const REPORTED_SEVERITIES: ReadonlySet<string> = new Set([
  "low",
  "medium",
  "high",
  "critical",
]);

/** A single normalised open Dependabot alert. */
export interface DependabotAlert {
  /** Repo-scoped alert number (stable identifier within the repo). */
  number: number;
  /** GitHub Security Advisory id, e.g. `GHSA-xxxx-xxxx-xxxx` (or ""). */
  ghsaId: string;
  /**
   * Every advisory id the alert names: the GHSA id, the CVE id and each
   * `identifiers[].value`, raw, keeping the first spelling of ids that
   * canonicalise alike. Used to match advisory tracking issues whose aliases
   * may hold the CVE but no GHSA id (Issue #5717). GitHub lists only GHSA and
   * CVE identifiers here, so a RUSTSEC-only tracker is not matched.
   */
  advisoryIds: string[];
  /** Affected package name, e.g. `lodash` (free text, verbatim). */
  packageName: string;
  /** Package ecosystem, e.g. `npm`, `pip`, `cargo` (free text, verbatim). */
  ecosystem: string;
  /** Advisory severity: one of the four documented severities. */
  severity: AlertSeverity;
  /** One-line advisory summary (free text, carried verbatim as data). */
  summary: string;
  /** Canonical GitHub URL for the alert. */
  htmlUrl: string;
  /**
   * First patched version. A string is the version GitHub names in
   * `security_vulnerability.first_patched_version.identifier`; `null` means the
   * API explicitly returned `first_patched_version: null` (no patched release
   * published); `undefined` means the field was absent or malformed, so the fix
   * status is unknown — never treat unknown as no-fix (Issue #5717).
   */
  firstPatchedVersion: string | null | undefined;
  /**
   * Affected version range from
   * `security_vulnerability.vulnerable_version_range` ("" when absent).
   */
  vulnerableVersionRange: string;
}

/**
 * Discriminated outcome of {@link fetchDependabotAlerts}. The three kinds are
 * kept distinct so `feed-unavailable` is never collapsed into an empty
 * `alerts` list (Issue #3392 scope, Issue #3234 fail-loud).
 */
export type DependabotAlertsResult =
  | { kind: "alerts"; alerts: DependabotAlert[] }
  | { kind: "feed-unavailable"; status: 403 | 404; reason: string }
  | { kind: "error"; error: string };

/** Injected `gh` runner. Returns raw stdout; throws (with gh stderr) on failure. */
export type GhApiRunner = (args: string[]) => Promise<string>;

/** Matches a valid `owner/repo` slug (no whitespace, exactly one slash). */
const REPO_SLUG = /^[^/\s]+\/[^/\s]+$/;

/**
 * Build the `gh api` argument list for open Dependabot alerts at every severity.
 *
 * `state=open` filters to open alerts. No server-side severity filter is sent,
 * so every documented severity is returned; an unrecognised severity is then a
 * hard error in {@link normaliseDependabotAlerts}, never a dropped alert.
 * `per_page=100` plus `--paginate` guarantees every page is returned (gh merges
 * the pages into a single JSON array), so a repo with more than 100 open alerts
 * is never silently truncated.
 *
 * Pure helper (extracted for unit testing).
 */
export function buildDependabotAlertsArgs(repo: string): string[] {
  return [
    "api",
    `repos/${repo}/dependabot/alerts?state=open&per_page=100`,
    "--paginate",
  ];
}

/**
 * Extract the HTTP status code from a `gh` error message, if present.
 *
 * `runGhCommandRaw` embeds gh's stderr in the thrown Error message, e.g.
 * `gh command failed (exit 1): gh: Not Found (HTTP 404)`. Returns the parsed
 * status or null when no `(HTTP nnn)` marker is present. Mirrors the
 * status-keyword classification in `claim_issue.classifyGhAssignError`.
 *
 * Pure helper (extracted for unit testing).
 */
export function parseHttpStatus(message: string): number | null {
  if (!message) return null;
  const match = /\(HTTP (\d{3})\)/.exec(message);
  if (match) return Number(match[1]);
  // Fall back to bare status keywords for runners that do not use the
  // `(HTTP nnn)` shape.
  const lower = message.toLowerCase();
  if (lower.includes("403") || lower.includes("forbidden")) return 403;
  if (lower.includes("404") || lower.includes("not found")) return 404;
  return null;
}

/**
 * Read a string field from an unknown record, returning "" when absent or
 * not a string. Never throws — free-text fields are optional and carried as
 * data.
 */
function str(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

/** Narrow an unknown value to a plain object, or null. */
function asRecord(value: unknown): Record<string, unknown> | null {
  return (typeof value === "object" && value !== null && !Array.isArray(value))
    ? value as Record<string, unknown>
    : null;
}

/**
 * The raw advisory ids an advisory names: `ghsa_id`, `cve_id` and each
 * string `identifiers[].value`, in that order. Ids that canonicalise alike
 * (`normaliseAdvisoryId`, else the exact string) keep only their first
 * spelling. Absent or malformed fields contribute nothing.
 */
function advisoryIdsOf(advisory: Record<string, unknown>): string[] {
  const identifiers = Array.isArray(advisory.identifiers)
    ? advisory.identifiers
    : [];
  const ids = [
    str(advisory, "ghsa_id"),
    str(advisory, "cve_id"),
    ...identifiers.map((entry) => {
      const record = asRecord(entry);
      return record ? str(record, "value") : "";
    }),
  ];
  const seen = new Set<string>();
  return ids.filter((id) => {
    const canonical = normaliseAdvisoryId(id) ?? id;
    if (id === "" || seen.has(canonical)) return false;
    seen.add(canonical);
    return true;
  });
}

/**
 * Normalise the raw Dependabot alerts API array into typed alerts, one for each
 * documented severity (low, medium, high, critical).
 *
 * The raw shape follows the GitHub REST Dependabot alerts response:
 * `security_advisory.{ghsa_id,cve_id,identifiers,severity,summary}`,
 * `security_vulnerability.package.{ecosystem,name}` (falling back to
 * `dependency.package`), and `html_url`. It also retains the fix status:
 * `security_vulnerability.first_patched_version.identifier` (string, `null` when
 * explicitly unpublished, `undefined` when absent or malformed) and
 * `security_vulnerability.vulnerable_version_range` (Issue #5717).
 *
 * Throws when the payload is not a JSON array (a hard, surfaced error — the
 * caller must not treat a malformed response as "no alerts"). It also throws
 * when an object entry's severity is not one of the four documented severities
 * (an empty or missing severity included), naming the alert number and value:
 * a malformed result fails closed and is never dropped. Entries that are not
 * objects are skipped.
 *
 * Pure helper (extracted for unit testing).
 */
export function normaliseDependabotAlerts(raw: unknown): DependabotAlert[] {
  if (!Array.isArray(raw)) {
    throw new Error(
      `Expected a JSON array of Dependabot alerts, got ${
        raw === null ? "null" : typeof raw
      }`,
    );
  }

  const alerts: DependabotAlert[] = [];
  for (const entry of raw) {
    const record = asRecord(entry);
    if (!record) continue;

    const advisory = asRecord(record.security_advisory) ?? {};
    const vulnerability = asRecord(record.security_vulnerability) ?? {};

    const numberRaw = record.number;
    const number = typeof numberRaw === "number" ? numberRaw : 0;

    // Severity: prefer the advisory severity, fall back to the
    // per-vulnerability severity. Lower-cased for a stable comparison. An
    // unrecognised severity is a hard error (fail closed), never a drop.
    const severityRaw = (str(advisory, "severity") ||
      str(vulnerability, "severity")).toLowerCase();
    if (!REPORTED_SEVERITIES.has(severityRaw)) {
      throw new Error(
        `Dependabot alert #${number} has an unrecognised severity ${
          JSON.stringify(severityRaw).slice(0, 40)
        }`,
      );
    }

    // Package/ecosystem: security_vulnerability.package first, then the
    // top-level dependency.package.
    const dependency = asRecord(record.dependency) ?? {};
    const pkg = asRecord(vulnerability.package) ??
      asRecord(dependency.package) ?? {};

    let firstPatchedVersion: string | null | undefined = undefined;
    if ("first_patched_version" in vulnerability) {
      const patched = vulnerability.first_patched_version;
      if (patched === null) {
        firstPatchedVersion = null;
      } else {
        const identifier = asRecord(patched)?.identifier;
        if (typeof identifier === "string" && identifier.trim() !== "") {
          firstPatchedVersion = identifier.trim();
        }
      }
    }

    alerts.push({
      number,
      ghsaId: str(advisory, "ghsa_id"),
      advisoryIds: advisoryIdsOf(advisory),
      packageName: str(pkg, "name"),
      ecosystem: str(pkg, "ecosystem"),
      severity: severityRaw as AlertSeverity,
      summary: str(advisory, "summary"),
      htmlUrl: str(record, "html_url"),
      firstPatchedVersion,
      vulnerableVersionRange: str(vulnerability, "vulnerable_version_range"),
    });
  }
  return alerts;
}

/**
 * Fetch a repository's open Dependabot alerts at every documented severity.
 *
 * @param repo  `owner/repo` slug.
 * @param runGh Injected `gh` runner (defaults to the retrying `runGhCommand`).
 * @returns A {@link DependabotAlertsResult} distinguishing alerts,
 *          feed-unavailable (403/404), and hard error (including an
 *          unrecognised severity). Never throws — every failure is surfaced as
 *          a typed result so the caller can fail loud.
 */
export async function fetchDependabotAlerts(
  repo: string,
  runGh: GhApiRunner = runGhCommand,
): Promise<DependabotAlertsResult> {
  const trimmed = (repo ?? "").trim();
  if (!REPO_SLUG.test(trimmed)) {
    return { kind: "error", error: `Invalid repo slug: "${repo}"` };
  }

  let raw: string;
  try {
    raw = await runGh(buildDependabotAlertsArgs(trimmed));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const status = parseHttpStatus(message);
    if (status === 403 || status === 404) {
      return { kind: "feed-unavailable", status, reason: message };
    }
    // Any other failure is a hard error — surfaced, never swallowed.
    return { kind: "error", error: message };
  }

  const trimmedRaw = raw.trim();
  if (!trimmedRaw) {
    // gh emits nothing when a paginated array endpoint has no results.
    return { kind: "alerts", alerts: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmedRaw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      kind: "error",
      error: `Failed to parse Dependabot alerts JSON: ${message}`,
    };
  }

  try {
    return { kind: "alerts", alerts: normaliseDependabotAlerts(parsed) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { kind: "error", error: message };
  }
}
