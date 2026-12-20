/**
 * Approved default-branch merges (Issue #1082).
 *
 * The blast-radius guard in `direct_merge.ts` refuses every default-branch
 * direct merge, asking for "branch protection or a human review" instead
 * (Issue #2416). On a base with **no required checks** there is no protection
 * to defer to and GitHub's `--auto` is unusable (Issue #4375), so the fleet
 * had no way to land such a PR at all: `NEAT-AI-Ockham#116` was green,
 * approved and mergeable, and the same refusal was logged roughly forty times
 * over four hours while six `work-on` issues stayed blocked behind it.
 *
 * This module supplies the missing half of the guard's own sentence — the
 * review, asked for explicitly. A fleet account approving a sibling account's
 * PR is not review, which is why the fleet logins are a required field rather
 * than an optional one.
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import { runGhCommand } from "./github.ts";
import type { Result } from "../types.ts";

/** Injectable gh command runner. */
type GhCommandFn = (args: string[]) => Promise<string>;

/** One review on a PR, reduced to the fields the policy needs. */
export interface PrReview {
  /** Login of the reviewer. */
  author: string;
  /** Review state as GitHub reports it (`APPROVED`, `CHANGES_REQUESTED`, …). */
  state: string;
  /**
   * ISO timestamp the review was submitted. "Latest per reviewer" is decided
   * on this, never on array order: GitHub documents no ordering, and reading
   * a withdrawn approval as the current verdict would authorise a merge the
   * reviewer had already revoked. A review with no usable timestamp sorts
   * oldest, so it can never displace one that has a timestamp.
   */
  submittedAt?: string;
  /**
   * The commit the review was given on, from `commit.oid` (Issue #5693). The
   * direct merge counts an approval only when this is the gated head commit.
   */
  commitOid?: string;
}

/**
 * Policy that lets the gated direct merge land a PR onto an **unprotected**
 * default branch (Issue #1082).
 *
 * Without it the fleet cannot land such a PR at all: `--auto` is skipped
 * because a base with no required checks would merge immediately whatever CI
 * says (Issue #4375), and the blast-radius guard (Issue #2416) refuses every
 * default-branch direct merge. `NEAT-AI-Ockham#116` sat green and approved
 * through ~40 refusals over four hours until a human merged it, and the six
 * `work-on` issues behind it stayed blocked the whole time.
 *
 * The guard's requirement — "branch protection or a human review" — is met by
 * demanding the review explicitly: an approving review from a login **outside**
 * the fleet. A fleet account approving a sibling account's PR is not review,
 * so those approvals are discounted, which is why the fleet logins are a
 * required field rather than an optional one.
 */
export interface ApprovedDefaultBranchPolicy {
  /** Fleet logins whose approvals do not count as review. */
  fleetAuthors: readonly string[];
  /** Review lookup seam — defaults to {@link fetchPrReviews}; tests inject. */
  fetchReviewsFn?: (
    repo: string,
    prNumber: number,
    ghCommandFn: GhCommandFn,
  ) => Promise<PrReview[]>;
}

/** Fetch the PR's reviews via `gh pr view --json reviews`. */
export async function fetchPrReviews(
  repo: string,
  prNumber: number,
  ghCommandFn: GhCommandFn = runGhCommand,
): Promise<PrReview[]> {
  const raw = await ghCommandFn([
    "pr",
    "view",
    String(prNumber),
    "--repo",
    repo,
    "--json",
    "reviews",
    "--jq",
    ".reviews",
    // `reviews` carries `submittedAt`, which decides the latest verdict.
  ]);
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const parsed: unknown = JSON.parse(trimmed);
  if (!Array.isArray(parsed)) return [];

  const reviews: PrReview[] = [];
  for (const entry of parsed) {
    if (typeof entry !== "object" || entry === null) continue;
    const obj = entry as Record<string, unknown>;
    const author = typeof obj.author === "object" && obj.author !== null
      ? (obj.author as Record<string, unknown>).login
      : undefined;
    const state = obj.state;
    if (typeof author !== "string" || typeof state !== "string") continue;
    const commit = typeof obj.commit === "object" && obj.commit !== null
      ? (obj.commit as Record<string, unknown>).oid
      : undefined;
    reviews.push({
      author,
      state,
      ...(typeof obj.submittedAt === "string" && obj.submittedAt
        ? { submittedAt: obj.submittedAt }
        : {}),
      ...(typeof commit === "string" && commit ? { commitOid: commit } : {}),
    });
  }
  return reviews;
}

