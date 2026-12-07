/**
 * Trusted scheduled advisory tracking (Issue #5717). The only writer of
 * advisory tracking issues: it scans every lockfile, merges the findings, and
 * reconciles them against the open tracking issues so each advisory has
 * exactly one issue, kept current and closed when no longer found.
 *
 * Fails closed: a failed scan or `gh` read returns before any write, and a
 * failed `gh` write stops the run. Open issues are listed without GitHub
 * search (which can lag) and filtered client-side by their marker; a listing
 * that fills {@link ISSUE_LIST_LIMIT} may be truncated, so it fails loud
 * rather than risk missing a tracker. Every outbound issue body and comment is
 * passed through `redactSecrets` at the point of writing (the whole body is
 * redacted; the marker line survives because it holds only a dependency key,
 * advisory ids, a state and dates, no secret-shaped text). All I/O is injected through
 * {@link AdvisoryTrackDeps}.
 */
import type { AdvisoryGroup } from "./advisory_identity.ts";
import { sharesAdvisory } from "./advisory_identity.ts";
import type { FixSuitability } from "./advisory_fix_suitability.ts";
import {
  DEFAULT_REVIEW_INTERVAL_HOURS,
  type ExposureFinding,
  mergeExposureFindings,
  parseTrackingMarker,
  type ReconcileAction,
  reconcileAdvisories,
  renderTrackingIssueBody,
  type TrackedAdvisory,
  worstSuitability,
} from "./advisory_lifecycle.ts";
import {
  lockKind,
  minimumAgeResolverFromConfig,
  parseMinimumAgeHours,
  scanLockText,
  unsupportedLockMessage,
} from "./advisory_qualify.ts";
import { spawnGh } from "./gh_spawn.ts";
import type { OsvScanDeps } from "./osv_advisory_scan.ts";
import { errorText } from "./default_branch_ancestry.ts";
import { redactSecrets } from "./secret_redaction.ts";

export interface GhResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type GhRunner = (args: string[], stdin?: string) => Promise<GhResult>;

export interface AdvisoryTrackOptions {
  repo?: string;
  /**
   * Comma-separated deno.lock or Cargo.lock paths; a deno.lock's config is the
   * deno.json beside it.
   */
  locks?: string;
  /** Minimum dependency age in hours for every Cargo.lock (Cargo has no native setting). */
  cargoMinimumAgeHours?: number;
  reviewIntervalHours?: number;
  trustedAuthor?: string;
}

export interface AdvisoryTrackDeps {
  readTextFile: (path: string) => Promise<string>;
  osv: OsvScanDeps;
  gh: GhRunner;
  now: Date;
}

export interface AdvisoryTrackResult {
  success: boolean;
  message: string;
}

export const DEFAULT_TRUSTED_AUTHORS = [
  "app/github-actions",
  "github-actions[bot]",
];

/** Budget for one `gh` call; the chokepoint clamps it to the run timeline. */
const GH_TIMEOUT_MS = 60_000;

/** The production `gh` runner, through the worker's `gh` chokepoint. */
export async function runGh(
  args: string[],
  stdin?: string,
): Promise<GhResult> {
  const r = await spawnGh(args, {
    timeoutMs: GH_TIMEOUT_MS,
    ...(stdin === undefined ? {} : { stdin }),
  });
  return { code: r.code, stdout: r.stdout, stderr: r.stderr };
}

/** The first non-empty stderr line, which names the cause. */
function stderrLine(r: GhResult): string {
  return r.stderr.split("\n").map((l) => l.trim()).find((l) => l !== "") ??
    `exit code ${r.code}`;
}

class TrackFailure extends Error {}

/** Most open issues one listing reads; a full page is treated as truncated. */
export const ISSUE_LIST_LIMIT = 1000;

/**
 * The open tracking issues of `repo` written by a trusted author, parsed from
 * their marker. Fails closed with a TrackFailure on a failed, unusable or
 * possibly truncated listing.
 */
