// Deterministic pre-review gate for /review-fleet-prs (Issue #2675).
//
// Finds the open PRs by Dependabot and the fleet accounts in the repos of the
// VibeCoder .config.json that are ready for a model review: into the default
// branch, CI green, no conflict, not a draft, and not yet reviewed at their
// head commit (by this reviewer, by anyone's approval, or by another host's
// marker-carrying review), not held by another host's live review claim at its
// head (Issue #4398), and not sent back awaiting a fix, or held for the owner,
// whose only new commits leave their own diff unchanged (for a fix, apart from
// a strict version re-bump; a held PR must also be held under the current hold
// policy, Issue #4643). A hold made under an older policy (Issue #4655) is not
// counted as a review at its head, so it is reviewed afresh once.
// At most --limit (default 5) PRs are
// reported per pass, counted after every other skip, so a red, approved or
// claimed PR never takes a slot and the rest come back next pass (Issue #3225).
// It never posts anything itself; a red dependency audit CI-fix could not clear
// is reported in `auditBlocked` with a ready-made review for post.ts (Issue
// #3142).
//
// One GraphQL search (about 2 points a page) covers every repo, so polling
// every few minutes stays cheap. With --watch=<seconds> the gate keeps polling
// until something is ready and only then exits, so an idle night costs no
// model tokens at all.
//
// Each pass also rewrites summary.md in the log directory (see review_log.ts).
//
// Usage: deno run --allow-run=gh,git --allow-read --allow-write --allow-env=HOME,XDG_STATE_HOME,GIT_COMMAND_TIMEOUT,GIT_MERGE_TIMEOUT,VIBE_AUDIT_DISABLED gate.ts
//          [--config=<path>] [--repo=<owner/name>] [--watch=<seconds>]
//          [--sleep-first] [--limit=<n>] [--in-flight=<owner/name#n>,...]
//          [--host=<name>]
// --in-flight names PRs a round on this host is already reviewing (run.sh's
// pool, Issue #4395): they are skipped as `in-flight` and never take a slot.
// --host is this host's name, as run.sh passes it (Issue #4398): a live review
// claim by this host is ignored, since its own rounds are `in-flight`. Without
// --host the host is "", so every live claim counts as held elsewhere.
// --sleep-first waits one interval before the first poll, so a PR whose
// review just failed is retried after the interval instead of at once.
// Output: one line of JSON, { ready: [...], auditBlocked: [...],
// skipped: { <reason>: count }, upkeep: [...], testPolicy: {...} } (the
// test-change policy in force, Issue #4655). Unlike the review itself, each pass also does the
// Dependabot upkeep in dependabot.ts (conflict waits, arming or merging) and
// sends approved behind PRs through the shared strict-base refresh policy
// (branch_update.ts), once per head; --dry-run reports that upkeep
// without doing it. A failed upkeep action is reported in `upkeep` too, and
// is not retried at the same head commit.

import { isEarlierGap } from "../../../../worker/deno/lib/earlier_findings.ts";

// The helpers live at <checkout>/.claude/skills/review-fleet-prs/scripts/,
// and the checkout's own .config.json is four levels up from there.
const DEFAULT_CONFIG = new URL("../../../../.config.json", import.meta.url);
/**
 * The prompts directory of the checkout this skill runs from. The gate runs
 * from a VibeCoder checkout, never the container's staged worker copy, so the
 * trusted bundle beside it is the one it reviews with. It is named here so the
 * host's PROMPTS_DIR or VIBE_BASE_DIR never redirects it (PR #4463 review).
 */
export function checkoutPromptsDir(moduleUrl: string | URL): string {
  // pathname stays percent-encoded; decode it so a space or non-ASCII path reads.
  return decodeURIComponent(new URL("../../../../prompts", moduleUrl).pathname);
}
const CHECKOUT_PROMPTS_DIR = checkoutPromptsDir(import.meta.url);

import {
  BRANCH_UPDATE_FILE,
  FAILED_FILE,
  readMemory,
  writeMemory,
} from "./upkeep_memory.ts";
import {
  earlierApprovedHead,
  type FableReview,
  type Finding,
  heldPolicyAt,
  HOLD_POLICY_VERSION,
  holdPolicyFromBody,
  migrateLegacyStateDir,
  previousFindings,
  prKey,
  readLog,
  REVIEW_MARKER,
  sameLogin,
  stateDir,
  wasChangeRequestAt,
  writeSummary,
} from "./review_log.ts";
import { dependabotAction, landDependabotPr } from "./dependabot.ts";
import {
  AutoMergeResult,
  disarmStaleArming,
} from "../../../../worker/deno/lib/pr_auto_merge.ts";
import {
  describeTestPolicy,
  type EffectiveTestPolicy,
  effectiveTestPolicy,
  isTestPath,
  loadTestPolicy,
} from "./test_change_policy.ts";
import {
  approvedAtHead,
  needsBranchUpdate,
  updateBranchOnce,
} from "./branch_update.ts";
import { claimedElsewhere, fetchClaimComments } from "./claim.ts";
import {
  CHECKLIST_FILE_LIST_LIMIT,
  type ChecklistLoad,
  type ChecklistState,
  checklistState,
  effectiveChecklistLoad,
  loadChecklistsFromText,
  mustReadHeadChecklists,
  renderChecklistSection,
  REVIEW_CHECKLISTS_FILE,
} from "../../../../worker/deno/lib/review_checklists.ts";
import {
  INTENT_FILE,
  type IntentLoad,
  intentLoadFromText,
  intentReview,
} from "../../../../worker/deno/lib/repo_intent.ts";
import {
  dummyTestNotesReview,
  type DummyTestScan,
  scanDummyTests,
} from "../../../../worker/deno/lib/dummy_test_scan.ts";
import {
  scanSecretExposure,
  type SecretExposureScan,
} from "../../../../worker/deno/lib/fleet_review_secret_scan.ts";
import {
  CAPABILITY_BUNDLE_PATH,
  capabilityContextFromChange,
  type CapabilityFixtureJudgement,
  type CapabilityLoad,
  effectiveCapabilityLoad,
  judgeCapabilityFixtures,
  loadCapabilityBundleFromText,
  loadTrustedCapabilityBundle,
  mergeCapabilityReview,
  renderCapabilityReview,
} from "../../../../worker/deno/lib/capability_security_guidance.ts";
import { isDependencyAuditCheck } from "../../../../worker/deno/lib/dependency_audit_check.ts";
import {
  metClosureItems,
  renderClosureEntriesSection,
} from "../../../../worker/deno/lib/closure_met_check.ts";
import {
  type CiFixMarkerComment,
  collectFleetCiFixMarkers,
} from "../../../../worker/deno/lib/ci_fix_attempt_markers.ts";

// Every review body the skill posts ends with this marker, so a comment-only
// "held for the owner" review still counts as this commit's review.
export { approvedAtHead, REVIEW_MARKER };

// PRs reported per pass unless --limit says otherwise: a backlog cannot burn
// a night's quota in one round, and the rest come back next pass.
export const DEFAULT_LIMIT = 5;

const DEPENDABOT_LOGINS = new Set([
  "app/dependabot",
  "dependabot[bot]",
  "dependabot",
]);

// A direct-merge refusal for an unreadable answer, not a refused merge: it is
// retried on the next pass, so it never enters failure memory (Issue #5693).
const UNREADABLE_MERGE_MARKERS = [
  "will retry on the next maintenance scan",
  "could not confirm its target is not the default branch",
];

// A watch that cannot reach GitHub for this many polls in a row exits, so the
// session hears about it instead of polling silently for ever.
const MAX_CONSECUTIVE_FAILURES = 12;

type Skip =
  | "waiting-ci" // checks still running (or none reported yet)
  | "ci-failed" // the fleet fixes it; no review
  | "ci-cancelled" // every red check and failed Actions suite is a cancelled run (Issues #2916, #4347): the fleet's CI-fix scan re-runs it once per head; no review
  | "conflicting" // the fleet resolves it; no review
  | "draft"
  | "not-default-branch" // e.g. into a milestone branch: the merge to the default branch gets the review
  | "already-reviewed" // reviewed at this exact head commit, by this reviewer or by this skill on another host
  | "approved" // someone else approved it at this exact head commit (Issue #3225): nothing left to review
  | "awaiting-fix" // sent back earlier; own diff unchanged or only a strict version re-bump
  | "awaiting-owner" // held for the owner earlier; own diff unchanged, and the hold is under the current policy (Issue #4643)
  | "checklist-unreadable" // fetching review-checklists.json failed with a gh error other than not-found; retried next pass
  | "intent-unreadable" // INTENT.md exists but could not be read at the base ref; retried next pass, never approved (Issue #5675)
  | "in-flight" // already being reviewed in a round on this host (--in-flight, Issue #4395)
  | "claimed-elsewhere" // another host holds a live review claim at this head (Issue #4398)
  | "over-limit"; // ready, but past this pass's --limit; back next pass

