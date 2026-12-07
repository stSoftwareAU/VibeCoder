/**
 * Dependency-bump pre-quality phase (Issue #1613).
 *
 * If a repo provides a `bump-deps.sh` script at its root, the worker
 * runs it after content changes are made and before `quality.sh`.
 * The script's contract:
 *
 *   - Exit 0 → bump applied (or no-op when already current).
 *   - Exit non-zero → bump attempted and failed; the worker restores the
 *     saved pre-refresh working graph and continues to normal qualification.
 *
 * Before the script runs, deliberate tracked and non-ignored untracked edits
 * are checkpointed in their own commit. The optional bump is a later commit,
 * so age rejection and the quality fallback preserve intentional PR edits.
 * No optional failure excuses a failing required gate.
 *
 * On a successful, non-empty bump the worker commits the modified files
 * as a separate commit so the audit gate (in `quality_gate_remediation_phase`)
 * can revert it cheaply if quality only passes without it.
 *
 * Two environment variables are propagated into the script:
 *
 *   - `GH_TOKEN_HAS_WORKFLOW_SCOPE` — `"true"` or `"false"` so scripts
 *     touching `.github/workflows/` know whether to attempt those edits
 *     (Issue #1612).
 *   - `VIBE_BUMP_QUARANTINE_HOURS` — how recently external deps may
 *     have been published before they are eligible for bumping
 *     (default `24` hours).
 *
 * The exported window is the fleet floor, raised to the repository's own
 * `minimumDependencyAge` in its root `deno.json`/`deno.jsonc` when that is
 * longer (Issue #5751); a shorter configured age never lowers it. When that
 * file cannot be read or parsed, or its `minimumDependencyAge` has no
 * recognisable age, the window is unknown, so the bump is refused without
 * running the script.
 *
 * That window is not left on the honour system (Issue #3659): before the
 * bump is committed the worker verifies the ages of the versions the
 * script actually produced and rejects the bump when one was published
 * inside the window. A repo-supplied script no longer decides whether the
 * worker's own supply-chain policy applies.
 *
 * Australian English used throughout (behaviour, organisation, etc.).
 */

import { BUMP_AGE_AUDIT_MARKER } from "./failure_diagnosis.ts";
import type { Result } from "../types.ts";
import type { BumpAgeAuditResult } from "./bump_age_audit.ts";
import { truncateLogTail } from "./log_tail.ts";
import { redactSecrets } from "./secret_redaction.ts";
import { redactedHeadTail, redactedTail } from "./redacted_text.ts";
import {
  type ConfiguredDependencyAge,
  isValidDependencyAgeHours,
} from "./deno_minimum_dependency_age.ts";

// =============================================================================
// Types
// =============================================================================

/** Outcome of a single `bump-deps.sh` invocation. */
export interface BumpInfo {
  /**
   * What happened:
   * - `absent`             — repo has no `bump-deps.sh`; nothing was run.
   * - `noop`               — script ran cleanly and modified no files.
   * - `applied`            — script ran cleanly and the modifications
   *                           were committed.
   * - `rejected_by_checkpoint` — deliberate work could not be saved;
   *                           the updater was never invoked.
   * - `rejected_by_script` — the script or bump commit failed;
   *                           script changes were restored when it had run.
   * - `rejected_by_quarantine` — the bump introduced a dependency version
   *                           published inside `VIBE_BUMP_QUARANTINE_HOURS`;
   *                           modifications were reverted (Issue #3659). Also
   *                           used, with no files and the script never run,
   *                           when the root `deno.json`/`deno.jsonc` cannot be
   *                           read or parsed, or its `minimumDependencyAge` has
   *                           no recognisable age, so the window is unknown
   *                           (Issue #5751).
   * - `rejected_by_audit`  — script applied a bump but the post-bump
   *                           quality gate only passed without it. Set
   *                           by the audit gate, not by this library.
   * - `skipped_milestone_child` — the run's PR targets a milestone branch,
   *                           so the bump was deliberately not attempted
   *                           (Issue #1775). Set by the bump phase, not by
   *                           this library.
   */
  status:
    | "absent"
    | "noop"
    | "applied"
    | "rejected_by_checkpoint"
    | "rejected_by_script"
    | "rejected_by_quarantine"
    | "rejected_by_audit"
    | "skipped_milestone_child";
  /** Files modified by the script (porcelain paths, deduplicated). */
  files: string[];
  /** Combined stdout+stderr captured from the script invocation. */
  output: string;
  /** Commit SHA of the bump commit. Only set when `status === "applied"`. */
  sha?: string;
  /**
   * HEAD SHA before the bump commit was created. Captured so the audit
   * gate can identify the pre-refresh graph. The audit reverts the bump
   * commit without rewinding later commits.
   * Only set when `status === "applied"`.
   */
  beforeBumpSha?: string;
  /** Resolved Deno/Cargo versions measured after a successful rollback. */
  retainedGraph?: string;
  /** Human-readable rejection reason, suitable for a PR comment. */
  rejectionReason?: string;
  /**
   * Secret-redacted tail of the script's output (Issue #207). Set on a
   * script rejection so the phase can put the failure in the worker log —
   * `output` alone was captured and never surfaced, which made a
   * permanently broken `bump-deps.sh` undiagnosable.
   */
  outputTail?: string;
}