/**
 * The commits the latest non-fleet approvals were given on.
 *
 * Only the **latest** review per reviewer counts — decided by `submittedAt`,
 * not by array order — so an approval later withdrawn (`CHANGES_REQUESTED`,
 * `DISMISSED`) contributes nothing. `COMMENTED` reviews are ignored entirely:
 * GitHub does not let them clear or replace a verdict either. For each
 * reviewer whose latest verdict is `APPROVED` the result holds that review's
 * commit oid, trimmed and lower-cased (`""` when the review recorded none).
 * This is the one place the "who counts" rule lives (Issue #5693).
 */
export function latestApprovedCommits(
  reviews: readonly PrReview[],
  fleetAuthors: readonly string[],
): string[] {
  const fleet = new Set(
    fleetAuthors
      .map((a) => a.trim().toLowerCase())
      .filter((a) => a.length > 0),
  );
  return [...latestVerdicts(reviews, fleet).values()]
    .filter((v) => v.state === "APPROVED")
    .map((v) => v.oid);
}

/**
 * Each reviewer's latest decisive review, keyed by trimmed lower-case login.
 * `COMMENTED` and `PENDING` reviews are skipped; "latest" is decided by
 * `submittedAt` (an undated review sorts oldest; ties go to the later array
 * entry). Logins in `excludedLogins` (already lower-cased) are left out. The
 * one owner of the "latest verdict per reviewer" rule (Issue #5693).
 */
function latestVerdicts(
  reviews: readonly PrReview[],
  excludedLogins: ReadonlySet<string>,
): Map<string, { state: string; at: number; oid: string }> {
  const latestByReviewer = new Map<
    string,
    { state: string; at: number; oid: string }
  >();
  for (const review of reviews) {
    const login = review.author.trim().toLowerCase();
    if (!login || excludedLogins.has(login)) continue;
    const state = review.state.trim().toUpperCase();
    if (state === "COMMENTED" || state === "PENDING") continue;

    const parsed = review.submittedAt ? Date.parse(review.submittedAt) : NaN;
    // A missing or unparseable timestamp sorts oldest, so it never displaces
    // a verdict GitHub did date.
    const at = Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
    const current = latestByReviewer.get(login);
    if (current === undefined || at >= current.at) {
      latestByReviewer.set(login, {
        state,
        at,
        oid: (review.commitOid ?? "").trim().toLowerCase(),
      });
    }
  }
  return latestByReviewer;
}

/**
 * Logins (sorted, lower-cased) whose latest decisive review is
 * `CHANGES_REQUESTED` (Issue #5693; GRQ-AutoTraderBackTesting#621 merged over
 * the fleet reviewer's change request on its head after an approval carried
 * over a base sync). Fleet logins are included: a fleet reviewer's blocking
 * verdict only withholds a merge, never grants one. The request is outstanding
 * whatever commit it was given on, as on GitHub: it stands until that reviewer
 * approves later or the review is dismissed.
 */
export function outstandingChangeRequests(
  reviews: readonly PrReview[],
): string[] {
  return [...latestVerdicts(reviews, new Set()).entries()]
    .filter(([, v]) => v.state === "CHANGES_REQUESTED")
    .map(([login]) => login)
    .sort();
}

/**
 * Whether a non-fleet approval was given on exactly `headSha` (compared
 * trimmed and case-insensitively). A review with no recorded commit does not
 * count (fail closed; Issue #5693).
 */
export function hasNonFleetApproval(
  reviews: readonly PrReview[],
  fleetAuthors: readonly string[],
  headSha: string,
): boolean {
  const head = headSha.trim().toLowerCase();
  return head !== "" &&
    latestApprovedCommits(reviews, fleetAuthors).includes(head);
}

/** One file of a compare response, reduced to what proves it unchanged. */
interface CompareFile {
  filename: string;
  status: string;
  sha: string;
  previous: string;
}

/** A compare reading: the merge base and the changed files. */
interface CompareReading {
  mergeBase: string;
  files: CompareFile[];
}

/** GitHub's compare endpoint lists at most this many files. */
const COMPARE_FILE_CAP = 300;

// SIMPLE-ON-PURPOSE: examine at most three earlier approved commits (bounded API calls) — upgrade when a PR is seen whose approvals at more than three earlier commits would each have carried over
const MAX_CARRY_OVER_COMMITS = 3;

const COMPARE_JQ =
  '{mb: .merge_base_commit.sha, files: [.files[]? | {filename, status, sha, previous_filename}], n: (.files | if type == "array" then length else null end)}';

/**
 * Read `compare/<left>...<right>`. Returns `null` only at the compare file cap,
 * a documented GitHub limit that cannot prove anything. A malformed answer
 * throws an Error naming the field, and so does a failing gh call, so the
 * caller refuses the merge with the cause rather than reading it as "not
 * covered".
 */