export interface ReadyPr {
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string;
  kind: "dependabot" | "fleet";
  headSha: string;
  baseRef: string;
  // Existing test files this PR removes or edits; the model review judges
  // whether the edits are meaningful, and post.ts checks the evidence for each
  // (Issue #4655). A removed test file is no longer a hold on its own: it must
  // be explained by a note and verified.
  testChanges: { removed: string[]; edited: string[] };
  // Set when a fleet PR changes code but adds no test; the model review
  // decides whether a test was appropriate.
  noTestAdded: boolean;
  // Findings of this PR's last review when it was sent back: the re-review
  // checks each one was fixed.
  previousFindings: Finding[];
  // The head an earlier review approved when that was the PR's latest review
  // and the head has moved since; the brief then reviews what changed since
  // that commit (Issue #5149). null when there is none.
  approvedAt: string | null;
  // The repo's review checklists (`review-checklists.json`, read at the base ref and, for a PR that edits it, its head) that
  // apply to this diff, plus the owner's INTENT.md (read at the base ref only,
  // Issue #5675), rendered for the brief's {{REVIEW_CHECKLISTS}} field;
  // "" when none applies (Issue #3594).
  reviewChecklists: string;
  // Pre-rendered, redacted and fenced PR-body criteria for {{CLOSURE_ENTRIES}}.
  closureEntries: string;
  // What the code knows about that load: the problem that stopped it being
  // applied and the items a verdict is owed for. post.ts turns a problem or
  // an unreported item into a blocking finding, so a reply that ignores the
  // section is never approved (Issue #3594, PR #3695 review).
  checklistState: ChecklistState;
  /**
   * Deterministic judgement of the resource-update fixtures in this diff
   * (Issue #4366). A pre-existing flaw is not a blocking finding.
   */
  capabilityJudgement?: CapabilityFixtureJudgement;
  /**
   * Deterministic dummy-test scan of the tests this diff adds or edits
   * (Issue #5016). `post.ts` adds its findings; its notes are checklist items
   * already merged into `reviewChecklists` and `checklistState`.
   */
  dummyTestScan?: DummyTestScan;
  /**
   * Deterministic secret-exposure scan of this diff (Issue #5863): a secret
   * read, non-package network call or environment-data artifact upload added
   * under `.github/workflows/` or `.github/actions/`, and a new test file with
   * start-up code that reads the environment or the network. `post.ts` adds
   * its findings whatever the reply says.
   */
  secretExposureScan?: SecretExposureScan;
}

// A PR whose dependency audit is still red after CI-fix replied at its head
// (Issue #3142): post.ts sends it back with `review`, no model run.
export interface AuditBlockedPr extends ReadyPr {
  check: string;
  review: FableReview;
}

export interface Review {
  author: { login: string } | null;
  state: string;
  body: string;
  commit: { oid: string } | null;
}

/** One check the rollup folded in; unknown `__typename`s are ignored. */
export interface RollupContextNode {
  __typename: string;
  /** Present on `CheckRun` nodes. */
  conclusion?: string | null;
  /** Present on `StatusContext` nodes. */
  state?: string | null;
  /** The check's name, on `CheckRun` nodes (Issue #3142). */
  name?: string | null;
  /** The status's name, on `StatusContext` nodes (Issue #3142). */
  context?: string | null;
}

/** One check suite on the head commit (Issue #4347). */
export interface CheckSuiteNode {
  /** The app that created the suite. */
  app?: { slug: string } | null;
  /** GitHub's check status, e.g. QUEUED, IN_PROGRESS, COMPLETED. */
  status?: string | null;
  /** The suite's conclusion, set once it is COMPLETED. */
  conclusion?: string | null;
  /**
   * Check runs this suite created. Only `totalCount === 0` is a suite failure
   * signal: a completed suite with runs is judged through the rollup (Issue #4347).
   */
  checkRuns?: { totalCount?: number | null } | null;
}

export interface SearchPr {
  number: number;
  title: string;
  body?: string;
  url: string;
  isDraft: boolean;
  mergeable: string;
  // BEHIND, BLOCKED, CLEAN, DIRTY, ... (GitHub's merge state).
  mergeStateStatus?: string;
  autoMergeRequest?: { enabledAt: string } | null;
  headRefOid: string;
  baseRefName: string;
  repository: {
    nameWithOwner: string;
    defaultBranchRef: { name: string } | null;
    autoMergeAllowed?: boolean;
    squashMergeAllowed?: boolean;
    mergeCommitAllowed?: boolean;
  };
  author: { login: string; __typename?: string } | null;
  commits: {
    nodes: {
      commit: {
        statusCheckRollup: {
          state: string;
          // Optional: absent when the query did not ask for it (or the
          // rollup carries no contexts).
          contexts?: { nodes: RollupContextNode[] };
        } | null;
        // The head commit's check suites (Issue #4347). A workflow that fails
        // at startup records a suite with no check run, so the rollup misses it.
        checkSuites: { nodes: CheckSuiteNode[] };
      };
    }[];
  };
  reviews: { nodes: Review[] };
}

interface PrFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  previous_filename?: string;
}

const CODE_EXTENSIONS =
  /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|sh|ps1|rb|cs|php|sql)$/;

// Re-exported: the path rule lives in test_change_policy.ts (Issue #4655).
export { isTestPath };

export function existingTestChanges(
  files: PrFile[],
): ReadyPr["testChanges"] {
  const changes: ReadyPr["testChanges"] = { removed: [], edited: [] };
  for (const f of files) {
    const before = f.previous_filename ?? f.filename;
    if (f.status === "added" || !isTestPath(before)) continue;
    if (f.status === "removed") changes.removed.push(f.filename);
    else if (f.status === "renamed" || f.deletions > 0) {
      changes.edited.push(f.filename);
    }
  }
  return changes;
}

// Dependabot bumps change manifests and lockfiles, not functionality.
export function noTestAdded(files: PrFile[], kind: ReadyPr["kind"]): boolean {
  if (kind === "dependabot") return false;
  const codeChanged = files.some((f) =>
    f.status !== "removed" && f.additions > 0 &&
    CODE_EXTENSIONS.test(f.filename) && !isTestPath(f.filename)
  );
  const testsAdded = files.some((f) =>
    isTestPath(f.filename) && f.status !== "removed" && f.additions > 0
  );
  return codeChanged && !testsAdded;
}

// Whether a review counts towards this reviewer's verdict at all. An
// approval or change request always counts, even once dismissed: the
// worker dismisses a change request when it claims the feedback, before it
// pushes the fix, and the fix's new commit is what earns a fresh review. A
// comment-only review counts only when this skill posted it (the owner's
// own comments do not). A review carrying the skill's marker counts
// whichever login posted it: the skill runs on several hosts (a laptop as
// the gh user, an always-on host as the reviewer App), and one host's
// review must not be repeated by another (Issue #3225).
function countsAsReview(r: Review, reviewer: string): boolean {
  if ((r.body ?? "").includes(REVIEW_MARKER)) return true;
  return sameLogin(r.author?.login, reviewer) &&
    (r.state === "APPROVED" || r.state === "CHANGES_REQUESTED" ||
      r.state === "DISMISSED");
}

// Whether this reviewer has reviewed the head. The latest counted review at the
// head decides. A comment-only hold counts only under the current hold policy:
// one made under an older policy is reviewed afresh once, even at an unchanged
// head (Issue #4655). An approval, change request or dismissal always counts.
export function reviewedAtHead(
  reviews: Review[],
  reviewer: string,
  headSha: string,
  currentPolicy: number = HOLD_POLICY_VERSION,
): boolean {
  const atHead = reviews.filter((r) =>
    countsAsReview(r, reviewer) && r.commit?.oid === headSha
  );
  const latest = atHead[atHead.length - 1];
  if (latest === undefined) return false;
  if (latest.state === "COMMENTED") {
    return holdPolicyFromBody(latest.body) >= currentPolicy;
  }
  return true;
}

// The commit this reviewer last sent the PR back at, when its latest counted
// review is a change request at a commit other than the head; else null.
// Review nodes are oldest-first, so the last counted one is the verdict that
// stands. GitHub's DISMISSED state cannot by itself tell a stale-dismissed
// approval from a change request the worker claimed (and so dismissed)
// before pushing the fix: `wasChangeRequest` is the skill's own log answering
// that question for this exact commit (Issue #3079).
export function sentBackAt(
  reviews: Review[],
  reviewer: string,
  headSha: string,
  wasChangeRequest: (oid: string) => boolean = () => false,
): string | null {
  const counted = reviews.filter((r) => countsAsReview(r, reviewer));
  const last = counted[counted.length - 1];
  if (!last) return null;
  const oid = last.commit?.oid;
  if (!oid || oid === headSha) return null;
  if (last.state === "CHANGES_REQUESTED") return oid;
  if (last.state === "DISMISSED" && wasChangeRequest(oid)) return oid;
  return null;
}

// The commit this reviewer last held the PR at for the owner, when its latest
// counted review is a comment-only review at a commit other than the head; else
// null (Issue #4643). Only a skill review counts as one, since countsAsReview
// ignores the owner's own comments, so a COMMENTED review here is the hold.
export function heldAt(
  reviews: Review[],
  reviewer: string,
  headSha: string,
): string | null {
  const counted = reviews.filter((r) => countsAsReview(r, reviewer));
  const last = counted[counted.length - 1];
  if (!last) return null;
  const oid = last.commit?.oid;
  if (!oid || oid === headSha) return null;
  return last.state === "COMMENTED" ? oid : null;
}

// A single line up to (and excluding) its first newline, so a multi-line gh
// error does not spill a stack trace into `upkeep` or the summary.
function firstLine(message: string): string {
  return message.split("\n")[0]!;
}

interface ComparePr {
  status: string;
  total_commits: number;
  commits: {
    sha: string;
    parents: { sha: string }[];
    author?: { login?: string } | null;
  }[];
}

interface CompareFile {
  filename: string;
  status: string;
  previous_filename?: string;
  patch?: string;
  sha?: string;
}

interface CompareFiles {
  status?: string;
  total_commits?: number;
  commits?: { author?: { login?: string } | null }[];
  files?: CompareFile[];
  merge_base_commit?: { sha?: string } | null;
}

