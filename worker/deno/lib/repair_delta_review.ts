/**
 * Route a behaviour-changing repair back through the fleet reviewer
 * (Issue #5843).
 *
 * The default-branch ruleset does not dismiss stale reviews on push, so when a
 * fleet CI repair, merge-conflict repair or worker review-fix pushes a new head
 * onto a PR the fleet reviewer already APPROVED, the old approval still
 * satisfies GitHub and armed auto-merge can merge the repaired head before the
 * reviewer sees it.
 *
 * This module is the one owner of the fix, called by the CI, merge-conflict
 * and review-fix routes. It classifies a repair's own delta
 * as low-risk (whitespace only, or only the PR summary file) or behavioural,
 * and for a behavioural repair dismisses the fleet reviewer's approvals that
 * are not at the current head. The existing `/review-fleet-prs` reviewer then
 * reviews the delta since the dismissed approval, so no extra agent call is
 * needed. Human approvals (no fleet marker) are never touched.
 */
import type { runGitCommand } from "./git_timeout.ts";
import { hasReviewMarkerLine } from "./fleet_review_hold.ts";
import { redactSecrets } from "./secret_redaction.ts";

export type RepairKind = "ci" | "conflict" | "review";

/** How the dismissal message names the repair that changed the code. */
const KIND_LABEL: Record<RepairKind, string> = {
  ci: "CI",
  conflict: "merge-conflict",
  review: "review-fix",
};

/** One file a repair changed. */
export interface RepairDeltaFile {
  path: string;
  /** Has a non-whitespace change; a binary change counts as substantive. */
  substantive: boolean;
}

export interface RepairDeltaAssessment {
  risk: "low" | "behavioural";
  reason: string;
  /** The behaviour-bearing paths. */
  files: string[];
}

/** The most paths a reason names before it says how many more there are. */
const MAX_NAMED_FILES = 10;

/** The PR summary file, which carries no behaviour. */
const PR_SUMMARY_PATH = /^docs\/archive\/pr-summaries\/pr-summary-\d+\.md$/;

/** Classify a repair's own delta as low-risk or behavioural. */
export function classifyRepairDelta(
  kind: RepairKind,
  files: readonly RepairDeltaFile[],
): RepairDeltaAssessment {
  if (kind === "conflict") {
    return {
      risk: "behavioural",
      reason: "a conflict resolution decides which side's behaviour survives",
      files: files.filter(isBehaviourBearing).map((f) => f.path),
    };
  }
  if (files.length === 0) {
    return { risk: "low", reason: "no change", files: [] };
  }
  const behavioural = files.filter(isBehaviourBearing).map((f) => f.path);
  if (behavioural.length === 0) {
    return {
      risk: "low",
      reason: "only whitespace or the PR summary file changed",
      files: [],
    };
  }
  const named = behavioural.slice(0, MAX_NAMED_FILES).join(", ");
  const more = behavioural.length - MAX_NAMED_FILES;
  return {
    risk: "behavioural",
    reason: `the repair changed ${named}${more > 0 ? ` and ${more} more` : ""}`,
    files: behavioural,
  };
}

function isBehaviourBearing(file: RepairDeltaFile): boolean {
  return file.substantive && !PR_SUMMARY_PATH.test(file.path);
}

/** The fail-closed assessment: behavioural, so the approval is dismissed. */
export function failedClosedAssessment(cause: string): RepairDeltaAssessment {
  return {
    risk: "behavioural",
    reason: `the repair delta could not be read: ${cause}`,
    files: [],
  };
}

/**
 * Assess the delta between two commits. Never throws: a git failure fails
 * closed to `behavioural`, so the caller's retry record cannot loop on it.
 */