async function readCompare(
  repo: string,
  left: string,
  right: string,
  ghCommandFn: GhCommandFn,
): Promise<CompareReading | null> {
  const raw = await ghCommandFn([
    "api",
    `repos/${repo}/compare/${left}...${right}`,
    "--jq",
    COMPARE_JQ,
  ]);
  const malformed = (what: string): Error =>
    new Error(`compare ${left}...${right} answer is malformed: ${what}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch (error: unknown) {
    const cause = error instanceof Error ? error.message : String(error);
    throw malformed(`unparseable JSON (${cause})`);
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw malformed("not a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.mb !== "string" || obj.mb.trim() === "") {
    throw malformed("missing merge_base_commit.sha");
  }
  if (typeof obj.n !== "number") throw malformed("missing files");
  if (obj.n >= COMPARE_FILE_CAP) return null;
  if (!Array.isArray(obj.files) || obj.files.length !== obj.n) {
    throw malformed("files does not match its count");
  }
  const files: CompareFile[] = [];
  for (const f of obj.files) {
    if (typeof f !== "object" || f === null) {
      throw malformed("a files entry is not an object");
    }
    const e = f as Record<string, unknown>;
    for (const field of ["filename", "status", "sha"]) {
      if (typeof e[field] !== "string") {
        throw malformed(`a files entry is missing ${field}`);
      }
    }
    files.push({
      filename: e.filename as string,
      status: e.status as string,
      sha: e.sha as string,
      previous: typeof e.previous_filename === "string"
        ? e.previous_filename
        : "",
    });
  }
  return { mergeBase: obj.mb.trim().toLowerCase(), files };
}

function fileKeys(files: readonly CompareFile[]): string[] {
  return files
    .map((f) => [f.filename, f.status, f.sha, f.previous].join("\0"))
    .sort();
}

/**
 * Whether the PR's own change at `approvedSha` is provably the change at
 * `headSha` and the base commits taken in since touch none of its files.
 */
async function changeCarriesOver(
  repo: string,
  baseRefName: string,
  approvedSha: string,
  headSha: string,
  ghCommandFn: GhCommandFn,
): Promise<boolean> {
  const approved = await readCompare(
    repo,
    baseRefName,
    approvedSha,
    ghCommandFn,
  );
  if (!approved) return false;
  const head = await readCompare(repo, baseRefName, headSha, ghCommandFn);
  if (!head) return false;

  const a = fileKeys(approved.files);
  const h = fileKeys(head.files);
  if (a.length !== h.length || a.some((k, i) => k !== h[i])) return false;

  // The same blobs are not enough: a merge can keep the PR's blob while the
  // base edited the same file, so the base movement must miss the PR's files.
  if (approved.mergeBase === head.mergeBase) return true;
  const movement = await readCompare(
    repo,
    approved.mergeBase,
    head.mergeBase,
    ghCommandFn,
  );
  if (!movement || movement.mergeBase !== approved.mergeBase) return false;
  const prPaths = new Set<string>();
  for (const f of head.files) {
    prPaths.add(f.filename);
    if (f.previous) prPaths.add(f.previous);
  }
  return !movement.files.some((f) =>
    prPaths.has(f.filename) || (f.previous !== "" && prPaths.has(f.previous))
  );
}

/**
 * Whether a non-fleet approval still covers `headSha` (Issue #5693).
 *
 * Covered when an approval was given at the head itself, or at an earlier
 * commit whose PR change is provably the same as the head's and untouched by
 * the base commits the head took in since — a clean base-sync push then needs
 * no fresh human approval. A file list at the compare cap is unprovable, so
 * "not covered"; a failing gh call or a malformed answer is an error, so the
 * merge is refused with the cause rather than assumed.
 */
export async function approvalCoversHead(
  repo: string,
  baseRefName: string,
  reviews: readonly PrReview[],
  fleetAuthors: readonly string[],
  headSha: string,
  ghCommandFn: GhCommandFn,
): Promise<Result<boolean>> {
  if (hasNonFleetApproval(reviews, fleetAuthors, headSha)) {
    return { ok: true, value: true };
  }
  const head = headSha.trim().toLowerCase();
  const stale = [
    ...new Set(latestApprovedCommits(reviews, fleetAuthors)),
  ].filter((oid) => oid !== "" && oid !== head).slice(
    0,
    MAX_CARRY_OVER_COMMITS,
  );
  for (const oid of stale) {
    try {
      if (await changeCarriesOver(repo, baseRefName, oid, head, ghCommandFn)) {
        return { ok: true, value: true };
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: new Error(
          `compare for approved commit ${oid} failed: ${message}`,
        ),
      };
    }
  }
  return { ok: true, value: false };
}