// GitHub omits `patch` for a binary and also for a text file whose diff is too
// large (Issue #5415). An added file is the same blob when both sides list it
// as added with the same sha. A modified file also needs the base side, see
// sameModifiedBlob and baseBlobAt. A missing sha, or a patch on only one side,
// cannot be confirmed unchanged.
function sameAddedBlob(fa: CompareFile, fb: CompareFile): boolean {
  return fa.status === "added" && fb.status === "added" &&
    typeof fa.sha === "string" && fa.sha.length > 0 && fa.sha === fb.sha;
}

// A modified file with no patch is the same head blob when both sides list the
// same non-empty sha (Issue #5415). The base side is checked by baseBlobAt.
function sameModifiedBlob(fa: CompareFile, fb: CompareFile): boolean {
  return fa.status === "modified" && fb.status === "modified" &&
    typeof fa.sha === "string" && fa.sha.length > 0 && fa.sha === fb.sha;
}

// The blob sha of a path at a ref, or null unless the contents API answers
// with a file. A symlink to an in-repo file is answered with that file, so its
// target's sha is used. An unresolved symlink, a directory and a submodule all
// fail closed. A thrown gh error propagates to the caller (Issue #5415).
async function baseBlobAt(
  gh: (args: string[]) => Promise<string>,
  repo: string,
  path: string,
  ref: string,
): Promise<string | null> {
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  const body = JSON.parse(
    await gh(["api", `repos/${repo}/contents/${encoded}?ref=${ref}`]),
  ) as { type?: unknown; sha?: unknown } | null;
  return body !== null && typeof body === "object" && body.type === "file" &&
      typeof body.sha === "string" && body.sha.length > 0
    ? body.sha
    : null;
}

// A hunk header carries line numbers that shift when the base changes
// elsewhere in the same file, without changing the PR's own edits.
function normalisePatch(patch: string): string {
  return patch.replace(/^@@ [^@]* @@.*$/gm, "@@");
}

// A base merge can move the context lines around this PR's own edit and shift
// its hunk headers, so only the changed lines are kept: the -/+ lines of each
// hunk in order, and a `\ No newline` marker only when it follows a changed
// line. An empty hunk still counts. Lines before the first header form an
// implicit first hunk, created when the first -/+ line appears.
function changedLinesByHunk(patch: string): string[][] {
  const hunks: string[][] = [];
  let hunk: string[] | null = null;
  let afterChange = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      hunk = [];
      hunks.push(hunk);
      afterChange = false;
    } else if (line.startsWith("-") || line.startsWith("+")) {
      if (hunk === null) {
        hunk = [];
        hunks.push(hunk);
      }
      hunk.push(line);
      afterChange = true;
    } else {
      if (line.startsWith("\\") && afterChange) hunk!.push(line);
      afterChange = false;
    }
  }
  return hunks;
}

// Whether two hunks change identical lines, in the same order.
function sameLines(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((line, j) => line === b[j]);
}

// Whether two patches change the same lines: the same number of hunks, with
// identical changed lines hunk by hunk in the same order.
function sameChangedLines(a: string, b: string): boolean {
  const hunksA = changedLinesByHunk(a);
  const hunksB = changedLinesByHunk(b);
  return hunksA.length === hunksB.length &&
    hunksA.every((lines, i) => sameLines(lines, hunksB[i]!));
}

// Whether every hunk of the head patch changes the same lines as a hunk of the
// sent-back patch, in the same order (Issue #5307). A base merge can absorb a
// hunk the PR still changes elsewhere, so the head may hold fewer hunks. Equal
// hunk counts reduce to sameChangedLines. One advancing index keeps it linear.
function headHunksWithin(since: string, head: string): boolean {
  const hunksSince = changedLinesByHunk(since);
  let next = 0;
  return changedLinesByHunk(head).every((lines) => {
    while (next < hunksSince.length && !sameLines(hunksSince[next]!, lines)) {
      next++;
    }
    if (next === hunksSince.length) return false;
    next++;
    return true;
  });
}

// Splits a patch into its hunks, each keeping its own header line. A patch that
// does not open with a hunk header yields null, so it fails closed.
function splitHunks(patch: string): string[] | null {
  if (!patch.startsWith("@@")) return null;
  const hunks: string[][] = [];
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) hunks.push([line]);
    else hunks.at(-1)!.push(line);
  }
  return hunks.map((lines) => lines.join("\n"));
}

// Whether two patches have the same hunks in the same order, except for at most
// one hunk whose changed lines differ and which is a version increment on both
// sides. Each hunk is checked with its own header, so a version hunk is judged
// alone, and every other hunk must change the same lines (Issue #4516).
function onlyVersionHunkDiffers(a: string, b: string): boolean {
  const hunksA = splitHunks(a);
  const hunksB = splitHunks(b);
  if (!hunksA || !hunksB || hunksA.length !== hunksB.length) return false;
  let differing = 0;
  for (let i = 0; i < hunksA.length; i++) {
    if (sameChangedLines(hunksA[i]!, hunksB[i]!)) continue;
    if (!isVersionIncrement(hunksA[i]!) || !isVersionIncrement(hunksB[i]!)) {
      return false;
    }
    differing++;
  }
  return differing === 1;
}

// One complete hunk replacing only a bare version or a JSON/TOML version key.
// The version exception in ownDiffUnchanged applies to one such hunk of a patch
// while every other hunk matches (same changed lines), see
// onlyVersionHunkDiffers; a one-hunk patch is the case where that hunk is the
// whole patch. Context counts towards both ranges; truncated or additional
// edits fail closed.
// Compare two-to-four numeric components exactly, without Number rounding.
// Suffix-only changes stay reviewable: no prerelease/build ordering is guessed.
function isVersionIncrement(patch: string): boolean {
  const [header, ...lines] = patch.split("\n");
  const hunk =
    /^@@ -[1-9]\d*(?:,([1-9]\d*))? \+[1-9]\d*(?:,([1-9]\d*))? @@[^\n]*$/
      .exec(header!);
  if (!hunk) return false;
  const removed = lines.filter((line) => line.startsWith("-"));
  const added = lines.filter((line) => line.startsWith("+"));
  if (
    removed.length !== 1 || added.length !== 1 ||
    lines.indexOf(added[0]!) !== lines.indexOf(removed[0]!) + 1 ||
    lines.some((line) => !/^[ +\-]/.test(line)) ||
    BigInt(hunk[1] ?? "1") !== BigInt(lines.length - 1) ||
    BigInt(hunk[2] ?? "1") !== BigInt(lines.length - 1)
  ) return false;

  // The optional comma sits between two blank runs, so `(?:,[ \t]*)?` keeps
  // them disjoint: `,?[ \t]*` after `[ \t]*` backtracks quadratically.
  const version =
    "\\d+(?:\\.\\d+){1,3}(?:[-+][0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?";
  const shapes = [
    new RegExp(`^()(${version})()$`),
    new RegExp(
      `^([ \t]*"version"[ \t]*:[ \t]*")(${version})("[ \t]*(?:,[ \t]*)?)$`,
    ),
    new RegExp(`^([ \t]*version[ \t]*=[ \t]*")(${version})("[ \t]*)$`),
  ];
  const pair = shapes.map((shape) => [
    shape.exec(removed[0]!.slice(1)),
    shape.exec(added[0]!.slice(1)),
  ]).find(([from, to]) => from && to && from[1] === to[1] && from[3] === to[3]);
  if (!pair) return false;
  const from = pair[0]![2]!.split(/[-+]/)[0]!.split(".").map(BigInt);
  const to = pair[1]![2]!.split(/[-+]/)[0]!.split(".").map(BigInt);
  if (from.length !== to.length) return false;
  for (let i = 0; i < from.length; i++) {
    if (to[i] !== from[i]) return to[i]! > from[i]!;
  }
  return false;
}

// Whether an earlier finding names `filename`: its path is the file itself or
// ends with `/${filename}`, a qualified path, including in an earlier-finding
// gap. Unknown findings (undefined) name every file.
function findingNamesFile(
  findings: readonly Pick<Finding, "file" | "earlier">[] | undefined,
  filename: string,
): boolean {
  return findings === undefined ||
    findings.some((f) =>
      f.file === filename || f.file.endsWith(`/${filename}`) ||
      (f.earlier !== undefined && findingNamesFile([f.earlier], filename))
    );
}

// Whether every original finding, including those in structured gaps, names
// a file of the sent-back own diff (Issue #4723). Unknown or empty findings, and any
// finding on a non-file such as a commit message, are not content findings.
function findingsAreContent(
  findings: readonly Pick<Finding, "file" | "earlier">[] | undefined,
  filenames: readonly string[],
): boolean {
  return findings !== undefined && findings.length > 0 &&
    findings.every((f) =>
      (isEarlierGap(f) ||
        filenames.some((name) =>
          f.file === name || f.file.endsWith(`/${name}`)
        )) &&
      (f.earlier === undefined || findingsAreContent([f.earlier], filenames))
    );
}