/** Parameters for `runBumpDeps`. */
export interface BumpDepsParams {
  /** Absolute path to the repo working tree. */
  repoPath: string;
  /** Script filename relative to `repoPath`. Defaults to `bump-deps.sh`. */
  scriptName?: string;
  /**
   * Whether the active gh token carries the `workflow` OAuth scope.
   * Propagated as `GH_TOKEN_HAS_WORKFLOW_SCOPE`.
   */
  hasWorkflowScope?: boolean;
  /**
   * Fleet quarantine floor in hours for newly-published external deps.
   * The repo's longer configured `minimumDependencyAge` wins over it
   * (Issue #5751). The effective window is propagated as
   * `VIBE_BUMP_QUARANTINE_HOURS`. Defaults to `24`.
   */
  quarantineHours?: number;
  /** Issue number, included in the bump commit message when supplied. */
  issueNumber?: number;
}

/** Injectable side-effects for `runBumpDeps`. */
export interface BumpDepsDeps {
  /** True when `path` exists and is a regular file. */
  fileExists: (path: string) => Promise<boolean>;
  /** Run the script, capturing combined stdout+stderr. */
  runScript: (
    cwd: string,
    scriptPath: string,
    env: Record<string, string>,
  ) => Promise<{ exitCode: number; output: string }>;
  /**
   * Return the list of files reported by `git status --porcelain` in
   * `cwd`. Should include both tracked-modified and untracked entries.
   */
  getModifiedFiles: (cwd: string) => Promise<string[]>;
  /**
   * Restore the working tree so none of `files` show as modified or
   * untracked. Used when the script rejects its own bump or when commit
   * fails.
   */
  revertWorkingTree: (cwd: string, files: string[]) => Promise<void>;
  /** Checkpoint deliberate working changes before refreshing; return the saved HEAD SHA. */
  savePreRefreshGraph: (cwd: string) => Promise<Result<string>>;
  /** Read resolved versions from the current restored graph for the public report. */
  describeGraph: (cwd: string) => Promise<string>;
  /**
   * Stage `files` and create a commit with `message`. Returns the new
   * HEAD SHA on success.
   */
  commitFiles: (
    cwd: string,
    files: string[],
    message: string,
  ) => Promise<Result<string>>;
  /**
   * Read the repo root's configured `minimumDependencyAge` from `deno.json`,
   * else `deno.jsonc` (Issue #5751). Must not throw — a read error is
   * `invalid`, as is a file that cannot be parsed, is not a JSON object, or
   * whose `minimumDependencyAge` has no recognisable age.
   */
  readConfiguredAge: (repoPath: string) => Promise<ConfiguredDependencyAge>;
  /**
   * Verify the release ages of the dependency versions the bump wrote
   * into `files`, against `quarantineHours` (Issue #3659). Must not
   * throw — a publish time a registry would not serve is reported as
   * indeterminate and refuses the optional refresh.
   *
   * A dependency change the audit cannot recognise at all — an
   * open-ended range, a tag, a foreign ecosystem's manifest, or a diff
   * it could not read — does block (Issue #3951): the embargo never got
   * to look at it, so it must not pass by silence.
   */
  auditBumpedVersions: (
    cwd: string,
    files: string[],
    quarantineHours: number,
    cutoffMs?: number,
  ) => Promise<BumpAgeAuditResult>;
}

// =============================================================================
// Helpers
// =============================================================================

/** Default name of the per-repo bump script. */
export const DEFAULT_BUMP_SCRIPT_NAME = "bump-deps.sh";

