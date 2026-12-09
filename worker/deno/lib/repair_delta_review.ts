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
 * and review-fix routes. It classifies a repair's own delta as low-risk (no
 * change at all, or only the PR summary file) or behavioural. Every other
 * changed path is behavioural unless it is a formatting-only edit of a
 * TypeScript, JavaScript or JSON file: `deno fmt` formats the old and new
 * blob read from stdin with `--no-config` and gives the same output. That
 * formatter parses and never executes repository code, keeps string
 * contents, and fails on a parse error, so anything it cannot prove (Python,
 * YAML, a string-literal or mode change, an added or deleted file, a binary,
 * a timeout) stays behavioural. For a behavioural repair it dismisses the fleet reviewer's
 * approvals that are not at the current head. The existing `/review-fleet-prs`
 * reviewer then reviews the delta since the dismissed approval, so no extra
 * agent call is needed. Human approvals (no fleet marker) are never touched.
 * Callers dismiss through `dismissStaleApprovalsWithRetry`, which retries a
 * transient gh failure a bounded number of times.
 */
import type { runGitCommand } from "./git_timeout.ts";
import { hasReviewMarkerLine } from "./fleet_review_hold.ts";
import { redactSecrets } from "./secret_redaction.ts";
import { retryWithBackoff } from "./retry.ts";

export type RepairKind = "ci" | "conflict" | "review";

/** How the dismissal message names the repair that changed the code. */
const KIND_LABEL: Record<RepairKind, string> = {
  ci: "CI",
  conflict: "merge-conflict",
  review: "review-fix",
};

export interface RepairDeltaAssessment {
  risk: "low" | "behavioural";
  reason: string;
}

/** The most paths a reason names before it says how many more there are. */
const MAX_NAMED_FILES = 10;

/** The PR summary file, which carries no behaviour. */
const PR_SUMMARY_PATH = /^docs\/archive\/pr-summaries\/pr-summary-\d+\.md$/;

/**
 * Classify a repair's own delta, given the paths it changed, as low-risk or
 * behavioural. By path alone, only "no change" and "only the PR summary file"
 * are low-risk; assessRepairDelta also keeps a formatting-only edit low-risk.
 */
export function classifyRepairDelta(
  kind: RepairKind,
  paths: readonly string[],
): RepairDeltaAssessment {
  if (kind === "conflict") {
    return {
      risk: "behavioural",
      reason: "a conflict resolution decides which side's behaviour survives",
    };
  }
  if (paths.length === 0) {
    return { risk: "low", reason: "no change" };
  }
  const behavioural = paths.filter((path) => !PR_SUMMARY_PATH.test(path));
  if (behavioural.length === 0) {
    return { risk: "low", reason: "only the PR summary file changed" };
  }
  const named = behavioural.slice(0, MAX_NAMED_FILES).join(", ");
  const more = behavioural.length - MAX_NAMED_FILES;
  return {
    risk: "behavioural",
    reason: `the repair changed ${named}${more > 0 ? ` and ${more} more` : ""}`,
  };
}

/** The fail-closed assessment: behavioural, so the approval is dismissed. */
export function failedClosedAssessment(cause: string): RepairDeltaAssessment {
  return {
    risk: "behavioural",
    reason: `the repair delta could not be read: ${cause}`,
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
  format: FormatSource = formatWithDenoFmt,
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
    // Every content, mode or binary change to a path counts, with no
    // whitespace filtering. --no-renames lists a moved file's old path too, so
    // moving code into the summary file is still behavioural.
    const changed = splitNul(
      await read(["diff", "--no-renames", "--name-only", "-z"]),
    );
    const byPath = classifyRepairDelta(kind, changed);
    if (byPath.risk === "low" || kind === "conflict") return byPath;
    const formatted = await formattingOnlyPaths(
      await read(["diff", "--no-renames", "--raw", "-z", "--no-abbrev"]),
      repoPath,
      runGit,
      format,
    );
    const remaining = changed.filter((path) => !formatted.has(path));
    const rest = classifyRepairDelta(kind, remaining);
    if (rest.risk === "low") {
      return {
        risk: "low",
        reason: `only formatting changed (deno fmt output identical) in ${
          [...formatted].slice(0, MAX_NAMED_FILES).join(", ")
        }`,
      };
    }
    return byPath;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return failedClosedAssessment(message.trim().split("\n")[0] ?? message);
  }
}