// Whether commits since `since` leave this PR's own diff (its change against
// the base) unchanged, apart from a strict version increment in one hunk of a
// patch while every other hunk matches (Issue #4516), so the review it got at
// `since` still stands. In a file no earlier finding names, context
// lines that a base merge moved are ignored. When the earlier findings are
// known and there is at least one, hunks of the sent-back patch may be missing
// from the head (a base merge absorbed them, Issue #5307), but every head hunk
// must appear in the sent-back patch in the same order with identical changed
// lines. With empty findings, every added or removed line, the hunk count and
// the hunk order must still match (Issue #4476). In a file an earlier finding
// names, or any file when the findings are unknown,
// the fix may be a move of the PR's own line relative to its context, so the
// whole patch must match apart from hunk headers (PR #4525 review). Returns
// false (= give the PR a fresh review) as soon as any check fails to confirm
// that. A version exception requires known earlier findings, none of which
// names the changed file. A file the sent-back commit changed that the head no
// longer lists (a base merge absorbed it, Issue #4542) may drop out of the own
// diff, but only when the earlier findings are known, there is at least one,
// and none names that file. A file only the head lists is a new change, which
// also refuses a truncated head listing. The sent-back listing must be under
// GitHub's 300-file cap, since a truncated one could hide a drop. A repeated
// filename in either listing is not confirmed.
//
// GitHub sends no patch for a binary or for a text file whose diff is too
// large (Issue #5415). Such a file is confirmed by its blob: an added file by
// the same sha on both sides, a modified file by the same head sha and the same
// base-side sha at both merge bases. The base-side sha is read from the contents
// API only when the merge bases differ. A Dependabot re-cut gets no blob route
// for a modified file, and anything else gets a fresh review.
//
// A Dependabot re-cut (Issue #4723): Dependabot force-pushes a rebased or
// re-created PR, so `since` is no longer an ancestor of `head` and the compare
// is `diverged`. For a Dependabot PR, that diverged compare is accepted when
// every commit on base...head is by dependabot[bot] and the findings for the
// exact sent-back head are known and non-empty. Each original finding must
// name a file of the sent-back own diff, including those carried by structured
// earlier-review gaps. A text-only gap or a non-file finding gets a fresh review.
// Every file then takes the strict path: the whole patch must match, with no
// version exception and no file dropped from the head listing. The ancestry
// check stays for fleet PRs, since a force-push can itself be the fix, e.g. a
// squash with an identical tree that fixes a commit-message finding (VibeCoder
// #3772). This exception cannot approve anything: awaiting-fix applies only
// while the latest review requests changes.
//
// SIMPLE-ON-PURPOSE: three compare calls plus up to two contents reads per patch-less modified file each pass, fine for a handful of awaiting-fix or held PRs — upgrade when they exceed ~50 per pass
// Repeated each pass while the PR awaits its fix or the owner (a held PR too,
// Issue #4643). Contents reads happen only when the merge bases differ (Issue
// #5415). Cache the verdict per PR, since and head in the state dir.
export async function ownDiffUnchanged(
  gh: (args: string[]) => Promise<string>,
  repo: string,
  base: string,
  since: string,
  head: string,
  findings?: readonly Pick<Finding, "file" | "earlier">[],
  kind?: ReadyPr["kind"],
): Promise<boolean> {
  try {
    const sinceToHead: ComparePr = JSON.parse(
      await gh(["api", `repos/${repo}/compare/${since}...${head}`]),
    );
    // "ahead" means `since` is an ancestor of `head`, so no force-push moved
    // the history out from under it. A Dependabot re-cut is the one diverged
    // compare accepted (Issue #4723), see the doc comment above.
    const recut = kind === "dependabot" && sinceToHead.status === "diverged";
    if (sinceToHead.status !== "ahead" && !recut) return false;
    if (!recut) {
      if (sinceToHead.commits.length !== sinceToHead.total_commits) {
        return false;
      }
      if (sinceToHead.commits.length === 0) return false;
    }

    const [baseToSince, baseToHead]: [CompareFiles, CompareFiles] = [
      JSON.parse(await gh(["api", `repos/${repo}/compare/${base}...${since}`])),
      JSON.parse(await gh(["api", `repos/${repo}/compare/${base}...${head}`])),
    ];
    const a = baseToSince.files ?? [];
    const b = baseToHead.files ?? [];
    // GitHub lists at most 300 files, so a full sent-back listing may hide files
    // beyond it. A truncated head listing is refused as head-only files below.
    if (a.length >= 300) return false;
    const sinceByName = new Map(a.map((f) => [f.filename, f]));
    const headByName = new Map(b.map((f) => [f.filename, f]));
    // A repeated filename cannot be paired by name, so it is not confirmed.
    if (sinceByName.size !== a.length || headByName.size !== b.length) {
      return false;
    }
    // A file only the head lists is a new change.
    if (b.some((fb) => !sinceByName.has(fb.filename))) return false;
    if (recut) {
      // Every commit on base...head must be Dependabot's, and the list must be
      // complete: a missing or null author fails (Issue #4723).
      const commits = baseToHead.commits ?? [];
      if (
        commits.length === 0 || baseToHead.total_commits !== commits.length ||
        !commits.every((c) => c.author?.login === "dependabot[bot]")
      ) {
        return false;
      }
      if (!findingsAreContent(findings, a.map((f) => f.filename))) return false;
    }
    // Patch-less modified files whose head blobs matched; their base side is
    // checked after the loop (Issue #5415).
    const patchlessModified: string[] = [];
    for (const fa of a) {
      const fb = headByName.get(fa.filename);
      if (fb === undefined) {
        // Dropped from the own diff (Issue #4542): allowed only when the
        // earlier findings are known, there is at least one, and none names it.
        // A re-cut allows no drop (Issue #4723).
        if (
          recut || findings === undefined || findings.length === 0 ||
          findingNamesFile(findings, fa.filename)
        ) {
          return false;
        }
        continue;
      }
      if (fa.previous_filename !== fb.previous_filename) return false;
      const aPatch = typeof fa.patch === "string";
      const bPatch = typeof fb.patch === "string";
      if (!aPatch || !bPatch) {
        if (aPatch || bPatch) return false;
        if (sameAddedBlob(fa, fb)) continue;
        // A re-cut gets no blob route for a modified file (Issue #4723).
        if (!recut && sameModifiedBlob(fa, fb)) {
          patchlessModified.push(fa.filename);
          continue;
        }
        return false;
      }
      if (fa.status !== fb.status) return false;
      // A re-cut treats every file as named: the whole patch must match, with
      // no version exception (Issue #4723).
      const named = recut || findingNamesFile(findings, fa.filename);
      // Known, non-empty findings let a base merge absorb hunks of an unnamed
      // file, so its head hunks need only be an in-order subset (Issue #5307).
      if (
        named
          ? normalisePatch(fa.patch!) === normalisePatch(fb.patch!)
          : findings !== undefined && findings.length > 0
          ? headHunksWithin(fa.patch!, fb.patch!)
          : sameChangedLines(fa.patch!, fb.patch!)
      ) continue;
      if (
        fa.status !== "modified" ||
        named ||
        !onlyVersionHunkDiffers(fa.patch!, fb.patch!)
      ) {
        return false;
      }
    }
    if (patchlessModified.length > 0) {
      // A missing or malformed merge base gets a fresh review.
      const sinceBase = baseToSince.merge_base_commit?.sha;
      const headBase = baseToHead.merge_base_commit?.sha;
      if (
        typeof sinceBase !== "string" || !/^[0-9a-f]+$/i.test(sinceBase) ||
        typeof headBase !== "string" || !/^[0-9a-f]+$/i.test(headBase)
      ) {
        return false;
      }
      // Equal head blobs and equal base-side blobs mean a byte-identical own
      // diff, at least as strict as a matching patch, whatever the findings
      // (Issue #5415). The reads happen only once every other file matched.
      if (sinceBase !== headBase) {
        for (const path of patchlessModified) {
          const atSince = await baseBlobAt(gh, repo, path, sinceBase);
          const atHead = await baseBlobAt(gh, repo, path, headBase);
          if (atSince === null || atSince !== atHead) return false;
        }
      }
    }
    return true;
  } catch (e) {
    // A sent-back commit that is gone (force-push → 404) must not wedge
    // every later pass; falling back to a fresh review is the old behaviour.
    console.error(
      `${repo}: cannot compare ${since}..${head} (${
        firstLine((e as Error).message)
      }); reviewing afresh`,
    );
    return false;
  }
}