/**
 * Absolute path to a repo's bump script. One source of truth so a caller
 * asking "does this repo have a bump script?" looks where `runBumpDeps`
 * looks (Issue #1775).
 */
export function bumpScriptPath(
  repoPath: string,
  scriptName: string = DEFAULT_BUMP_SCRIPT_NAME,
): string {
  return `${repoPath}/${scriptName}`;
}

/** Default quarantine window in hours. */
export const DEFAULT_BUMP_QUARANTINE_HOURS = 24;

/**
 * The quarantine window a bump must honour: the fleet floor, raised to the
 * repo's configured age when that is longer (Issue #5751). A shorter
 * configured age never lowers the floor. Rounded up so the exported
 * `VIBE_BUMP_QUARANTINE_HOURS` stays a whole number of hours.
 */
export function effectiveQuarantineHours(
  fleetHours: number,
  configured: Exclude<ConfiguredDependencyAge, { kind: "invalid" }>,
): number {
  if (configured.kind === "absent") return fleetHours;
  return Math.ceil(Math.max(fleetHours, configured.hours));
}

/** Lines of script output kept in the rejection tail (Issue #207). */
export const BUMP_OUTPUT_TAIL_LINES = 20;

/** Byte ceiling on that tail, so one runaway line cannot flood the log. */
export const BUMP_OUTPUT_TAIL_BYTES = 2048;

/**
 * Build the secret-redacted tail of a bump script's combined output
 * (Issue #207).
 *
 * Redaction runs over the **whole** text before truncation — the
 * redact-before-truncate standard in SECURITY.md — so a secret straddling
 * the cut cannot survive in the kept tail.
 *
 * @param output - Combined stdout+stderr captured from the script.
 * @param opts - Line and byte ceilings; both default to the constants above.
 * @returns The tail, or `""` when the script produced no output.
 */
export function formatBumpOutputTail(
  output: string,
  opts: { maxLines?: number; maxBytes?: number } = {},
): string {
  const maxLines = opts.maxLines ?? BUMP_OUTPUT_TAIL_LINES;
  const maxBytes = opts.maxBytes ?? BUMP_OUTPUT_TAIL_BYTES;
  const redacted = redactSecrets(output ?? "").trimEnd();
  if (redacted.length === 0) return "";
  const tail = redacted.split("\n").slice(-maxLines).join("\n");
  return truncateLogTail(tail, maxBytes);
}

/**
 * Rejection reason for a script that exited non-zero, carrying the output
 * tail so the log and the PR comment both say *why* (Issue #207).
 */
function buildScriptRejectionReason(
  scriptName: string,
  exitCode: number,
  outputTail: string,
): string {
  const summary =
    `\`${scriptName}\` exited with status ${exitCode} — bump reverted.`;
  return outputTail.length > 0
    ? `${summary}\nLast ${BUMP_OUTPUT_TAIL_LINES} lines of its output:\n${outputTail}`
    : `${summary} The script produced no output.`;
}

/** Build the bump commit message, optionally referencing an issue. */
export function buildBumpCommitMessage(issueNumber?: number): string {
  const suffix = issueNumber ? ` (Issue #${issueNumber})` : "";
  return `chore: bump dependencies via bump-deps.sh${suffix}`;
}

/** Characters of script output quoted in the rejection comment. */
const BUMP_COMMENT_TAIL_CHARS = 4000;

/** Comment heading per rejection status. */
const BUMP_REJECTION_HEADINGS = {
  rejected_by_checkpoint:
    "Optional dependency refresh could not checkpoint deliberate changes",
  rejected_by_script: "Dependency bump rejected by `bump-deps.sh`",
  rejected_by_quarantine:
    "Dependency bump rejected by the release-age quarantine",
  rejected_by_audit: "Dependency bump rejected by quality audit",
} as const;

/** Statuses that warrant a rejection comment. */
function isRejection(
  status: BumpInfo["status"],
): status is keyof typeof BUMP_REJECTION_HEADINGS {
  return status in BUMP_REJECTION_HEADINGS;
}

/**
 * Build the PR/issue comment summarising a bump rejection. Returns an
 * empty string for statuses that do not warrant a comment (`absent`,
 * `noop`, `applied`).
 */