export async function listTrackedAdvisories(
  repo: string,
  gh: GhRunner,
  trusted: readonly string[],
): Promise<TrackedAdvisory[]> {
  const listed = await gh([
    "issue",
    "list",
    "--repo",
    repo,
    "--state",
    "open",
    "--json",
    "number,body,author",
    "--limit",
    String(ISSUE_LIST_LIMIT),
  ]);
  if (listed.code !== 0) {
    throw new TrackFailure(`gh issue list failed: ${stderrLine(listed)}`);
  }
  const tracked: TrackedAdvisory[] = [];
  try {
    const issues: unknown = JSON.parse(listed.stdout);
    if (!Array.isArray(issues)) throw new Error("not an array");
    if (issues.length >= ISSUE_LIST_LIMIT) {
      throw new TrackFailure(
        `gh issue list returned ${issues.length} open issues, reaching the limit of ${ISSUE_LIST_LIMIT}; the listing may be truncated, so no tracking issue was changed`,
      );
    }
    const isRecord = (v: unknown): v is Record<string, unknown> =>
      typeof v === "object" && v !== null && !Array.isArray(v);
    for (const issue of issues) {
      if (
        !isRecord(issue) || !Number.isSafeInteger(issue.number) ||
        Number(issue.number) <= 0
      ) {
        throw new Error("issue.number is missing or invalid");
      }
      if (
        !("body" in issue) ||
        (issue.body !== null && typeof issue.body !== "string")
      ) {
        throw new Error(`issue ${issue.number} body is missing or invalid`);
      }
      if (!isRecord(issue.author) || typeof issue.author.login !== "string") {
        throw new Error(
          `issue ${issue.number} author.login is missing or invalid`,
        );
      }
      if (!trusted.includes(issue.author.login)) continue;
      const marker = parseTrackingMarker(issue.body ?? "");
      if (marker !== null) {
        tracked.push({ issueNumber: Number(issue.number), ...marker });
      }
    }
  } catch (error: unknown) {
    if (error instanceof TrackFailure) throw error;
    throw new TrackFailure(
      `gh issue list returned unusable output: ${errorText(error)}`,
    );
  }
  return tracked;
}

function describe(action: ReconcileAction): string {
  switch (action.kind) {
    case "create":
      return `created issue for ${action.group.dependencyKey} ${
        action.group.aliases.join(",")
      } (${action.state})`;
    case "update":
      return `updated #${action.issueNumber} for ${action.group.dependencyKey} (${action.state})`;
    case "promote":
      return `promoted #${action.issueNumber} for ${action.group.dependencyKey} to actionable`;
    case "close-duplicate":
      return `closed #${action.issueNumber} as duplicate of #${action.duplicateOf}`;
    case "close-resolved":
      return `closed #${action.issueNumber} as resolved`;
  }
}