// Sorts one searched PR: null when it is ready for review, else why not.
// GitHub's rollup already treats skipped and neutral checks as passing. A
// failed zero-run Actions suite counts as red even when the rollup does not;
// unfinished Actions suites wait even beside a green rollup.
export async function skipReason(
  pr: SearchPr,
  reviewer: string,
  ownDiffUnchangedSince: (since: string) => Promise<boolean> = () =>
    Promise.resolve(false),
  wasChangeRequestSince: (oid: string) => boolean = () => false,
  heldPolicyAtOid: (oid: string) => number | null = () => null,
): Promise<Skip | null> {
  // Only a merge into the default branch needs an approval; PRs into
  // milestone branches are reviewed when the milestone merges.
  if (pr.baseRefName !== pr.repository.defaultBranchRef?.name) {
    return "not-default-branch";
  }
  if (pr.isDraft) return "draft";
  if (pr.mergeable === "CONFLICTING") return "conflicting";
  const commit = pr.commits.nodes[0]?.commit;
  // A response without the suite list fails loud: reading it as "no failed
  // suite" would pass a red PR (Issue #4347).
  if (commit && !Array.isArray(commit.checkSuites?.nodes)) {
    throw new Error(
      `${pr.repository.nameWithOwner}#${pr.number}: the GraphQL response has no checkSuites list`,
    );
  }
  const rollup = commit?.statusCheckRollup;
  const redSuites = failedActionsSuiteConclusions(
    commit?.checkSuites.nodes ?? [],
  );
  if (rollup?.state === "FAILURE" || rollup?.state === "ERROR") {
    // GitHub rolls a CANCELLED check up as FAILURE, so the contexts tell
    // the two apart (Issue #2916): when every red context is a cancelled
    // CheckRun, the PR is stuck on infrastructure the fleet's CI-fix scan
    // re-runs once per head — same treatment as ci-failed, but named so
    // the pass can say what it saw. A failed Actions suite counts the same
    // way (Issue #4347): it is cancelled only when every one was.
    const cancelled = everyRedCheckCancelled(rollup.contexts?.nodes ?? []) &&
      redSuites.every((conclusion) => conclusion === "CANCELLED");
    return cancelled ? "ci-cancelled" : "ci-failed";
  }
  // A failed Actions suite with no check run (e.g. STARTUP_FAILURE) is red
  // even though the rollup is not (Issue #4347). Checked before waiting-ci,
  // since such a commit may have no rollup at all.
  if (redSuites.length > 0) return "ci-failed";
  // A queued workflow can have no check run yet, so a green rollup alone
  // does not establish that Actions finished.
  if (
    rollup?.state !== "SUCCESS" ||
    commit?.checkSuites.nodes.some((suite) =>
      suite.app?.slug === "github-actions" &&
      suite.status?.toUpperCase() !== "COMPLETED"
    )
  ) return "waiting-ci";
  if (reviewedAtHead(pr.reviews.nodes, reviewer, pr.headRefOid)) {
    return "already-reviewed";
  }
  // The owner, or another reviewer, approved this head by hand: a second
  // approval adds nothing; the shared refresh policy decides whether a behind
  // PR can now be updated.
  if (approvedAtHead(pr.reviews.nodes, pr.headRefOid)) return "approved";
  const since = sentBackAt(
    pr.reviews.nodes,
    reviewer,
    pr.headRefOid,
    wasChangeRequestSince,
  );
  if (since !== null && await ownDiffUnchangedSince(since)) {
    return "awaiting-fix";
  }
  // Held for the owner at an earlier commit (Issue #4643). Only the base merged
  // in since and the own diff is unchanged, so the hold stands. A hold with no
  // log record, or one made under an older policy, is reviewed afresh.
  const heldOid = heldAt(pr.reviews.nodes, reviewer, pr.headRefOid);
  if (
    heldOid !== null && heldPolicyAtOid(heldOid) === HOLD_POLICY_VERSION &&
    await ownDiffUnchangedSince(heldOid)
  ) {
    return "awaiting-owner";
  }
  return null;
}

// A red context is one the rollup counts against the PR. CheckRun
// conclusions GitHub reports for a failed check run; StatusContext states
// are the older commit-status values (Issue #2916).
const RED_CHECKRUN_CONCLUSIONS = new Set([
  "FAILURE",
  "CANCELLED",
  "TIMED_OUT",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
]);
const RED_STATUS_STATES = new Set(["FAILURE", "ERROR"]);

function isRedContext(node: RollupContextNode): boolean {
  if (node.__typename === "CheckRun") {
    return node.conclusion !== undefined && node.conclusion !== null &&
      RED_CHECKRUN_CONCLUSIONS.has(node.conclusion);
  }
  if (node.__typename === "StatusContext") {
    return node.state !== undefined && node.state !== null &&
      RED_STATUS_STATES.has(node.state);
  }
  return false;
}

/** Names of the red contexts that are dependency audits (Issue #3142). */
export function redAuditChecks(nodes: RollupContextNode[]): string[] {
  return nodes.filter(isRedContext)
    .map((n) => n.name ?? n.context ?? "")
    .filter((name) => name !== "" && isDependencyAuditCheck(name, ""));
}

/**
 * The red audit check CI-fix has already replied to at `head`, if any: a
 * fleet-authored `vibe-ci-fix-attempt` marker for that check at that head.
 */
export function auditCheckCiFixReplied(
  checks: readonly string[],
  comments: readonly CiFixMarkerComment[],
  fleet: readonly string[],
  head: string,
): string | undefined {
  const attempts = [
    ...collectFleetCiFixMarkers(comments, fleet).attempts.values(),
  ].flat();
  return checks.find((check) =>
    attempts.some((a) => a.checkName === check && a.head === head)
  );
}

/** The ready-made send-back for a red audit (Issue #3142). */
export function auditSendBack(check: string): FableReview {
  return {
    summary: "Sent back without a model review: this dependency audit is " +
      "still red after CI-fix replied at this head commit.",
    findings: [{
      file: check.replaceAll("`", ""),
      line: 0,
      problem: "The dependency audit is red. It must be fixed in this PR, " +
        "by upgrading or replacing the vulnerable dependency.",
      fix: "Upgrade or replace the flagged dependency in this PR. An ignore " +
        "entry for the advisory, or a workflow edit that skips or weakens " +
        "the audit, does not count as a fix.",
    }],
    testChanges: "none",
    testChangeNotes: [],
    unrelatedIssues: [],
    checklist: [],
  };
}

/** True when at least one context is red and every red one is CANCELLED. */
function everyRedCheckCancelled(nodes: RollupContextNode[]): boolean {
  let sawRed = false;
  for (const node of nodes) {
    if (!isRedContext(node)) continue;
    sawRed = true;
    if (node.__typename !== "CheckRun" || node.conclusion !== "CANCELLED") {
      return false;
    }
  }
  return sawRed;
}

// Suite conclusions that do not fail the suite. Mirrors PASSING_CONCLUSIONS
// in worker/deno/lib/direct_merge.ts (lower-case there); this gate is a
// standalone script, so it keeps its own copy. actions_suite_predicate_4347_test
// fails when the two copies disagree.
const PASSING_SUITE_CONCLUSIONS = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);

/**
 * The conclusions of the failed GitHub Actions check suites that created no
 * check run (Issue #4347). A workflow that fails at startup records a
 * COMPLETED suite with no check run, so the rollup never shows it. A suite
 * that has runs is already judged through the rollup's latest run, including
 * a failed or cancelled run that a later run of the same workflow replaced.
 * Suites from other apps, and suites not yet COMPLETED, are ignored.
 */
export function failedActionsSuiteConclusions(
  nodes: CheckSuiteNode[],
): string[] {
  const failed: string[] = [];
  for (const node of nodes) {
    if (node.app?.slug !== "github-actions") continue;
    if (node.status?.toUpperCase() !== "COMPLETED") continue;
    if (node.conclusion === undefined || node.conclusion === null) continue;
    if (node.checkRuns?.totalCount !== 0) continue;
    const conclusion = node.conclusion.toUpperCase();
    if (!PASSING_SUITE_CONCLUSIONS.has(conclusion)) failed.push(conclusion);
  }
  return failed;
}

export function authorKind(
  login: string,
  fleet: ReadonlySet<string>,
  actorType: string | undefined,
): ReadyPr["kind"] | null {
  if (DEPENDABOT_LOGINS.has(login)) return "dependabot";
  return fleet.has(login) ||
      (actorType === "Bot" && fleet.has(`${login}[bot]`))
    ? "fleet"
    : null;
}

function arg(name: string): string | undefined {
  const hit = Deno.args.find((a) => a.startsWith(`--${name}=`));
  return hit?.slice(name.length + 3);
}

// A GitHub call that stalls mid-read can otherwise hang for many minutes (a
// 14-minute GraphQL read ended only in "connection reset by peer"), and the
// watch loop waits on it with no sign of trouble. Killed at the limit, it
// fails like any other gh error and the next pass tries again.
const GH_TIMEOUT_MS = 120_000;

/** A failed command, with what it printed: gh prints a GraphQL body with errors on stdout. */
export class GhError extends Error {
  constructor(message: string, readonly stdout: string) {
    super(message);
  }
}

export async function runWithTimeout(
  cmd: string,
  args: string[],
  timeoutMs: number,
): Promise<string> {
  const out = await new Deno.Command(cmd, {
    args,
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(timeoutMs),
  }).output();
  if (out.signal !== null) {
    throw new Error(
      `${cmd} ${args[0] ?? ""} ${
        args[1] ?? ""
      }: timed out after ${timeoutMs} ms`,
    );
  }
  if (!out.success) {
    const err = new TextDecoder().decode(out.stderr).trim();
    throw new GhError(
      `${cmd} ${args[0] ?? ""} ${args[1] ?? ""}: ${err}`,
      new TextDecoder().decode(out.stdout),
    );
  }
  return new TextDecoder().decode(out.stdout);
}

// A FORBIDDEN error on a check suite's `app` (its data comes back null). The
// Cursor app's owner has an IP allow list, so the reviewer App may not read
// that app, and every search that met a Cursor suite failed: no fleet PR was
// reviewed. A suite from an app the gate cannot name is a non-Actions suite,
// which failedActionsSuiteConclusions already ignores.
const unreadableSuiteApp = (e: { type?: string; path?: unknown[] }) =>
  e.type === "FORBIDDEN" && Array.isArray(e.path) &&
  e.path.at(-1) === "app" && e.path.at(-4) === "checkSuites";

/**
 * One GraphQL page's data. gh exits non-zero on any GraphQL error; a response
 * whose only errors are unreadable suite apps is used as it came back, any
 * other failure is thrown.
 */
async function graphqlData(
  args: string[],
  gh: (args: string[]) => Promise<string>,
) {
  try {
    return JSON.parse(await gh(args)).data;
  } catch (e) {
    if (!(e instanceof GhError)) throw e;
    let body;
    try {
      body = JSON.parse(e.stdout);
    } catch {
      throw e;
    }
    const errors = body?.errors;
    if (
      !body?.data || !Array.isArray(errors) || errors.length === 0 ||
      !errors.every(unreadableSuiteApp)
    ) throw e;
    return body.data;
  }
}

const gh = (args: string[]) => runWithTimeout("gh", args, GH_TIMEOUT_MS);