export function buildBumpRejectionComment(info: BumpInfo): string {
  if (!isRejection(info.status)) {
    return "";
  }
  const heading = BUMP_REJECTION_HEADINGS[info.status];
  const reason = info.rejectionReason
    ? `\n\n**Reason:** ${info.rejectionReason}`
    : "";
  const filesBlock = info.files.length > 0
    ? `\n\n**Files the bump would have touched:**\n${
      info.files.map((f) => `- \`${f}\``).join("\n")
    }`
    : "";
  const retained = info.retainedGraph === undefined
    ? ""
    : `\n\n**Retained resolved versions (restored graph; long reports abridged):**\n\n\`\`\`text\n${
      redactedHeadTail(info.retainedGraph, 12000, 12000).replaceAll(
        "`",
        "\\u0060",
      )
    }\n\`\`\``;
  // Redacted whole, then cut (Issue #1257): this comment is public, and the
  // raw slice here bypassed the compliant `formatBumpOutputTail` above.
  const tail = info.output.length > 0
    ? `\n\n<details><summary>bump-deps.sh output (last ${BUMP_COMMENT_TAIL_CHARS} chars)</summary>\n\n\`\`\`\n${
      redactedTail(info.output, BUMP_COMMENT_TAIL_CHARS)
    }\n\`\`\`\n\n</details>`
    : "";
  return `### ${heading}${reason}${filesBlock}${retained}${tail}`;
}

/**
 * The PR-summary line for a bump skipped because the run's PR targets a
 * milestone branch (Issue #1775).
 */
export const MILESTONE_CHILD_BUMP_NOTE =
  "Dependency bump: skipped — milestone child; the default branch's own PRs " +
  "bump and the sync carries them down";

/**
 * Build the PR-body note for a skipped bump (Issue #1775).
 *
 * Returns the note as its own paragraph for `skipped_milestone_child` and
 * an empty string for every other status (including no bump phase at all),
 * so the caller can append it unconditionally.
 *
 * @param info - The bump outcome, or `undefined` when the phase never ran.
 */
export function buildBumpSkipNote(info: BumpInfo | undefined): string {
  if (info?.status !== "skipped_milestone_child") {
    return "";
  }
  return `\n${MILESTONE_CHILD_BUMP_NOTE}\n`;
}

/**
 * The PR-body line that opens the note for an `applied` bump (Issue #4570).
 * The PR-body sync matches this prefix to carry the note over on resync.
 */
export const APPLIED_BUMP_NOTE_PREFIX =
  "Dependency bump: applied by the worker's bump-deps.sh after the summary " +
  "was written";

/** Most files named in the applied-bump note before the rest are counted. */
const APPLIED_BUMP_NOTE_MAX_FILES = 8;

/**
 * Build the PR-body note for an `applied` bump (Issue #4570).
 *
 * The worker commits the bump after the agent's summary is written, so the
 * PR body must say the commit is not the agent's own change. The note
 * follows the final status: a bump the audit reverted is `rejected_by_audit`
 * and gets no note. Paths are sanitised so the note is always one line.
 *
 * @param info - The bump outcome, or `undefined` when the phase never ran.
 * @returns The note as its own paragraph for `applied`, otherwise `""`.
 */