/** Scan, reconcile and write the tracking issues. */
export async function runAdvisoryTrack(
  options: AdvisoryTrackOptions,
  deps: AdvisoryTrackDeps,
): Promise<AdvisoryTrackResult> {
  const repo = options.repo?.trim() ?? "";
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    return {
      success: false,
      message: "advisory-track: --repo is required (owner/repo)",
    };
  }
  const locks = (options.locks ?? "").split(",").map((l) => l.trim()).filter(
    (l) => l !== "",
  );
  if (locks.length === 0) {
    return {
      success: false,
      message: "advisory-track: --locks is required (comma-separated paths)",
    };
  }
  const interval = options.reviewIntervalHours ??
    DEFAULT_REVIEW_INTERVAL_HOURS;
  if (!Number.isFinite(interval) || interval <= 0) {
    return {
      success: false,
      message: "advisory-track: --review-interval-hours must be greater than 0",
    };
  }
  for (const lock of locks) {
    if (lockKind(lock) === null) {
      return {
        success: false,
        message: `advisory-track: ${unsupportedLockMessage(lock)}`,
      };
    }
  }
  const cargoAge = options.cargoMinimumAgeHours;
  if (
    locks.some((l) => lockKind(l) === "Cargo.lock") &&
    (cargoAge === undefined || parseMinimumAgeHours(String(cargoAge)) === null)
  ) {
    return {
      success: false,
      message:
        "advisory-track: --cargo-minimum-age-hours (a non-negative number) is required when --locks includes a Cargo.lock",
    };
  }
  const trusted = options.trustedAuthor !== undefined &&
      options.trustedAuthor.trim() !== ""
    ? [options.trustedAuthor.trim()]
    : DEFAULT_TRUSTED_AUTHORS;

  try {
    // 1. Scan every lock; any failure stops before a single write.
    const findings: ExposureFinding[] = [];
    const uncovered: string[] = [];
    for (const lock of locks) {
      let lockText: string;
      let resolver: (packageName: string) => number | null;
      try {
        lockText = await deps.readTextFile(lock);
        if (lockKind(lock) === "Cargo.lock") {
          resolver = () => cargoAge!;
        } else {
          const configPath = lock.includes("/")
            ? `${lock.slice(0, lock.lastIndexOf("/"))}/deno.json`
            : "deno.json";
          resolver = minimumAgeResolverFromConfig(
            await deps.readTextFile(configPath),
          );
        }
      } catch (error: unknown) {
        throw new TrackFailure(
          `scan failed for ${lock}: ${errorText(error)}`,
        );
      }
      const scanned = await scanLockText(
        lockText,
        lock,
        lock,
        resolver,
        deps.osv,
      );
      const { scan } = scanned;
      if (scan.kind === "failed") {
        throw new TrackFailure(`scan failed for ${lock}: ${scan.reason}`);
      }
      findings.push(...scan.findings);
      uncovered.push(...scanned.uncovered);
    }
    const merged = mergeExposureFindings(findings);

    // 2. Repository visibility and the open tracking issues (reads).
    const view = await deps.gh([
      "repo",
      "view",
      repo,
      "--json",
      "visibility",
    ]);
    if (view.code !== 0) {
      throw new TrackFailure(`gh repo view failed: ${stderrLine(view)}`);
    }
    let publicRepository: boolean;
    try {
      const parsed = JSON.parse(view.stdout) as { visibility?: unknown };
      if (
        !["PUBLIC", "PRIVATE", "INTERNAL"].includes(String(parsed.visibility))
      ) {
        throw new Error("visibility must be PUBLIC, PRIVATE or INTERNAL");
      }
      publicRepository = parsed.visibility === "PUBLIC";
    } catch (error: unknown) {
      throw new TrackFailure(
        `gh repo view returned unusable output: ${errorText(error)}`,
      );
    }
    const tracked = await listTrackedAdvisories(repo, deps.gh, trusted);

    // 3. Reconcile.
    const suitabilityOf = (g: AdvisoryGroup): FixSuitability => {
      const hits = merged.filter((m) =>
        m.group.dependencyKey === g.dependencyKey &&
        sharesAdvisory(m.group.aliases, g.aliases)
      );
      const suitability = worstSuitability(hits.map((m) => m.suitability));
      if (suitability === undefined) {
        throw new Error(`no finding for ${g.dependencyKey}`);
      }
      return suitability;
    };
    const plan = reconcileAdvisories({
      scan: {
        kind: "complete",
        groups: merged.map((m) => m.group),
        defaultBranch: true,
      },
      tracked,
      suitabilityOf,
      now: deps.now,
      reviewIntervalHours: interval,
    });
    if (!plan.ok) throw new TrackFailure(`scan failed: ${plan.reason}`);

    // 4. Writes, in order; the first failure stops the run.
    const write = async (args: string[], stdin?: string): Promise<void> => {
      const r = await deps.gh(args, stdin);
      if (r.code !== 0) {
        throw new TrackFailure(
          `gh ${args[0]} ${args[1]} failed: ${stderrLine(r)}`,
        );
      }
    };
    const taken: string[] = [];
    const nowIso = deps.now.toISOString();
    for (const action of plan.actions) {
      switch (action.kind) {
        case "create": {
          const suitability = suitabilityOf(action.group);
          await write(
            [
              "issue",
              "create",
              "--repo",
              repo,
              "--title",
              `Dependency advisory ${
                action.group.aliases[0]
              } in ${action.group.dependencyKey}`,
              "--body-file",
              "-",
            ],
            redactSecrets(renderTrackingIssueBody({
              group: action.group,
              suitability,
              state: action.state,
              firstSeen: nowIso,
              recheckAt: action.recheckAt,
              publicRepository,
            })),
          );
          break;
        }
        case "update":
        case "promote": {
          const keep = tracked.find((t) =>
            t.issueNumber === action.issueNumber
          )!;
          await write(
            [
              "issue",
              "edit",
              String(action.issueNumber),
              "--repo",
              repo,
              "--body-file",
              "-",
            ],
            redactSecrets(renderTrackingIssueBody({
              group: action.group,
              suitability: suitabilityOf(action.group),
              state: action.kind === "promote" ? "actionable" : action.state,
              firstSeen: keep.firstSeen,
              recheckAt: action.kind === "promote" ? null : action.recheckAt,
              publicRepository,
            })),
          );
          break;
        }
        case "close-duplicate":
          await write([
            "issue",
            "close",
            String(action.issueNumber),
            "--repo",
            repo,
            "--comment",
            `Duplicate of #${action.duplicateOf} (Issue #5717 advisory tracking).`,
          ]);
          break;
        case "close-resolved":
          await write([
            "issue",
            "close",
            String(action.issueNumber),
            "--repo",
            repo,
            "--comment",
            "A fresh, complete default-branch scan no longer finds this advisory (Issue #5717).",
          ]);
          break;
      }
      taken.push(describe(action));
    }
    // Packages no advisory feed covers: say so, never imply they are clean.
    const uncoveredNote = uncovered.length > 0
      ? `\n${uncovered.length} packages are not covered by any advisory feed and were not scanned (JSR, or git and non-crates.io registry crates)`
      : "";
    return {
      success: true,
      message: (taken.length === 0
        ? "advisory-track: no tracking issue changes needed"
        : `advisory-track: ${taken.length} action(s)\n${
          taken.map((t) => `- ${t}`).join("\n")
        }`) + uncoveredNote,
    };
  } catch (error: unknown) {
    if (error instanceof TrackFailure) {
      return { success: false, message: `advisory-track: ${error.message}` };
    }
    return {
      success: false,
      message: `advisory-track: unexpected error: ${errorText(error)}`,
    };
  }
}
