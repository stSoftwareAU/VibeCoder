/**
 * Trusted default-branch advisory tracking (Issue #5717). Scans the supplied
 * lockfiles in parallel, merges their findings and reconciles trusted issues.
 * Resolution requires verified default-branch bytes and matching inventory
 * coverage; workflow concurrency serialises scheduled and manual writers.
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
  parseLegacyAlertTracking,
  parseTrackingMarker,
  type ReconcileAction,
  reconcileAdvisories,
  reconcileTrackingLabels,
  renderTrackingIssueBody,
  type TrackedAdvisory,
  trackingLabels,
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
import { ADVISORY_TRACK_FAILURE_MARKER } from "./failure_diagnosis.ts";
import { guardedLabelArgs } from "./guarded_issue_labels.ts";
import { isLabelAlreadyExistsError } from "./label_operations.ts";
import { getLabelColour } from "../setup/label_definitions.ts";
import {
  isFleetAuthor,
  resolveFleetMaintenanceAuthorSet,
} from "./fleet_authors.ts";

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
  cargoExposure: (lockPath: string) => Promise<Map<string, string[]>>;
}

export interface AdvisoryTrackResult {
  success: boolean;
  message: string;
}

export const DEFAULT_TRUSTED_AUTHORS = [
  "app/github-actions",
  "github-actions[bot]",
];

/** Configured fleet identities plus Actions; an explicit CLI list replaces the set. */
export function advisoryTrustedAuthors(
  fleet: readonly string[] = [],
  explicit?: string,
): string[] {
  return resolveFleetMaintenanceAuthorSet({
    githubUser: "",
    fleetPrAuthors: explicit === undefined
      ? [...DEFAULT_TRUSTED_AUTHORS, ...fleet]
      : explicit.split(","),
  });
}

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
    "number,body,author,createdAt,labels",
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
      if (!isFleetAuthor(issue.author.login, [...trusted])) continue;
      const marker = parseTrackingMarker(issue.body ?? "") ??
        parseLegacyAlertTracking(repo, issue.body ?? "", issue.createdAt);
      if (
        marker === null &&
        (issue.body ?? "").startsWith("<!-- vibe-advisory-track ")
      ) {
        throw new TrackFailure(
          `unreadable advisory tracking marker in #${issue.number}`,
        );
      }
      if (marker !== null) {
        if (
          !Array.isArray(issue.labels) ||
          !issue.labels.every((label) =>
            isRecord(label) && typeof label.name === "string"
          )
        ) {
          throw new TrackFailure(
            `issue ${issue.number} labels are missing or invalid`,
          );
        }
        tracked.push({
          issueNumber: Number(issue.number),
          ...marker,
          labels: issue.labels.map((label) => label.name),
        });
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Read GitHub's current default-branch revision without assuming local history. */
async function defaultRevision(
  repo: string,
  branch: string,
  gh: GhRunner,
): Promise<string> {
  const result = await gh([
    "api",
    `repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`,
  ]);
  if (result.code !== 0) {
    throw new TrackFailure(`default-branch read failed: ${stderrLine(result)}`);
  }
  const body: unknown = JSON.parse(result.stdout);
  const sha = isRecord(body) && isRecord(body.object)
    ? body.object.sha
    : undefined;
  if (
    typeof sha !== "string" || sha.length !== 40 ||
    ![...sha].every((c) => "0123456789abcdef".includes(c))
  ) {
    throw new TrackFailure("default-branch response has no valid object.sha");
  }
  return sha;
}

/** Verify the bytes being scanned belong to the immutable default-branch snapshot. */
async function verifiedFile(
  repo: string,
  revision: string,
  path: string,
  deps: AdvisoryTrackDeps,
): Promise<string> {
  const [text, remote] = await Promise.all([
    deps.readTextFile(path),
    deps.gh([
      "api",
      `repos/${repo}/contents/${
        path.split("/").map(encodeURIComponent).join("/")
      }?ref=${revision}`,
    ]),
  ]);
  if (remote.code !== 0) {
    throw new TrackFailure(
      `default-branch file ${path}: ${stderrLine(remote)}`,
    );
  }
  const body: unknown = JSON.parse(remote.stdout);
  if (
    !isRecord(body) || body.type !== "file" || body.encoding !== "base64" ||
    typeof body.content !== "string"
  ) {
    throw new TrackFailure(`default-branch file ${path} has no base64 content`);
  }
  const binary = atob(body.content.split("\n").join(""));
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(
    Uint8Array.from(binary, (c) => c.charCodeAt(0)),
  );
  if (decoded !== text) {
    throw new TrackFailure(
      `${path} does not match the default-branch snapshot`,
    );
  }
  return text;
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
  const trusted = advisoryTrustedAuthors(
    [],
    options.trustedAuthor?.trim() || undefined,
  );

  try {
    // Local input errors are reported before contacting GitHub. Each scanned
    // input is then compared byte-for-byte with the pinned remote snapshot.
    const lockInputs = new Map(
      await Promise.all(locks.map(async (lock) => {
        try {
          return [lock, await deps.readTextFile(lock)] as const;
        } catch (error) {
          throw new TrackFailure(
            `scan failed for ${lock}: ${errorText(error)}`,
          );
        }
      })),
    );
    // Repository visibility and the open tracking issues (reads).
    const view = await deps.gh([
      "repo",
      "view",
      repo,
      "--json",
      "visibility,defaultBranchRef",
    ]);
    if (view.code !== 0) {
      throw new TrackFailure(`gh repo view failed: ${stderrLine(view)}`);
    }
    let publicRepository: boolean;
    let defaultBranch: string;
    try {
      const parsed = JSON.parse(view.stdout) as {
        visibility?: unknown;
        defaultBranchRef?: { name?: unknown };
      };
      if (
        !["PUBLIC", "PRIVATE", "INTERNAL"].includes(String(parsed.visibility))
      ) {
        throw new Error("visibility must be PUBLIC, PRIVATE or INTERNAL");
      }
      publicRepository = parsed.visibility === "PUBLIC";
      if (
        typeof parsed.defaultBranchRef?.name !== "string" ||
        parsed.defaultBranchRef.name === ""
      ) throw new Error("defaultBranchRef.name is missing");
      defaultBranch = parsed.defaultBranchRef.name;
    } catch (error: unknown) {
      throw new TrackFailure(
        `gh repo view returned unusable output: ${errorText(error)}`,
      );
    }
    const revision = await defaultRevision(repo, defaultBranch, deps.gh);
    const coverage = await Promise.all(
      [...new Set(locks)].sort().map(async (lock) => {
        const digest = await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(lock),
        );
        return [...new Uint8Array(digest)].map((v) =>
          v.toString(16).padStart(2, "0")
        ).join("");
      }),
    );
    // 1. Scan every lock; any failure stops before a single write.
    const findings: ExposureFinding[] = [];
    const uncovered: string[] = [];
    const scans = await Promise.allSettled(locks.map(async (lock) => {
      let lockText: string;
      let resolver: (packageName: string) => number | null;
      try {
        lockText = await verifiedFile(repo, revision, lock, {
          ...deps,
          readTextFile: () => Promise.resolve(lockInputs.get(lock)!),
        });
        if (lockKind(lock) === "Cargo.lock") {
          resolver = () => cargoAge!;
        } else {
          let configPath = lock.includes("/")
            ? `${lock.slice(0, lock.lastIndexOf("/"))}/deno.json`
            : "deno.json";
          try {
            await deps.readTextFile(configPath);
          } catch (error) {
            if (!(error instanceof Deno.errors.NotFound)) throw error;
            configPath += "c";
          }
          resolver = minimumAgeResolverFromConfig(
            await verifiedFile(repo, revision, configPath, deps),
          );
        }
      } catch (error: unknown) {
        throw new TrackFailure(
          `scan failed for ${lock}: ${errorText(error)}`,
        );
      }
      const native = lockKind(lock) === "Cargo.lock"
        ? await deps.cargoExposure(lock)
        : undefined;
      if (native !== undefined && await deps.readTextFile(lock) !== lockText) {
        throw new TrackFailure(`${lock} changed during native resolution`);
      }
      const scanned = await scanLockText(
        lockText,
        lock,
        lock,
        resolver,
        deps.osv,
        native,
      );
      const { scan } = scanned;
      if (scan.kind === "failed") {
        throw new TrackFailure(`scan failed for ${lock}: ${scan.reason}`);
      }
      return { findings: scan.findings, uncovered: scanned.uncovered };
    }));
    const failures = scans.filter((s): s is PromiseRejectedResult =>
      s.status === "rejected"
    );
    if (failures.length > 0) {
      throw new TrackFailure(
        failures.map((s) => errorText(s.reason)).join("; "),
      );
    }
    for (const result of scans) {
      if (result.status !== "fulfilled") continue; // rejected scans failed the run above
      findings.push(...result.value.findings);
      uncovered.push(...result.value.uncovered);
    }
    const merged = mergeExposureFindings(findings);

    let tracked = await listTrackedAdvisories(repo, deps.gh, trusted);

    // 3. Reconcile.
    const membersOf = (g: AdvisoryGroup) =>
      merged.filter((m) =>
        m.group.dependencyKey === g.dependencyKey &&
        sharesAdvisory(m.group.aliases, g.aliases)
      );
    const exposureOf = (g: AdvisoryGroup) =>
      [...new Set(membersOf(g).flatMap((m) => [...(m.exposure ?? [])]))].sort();
    const suitabilityOf = (g: AdvisoryGroup): FixSuitability => {
      const hits = membersOf(g);
      const suitability = worstSuitability(hits.map((m) => m.suitability));
      if (suitability === undefined) {
        throw new Error(`no finding for ${g.dependencyKey}`);
      }
      return suitability;
    };
    const planFor = (records: readonly TrackedAdvisory[]) =>
      reconcileAdvisories({
        scan: {
          kind: "complete",
          groups: merged.map((m) => m.group),
          defaultBranch: true,
          coverage,
        },
        tracked: records,
        suitabilityOf,
        now: deps.now,
        reviewIntervalHours: interval,
      });
    let plan = planFor(tracked);
    if (!plan.ok) throw new TrackFailure(`scan failed: ${plan.reason}`);

    if (await defaultRevision(repo, defaultBranch, deps.gh) !== revision) {
      throw new TrackFailure(
        "default branch advanced during the scan; recheck on the next run",
      );
    }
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
    const ensuredLabels = new Set<string>();
    const ensureLabels = async (labels: readonly string[]) => {
      for (const label of labels) {
        if (ensuredLabels.has(label)) continue;
        const result = await deps.gh([
          "label",
          "create",
          label,
          "--repo",
          repo,
          "--color",
          getLabelColour(label),
        ]);
        if (result.code !== 0 && !isLabelAlreadyExistsError(result.stderr)) {
          throw new TrackFailure(
            `could not ensure label ${label}: ${stderrLine(result)}`,
          );
        }
        ensuredLabels.add(label);
      }
    };
    const apply = async (actions: readonly ReconcileAction[]) => {
      for (const action of actions) {
        switch (action.kind) {
          case "create": {
            const suitability = suitabilityOf(action.group);
            const desired = trackingLabels(action.group, action.state);
            const labelArgs = guardedLabelArgs(
              desired,
              "worker/deno/lib/advisory_track.ts",
            );
            await ensureLabels(desired);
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
                ...labelArgs,
              ],
              redactSecrets(renderTrackingIssueBody({
                group: action.group,
                suitability,
                state: action.state,
                firstSeen: nowIso,
                recheckAt: action.recheckAt,
                publicRepository,
                coverage,
                revision,
                exposure: exposureOf(action.group),
                ownedLabels: desired,
              })),
            );
            break;
          }
          case "update":
          case "promote": {
            const keep = tracked.find((t) =>
              t.issueNumber === action.issueNumber
            )!;
            const state = action.kind === "promote"
              ? "actionable"
              : action.state;
            const desired = trackingLabels(action.group, state);
            const labels = reconcileTrackingLabels(keep, desired);
            const labelArgs = guardedLabelArgs(
              labels.add,
              "worker/deno/lib/advisory_track.ts",
            )
              .map((arg) => arg === "--label" ? "--add-label" : arg);
            await ensureLabels(labels.add);
            await write(
              [
                "issue",
                "edit",
                String(action.issueNumber),
                "--repo",
                repo,
                "--body-file",
                "-",
                ...labelArgs,
                ...labels.remove.flatMap((label) => ["--remove-label", label]),
              ],
              redactSecrets(renderTrackingIssueBody({
                group: action.group,
                suitability: suitabilityOf(action.group),
                state,
                firstSeen: tracked.filter((t) =>
                  t.dependencyKey === action.group.dependencyKey &&
                  sharesAdvisory(t.aliases, action.group.aliases)
                )
                  .reduce(
                    (earliest, t) =>
                      Date.parse(t.firstSeen) < Date.parse(earliest)
                        ? t.firstSeen
                        : earliest,
                    keep.firstSeen,
                  ),
                recheckAt: action.kind === "promote" ? null : action.recheckAt,
                publicRepository,
                coverage,
                revision,
                exposure: exposureOf(action.group),
                ownedLabels: labels.ownedLabels,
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
              `A fresh, complete default-branch scan of ${revision} no longer finds this advisory (Issue #5717).`,
            ]);
            break;
        }
        taken.push(describe(action));
      }
    };
    await apply(plan.actions);
    if (plan.actions.some((action) => action.kind === "create")) {
      // One bounded read after create converges racing writers without search
      // indexing delays. Reuse the verified scan, never run a repair retry loop.
      tracked = await listTrackedAdvisories(repo, deps.gh, trusted);
      plan = planFor(tracked);
      if (!plan.ok) throw new TrackFailure(`scan failed: ${plan.reason}`);
      if (plan.actions.some((action) => action.kind === "create")) {
        throw new TrackFailure(
          "new tracking issue was not visible on readback; no further issue was filed",
        );
      }
      if (await defaultRevision(repo, defaultBranch, deps.gh) !== revision) {
        throw new TrackFailure(
          "default branch advanced before tracking convergence; recheck on the next scan",
        );
      }
      await apply(plan.actions);
    }
    // Packages no advisory feed covers: say so, never imply they are clean.
    const unverifiedCoverage = tracked.filter((t) =>
      (t.coverage === undefined ||
        !t.coverage.every((v) => coverage.includes(v))) &&
      !plan.actions.some((a) =>
        "issueNumber" in a && a.issueNumber === t.issueNumber
      )
    );
    const coverageNote = unverifiedCoverage.length > 0
      ? `\n${unverifiedCoverage.length} tracking issues kept open: inventory coverage is absent or differs; resolution was not checked for that scope`
      : "";
    const uncoveredNote = uncovered.length > 0
      ? `\n${uncovered.length} packages are not covered by any advisory feed and were not scanned (JSR, or git and non-crates.io registry crates)`
      : "";
    const unknown = merged.flatMap((finding) =>
      finding.suitability.kind === "unknown"
        ? [`${finding.group.dependencyKey}: ${finding.suitability.reason}`]
        : []
    );
    return {
      success: unknown.length === 0,
      message: redactSecrets(
        (unknown.length === 0
          ? ""
          : `${ADVISORY_TRACK_FAILURE_MARKER} Unknown fix status: ${
            unknown.join("; ")
          }\n`) +
          (taken.length === 0
            ? "advisory-track: no tracking issue changes needed"
            : `advisory-track: ${taken.length} action(s)\n${
              taken.map((t) => `- ${t}`).join("\n")
            }`) +
          uncoveredNote + coverageNote,
      ),
    };
  } catch (error: unknown) {
    if (error instanceof TrackFailure) {
      return {
        success: false,
        message: `${ADVISORY_TRACK_FAILURE_MARKER} advisory-track: ${
          redactSecrets(error.message)
        }`,
      };
    }
    return {
      success: false,
      message:
        `${ADVISORY_TRACK_FAILURE_MARKER} advisory-track: unexpected error: ${
          redactSecrets(errorText(error))
        }`,
    };
  }
}