/**
 * The commit a repair checkout's HEAD names: the head the repair pushed, once
 * the push is verified. Throws on a git failure, so the dismissal is not run
 * against a guessed head.
 */
export async function readPushedHead(
  repoPath: string,
  runGit: typeof runGitCommand,
): Promise<string> {
  const result = await runGit(["rev-parse", "HEAD"], {
    cwd: repoPath,
  });
  if (!result.ok) throw result.error;
  if (result.value.code !== 0) {
    throw new Error(
      `could not read the pushed head: ${
        result.value.stderr.trim().split("\n")[0] ?? ""
      }`,
    );
  }
  return result.value.stdout.trim();
}

/**
 * Format one source text with the given extension; resolve to the formatted
 * text, or to undefined when it cannot be formatted.
 */
export type FormatSource = (
  source: string,
  ext: string,
) => Promise<string | undefined>;

/** The extensions whose formatting-only edits keep the approval. */
const FORMATTABLE_EXT = /\.(ts|mts|cts|js|mjs|cjs|json|jsonc)$/;

/** Larger blobs are not formatted, so stay behavioural. */
const MAX_FORMAT_BYTES = 512 * 1024;
const FORMAT_TIMEOUT_MS = 20_000;

/**
 * `deno fmt` over stdin with no config, so no repository file is read or
 * run. Any failure, a parse error included, resolves to undefined.
 */
export async function formatWithDenoFmt(
  source: string,
  ext: string,
): Promise<string | undefined> {
  let cwd: string | undefined;
  try {
    cwd = await Deno.makeTempDir({ prefix: "repair-fmt-" });
    const child = new Deno.Command(Deno.execPath(), {
      args: ["fmt", "--no-config", `--ext=${ext}`, "-"],
      stdin: "piped",
      stdout: "piped",
      stderr: "null",
      cwd,
      signal: AbortSignal.timeout(FORMAT_TIMEOUT_MS),
    }).spawn();
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(source));
    await writer.close();
    const output = await child.output();
    if (!output.success) return undefined;
    return new TextDecoder().decode(output.stdout);
  } catch {
    return undefined;
  } finally {
    if (cwd) await Deno.remove(cwd, { recursive: true }).catch(() => {});
  }
}

/**
 * The changed paths whose old and new blobs format identically. Only an
 * in-place modification of a regular file with an unchanged mode qualifies.
 */
async function formattingOnlyPaths(
  raw: string,
  repoPath: string,
  runGit: typeof runGitCommand,
  format: FormatSource,
): Promise<Set<string>> {
  const formatted = new Set<string>();
  const parts = splitNul(raw);
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const header = parts[i]!;
    const path = parts[i + 1]!;
    const [oldMode, newMode, oldSha, newSha, status] = header
      .replace(/^:/, "")
      .split(" ");
    const ext = FORMATTABLE_EXT.exec(path)?.[1];
    if (
      status !== "M" || oldMode !== "100644" || newMode !== "100644" ||
      ext === undefined || !oldSha || !newSha
    ) continue;
    const blobs: string[] = [];
    for (const sha of [oldSha, newSha]) {
      const result = await runGit(["cat-file", "blob", sha], {
        cwd: repoPath,
      });
      if (!result.ok || result.value.code !== 0) break;
      blobs.push(result.value.stdout);
    }
    if (
      blobs.length !== 2 ||
      blobs.some((blob) => blob.length > MAX_FORMAT_BYTES)
    ) continue;
    const [before, after] = await Promise.all(
      blobs.map((blob) => format(blob, ext)),
    );
    if (before !== undefined && before === after) formatted.add(path);
  }
  return formatted;
}

