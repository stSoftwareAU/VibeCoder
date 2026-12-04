/**
 * Read-only merge qualification of a pull request's lockfile against its base
 * (Issue #5717). Scans both lockfiles through OSV, then asks
 * {@link qualifyMergeCandidate} for the verdict. A scan that cannot complete,
 * on either side, fails the gate rather than reading as clean.
 *
 * All I/O is injected through {@link AdvisoryQualifyDeps}.
 */
import {
  type QualificationScan,
  qualifyMergeCandidate,
  type TrackedRisk,
} from "./advisory_lifecycle.ts";
import { parseDenoLockInventory } from "./deno_lock_inventory.ts";
import {
  isValidExcludeEntry,
  parseMinimumDependencyAgeHours,
} from "./deno_minimum_dependency_age.ts";
import {
  type OsvScanDeps,
  scanNpmPackagesWithOsv,
} from "./osv_advisory_scan.ts";
import { redactSecrets } from "./secret_redaction.ts";

export interface AdvisoryQualifyOptions {
  baseLock?: string;
  candidateLock?: string;
  /** The candidate's deno.json. */
  config?: string;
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
}

export interface AdvisoryQualifyResult {
  success: boolean;
  message: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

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

/** Scan one lockfile text; a parse problem is a failed scan, never a clean one. */
export async function scanLockText(
  lockText: string,
  inventory: string,
  minimumAgeHoursFor: (packageName: string) => number | null,
  osv: OsvScanDeps,
): Promise<{ scan: QualificationScan; uncoveredJsr: string[] }> {
  let parsed;
  try {
    parsed = parseDenoLockInventory(lockText);
  } catch (error: unknown) {
    return {
      scan: { kind: "failed", reason: errorText(error) },
      uncoveredJsr: [],
    };
  }
  const scan = await scanNpmPackagesWithOsv(
    parsed.packages,
    { inventory, minimumAgeHoursFor },
    osv,
  );
  if (scan.kind === "complete") {
    return {
      scan: {
        kind: "complete",
        findings: scan.findings.map((finding) => ({
          ...finding,
          exposure: [
            ...new Set(
              finding.group.resolvedVersions.flatMap((version) =>
                parsed.exposureByPackage.get(
                  `${finding.group.dependencyKey.slice(4)}@${version}`,
                )!
              ),
            ),
          ].sort(),
        })),
      },
      uncoveredJsr: parsed.uncoveredJsr,
    };
  }
  return { scan, uncoveredJsr: parsed.uncoveredJsr };
}

async function readScan(
  path: string,
  what: string,
  inventory: string,
  resolver: (packageName: string) => number | null,
  deps: AdvisoryQualifyDeps,
): Promise<{ scan: QualificationScan; uncoveredJsr: string[] }> {
  let text: string;
  try {
    text = await deps.readTextFile(path);
  } catch (error: unknown) {
    return {
      scan: {
        kind: "failed",
        reason: `cannot read ${what} lockfile ${path}: ${errorText(error)}`,
      },
      uncoveredJsr: [],
    };
  }
  const result = await scanLockText(text, inventory, resolver, deps.osv);
  if (result.scan.kind === "failed") {
    return {
      scan: {
        kind: "failed",
        reason: `${what} lockfile ${path}: ${result.scan.reason}`,
      },
      uncoveredJsr: [],
    };
  }
  return result;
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
    } published ${s.candidatePublishedAt ?? "n/a"}, eligible ${
      s.eligibleAt ?? "n/a"
    }`;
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
      ["--config", config],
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

  let resolver: (packageName: string) => number | null;
  try {
    resolver = minimumAgeResolverFromConfig(await deps.readTextFile(config!));
  } catch (error: unknown) {
    return {
      success: false,
      message:
        `advisory-qualify: cannot determine the minimum dependency age from ${config}: ${
          errorText(error)
        }`,
    };
  }

  const [base, candidate] = await Promise.all([
    readScan(baseLock!, "base", inventory!, resolver, deps),
    readScan(candidateLock!, "candidate", inventory!, resolver, deps),
  ]);
  const verdict = qualifyMergeCandidate({
    base: base.scan,
    candidate: candidate.scan,
  });

  const lines = [`advisory-qualify verdict: ${verdict.verdict}`];
  if (verdict.verdict === "fail") {
    lines.push(...verdict.reasons.map((r) => `failure: ${r}`));
  }
  lines.push(...verdict.trackedRisks.map(describeRisk));
  if (candidate.uncoveredJsr.length > 0) {
    lines.push(
      `${candidate.uncoveredJsr.length} JSR packages are not covered by any advisory feed and were not scanned`,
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
  return { success: verdict.verdict === "pass", message: lines.join("\n") };
}
