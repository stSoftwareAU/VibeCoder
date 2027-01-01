/**
 * Judge a default branch for unattended, least-privilege CI/CD: file new
 * findings, close resolved ones, compare the applied settings, and name
 * everything that could not be judged (Issue #6567).
 *
 * Never throws: a stage that fails becomes a `skipped` entry with its cause,
 * never a clean pass. Applied-setting differences are only reported, because
 * they are settings for an administrator, not code defects.
 *
 * Australian English throughout (behaviour, organisation, authorised).
 */

import type { AlertDedupAuthorOptions } from "./alert_dedup_authors.ts";
import { isRecord } from "./artifact_upload_scanner.ts";
import { readDefaultBranchWorkflowFiles } from "./default_branch_workflow_files.ts";
import { openFleetPrPaths } from "./open_pr_workflow_paths.ts";
import { reconcileResolvedFindings } from "./resolved_finding_reconcile.ts";
import {
  scanUnattendedWorkflows,
  sharedCredentialPaths,
  UNATTENDED_FINDING_PREFIX,
  type UnattendedCapability,
  unattendedFindingId,
  type UnattendedWorkflowFinding,
} from "./unattended_workflow_scanner.ts";
import {
  type AppliedSettingDifference,
  compareAppliedSettings,
} from "./workflow_applied_settings.ts";
import type { GhCommandFn, WorkflowFile } from "./workflow_scan_common.ts";
import type { Result } from "../types.ts";

/** Inputs for {@link runUnattendedConformance}. */
export interface UnattendedConformanceOptions {
  repo: string;
  ghCommandFn: GhCommandFn;
  /** The checkout's files, used only to verify human waivers. */
  localFiles: readonly WorkflowFile[];
  /** Finding ids already open or filed this run. */
  seenIds: ReadonlySet<string>;
  getDefaultBranch: () => Promise<Result<string>>;
  dedupAuthors: AlertDedupAuthorOptions;
  log: (message: string) => void;
  /** File one finding; `null` when it could not be filed. */
  fileFinding: (
    finding: UnattendedWorkflowFinding,
  ) => Promise<{ number: number; findingId: string } | null>;
}

/** A check that could not be made, and why. */
export interface UnattendedSkippedCheck {
  check: string;
  reason: string;
}

/** What one conformance run did and could not do. */
export interface UnattendedConformanceResult {
  filed: { number: number; findingId: string }[];
  closed: number[];
  /** Findings left to an open fleet pull request. */
  deferred: { findingId: string; pr: number }[];
  differences: AppliedSettingDifference[];
  sharedCredentialPaths: string[];
  skipped: UnattendedSkippedCheck[];
}

const CHECK = "unattended CI/CD conformance";
const TRIGGER_PREFIX = `${UNATTENDED_FINDING_PREFIX}TRIGGER-`;
const APPROVAL_PREFIX = `${UNATTENDED_FINDING_PREFIX}APPROVAL-`;
const CAPABILITIES: readonly UnattendedCapability[] = [
  "TRIGGER",
  "APPROVAL",
  "RIGHTS",
  "SEPARATION",
  "CREDENTIALS",
];

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const fileCheck = (path: string): string =>
  `unattended conformance of \`${path}\``;

function withoutTrailingNewlines(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === "\n" || text[end - 1] === "\r")) end--;
  return text.slice(0, end);
}

/**
 * Remote files carry no `lineAuthors`, so a waiver can only be verified from
 * the checkout's copy, and only when its text is the same.
 */
function withLocalAuthors(
  remote: readonly WorkflowFile[],
  local: readonly WorkflowFile[],
): WorkflowFile[] {
  const byPath = new Map(local.map((file) => [file.path, file]));
  return remote.map((file) => {
    const copy = byPath.get(file.path);
    return copy &&
        withoutTrailingNewlines(copy.rawText) ===
          withoutTrailingNewlines(file.rawText)
      ? copy
      : file;
  });
}

/** The id's path slug is all that follows the capability. */
const slugOf = (id: string): string =>
  id.slice(UNATTENDED_FINDING_PREFIX.length).replace(/^[A-Z]+-/, "");