// 10 PRs a page: each PR carries its last 20 review bodies, and the reviews
// this skill posts are long. 100 a page grew past what GitHub will serve
// (HTTP 502s, then "Resource limits for this query exceeded"). 30 a page took
// 9 s as a user and hit GitHub's ~10 s limit (HTTP 504) as the reviewer App,
// whose token costs more per PR; 10 takes about 9 s at worst. Paging keeps
// the total the same.
const SEARCH_QUERY = `
query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 10, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest {
      number title body url isDraft mergeable mergeStateStatus headRefOid baseRefName
      autoMergeRequest { enabledAt }
      repository {
        nameWithOwner defaultBranchRef { name }
        autoMergeAllowed squashMergeAllowed mergeCommitAllowed
      }
      author { login __typename }
      commits(last: 1) { nodes { commit {
        statusCheckRollup { state
          contexts(first: 100) { nodes { __typename ... on CheckRun { name conclusion } ... on StatusContext { context state } } }
        }
        checkSuites(first: 100) { nodes { app { slug } status conclusion checkRuns(first: 1) { totalCount } } }
      } } }
      reviews(last: 20) { nodes { author { login } state body commit { oid } } }
    } }
  }
}`;

const ACTIVE_REPOS_QUERY = `
query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 100, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { repository { nameWithOwner } } }
  }
}`;