export function buildBumpAppliedNote(info: BumpInfo | undefined): string {
  if (info?.status !== "applied") {
    return "";
  }
  const shortSha = info.sha === undefined ? undefined : info.sha.slice(0, 7);
  const paths = info.files
    .map((path) => path.replace(/[\p{Cc}`]/gu, ""))
    .filter((path) => path.length > 0);
  const shown = paths
    .slice(0, APPLIED_BUMP_NOTE_MAX_FILES)
    .map((path) => `\`${path}\``)
    .join(", ");
  const hidden = paths.length - APPLIED_BUMP_NOTE_MAX_FILES;
  const filesPart = paths.length === 0
    ? ""
    : hidden > 0
    ? `${shown} and ${hidden} more`
    : shown;
  const details = [shortSha, filesPart].filter((part) => part).join("; ");
  const suffix = details === "" ? "" : ` (${details})`;
  return `\n${APPLIED_BUMP_NOTE_PREFIX}${suffix}\n`;
}

// =============================================================================
// Main entry point
// =============================================================================

/**
 * Run the per-repo bump-deps script and classify the outcome.
 *
 * Script, age and commit rejections return `BumpInfo`. An unreadable working
 * tree or failed restoration throws: continuing could lose deliberate work or
 * validate an unintended graph.
 */
export async function runBumpDeps(
  params: BumpDepsParams,
  deps: BumpDepsDeps,
): Promise<BumpInfo> {
  const scriptName = params.scriptName ?? DEFAULT_BUMP_SCRIPT_NAME;
  const scriptPath = bumpScriptPath(params.repoPath, scriptName);

  if (!(await deps.fileExists(scriptPath))) {
    return { status: "absent", files: [], output: "" };
  }

  // The repo may ask for a longer age than the fleet floor (Issue #5751).
  // If it asked for something we cannot read, the window is unknown: fail
  // closed before the script gets a chance to bump anything.
  const configured = await deps.readConfiguredAge(params.repoPath);
  if (configured.kind === "invalid") {
    return {
      status: "rejected_by_quarantine",
      files: [],
      output: "",
      rejectionReason:
        `The repository's configured minimumDependencyAge in ${configured.source} could not be read (${configured.reason}), so the release-age window is unknown and the bump was not run.`,
    };
  }
  const quarantineHours = effectiveQuarantineHours(
    params.quarantineHours ?? DEFAULT_BUMP_QUARANTINE_HOURS,
    configured,
  );

  if (!isValidDependencyAgeHours(quarantineHours) || quarantineHours === 0) {
    return {
      status: "rejected_by_quarantine",
      files: [],
      output: "",
      rejectionReason:
        "The effective release-age quarantine is invalid; the bump was not run.",
    };
  }

  const env: Record<string, string> = {
    GH_TOKEN_HAS_WORKFLOW_SCOPE: params.hasWorkflowScope ? "true" : "false",
    VIBE_BUMP_QUARANTINE_HOURS: String(quarantineHours),
  };

  // The snapshot includes deliberate dependency edits, not just the old HEAD.
  const beforeShaResult = await deps.savePreRefreshGraph(params.repoPath);
  if (!beforeShaResult.ok) {
    return {
      status: "rejected_by_checkpoint",
      files: [],
      output: "",
      rejectionReason:
        `${BUMP_AGE_AUDIT_MARKER} Could not save the pre-refresh graph; optional refresh was not run: ${
          redactSecrets(beforeShaResult.error.message)
        }`,
    };
  }
  const beforeSha = beforeShaResult.value;

  const { exitCode, output } = await deps.runScript(
    params.repoPath,
    scriptPath,
    env,
  );

  if (exitCode !== 0) {
    const files = await deps.getModifiedFiles(params.repoPath);
    if (files.length > 0) {
      await deps.revertWorkingTree(params.repoPath, files);
    }
    const outputTail = formatBumpOutputTail(output);
    return {
      status: "rejected_by_script",
      retainedGraph: await deps.describeGraph(params.repoPath),
      files,
      output,
      outputTail,
      rejectionReason: buildScriptRejectionReason(
        scriptName,
        exitCode,
        outputTail,
      ),
    };
  }

  const files = await deps.getModifiedFiles(params.repoPath);
  if (files.length === 0) {
    return { status: "noop", files: [], output };
  }

  // Verify the window the script was *told* to honour was actually
  // honoured (Issue #3659). Reject before committing, never after.
  const ages = await deps.auditBumpedVersions(
    params.repoPath,
    files,
    quarantineHours,
    configured.kind === "hours" ? configured.cutoffMs : undefined,
  );
  if (!ages.ok) {
    await deps.revertWorkingTree(params.repoPath, files);
    return {
      status: "rejected_by_quarantine",
      retainedGraph: await deps.describeGraph(params.repoPath),
      files,
      output,
      rejectionReason: ages.reason,
    };
  }

  const message = buildBumpCommitMessage(params.issueNumber);
  const commit = await deps.commitFiles(params.repoPath, files, message);
  if (!commit.ok) {
    await deps.revertWorkingTree(params.repoPath, files);
    return {
      status: "rejected_by_script",
      retainedGraph: await deps.describeGraph(params.repoPath),
      files,
      output: `${output}\n\nCould not commit bump: ${commit.error.message}`,
      outputTail: formatBumpOutputTail(
        `${output}\n\nCould not commit bump: ${commit.error.message}`,
      ),
      rejectionReason:
        `Could not commit bump produced by \`${scriptName}\`: ${commit.error.message}`,
    };
  }

  return {
    status: "applied",
    files,
    output,
    sha: commit.value,
    beforeBumpSha: beforeSha,
  };
}