export async function assessRepairDelta(
  kind: RepairKind,
  repoPath: string,
  from: string,
  to: string,
  runGit: typeof runGitCommand,
): Promise<RepairDeltaAssessment> {
  try {
    for (const ref of [from, to]) {
      if (ref === "" || ref.startsWith("-")) {
        return failedClosedAssessment(`refusing the revision "${ref}"`);
      }
    }
    const read = async (args: string[]): Promise<string> => {
      const result = await runGit(
        [...args, "--end-of-options", from, to],
        { cwd: repoPath },
      );
      if (!result.ok) throw result.error;
      if (result.value.code !== 0) {
        const line = result.value.stderr.trim().split("\n")[0] ?? "";
        throw new Error(line || `git exited ${result.value.code}`);
      }
      return result.value.stdout;
    };
    const changed = splitNul(
      await read(["diff", "--no-renames", "--name-only", "-z"]),
    );
    const numstat = await read([
      "diff",
      "--no-renames",
      "-w",
      "--ignore-blank-lines",
      "--numstat",
      "-z",
    ]);
    // With --no-renames each -z row is `added\tdeleted\tpath` then NUL.
    const substantive = new Set<string>();
    for (const row of splitNul(numstat)) {
      const first = row.indexOf("\t");
      const second = row.indexOf("\t", first + 1);
      if (first < 0 || second < 0) continue;
      substantive.add(row.slice(second + 1));
    }
    return classifyRepairDelta(
      kind,
      changed.map((path) => ({ path, substantive: substantive.has(path) })),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return failedClosedAssessment(message.trim().split("\n")[0] ?? message);
  }
}

function splitNul(text: string): string[] {
  return text.split("\0").filter((part) => part !== "");
}

export interface StaleApprovalDismissal {
  dismissed: number[];
  kept: number[];
}

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA_PATTERN = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

interface ReadReview {
  id: number;
  state: string;
  /** GitHub sends null when the reviewed commit is gone (force-push). */
  commitId: string | null;
  body: string;
}

function readReviews(raw: string): ReadReview[] {
  const pages: unknown = JSON.parse(raw);
  if (!Array.isArray(pages) || !pages.every(Array.isArray)) {
    throw new Error("Invalid review response: expected paginated arrays");
  }
  return (pages.flat() as unknown[]).map((entry, index) => {
    if (typeof entry !== "object" || entry === null) {
      throw new Error(`Invalid review at index ${index}: not an object`);
    }
    const row = entry as Record<string, unknown>;
    if (!Number.isSafeInteger(row.id)) {
      throw new Error(`Review at index ${index} has no numeric id`);
    }
    if (typeof row.state !== "string") {
      throw new Error(`Review ${row.id} has a missing or non-string state`);
    }
    // GitHub may send null for these; a missing key or another type is invalid.
    for (const field of ["commit_id", "body"] as const) {
      if (row[field] !== null && typeof row[field] !== "string") {
        throw new Error(
          `Review ${row.id} has a missing or non-string ${field}`,
        );
      }
    }
    return {
      id: row.id as number,
      state: row.state as string,
      commitId: row.commit_id as string | null,
      body: (row.body as string | null) ?? "",
    };
  });
}

/**
 * Dismiss the fleet reviewer's approvals that a behavioural repair left stale.
 * A low-risk assessment makes no gh call. gh failures throw, so the caller's
 * retry semantics apply.
 */
export async function dismissStaleApprovalsAfterRepair(options: {
  repo: string;
  prNumber: number;
  kind: RepairKind;
  assessment: RepairDeltaAssessment;
  gh: (args: string[]) => Promise<string>;
  log?: (message: string) => void;
}): Promise<StaleApprovalDismissal> {
  const { repo, prNumber, kind, assessment, gh } = options;
  const log = options.log ?? (() => {});
  if (assessment.risk === "low") {
    log(
      `${repo}#${prNumber}: the approval stands after the ${kind} repair: ${assessment.reason}`,
    );
    return { dismissed: [], kept: [] };
  }
  if (!REPO_PATTERN.test(repo)) {
    throw new Error(`Invalid repository "${repo}"`);
  }
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) {
    throw new Error(`Invalid PR number ${prNumber}`);
  }
  const head = (await gh([
    "api",
    `repos/${repo}/pulls/${prNumber}`,
    "--jq",
    ".head.sha",
  ])).trim();
  if (!SHA_PATTERN.test(head)) {
    throw new Error(`PR #${prNumber} head is not a commit id: "${head}"`);
  }
  const reviews = readReviews(
    await gh([
      "api",
      `repos/${repo}/pulls/${prNumber}/reviews`,
      "--paginate",
      "--slurp",
    ]),
  );
  const dismissed: number[] = [];
  const kept: number[] = [];
  for (const review of reviews) {
    if (review.state !== "APPROVED" || !hasReviewMarkerLine(review.body)) {
      continue;
    }
    if (review.commitId === head) {
      kept.push(review.id);
      continue;
    }
    const short = review.commitId === null
      ? "an earlier commit"
      : review.commitId.slice(0, 12);
    const message = redactSecrets(
      `A ${
        KIND_LABEL[kind]
      } repair changed behaviour-bearing code after this approval of ${short}: ${
        assessment.reason.slice(0, 600)
      }. The approval no longer covers the repaired code, so /review-fleet-prs reviews what changed since it before the PR merges (Issue #5843).`,
    );
    await gh([
      "api",
      "-X",
      "PUT",
      `repos/${repo}/pulls/${prNumber}/reviews/${review.id}/dismissals`,
      "-f",
      "event=DISMISS",
      "-f",
      `message=${message}`,
    ]);
    dismissed.push(review.id);
  }
  log(
    `${repo}#${prNumber}: dismissed ${dismissed.length} stale fleet approval(s) after the ${kind} repair (Issue #5843)`,
  );
  return { dismissed, kept };
}