/** Scan the files and set aside every id this run cannot judge. */
function judge(
  files: readonly WorkflowFile[],
  unread: readonly string[],
  skipped: UnattendedSkippedCheck[],
) {
  const { findings, unchecked, undecidedTriggers, undecidedApprovals } =
    scanUnattendedWorkflows(files, { wholeRepository: true });
  const unjudged = new Set<string>();
  const setAside = (path: string) => {
    for (const capability of CAPABILITIES) {
      unjudged.add(unattendedFindingId(capability, path));
    }
  };
  for (const path of unchecked) {
    skipped.push({
      check: fileCheck(path),
      reason: "the file could not be read as a workflow",
    });
    setAside(path);
  }
  const undecided = [
    ["TRIGGER", "trigger", undecidedTriggers],
    ["APPROVAL", "manual-approval", undecidedApprovals],
  ] as const;
  for (const [capability, rule, paths] of undecided) {
    for (const path of paths) {
      skipped.push({
        check: fileCheck(path),
        reason: "automation dispatches a workflow the YAML does not name, so " +
          `the ${rule} finding is neither filed nor closed`,
      });
      unjudged.add(unattendedFindingId(capability, path));
    }
  }
  // An unread path may be a file or an action's directory.
  for (const path of unread) {
    [path, `${path}/action.yml`, `${path}/action.yaml`].forEach(setAside);
  }
  // A kind with nothing read (a 404 listing) is not proof of a fix.
  const unreadKinds = [
    ...(files.some((f) => f.kind === "workflow") ? [] : ["workflows-"]),
    ...(files.some((f) => f.path.startsWith(".github/actions/"))
      ? []
      : ["actions-"]),
  ];
  const byPath = new Map(files.map((file) => [file.path, file]));
  for (const { findingId, workflowPath } of findings) {
    const file = byPath.get(workflowPath);
    // Every item id starts with the finding id, so this covers both.
    if (file && !file.lineAuthors && file.rawText.includes(findingId)) {
      unjudged.add(findingId);
      skipped.push({
        check: fileCheck(workflowPath),
        reason: `${findingId} carries a waiver whose author could not be ` +
          "verified, so it is neither filed nor closed",
      });
    }
  }
  // An unreadable file may hide the automation that excuses a manual route or
  // dispatches a gated one, or the caller through which an action outside
  // `.github` is found.
  const partial = unchecked.length > 0 || unread.length > 0;
  const currentIds = new Set(findings.map((f) => f.findingId));
  const isUnjudged = (id: string) =>
    unjudged.has(id) ||
    unreadKinds.some((kind) => slugOf(id).startsWith(kind)) ||
    (partial &&
      (id.startsWith(TRIGGER_PREFIX) ||
        (id.startsWith(APPROVAL_PREFIX) && !currentIds.has(id)) ||
        !/^(?:workflows|actions)-/.test(slugOf(id))));
  return {
    currentIds,
    judged: findings.filter((f) => !isUnjudged(f.findingId)),
    isUnjudged,
  };
}

/** File each new judged finding that no open fleet PR is already fixing. */
async function fileNewFindings(
  opts: UnattendedConformanceOptions,
  findings: readonly UnattendedWorkflowFinding[],
  openIds: ReadonlySet<string>,
  result: UnattendedConformanceResult,
): Promise<void> {
  const done = new Set<string>([...opts.seenIds, ...openIds]);
  let prPaths: Map<string, number> | undefined;
  for (const finding of findings) {
    const { findingId } = finding;
    if (done.has(findingId)) continue;
    done.add(findingId);
    try {
      prPaths ??= await openFleetPrPaths(opts.repo, opts.ghCommandFn, {
        ...opts.dedupAuthors,
        log: opts.log,
      });
    } catch (error) {
      // Without the PR list, work already under way could be requested again.
      result.skipped.push({
        check: "open pull requests",
        reason: reasonOf(error),
      });
      return;
    }
    const pr = prPaths.get(finding.workflowPath);
    if (pr !== undefined) {
      result.deferred.push({ findingId, pr });
      continue;
    }
    const failed = (reason: string) =>
      result.skipped.push({ check: `finding ${findingId}`, reason });
    try {
      const filed = await opts.fileFinding(finding);
      if (filed === null) failed("could not be filed");
      else result.filed.push(filed);
    } catch (error) {
      failed(`could not be filed: ${reasonOf(error)}`);
    }
  }
}