// Repos where a fleet account has had a PR in the last `days` days. Each
// fleet host monitors its own repos and this host cannot read the others'
// configs, but every monitored repo carries fleet PRs, so this recovers the
// fleet-wide set without leaving out a repo another host looks after.
async function fleetActiveRepos(
  owners: string[],
  fleet: readonly string[],
  gh: (args: string[]) => Promise<string>,
  days = 30,
): Promise<Set<string>> {
  const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(
    0,
    10,
  );
  const q = [
    `is:pr updated:>=${since}`,
    ...owners.map((o) => `user:${o}`),
    ...fleet.map((l) => `author:${l}`),
  ].join(" ");
  const repos = new Set<string>();
  let after: string | null = null;
  do {
    const args = [
      "api",
      "graphql",
      "-f",
      `query=${ACTIVE_REPOS_QUERY}`,
      "-F",
      `q=${q}`,
    ];
    if (after) args.push("-F", `after=${after}`);
    const page = (await graphqlData(args, gh)).search;
    for (const n of page.nodes) {
      if (n.repository) repos.add(n.repository.nameWithOwner);
    }
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return repos;
}

async function searchOpenPrs(
  owners: string[],
  logins: string[],
  gh: (args: string[]) => Promise<string>,
): Promise<SearchPr[]> {
  // Oldest-updated first: with a per-pass limit, a PR whose head keeps
  // moving (so its review never posts) must not starve the quiet ones.
  const q = [
    "is:pr is:open archived:false sort:updated-asc",
    ...owners.map((o) => `user:${o}`),
    ...logins.map((l) => `author:${l}`),
  ].join(" ");
  const prs: SearchPr[] = [];
  let after: string | null = null;
  do {
    const args = [
      "api",
      "graphql",
      "-f",
      `query=${SEARCH_QUERY}`,
      "-F",
      `q=${q}`,
    ];
    if (after) args.push("-F", `after=${after}`);
    const page = (await graphqlData(args, gh)).search;
    prs.push(...page.nodes.filter((n: SearchPr) => n.number !== undefined));
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return prs;
}

// --dry-run reports the Dependabot upkeep it would do without doing it.
const DRY_RUN = Deno.args.includes("--dry-run");

export async function pass(
  repos: ReadonlySet<string>,
  fleet: ReadonlySet<string>,
  reviewer: string,
  deps: {
    gh?: (args: string[]) => Promise<string>;
    dir?: string;
    limit?: number;
    /** PRs (owner/name#n) already in a review round on this host. */
    inFlight?: ReadonlySet<string>;
    /** This host's name (--host). Its own live claims do not count as elsewhere (Issue #4398). "" counts every live claim as elsewhere. */
    host?: string;
    /** Clock for claim expiry (Issue #4398). Defaults to Date.now. */
    now?: () => number;
    /**
     * Trusted capability bundle. Defaults to the copy in this checkout's
     * prompts directory, whatever the host's environment says.
     */
    loadCapabilityBundle?: () => Promise<CapabilityLoad>;
    /**
     * The test-change policy (Issue #4655), loaded once per run by main. Absent
     * means the defaults, which is what an absent .config.json gives too.
     */
    testPolicy?: EffectiveTestPolicy;
  } = {},
) {
  const callGh = deps.gh ?? gh;
  const testPolicy = deps.testPolicy ?? effectiveTestPolicy({});
  const loadCapabilityBundle = deps.loadCapabilityBundle ??
    (() => loadTrustedCapabilityBundle(undefined, CHECKOUT_PROMPTS_DIR));
  const dir = deps.dir ?? stateDir();
  const limit = deps.limit ?? DEFAULT_LIMIT;
  const host = deps.host ?? "";
  const now = deps.now ?? Date.now;
  const owners = [...new Set([...repos].map((r) => r.split("/")[0]!))];
  const logins = ["app/dependabot", ...fleet];
  const ready: ReadyPr[] = [];
  const auditBlocked: AuditBlockedPr[] = [];
  const skipped: Record<string, number> = {};
  const open = new Set<string>();
  const upkeep: string[] = [];
  const log = await readLog(dir);
  const updateAsked = await readMemory(dir, BRANCH_UPDATE_FILE);
  const failed = await readMemory(dir, FAILED_FILE);
  const single = repos.size === 1;
  const active = single
    ? new Set<string>()
    : await fleetActiveRepos(owners, [...fleet], callGh);
  for (const pr of await searchOpenPrs(owners, logins, callGh)) {
    const repo = pr.repository.nameWithOwner;
    const kind = authorKind(
      pr.author?.login ?? "",
      fleet,
      pr.author?.__typename,
    );
    // Fleet PRs only exist in repos some host monitors; Dependabot PRs are
    // taken from this host's repos plus any repo the fleet is active in.
    if (!kind) continue;
    if (kind === "dependabot" && !repos.has(repo) && !active.has(repo)) {
      continue;
    }
    if (single && !repos.has(repo)) continue;
    open.add(prKey(repo, pr.number));
    // Set when the merge routing found the head behind: GitHub reports
    // mergeStateStatus BEHIND only on strict bases.
    let foundBehind = false;
    if (
      kind === "dependabot" &&
      pr.baseRefName === pr.repository.defaultBranchRef?.name
    ) {
      const key = prKey(repo, pr.number);
      // Issue #5693: the reviewer's own arming on a base that needs the gated
      // merge is taken off, so the PR takes the normal route.
      if (
        pr.autoMergeRequest && !DRY_RUN &&
        await disarmStaleArming({
          repo,
          prNumber: pr.number,
          baseRefName: pr.baseRefName,
          fleetAuthors: [reviewer],
          ghCommandFn: callGh,
          log: (message) => console.warn(message),
        })
      ) pr.autoMergeRequest = null;
      const action = dependabotAction(pr, reviewer);
      const alreadyFailed = action.kind === "auto-merge" &&
        failed[`${key} auto-merge`] === pr.headRefOid;
      if (
        action.kind === "none" &&
        action.reason === "conflicting, waiting on Dependabot"
      ) {
        upkeep.push(`${key} ${action.reason}`);
      } else if (action.kind === "auto-merge" && !alreadyFailed) {
        try {
          const outcome = DRY_RUN ? undefined : await landDependabotPr(
            pr,
            reviewer,
            fleet,
            action.method,
            callGh,
          );
          if (!outcome) {
            upkeep.push(
              `${key} would arm or merge (${action.method}) (dry run)`,
            );
          } else if (outcome.result === AutoMergeResult.Enabled) {
            upkeep.push(`${key} auto-merge armed (${action.method})`);
          } else if (outcome.result === AutoMergeResult.MergedDirectly) {
            upkeep.push(`${key} merged directly (${action.method})`);
            // Merged: nothing left to review or update.
            open.delete(key);
            continue;
          } else if (
            // A hold or an unreadable answer, whatever the result: only a
            // real refusal enters failure memory (Issue #5693).
            outcome.blocked || outcome.result === AutoMergeResult.Deferred ||
            UNREADABLE_MERGE_MARKERS.some((m) => outcome.message.includes(m))
          ) {
            foundBehind = outcome.blocked === "behind_target";
            console.warn(`${key} auto-merge deferred: ${outcome.message}`);
          } else {
            throw new Error(outcome.message);
          }
        } catch (e) {
          failed[`${key} auto-merge`] = pr.headRefOid;
          await writeMemory(dir, FAILED_FILE, {
            [`${key} auto-merge`]: pr.headRefOid,
          });
          const line = `${key} auto-merge failed: ${
            firstLine((e as Error).message)
          }`;
          upkeep.push(line);
          console.error(line);
          // Falls through to the normal skipReason check below.
        }
      }
    }
    // A held PR has no changes_requested record at its held commit, so its
    // findings are undefined here: ownDiffUnchanged then takes the strict path
    // (context must match, and a dropped file means a fresh review), Issue #4643.
    const skip = await skipReason(
      pr,
      reviewer,
      (since) =>
        ownDiffUnchanged(
          callGh,
          repo,
          pr.baseRefName,
          since,
          pr.headRefOid,
          log.findLast((record) =>
            record.repo === repo && record.number === pr.number &&
            record.headSha === since && record.outcome === "changes_requested"
          )?.findings,
          kind,
        ),
      (oid) => wasChangeRequestAt(log, repo, pr.number, oid),
      (oid) => heldPolicyAt(log, repo, pr.number, oid),
    );
    // Review first, then ask the shared policy (Issues #3225, #3663, #4613).
    // On strict, non-queue bases only an armed, approved PR with passing
    // current-head required checks is refreshed; post.ts uses the same path.
    const key = prKey(repo, pr.number);
    if (
      (needsBranchUpdate(pr, kind, updateAsked[key], reviewer) ||
        (foundBehind && updateAsked[key] !== pr.headRefOid)) &&
      failed[`${key} branch-update`] !== pr.headRefOid
    ) {
      const result = DRY_RUN
        ? { updated: true as const }
        : await updateBranchOnce(
          {
            repo,
            number: pr.number,
            headSha: pr.headRefOid,
            baseRefName: pr.baseRefName,
          },
          dir,
          callGh,
          { fleetAuthors: [...fleet] },
          reviewer,
          {
            auditDir: `${dir}/audit`,
            counterDir: `${dir}/audit`,
            runId: `reviewer:gate:${new Date(now()).toISOString()}`,
          },
        );
      if (result?.updated) {
        if (!DRY_RUN) updateAsked[key] = pr.headRefOid;
        upkeep.push(
          `${key} branch update requested${DRY_RUN ? " (dry run)" : ""}`,
        );
      } else if (result) {
        failed[`${key} branch-update`] = pr.headRefOid;
        const line = `${key} branch update ${
          result.held ? "held for the delivered-fix check" : "failed"
        }: ${result.error}`;
        upkeep.push(line);
        if (result.held) console.warn(line);
        else console.error(line);
      }
    }
    // Rule 2's one exception (Issue #3142): a red dependency audit CI-fix
    // has already replied to at this head is sent back once, never approved.
    const auditCheck = skip === "ci-failed"
      ? await auditBlockedCheck(pr, reviewer, fleet, callGh)
      : undefined;
    if (auditCheck !== undefined) {
      auditBlocked.push({
        repo,
        number: pr.number,
        title: pr.title,
        url: pr.url,
        author: pr.author!.login,
        kind,
        headSha: pr.headRefOid,
        baseRef: pr.baseRefName,
        // No file list is read: the send-back is about the audit alone.
        testChanges: { removed: [], edited: [] },
        noTestAdded: false,
        previousFindings: previousFindings(log, repo, pr.number),
        approvedAt: earlierApprovedHead(log, repo, pr.number, pr.headRefOid),
        // No model review runs for an audit send-back, so no checklist.
        reviewChecklists: "",
        closureEntries: "",
        checklistState: { problem: null, expected: [] },
        check: auditCheck,
        review: auditSendBack(auditCheck),
      });
      continue;
    }
    if (skip) {
      skipped[skip] = (skipped[skip] ?? 0) + 1;
      continue;
    }
    // Being reviewed right now in another of this host's rounds: not yet
    // `already-reviewed`, and never worth a second round (Issue #4395).
    if (deps.inFlight?.has(prKey(repo, pr.number))) {
      skipped["in-flight"] = (skipped["in-flight"] ?? 0) + 1;
      continue;
    }
    // Another host's live review claim at this head (Issue #4398). Read only
    // for a PR otherwise ready, and a failed read propagates like any other
    // gh failure in this pass. It sits before the cap, so a claimed PR never
    // takes a slot.
    const comments = await fetchClaimComments(callGh, repo, pr.number);
    if (claimedElsewhere(comments, pr.headRefOid, host, now())) {
      skipped["claimed-elsewhere"] = (skipped["claimed-elsewhere"] ?? 0) + 1;
      continue;
    }
    // The cap is applied here, after every other skip, so a red, approved,
    // already-reviewed or claimed PR never counts against it, and no file list
    // is read for a PR that will not be reviewed this pass.
    if (ready.length >= limit) {
      skipped["over-limit"] = (skipped["over-limit"] ?? 0) + 1;
      continue;
    }
    const files: PrFile[] = JSON.parse(
      await callGh([
        "api",
        `repos/${repo}/pulls/${pr.number}/files`,
        "--paginate",
      ]),
    );
    const changed = changedPaths(files);
    const baseChecklists = await loadChecklistsAtRef(
      callGh,
      repo,
      pr.baseRefName,
    );
    // A change that edits the file is also judged on its own copy (see
    // effectiveChecklistLoad), so a broken file cannot merge and a repair of
    // a broken one is not blocked by the problem it fixes.
    const headChecklists = mustReadHeadChecklists(changed)
      ? await loadChecklistsAtRef(callGh, repo, pr.headRefOid)
      : null;
    const checklists = effectiveChecklistLoad(baseChecklists, headChecklists);
    if (checklists.kind === "fetch_failed") {
      // A failed fetch says nothing about the file and may be transient:
      // leave the PR unreviewed so the next pass retries it, never a
      // send-back about a file that may not exist.
      skipped["checklist-unreadable"] = (skipped["checklist-unreadable"] ?? 0) +
        1;
      const line =
        `${key} checklist fetch failed, retried next pass: ${checklists.reason}`;
      upkeep.push(line);
      console.error(line);
      continue;
    }
    const bundleTouched = changed === null ||
      changed.includes(CAPABILITY_BUNDLE_PATH);
    let capabilityBase: CapabilityLoad = { kind: "absent" };
    let capabilityHead: CapabilityLoad | null = null;
    if (bundleTouched && changed !== null) {
      capabilityBase = await loadCapabilityBundleAtRef(
        callGh,
        repo,
        pr.baseRefName,
      );
      capabilityHead = await loadCapabilityBundleAtRef(
        callGh,
        repo,
        pr.headRefOid,
      );
    }
    if (
      capabilityBase.kind === "fetch_failed" ||
      capabilityHead?.kind === "fetch_failed"
    ) {
      skipped["capability-unreadable"] =
        (skipped["capability-unreadable"] ?? 0) + 1;
      const reason = capabilityBase.kind === "fetch_failed"
        ? capabilityBase.reason
        : capabilityHead?.kind === "fetch_failed"
        ? capabilityHead.reason
        : "fetch failed";
      const line =
        `${key} capability guidance fetch failed, retried next pass: ${reason}`;
      upkeep.push(line);
      console.error(line);
      continue;
    }
    const trustedBundle = await loadCapabilityBundle();
    const capabilityLoad = effectiveCapabilityLoad(
      capabilityBase,
      capabilityHead,
      trustedBundle,
    );
    const diffLoad = await loadPullRequestDiff(callGh, repo, pr.number);
    if (!diffLoad.ok) {
      skipped["capability-unreadable"] =
        (skipped["capability-unreadable"] ?? 0) + 1;
      const line =
        `${key} capability diff not read, retried next pass: ${diffLoad.reason}`;
      upkeep.push(line);
      console.error(line);
      continue;
    }
    const capabilityReview = renderCapabilityReview(
      capabilityLoad,
      capabilityContextFromChange({
        title: pr.title,
        body: pr.body ?? "",
        paths: changed ?? [],
        diff: diffLoad.diff,
      }),
    );
    const capabilityJudgement = judgeCapabilityFixtures(diffLoad.diff);
    const dummyTestScan = scanDummyTests(diffLoad.diff);
    const secretExposureScan = scanSecretExposure(
      diffLoad.diff,
      pr.repository.defaultBranchRef?.name ?? null,
    );
    if (capabilityReview.retry) {
      skipped["capability-unreadable"] =
        (skipped["capability-unreadable"] ?? 0) + 1;
      const line =
        `${key} capability guidance not checked, retried next pass: ${
          capabilityReview.retryReason ?? "unavailable"
        }`;
      upkeep.push(line);
      console.error(line);
      continue;
    }
    // The owner's intent, from the base ref only: a PR that edits INTENT.md
    // is still judged against the copy it cannot change (Issue #5675).
    const intentResult = intentReview(
      await loadIntentAtRef(callGh, repo, pr.baseRefName),
    );
    if (intentResult.retry) {
      skipped["intent-unreadable"] = (skipped["intent-unreadable"] ?? 0) + 1;
      const line = `${key} intent not read, retried next pass: ${
        intentResult.retryReason ?? "unavailable"
      }`;
      upkeep.push(line);
      console.error(line);
      continue;
    }
    const repoChecklistMarkdown = renderChecklistSection(checklists, changed);
    const repoChecklistState = checklistState(checklists, changed);
    const capabilityChecks = mergeCapabilityReview(
      repoChecklistMarkdown,
      repoChecklistState,
      capabilityReview,
    );
    const dummyChecks = mergeCapabilityReview(
      capabilityChecks.markdown,
      capabilityChecks.state,
      dummyTestNotesReview(dummyTestScan),
    );
    const mergedChecks = mergeCapabilityReview(
      dummyChecks.markdown,
      dummyChecks.state,
      intentResult,
    );
    ready.push({
      repo,
      number: pr.number,
      title: pr.title,
      url: pr.url,
      author: pr.author!.login,
      kind,
      headSha: pr.headRefOid,
      baseRef: pr.baseRefName,
      testChanges: existingTestChanges(files),
      noTestAdded: noTestAdded(files, kind),
      previousFindings: previousFindings(log, repo, pr.number),
      approvedAt: earlierApprovedHead(log, repo, pr.number, pr.headRefOid),
      reviewChecklists: mergedChecks.markdown,
      closureEntries: renderClosureEntriesSection(
        metClosureItems(pr.body ?? ""),
      ),
      checklistState: mergedChecks.state,
      capabilityJudgement,
      dummyTestScan,
      secretExposureScan,
    });
  }
  // A single --repo run sees only part of the fleet, so it leaves the
  // summary's open set alone.
  if (repos.size > 1) {
    await writeSummary(dir, open, undefined, describeTestPolicy(testPolicy));
  }
  return { ready, auditBlocked, skipped, upkeep };
}

/**
 * The policy as the gate's output reports it: the effective policy without the
 * trusted logins, plus its one-line description (Issue #4655).
 */
export function policyReport(policy: EffectiveTestPolicy) {
  return {
    version: policy.version,
    mode: policy.mode,
    holdAllRepos: policy.holdAllRepos,
    legacyAutoRelease: policy.legacyAutoRelease,
    description: describeTestPolicy(policy),
  };
}

/** The pull request diff, for import and sink selection (Issue #4366). */
export async function loadPullRequestDiff(
  gh: (args: string[]) => Promise<string>,
  repo: string,
  number: number,
): Promise<{ ok: true; diff: string } | { ok: false; reason: string }> {
  try {
    const args = [
      "api",
      "--header",
      "Accept: application/vnd.github.diff",
      `repos/${repo}/pulls/${number}`,
    ];
    // Preserve control bytes in source data for the checks; do not print it.
    let diff: string;
    try {
      diff = await gh(["api", "--allow-escape-sequences", ...args.slice(1)]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/unknown flag.*allow-escape-sequences/i.test(message)) throw error;
      diff = await gh(args);
    }
    return { ok: true, diff };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const cause = message.split("\n").map((line) =>
      line.trim()
    ).find((line) => line) ?? "gh failed";
    return { ok: false, reason: cause };
  }
}

export type RepoTextAtRef =
  | { kind: "absent" }
  | { kind: "text"; text: string }
  | { kind: "fetch_failed"; reason: string }
  | { kind: "undecodable"; reason: string };

/**
 * Reads one repo file at a ref through the contents API. Not found is absent;
 * any other gh failure is `fetch_failed`; an undecodable response is
 * `undecodable`. Each caller decides what those mean for its file.
 */
export async function fetchRepoTextAtRef(
  gh: (args: string[]) => Promise<string>,
  repo: string,
  path: string,
  gitRef: string,
): Promise<RepoTextAtRef> {
  // Refs may contain `/`, which stays valid in a query string.
  const ref = encodeURIComponent(gitRef).replaceAll("%2F", "/");
  let raw: string;
  try {
    raw = await gh(["api", `repos/${repo}/contents/${path}?ref=${ref}`]);
  } catch (e) {
    const message = (e as Error).message ?? String(e);
    if (/HTTP 404|Not Found/i.test(message)) return { kind: "absent" };
    const cause = message.split("\n").map((l) => l.trim()).find((l) => l) ??
      "gh failed";
    return { kind: "fetch_failed", reason: `gh api failed: ${cause}` };
  }
  try {
    const body = JSON.parse(raw);
    const emptyFile = body?.type === "file" && body.size === 0 &&
      body.encoding === "base64";
    if (
      typeof body?.content !== "string" ||
      (body.content === "" && !emptyFile) ||
      (body.encoding !== undefined && body.encoding !== "base64")
    ) {
      throw new Error("no base64 content in the response");
    }
    const bin = atob(body.content.replace(/\s/g, ""));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { kind: "text", text };
  } catch (e) {
    return {
      kind: "undecodable",
      reason: `could not decode the gh api response: ${
        firstLine((e as Error).message ?? String(e))
      }`,
    };
  }
}

// Reads the repo's `review-checklists.json` at a ref: the PR's base ref (so a
// PR cannot weaken its own checklist) or, for a change that edits the file,
// its head SHA. Not found is absent; any other gh failure is `fetch_failed`
// (the caller retries it next pass); an undecodable response is unreadable,
// which the review reports rather than skips (Issue #3594).
export async function loadChecklistsAtRef(
  gh: (args: string[]) => Promise<string>,
  repo: string,
  gitRef: string,
): Promise<ChecklistLoad> {
  const got = await fetchRepoTextAtRef(
    gh,
    repo,
    REVIEW_CHECKLISTS_FILE,
    gitRef,
  );
  if (got.kind === "absent") return loadChecklistsFromText(null);
  if (got.kind === "fetch_failed") return got;
  if (got.kind === "undecodable") {
    return loadChecklistsFromText(null, got.reason);
  }
  return loadChecklistsFromText(got.text);
}

/** Read the capability bundle at a ref. Not found is absent; other gh failures retry. */
export async function loadCapabilityBundleAtRef(
  gh: (args: string[]) => Promise<string>,
  repo: string,
  gitRef: string,
): Promise<CapabilityLoad> {
  const got = await fetchRepoTextAtRef(
    gh,
    repo,
    CAPABILITY_BUNDLE_PATH,
    gitRef,
  );
  if (got.kind === "absent") return loadCapabilityBundleFromText(null);
  if (got.kind === "fetch_failed") return got;
  if (got.kind === "undecodable") {
    return loadCapabilityBundleFromText(null, got.reason);
  }
  return loadCapabilityBundleFromText(got.text);
}

/**
 * Read the owner's INTENT.md at a ref (the caller passes the base ref, never
 * the head). Not found is absent; a failed or undecodable read is unreadable,
 * so the PR is retried rather than approved unchecked (Issue #5675).
 */
export async function loadIntentAtRef(
  gh: (args: string[]) => Promise<string>,
  repo: string,
  gitRef: string,
): Promise<IntentLoad> {
  const got = await fetchRepoTextAtRef(gh, repo, INTENT_FILE, gitRef);
  if (got.kind === "absent") return { kind: "absent" };
  if (got.kind === "text") return intentLoadFromText(got.text);
  return { kind: "unreadable", reason: got.reason };
}

// The changed paths (a rename counts at both names) for checklist matching;
// null when the list is long enough to be truncated by GitHub.
function changedPaths(files: PrFile[]): string[] | null {
  if (files.length >= CHECKLIST_FILE_LIST_LIMIT) return null;
  return files.flatMap((f) =>
    f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]
  );
}

// The red audit check to send this PR back over, or undefined to leave it
// `ci-failed`. Comments are read only for a red audit not yet reviewed at
// this head.
async function auditBlockedCheck(
  pr: SearchPr,
  reviewer: string,
  fleet: ReadonlySet<string>,
  gh: (args: string[]) => Promise<string>,
): Promise<string | undefined> {
  const checks = redAuditChecks(
    pr.commits.nodes[0]?.commit.statusCheckRollup?.contexts?.nodes ?? [],
  );
  if (checks.length === 0) return undefined;
  if (reviewedAtHead(pr.reviews.nodes, reviewer, pr.headRefOid)) {
    return undefined;
  }
  const raw: {
    id: number;
    user: { login: string } | null;
    body: string | null;
    created_at: string;
  }[] = JSON.parse(
    await gh([
      "api",
      `repos/${pr.repository.nameWithOwner}/issues/${pr.number}/comments`,
      "--paginate",
    ]),
  );
  const comments: CiFixMarkerComment[] = raw.map((c) => ({
    id: c.id,
    author: c.user?.login ?? null,
    body: c.body,
    createdAt: c.created_at,
  }));
  return auditCheckCiFixReplied(checks, comments, [...fleet], pr.headRefOid);
}

// Exported, not just `import.meta.main`-gated, so the root-level forwarding
// shim (Issue #3299 continuity gap — PR #3417 review) can call this same
// body for a runner still started from the pre-move layout.
export async function main() {
  await migrateLegacyStateDir(stateDir());
  const config = JSON.parse(
    await Deno.readTextFile(arg("config") ?? DEFAULT_CONFIG),
  );
  // Loaded once per run. A malformed hold list fails loud, as a malformed
  // pr_reviewer_app does (app_token.ts); an absent config means the defaults.
  let testPolicy: EffectiveTestPolicy;
  try {
    testPolicy = await loadTestPolicy(arg("config") ?? DEFAULT_CONFIG);
  } catch (e) {
    console.error(`test-change policy: ${(e as Error).message}`);
    Deno.exit(1);
  }
  const fleet = new Set<string>([
    ...(config.fleet_pr_authors ?? []),
    ...(config.service_accounts ?? []),
  ]);
  const repos = new Set<string>(arg("repo") ? [arg("repo")!] : config.repos);
  // A reviewer App passes its bot login: an App token cannot read /user.
  const reviewer = arg("reviewer") ??
    (await gh(["api", "user", "--jq", ".login"])).trim();
  const watchSeconds = Number(arg("watch") ?? 0);
  const limit = Number(arg("limit") ?? DEFAULT_LIMIT);
  const inFlight = new Set(
    (arg("in-flight") ?? "").split(",").filter((k) => k !== ""),
  );

  const sleep = () => new Promise((r) => setTimeout(r, watchSeconds * 1000));
  if (watchSeconds > 0 && Deno.args.includes("--sleep-first")) await sleep();

  let failures = 0;
  while (true) {
    try {
      const result = await pass(repos, fleet, reviewer, {
        limit,
        inFlight,
        host: arg("host"),
        testPolicy,
      });
      failures = 0;
      if (
        result.ready.length > 0 || result.auditBlocked.length > 0 ||
        watchSeconds <= 0
      ) {
        console.log(
          JSON.stringify({ ...result, testPolicy: policyReport(testPolicy) }),
        );
        return;
      }
    } catch (e) {
      failures++;
      console.error((e as Error).message);
      if (watchSeconds <= 0 || failures >= MAX_CONSECUTIVE_FAILURES) {
        Deno.exit(1);
      }
    }
    await sleep();
  }
}

if (import.meta.main) await main();