function splitNul(text: string): string[] {
  return text.split("\0").filter((part) => part !== "");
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

/** How often the dismissal re-reads a lagging PR head before it gives up. */
export const PUSHED_HEAD_READ_ATTEMPTS = 10;
const PUSHED_HEAD_READ_DELAY_MS = 1_000;

/**
 * Dismiss the fleet reviewer's approvals that a behavioural repair left stale.
 * A low-risk assessment makes no gh call. gh failures throw, so the caller's
 * retry semantics apply.
 *
 * `pushedHead` is the commit the repair pushed. GitHub updates a PR's head
 * asynchronously after a push (see pr_body_sync.ts), so the PR read can still
 * report the pre-push head for a short window; an approval of that head would
 * then look current. The read is retried until GitHub reports the pushed head,
 * and when it never does this throws rather than reporting a clean "dismissed
 * 0", so the caller's failure handling applies.
 */
export async function dismissStaleApprovalsAfterRepair(options: {
  repo: string;
  prNumber: number;
  kind: RepairKind;
  assessment: RepairDeltaAssessment;
  /** The commit the repair pushed (the verified local HEAD). */
  pushedHead: string;
  gh: (args: string[]) => Promise<string>;
  log?: (message: string) => void;
  /**
   * Test seam: the wait between head reads. It is also the back-off wait
   * between dismissal attempts when called through the retry helper.
   */
  sleep?: (ms: number) => Promise<void>;
}): Promise<void> {
  const { repo, prNumber, kind, assessment, gh, pushedHead } = options;
  const log = options.log ?? (() => {});
  if (assessment.risk === "low") {
    log(
      `${repo}#${prNumber}: the approval stands after the ${kind} repair: ${assessment.reason}`,
    );
    return;
  }
  if (!REPO_PATTERN.test(repo)) {
    throw new Error(`Invalid repository "${repo}"`);
  }
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) {
    throw new Error(`Invalid PR number ${prNumber}`);
  }
  if (!SHA_PATTERN.test(pushedHead)) {
    throw new Error(`The pushed head is not a commit id: "${pushedHead}"`);
  }
  const sleep = options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let head = "";
  for (let attempt = 1; attempt <= PUSHED_HEAD_READ_ATTEMPTS; attempt++) {
    head = (await gh([
      "api",
      `repos/${repo}/pulls/${prNumber}`,
      "--jq",
      ".head.sha",
    ])).trim();
    if (!SHA_PATTERN.test(head)) {
      throw new Error(`PR #${prNumber} head is not a commit id: "${head}"`);
    }
    if (head === pushedHead) break;
    if (attempt < PUSHED_HEAD_READ_ATTEMPTS) {
      await sleep(PUSHED_HEAD_READ_DELAY_MS);
    }
  }
  if (head !== pushedHead) {
    // A lagging read would keep the approval of the pre-push head as current;
    // a newer head is another push's to judge. Either way, never "dismissed 0".
    throw new Error(
      `PR #${prNumber} reports head ${head.slice(0, 12)}, not the pushed head ${
        pushedHead.slice(0, 12)
      }; stale fleet approvals were not dismissed`,
    );
  }
  const reviews = readReviews(
    await gh([
      "api",
      `repos/${repo}/pulls/${prNumber}/reviews`,
      "--paginate",
      "--slurp",
    ]),
  );
  let dismissed = 0;
  for (const review of reviews) {
    if (review.state !== "APPROVED" || !hasReviewMarkerLine(review.body)) {
      continue;
    }
    if (review.commitId === head) continue;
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
    dismissed++;
  }
  log(
    `${repo}#${prNumber}: dismissed ${dismissed} stale fleet approval(s) after the ${kind} repair (Issue #5843)`,
  );
}

/**
 * How often a repair tries the stale-approval dismissal before its route
 * handles the failure (Issue #5843).
 */
export const STALE_APPROVAL_DISMISS_ATTEMPTS = 3;

/**
 * Run `dismissStaleApprovalsAfterRepair`, making at most
 * STALE_APPROVAL_DISMISS_ATTEMPTS attempts and retrying transient gh failures
 * (per retry.ts) with back-off. A permanent failure, or the last transient one, throws, so each route's own
 * failure handling applies.
 */
export async function dismissStaleApprovalsWithRetry(
  options: Parameters<typeof dismissStaleApprovalsAfterRepair>[0],
): Promise<void> {
  await retryWithBackoff(() => dismissStaleApprovalsAfterRepair(options), {
    maxAttempts: STALE_APPROVAL_DISMISS_ATTEMPTS,
    ...(options.sleep ? { sleepFn: options.sleep } : {}),
  });
}