/** Close resolved findings, then file the new ones. */
async function reconcileAndFile(
  opts: UnattendedConformanceOptions,
  files: readonly WorkflowFile[],
  unread: readonly string[],
  result: UnattendedConformanceResult,
): Promise<void> {
  const { currentIds, judged, isUnjudged } = judge(
    files,
    unread,
    result.skipped,
  );
  let openIds: string[];
  try {
    const reconciled = await reconcileResolvedFindings({
      ...opts.dedupAuthors,
      repo: opts.repo,
      idPrefix: UNATTENDED_FINDING_PREFIX,
      currentIds,
      isUnjudged,
      ghCommandFn: opts.ghCommandFn,
      log: opts.log,
    });
    result.closed = reconciled.closed;
    openIds = reconciled.openIds;
    for (const { number, reason } of reconciled.failures) {
      result.skipped.push({
        check: `finding reconciliation #${number}`,
        reason,
      });
    }
  } catch (error) {
    // Without the open issues a duplicate could be filed; the next run retries.
    result.skipped.push({
      check: "finding reconciliation",
      reason: reasonOf(error),
    });
    return;
  }
  await fileNewFindings(opts, judged, new Set(openIds), result);
}

async function compareSettings(
  opts: UnattendedConformanceOptions,
  files: readonly WorkflowFile[],
  unread: readonly string[],
  result: UnattendedConformanceResult,
): Promise<void> {
  const skip = (check: string, reason: string) =>
    result.skipped.push({ check, reason });
  const branch = await opts.getDefaultBranch();
  if (!branch.ok) {
    skip("applied settings", branch.error.message);
    return;
  }
  result.differences = await compareAppliedSettings(
    opts.repo,
    files,
    opts.ghCommandFn,
    {
      defaultBranch: branch.value,
      partialRead: unread.length > 0 ||
        files.some((file) => !isRecord(file.parsed)),
      onLookupFailure: skip,
    },
  );
}

/** Run every conformance stage over the repository's default branch. */
export async function runUnattendedConformance(
  opts: UnattendedConformanceOptions,
): Promise<UnattendedConformanceResult> {
  const result: UnattendedConformanceResult = {
    filed: [],
    closed: [],
    deferred: [],
    differences: [],
    sharedCredentialPaths: [],
    skipped: [],
  };
  const stage = async (check: string, run: () => unknown) => {
    try {
      await run();
    } catch (error) {
      result.skipped.push({ check, reason: reasonOf(error) });
    }
  };

  let files: WorkflowFile[] = [];
  let unread: string[] = [];
  await stage(CHECK, async () => {
    const read = await readDefaultBranchWorkflowFiles(
      opts.repo,
      opts.ghCommandFn,
    );
    if (!read.ok) {
      result.skipped.push({ check: CHECK, reason: read.error });
      return;
    }
    unread = read.unread;
    for (const path of unread) {
      result.skipped.push({
        check: fileCheck(path),
        reason: "the file name is not one the audit can read safely",
      });
    }
    if (read.files.length === 0 && unread.length === 0) {
      if (opts.localFiles.length > 0) {
        result.skipped.push({
          check: CHECK,
          reason: "GitHub listed no workflows or actions on the default " +
            "branch, but the checkout has some",
        });
        return;
      }
      // A 404 is not proof of a fix, so nothing is closed either.
      opts.log(
        `[unattended-conformance] ${opts.repo}: no workflows or actions — ` +
          "data-only repository, nothing to judge.",
      );
      return;
    }
    files = withLocalAuthors(read.files, opts.localFiles);
  });
  if (files.length === 0) return result;

  await stage(CHECK, () => reconcileAndFile(opts, files, unread, result));
  await stage(
    "applied settings",
    () => compareSettings(opts, files, unread, result),
  );
  await stage("shared credential", () => {
    result.sharedCredentialPaths = sharedCredentialPaths(files);
  });
  return result;
}
