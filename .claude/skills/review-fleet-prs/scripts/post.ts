import {
  type EarlierFinding,
  earlierFindingGaps,
  verifiedEarlierDisproofs,
  withCodeOwedFindings,
} from "../../../../worker/deno/lib/earlier_findings.ts";
import {
  applyCapabilityJudgement,
  type CapabilityFixtureJudgement,
} from "../../../../worker/deno/lib/capability_security_guidance.ts";
import {
  applyDummyTestScan,
  type DummyTestScan,
} from "../../../../worker/deno/lib/dummy_test_scan.ts";
import type { SecretExposureScan } from "../../../../worker/deno/lib/fleet_review_secret_scan.ts";
// Posts one /review-fleet-prs review (Issue #2678).
//
// Input: a JSON file { pr: <one "ready" entry from gate.ts>, review: <the
// Fable reply, as text or an object> }. The script decides the outcome,
// re-checks the head commit, posts the review, appends it to the review log,
// refreshes the summary, files an issue for each problem Fable noticed outside
// the PR's scope (skipping one an open issue already covers), labels a held
// PR `needs-human` and removes that label on a later approve/send-back only
// when its log shows it added it, routes approved behind PRs through the shared
// strict-base refresh policy after review (Issue #4613), and raises a
// desktop notification when a PR is sent back or held for the owner.
//
// Usage: deno run --allow-run=gh,git,osascript --allow-read --allow-write
//          --allow-env=HOME,XDG_STATE_HOME,GIT_COMMAND_TIMEOUT,GIT_MERGE_TIMEOUT,VIBE_AUDIT_DISABLED,GH_TOKEN,GIT_CONFIG_COUNT
//          post.ts --input=<file>
//          [--state-dir=<dir>] [--config=<path>]
// Every review ends with a run footer naming the model run that wrote it
// (review_cost.ts): a round's input file sits in the round's directory beside
// its attempt log, and an input elsewhere is an interactive session's.
// --state-dir names the review state directory outright. A round inside the
// worker container passes it (Issue #3293): there the host's log directory is
// mounted at another path, so the resolution stateDir() makes on the host
// would point somewhere else.
// --config names the config the test-change policy is read from, as for gate.ts.
// A round in the worker container passes its round directory's read-only
// `test-policy.json` snapshot, because the container has no `.config.json`
// (Issue #5174). A missing file exits 1: the policy is never its defaults.
// Every repo gets the test-change evidence review (Issue #4655, replacing the
// opt-in auto-release of Issue #3397): each removed or meaningfully changed
// test must be explained and verified at the head (test_change_policy.ts). A
// repo listed in `pr_reviewer_test_hold_repos` holds every meaningful test
// change for the owner instead. The head is re-checked just before posting, so
// an approval never lands on a head that moved during the review. After the
// review posts, the claim comments at the reviewed head are deleted, whichever
// host made them (Issue #4398).
// Output: one line of JSON, { posted, outcome?, testPolicy?, testChangesReviewed?,
// ownerHold?, filedIssues?, labelError?, branchUpdated?, branchUpdateError?,
// reason?, retry? }. `retry` is set (exit 3) when a check could not run: nothing
// is posted and the PR comes back on the next pass.
// A failed label call leaves the review posted, is not retried, and is
// reported in `labelError`; a refused branch update likewise in
// `branchUpdateError`; both paths remember successful requests and GitHub
// refusals until the PR head changes. An unsent PR-lock timeout stays retryable.
// An entry with `ciPending: true` was reviewed before its CI finished (Issue
// #6280). Before anything else, post.ts waits up to --ci-wait=<seconds>
// (default 540, under the Bash tool's 10-minute cap) for CI at the reviewed
// head: red CI or a moved head throws the review away (`discarded`, exit 0,
// nothing filed or posted); CI still running exits 4 with `ciPending: true`,
// and the same command can be run again. Each outcome is appended to
// `early-review.jsonl` in the state directory, for measuring the saving.
// Exit 2 when the review is malformed or the entry lacks `checklistState`;
// nothing is posted and the PR comes back on the next gate pass.

import {
  decideOutcome,
  type FableReview,
  type FiledIssue,
  HOLD_POLICY_VERSION,
  latestByPr,
  LOG_FILE,
  type LogRecord,
  type Outcome,
  parseFableReview,
  prKey,
  readLog,
  reviewBody,
  sameIssueTitle,
  stateDir,
  unrelatedInstanceComment,
  type UnrelatedIssue,
  unrelatedIssueBody,
  withChecklistGaps,
  writeSummary,
} from "./review_log.ts";
import type { ChecklistState } from "../../../../worker/deno/lib/review_checklists.ts";
import {
  type LabelError,
  type RunGh,
  syncNeedsHumanLabel,
} from "./needs_human.ts";
import {
  type ApprovedTestChange,
  type AssessedPr,
  assessTestChanges,
  describeTestPolicy,
  type EffectiveTestPolicy,
  loadTestPolicy,
  testModeFor,
} from "./test_change_policy.ts";
import { type BranchUpdateResult, updateBranchOnce } from "./branch_update.ts";
import { ghEnv, requireAppGit } from "./managed_git.ts";
import { postRunInfo, recordPosted } from "./review_cost.ts";
import { releaseClaims } from "./claim.ts";
import { retryWithBackoff } from "../../../../worker/deno/lib/retry.ts";
import { guardedLabelArgs } from "../../../../worker/deno/lib/guarded_issue_labels.ts";
import { ensureIdleTaskLabel } from "../../../../worker/deno/lib/label_operations.ts";
import { postReviewAtHead } from "../../../../worker/deno/lib/fleet_review_post.ts";
import {
  ciSkip,
  graphqlData,
  runWithTimeout as runGhKeepingBody,
  type SearchPr,
} from "./gate.ts";

interface Input {
  pr: {
    repo: string;
    number: number;
    title: string;
    url: string;
    headSha: string;
    baseRef: string;
    kind: "dependabot" | "fleet";
    testChanges: { removed: string[]; edited: string[] };
    // From the gate entry; required, so a stale entry fails loudly rather
    // than skipping the checklist checks (Issue #3594).
    checklistState: ChecklistState;
    // A logged gap also carries the finding it wraps as `earlier` (#4446).
    previousFindings: EarlierFinding[];
    // Reviewed before CI finished (Issue #6280): wait for green CI first.
    ciPending?: boolean;
  };
  review: unknown;
}

// Parses the reviewer's reply and adds the blocking findings the code owes
// for a checklist that was not applied (Issue #3594). Throws on a malformed
// reply or a gate entry without `checklistState`.
export function reviewForPost(
  raw: unknown,
  pr: Pick<Input["pr"], "checklistState" | "previousFindings"> & {
    capabilityJudgement?: CapabilityFixtureJudgement;
    dummyTestScan?: DummyTestScan;
    secretExposureScan?: SecretExposureScan;
  },
  independentlyDisproved: ReadonlySet<number> = new Set(),
): FableReview {
  const state = pr.checklistState as ChecklistState | undefined;
  if (
    typeof state !== "object" || state === null ||
    !Array.isArray(state.expected) || !Array.isArray(pr.previousFindings) ||
    (state.problem !== null && typeof state.problem !== "string")
  ) {
    throw new Error(
      "the gate entry has no valid checklistState or previousFindings; re-run gate.ts and pass its entry verbatim",
    );
  }
  const review = withChecklistGaps(
    parseFableReview(typeof raw === "string" ? raw : JSON.stringify(raw)),
    state,
  );
  const withEarlier = {
    ...review,
    earlierFindings: review.earlierFindings?.map((v) =>
      v.verdict === "disproved" && !independentlyDisproved.has(v.index)
        ? {
          ...v,
          verdict: "not fixed" as const,
          note: `Disproof evidence was not verified: ${v.note}`,
        }
        : v
    ),
    findings: [
      ...review.findings,
      ...earlierFindingGaps(
        pr.previousFindings,
        review.earlierFindings ?? [],
        independentlyDisproved,
      ),
    ],
  };
  const withCapability = pr.capabilityJudgement
    ? applyCapabilityJudgement(withEarlier, pr.capabilityJudgement)
    : withEarlier;
  // The dummy-test scan's findings block whatever the model said (#5016).
  const withDummy = pr.dummyTestScan
    ? applyDummyTestScan(withCapability, pr.dummyTestScan)
    : withCapability;
  // So do the secret-exposure scan's (#5863); the dedupe is shared.
  return pr.secretExposureScan
    ? applyDummyTestScan(withDummy, pr.secretExposureScan)
    : withDummy;
}

/** Check disproof citations using the same contract as the disposable verifier. */
export async function reviewForPostWithEvidence(
  raw: unknown,
  pr: Parameters<typeof reviewForPost>[1] & {
    repo: string;
    headSha: string;
    baseRef: string;
  },
  gh: RunGh,
): Promise<{ review: FableReview; baseSha?: string }> {
  const parsed = parseFableReview(
    typeof raw === "string" ? raw : JSON.stringify(raw),
  );
  if (!parsed.earlierFindings?.some((v) => v.verdict === "disproved")) {
    return { review: reviewForPost(raw, pr) };
  }
  const baseSha = (await gh([
    "api",
    `repos/${pr.repo}/commits/${encodeURIComponent(pr.baseRef)}`,
    "--jq",
    ".sha",
  ])).trim();
  const checked = await verifiedEarlierDisproofs(
    pr.previousFindings,
    parsed.earlierFindings,
    {
      headSha: pr.headSha,
      baseSha,
      readSource: async (sha, file) =>
        await gh([
          "api",
          `repos/${pr.repo}/contents/${
            file.split("/").map(encodeURIComponent).join("/")
          }?ref=${sha}`,
          "-H",
          "Accept: application/vnd.github.raw+json",
        ]),
    },
  );
  return { review: reviewForPost(raw, pr, checked), baseSha };
}

async function run(cmd: string, args: string[]) {
  const out = await new Deno.Command(cmd, {
    args,
    env: cmd === "gh" ? await ghEnv(args) : undefined,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!out.success) {
    const err = new TextDecoder().decode(out.stderr).trim();
    throw new Error(`${cmd} ${args.slice(0, 2).join(" ")}: ${err}`);
  }
  return new TextDecoder().decode(out.stdout).trim();
}

// Best effort: macOS only, and a missing notification must never stop a post.
async function notify(title: string, message: string) {
  if (Deno.build.os !== "darwin") return;
  await run("osascript", [
    "-e",
    "on run argv",
    "-e",
    "display notification (item 1 of argv) with title (item 2 of argv)",
    "-e",
    "end run",
    message,
    title,
  ]).catch(() => {});
}

// Best effort: a failure to file one issue never stops the review being
// posted. An issue already open under the same title is linked, not refiled.
// An issue the reviewer named as covering the same defect class gets the new
// instance as a comment (Issue #3598); if that issue is closed, or the reviewed
// PR closes it on merge, or it cannot be read, the finding is filed as new,
// never dropped (Issue #5338). Every issue filed here carries `idle-task`,
// applied at creation through `guardedLabelArgs`, so the worker picks it up
// without a human adding a label (Issue #5896); it is never `work-on`. The
// label is ensured once per call, just before the first create; if that fails
// the failure is reported and the issue is still filed, unlabelled, never
// dropped. Exported, with `gh` and the label cache directory injectable, for
// its tests.
export async function fileUnrelatedIssues(
  pr: Pick<Input["pr"], "repo" | "number" | "url">,
  review: FableReview,
  gh: (args: string[]) => Promise<string> = (args) => run("gh", args),
  labelCacheDir?: string,
): Promise<FiledIssue[]> {
  const filed: FiledIssue[] = [];
  let labelReady: Promise<boolean> | undefined;
  const ensureLabel = () =>
    labelReady ??= ensureLabelOrReport(pr.repo, gh, labelCacheDir);
  for (const issue of review.unrelatedIssues) {
    if (issue.existingIssue !== undefined) {
      const added = await addToExistingIssue(
        pr,
        issue,
        issue.existingIssue,
        gh,
      );
      if (added) {
        filed.push(added);
        continue;
      }
    }
    try {
      // A transient GitHub failure is retried from the search, so a create
      // that landed despite its error is linked rather than filed twice.
      filed.push(
        await retryWithBackoff(() =>
          findOrFileIssue(pr, issue, gh, ensureLabel)
        ),
      );
    } catch (e) {
      console.error(`could not file "${issue.title}": ${(e as Error).message}`);
    }
  }
  return filed;
}

/**
 * Ensure the canonical `idle-task` label through the shared helper. A failure
 * is reported loudly and returns false, so the issue is filed without the
 * label rather than dropped (Issue #5896).
 */
async function ensureLabelOrReport(
  repo: string,
  gh: (args: string[]) => Promise<string>,
  cacheDir?: string,
): Promise<boolean> {
  const result = await ensureIdleTaskLabel(repo, {
    ghCommandFn: gh,
    ...(cacheDir === undefined ? {} : { cacheDir }),
  });
  if (result.ok) return true;
  console.error(
    `could not ensure the idle-task label in ${repo}; filing without it: ${result.error.message}`,
  );
  return false;
}

/** The open issue with the finding's title, else a new one filed for it. */
async function findOrFileIssue(
  pr: Pick<Input["pr"], "repo" | "number" | "url">,
  issue: UnrelatedIssue,
  gh: (args: string[]) => Promise<string>,
  ensureLabel: () => Promise<boolean>,
): Promise<FiledIssue> {
  const open: FiledIssue[] = JSON.parse(
    await gh([
      "issue",
      "list",
      "-R",
      pr.repo,
      "--state",
      "open",
      "--search",
      `${issue.title} in:title`,
      "--json",
      "number,url,title",
    ]),
  );
  const existing = open.find((o) => sameIssueTitle(o.title, issue.title));
  if (existing) return existing;
  const labelled = await ensureLabel();
  const bodyFile = await Deno.makeTempFile({ suffix: ".md" });
  await Deno.writeTextFile(bodyFile, unrelatedIssueBody(issue, pr));
  let url: string;
  try {
    url = await gh([
      "issue",
      "create",
      "-R",
      pr.repo,
      "--title",
      issue.title,
      "--body-file",
      bodyFile,
      ...(labelled
        ? guardedLabelArgs(
          ["idle-task"],
          ".claude/skills/review-fleet-prs/scripts/post.ts",
        )
        : []),
    ]);
  } finally {
    await Deno.remove(bodyFile).catch(() => {});
  }
  return {
    number: Number(url.split("/").pop()),
    url,
    title: issue.title,
  };
}

/** One PR in `gh issue view`'s closedByPullRequestsReferences (Issue #5338). */
type ClosingRef = {
  number: number;
  repository?: { name?: string; owner?: { login?: string } };
};

/** Whether a closing reference is the reviewed PR itself (Issue #5338). */
function closesPr(
  ref: ClosingRef,
  pr: Pick<Input["pr"], "repo" | "number">,
): boolean {
  const repo = `${ref.repository?.owner?.login}/${ref.repository?.name}`;
  return ref.number === pr.number &&
    repo.toLowerCase() === pr.repo.toLowerCase();
}

/**
 * Comment a new instance onto the open issue the reviewer named, or return
 * null so the caller files it as a new issue instead. An issue the reviewed
 * PR closes on merge gets no comment, since the comment would go with it
 * (Issue #5338), and a view without closedByPullRequestsReferences fails
 * closed to filing.
 */
async function addToExistingIssue(
  pr: Pick<Input["pr"], "repo" | "number" | "url">,
  issue: UnrelatedIssue,
  number: number,
  gh: (args: string[]) => Promise<string>,
): Promise<FiledIssue | null> {
  try {
    const existing: {
      number: number;
      url: string;
      title: string;
      state: string;
      closedByPullRequestsReferences: ClosingRef[];
    } = JSON.parse(
      await gh([
        "issue",
        "view",
        String(number),
        "-R",
        pr.repo,
        "--json",
        "number,url,title,state,closedByPullRequestsReferences",
      ]),
    );
    if (existing.state !== "OPEN") return null;
    if (!Array.isArray(existing.closedByPullRequestsReferences)) {
      throw new Error("issue view returned no closedByPullRequestsReferences");
    }
    if (
      existing.closedByPullRequestsReferences.some((ref) => closesPr(ref, pr))
    ) {
      console.error(
        `#${number} closes when ${pr.url} merges; filing "${issue.title}" as new instead`,
      );
      return null;
    }
    const bodyFile = await Deno.makeTempFile({ suffix: ".md" });
    await Deno.writeTextFile(bodyFile, unrelatedInstanceComment(issue, pr));
    try {
      await gh([
        "issue",
        "comment",
        String(number),
        "-R",
        pr.repo,
        "--body-file",
        bodyFile,
      ]);
    } finally {
      await Deno.remove(bodyFile).catch(() => {});
    }
    return {
      number: existing.number,
      url: existing.url,
      title: existing.title,
      addedTo: true,
    };
  } catch (e) {
    console.error(
      `could not add "${issue.title}" to #${number}, filing it instead: ${
        (e as Error).message
      }`,
    );
    return null;
  }
}

/** The test-change policy as the log and the output record it (Issue #4655). */
export interface TestPolicyRecord {
  version: number;
  mode: string;
  holdAllRepos: string[];
}

export function postedResult(
  outcome: Outcome,
  filedIssues: readonly FiledIssue[],
  labelError?: LabelError,
  branchUpdate?: BranchUpdateResult,
  extra: {
    testPolicy?: TestPolicyRecord;
    testChangesReviewed?: boolean;
    ownerHold?: readonly string[];
  } = {},
) {
  return {
    posted: true,
    outcome,
    filedIssues: filedIssues.map((i) => i.url),
    ...(labelError ? { labelError } : {}),
    ...(branchUpdate?.updated === true ? { branchUpdated: true } : {}),
    ...(branchUpdate?.updated === false
      ? { branchUpdateError: branchUpdate.error }
      : {}),
    ...(extra.testPolicy ? { testPolicy: extra.testPolicy } : {}),
    ...(extra.testChangesReviewed === true
      ? { testChangesReviewed: true }
      : {}),
    ...(extra.ownerHold && extra.ownerHold.length > 0
      ? { ownerHold: [...extra.ownerHold] }
      : {}),
  };
}

/** The gate entry fields the test-change decision needs (Issue #4655). */
export type TestGatePr = Pick<
  Input["pr"],
  "repo" | "number" | "headSha" | "kind" | "testChanges" | "baseRef"
>;

/**
 * What to do with a review: `retry` when a check could not run (nothing is
 * posted), else the outcome and the review with the test-change findings
 * appended; one already carried as an earlier-finding gap is not appended again
 * (#5791). `testReview` lists the approved changes; `hold` says why the owner
 * decides (Issue #4655).
 */
export type PostDecision =
  | { retry: string }
  | {
    outcome: Outcome;
    review: FableReview;
    testReview?: { approved: readonly ApprovedTestChange[] };
    hold?: { reasons: readonly string[]; override: boolean };
    /** Every finding waits only on these issues' approval (Issue #6316). */
    awaitingApproval?: readonly { repo: string; number: number }[];
  };

/**
 * Whether every posted finding is one that waits only on a trusted person's
 * approval of the linked issue (Issue #6316). A finding carried from an
 * earlier review counts by the finding it carries.
 */
export function onlyAwaitingApproval(
  findings: readonly FableReview["findings"][number][],
  waiting: readonly { file: string; problem: string; fix?: string }[],
): boolean {
  return findings.length > 0 &&
    findings.every((f) =>
      (f.earlier !== undefined &&
        waiting.some((w) =>
          w.file === f.earlier!.file && w.problem === f.earlier!.problem
        )) ||
      waiting.some((w) =>
        w.file === f.file && w.problem === f.problem && w.fix === f.fix
      )
    );
}

// The outcome under the test-change policy (Issue #4655). A repo in
// `pr_reviewer_test_hold_repos` holds every meaningful test change or removed
// test for the owner, without any evidence check. Any other repo gets the
// evidence review: a failed check sends the PR back, an owner question holds
// it, and a check that cannot run is a retry, never an approval.
export async function decidePostOutcome(
  pr: TestGatePr,
  review: FableReview,
  removedTests: readonly string[],
  policy: EffectiveTestPolicy,
  runGh: RunGh,
): Promise<PostDecision> {
  if (
    testModeFor(policy, pr.repo) === "hold-all" &&
    (review.testChanges === "meaningful" || removedTests.length > 0)
  ) {
    return {
      outcome: decideOutcome(review, removedTests, { hold: true }),
      review,
      hold: { reasons: [], override: true },
    };
  }
  const assessed: AssessedPr = {
    repo: pr.repo,
    number: pr.number,
    headSha: pr.headSha,
    kind: pr.kind,
    testChanges: pr.testChanges,
    baseRef: pr.baseRef,
  };
  const assessment = await assessTestChanges(assessed, review, policy, runGh);
  if (assessment.retry !== undefined) return { retry: assessment.retry };
  const withFindings: FableReview = {
    ...review,
    findings: withCodeOwedFindings(review.findings, assessment.findings),
  };
  const held = assessment.ownerReasons.length > 0;
  const outcome = decideOutcome(withFindings, removedTests, { hold: held });
  // Issue #6316: a change request whose findings all wait on a trusted
  // person's approval says so in a form the worker and the gate can read. A
  // finding carried from an earlier review counts by the finding it carries.
  const waiting = assessment.awaitingApproval;
  // A checklist item found missing is repair work the author can do now.
  const awaitingOnly = outcome === "changes_requested" &&
    waiting !== undefined &&
    !withFindings.checklist.some((c) => c.verdict === "missing") &&
    onlyAwaitingApproval(withFindings.findings, waiting.findings);
  return {
    outcome,
    review: withFindings,
    ...(awaitingOnly ? { awaitingApproval: waiting!.issues } : {}),
    ...(assessment.approved.length > 0
      ? { testReview: { approved: assessment.approved } }
      : {}),
    ...(held
      ? { hold: { reasons: assessment.ownerReasons, override: false } }
      : {}),
  };
}

/** What the live PR says now, read just before a post (Issue #4655). */
export interface LivePr {
  headRefOid: string;
  state: string;
  mergeStateStatus?: string;
  isDraft: boolean;
  mergeable: string;
}

// The head and state the PR has now. Used before the review is decided and
// again just before it posts, so a head that moved during the review is never
// approved (Issue #4655). A moved head leaves its claim at the old sha: the
// gate ignores claims at other heads, and it expires (Issue #4398).
export async function headStillCurrent(
  pr: {
    repo: string;
    number: number;
    headSha: string;
    evidenceBaseSha?: string;
  },
  runGh: RunGh,
): Promise<{ ok: true; live: LivePr } | { ok: false; reason: string }> {
  const live: LivePr = JSON.parse(
    await runGh([
      "pr",
      "view",
      String(pr.number),
      "-R",
      pr.repo,
      "--json",
      "headRefOid,state,mergeStateStatus,isDraft,mergeable" +
      (pr.evidenceBaseSha ? ",baseRefOid" : ""),
    ]),
  );
  if (live.headRefOid !== pr.headSha || live.state !== "OPEN") {
    return { ok: false, reason: `now ${live.headRefOid} ${live.state}` };
  }
  if (
    pr.evidenceBaseSha &&
    (live as LivePr & { baseRefOid?: string }).baseRefOid !== pr.evidenceBaseSha
  ) {
    return { ok: false, reason: "base changed after rebuttal adjudication" };
  }
  return { ok: true, live };
}

// Review first, then ask the shared refresh policy (Issue #4613). On strict,
// non-queue bases it refreshes only an armed, approved, mergeable PR whose
// required checks passed on its current head. Other bases keep their existing
// path; Dependabot follows the same per-PR lease.
export function shouldUpdateBranch(
  outcome: Outcome,
  mergeStateStatus: string | undefined,
  isDraft = false,
  mergeable = "",
): boolean {
  return outcome === "approved" && !isDraft && mergeable !== "CONFLICTING" &&
    mergeStateStatus === "BEHIND";
}

// Deletes every claim at the reviewed head, whichever host made it: once the
// review is posted the gate skips the PR as already reviewed (Issue #4398). The
// review is already posted, so a failed delete is returned for the caller to
// report, never thrown.
export async function releaseClaimAtHead(
  pr: { repo: string; number: number; headSha: string },
  runGh: RunGh,
): Promise<{ released: number; error?: string }> {
  try {
    const released = await releaseClaims(runGh, pr.repo, pr.number, {
      sha: pr.headSha,
    });
    return { released };
  } catch (e) {
    return { released: 0, error: (e as Error).message.split("\n")[0] };
  }
}

/** The test-change policy from `--config=<path>`, else the checkout's `.config.json` (Issue #5174). */
export async function postTestPolicy(
  args: string[],
): Promise<EffectiveTestPolicy> {
  const path = args.find((a) => a.startsWith("--config="))?.slice(9);
  return path === undefined
    ? await loadTestPolicy()
    : await loadTestPolicy(path);
}

// The head commit's CI, read the way the gate reads it (Issue #6280).
const CI_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number state headRefOid
      commits(last: 1) { nodes { commit {
        statusCheckRollup { state
          contexts(first: 100) { nodes { __typename ... on CheckRun { name conclusion } ... on StatusContext { context state } } }
        }
        checkSuites(first: 100) { nodes { app { slug } status conclusion checkRuns(first: 1) { totalCount } } }
      } } }
    }
  }
}`;

export type CiWait =
  | { state: "green"; waitedSeconds: number }
  | {
    state: "red" | "moved" | "pending";
    reason: string;
    waitedSeconds: number;
  };

/**
 * Waits for CI at the reviewed head before an early review is posted (Issue
 * #6280). Green only when the gate's own CI rule (`ciSkip`) passes at the same
 * head; any red check, or a moved or closed head, ends the wait at once so the
 * review is thrown away. Still running after `waitSeconds` is `pending`.
 */
export async function waitForCi(
  pr: { repo: string; number: number; headSha: string },
  runGh: RunGh,
  opts: {
    waitSeconds: number;
    pollSeconds?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<CiWait> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ??
    ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = (opts.pollSeconds ?? 30) * 1000;
  const start = now();
  const waited = () => Math.round((now() - start) / 1000);
  const [owner, name] = pr.repo.split("/");
  while (true) {
    // An app the reviewer may not read (Cursor's IP allow list) must not end the
    // review: graphqlData drops that error, and ciSkip ignores the suite.
    const live = (await graphqlData(
      [
        "api",
        "graphql",
        "-f",
        `query=${CI_QUERY}`,
        "-F",
        `owner=${owner}`,
        "-F",
        `name=${name}`,
        "-F",
        `number=${pr.number}`,
      ],
      runGh,
    ))?.repository?.pullRequest;
    if (!live) throw new Error(`${pr.repo}#${pr.number}: PR not readable`);
    if (live.headRefOid !== pr.headSha || live.state !== "OPEN") {
      return {
        state: "moved",
        reason: `now ${live.headRefOid} ${live.state}`,
        waitedSeconds: waited(),
      };
    }
    const ci = ciSkip({
      number: pr.number,
      commits: live.commits as SearchPr["commits"],
      repository: { nameWithOwner: pr.repo },
    });
    if (ci === null) return { state: "green", waitedSeconds: waited() };
    if (ci !== "waiting-ci") {
      return { state: "red", reason: ci, waitedSeconds: waited() };
    }
    if (now() - start + pollMs > opts.waitSeconds * 1000) {
      return {
        state: "pending",
        reason: `CI still running at ${pr.headSha}`,
        waitedSeconds: waited(),
      };
    }
    await sleep(pollMs);
  }
}

// One line per early-review outcome, for measuring push-to-review time and
// the review spend thrown away on red CI (Issue #6280). Best effort.
async function recordEarlyReview(
  dir: string,
  record: Record<string, unknown>,
) {
  try {
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/early-review.jsonl`,
      JSON.stringify({ at: new Date().toISOString(), ...record }) + "\n",
      { append: true },
    );
  } catch (e) {
    console.error(`could not record the early review: ${(e as Error).message}`);
  }
}

/**
 * `--config`, else the checkout's, parsed. Undefined only when the file is
 * absent: no App-only git rule is then registered, and `main` runs on until it
 * loads the test-change policy, which exits 1 naming the file before anything
 * is filed or posted. `gh` reads (CI, evidence) can come first, and a
 * discarded or still-pending early review ends before that load.
 *
 * @throws Error when the file is not valid JSON, or cannot be read.
 */
async function postConfig(args: string[]): Promise<unknown> {
  const path = args.find((a) => a.startsWith("--config="))?.slice(9) ??
    new URL("../../../../.config.json", import.meta.url);
  let text: string;
  try {
    text = await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    // The parser's message quotes the file, so it is not passed on.
    const name = path instanceof URL
      ? decodeURIComponent(path.pathname)
      : path;
    throw new Error(`${name} is not valid JSON`);
  }
}

// Exported, not just `import.meta.main`-gated, so the root-level forwarding
// shim (Issue #3299 continuity gap — PR #3417 review) can call this same
// body for a runner still started from the pre-move layout.
export async function main() {
  requireAppGit(await postConfig(Deno.args));
  const inputPath = Deno.args.find((a) => a.startsWith("--input="))?.slice(8);
  if (!inputPath) throw new Error("--input=<file> is required");
  const { pr, review: raw }: Input & { pr: { evidenceBaseSha?: string } } = JSON
    .parse(
      await Deno.readTextFile(inputPath),
    );
  const stateDirArg = Deno.args.find((a) => a.startsWith("--state-dir="))
    ?.slice(12);
  // An early review (Issue #6280) posts nothing, and files nothing, until CI
  // is green at the head it read; red CI or a moved head throws it away.
  let earlyWait: CiWait | undefined;
  if (pr.ciPending === true) {
    const waitArg = Deno.args.find((a) => a.startsWith("--ci-wait="));
    const waitSeconds = waitArg ? Number(waitArg.slice(10)) : 540;
    if (!Number.isFinite(waitSeconds) || waitSeconds < 0) {
      throw new Error(`--ci-wait must be a number of seconds: ${waitArg}`);
    }
    earlyWait = await waitForCi(
      pr,
      (args) => runGhKeepingBody("gh", args, 120_000),
      {
        waitSeconds,
      },
    );
    const early = { repo: pr.repo, number: pr.number, headSha: pr.headSha };
    if (earlyWait.state !== "green") {
      await recordEarlyReview(stateDirArg ?? await stateDir(), {
        ...early,
        result: earlyWait.state === "pending" ? "ci-pending" : "discarded",
        reason: earlyWait.reason,
        waitedSeconds: earlyWait.waitedSeconds,
      });
      if (earlyWait.state === "pending") {
        console.log(
          JSON.stringify({
            posted: false,
            ciPending: true,
            reason: earlyWait.reason,
          }),
        );
        Deno.exit(4);
      }
      console.log(
        JSON.stringify({
          posted: false,
          discarded: true,
          reason: `early review discarded: ${earlyWait.reason}`,
        }),
      );
      return;
    }
  }
  let review;
  try {
    // The persisted gate entry is never proof: regenerate evidence each pass.
    delete pr.evidenceBaseSha;
    const checked = await reviewForPostWithEvidence(
      raw,
      pr,
      (args) => run("gh", args),
    );
    review = checked.review;
    pr.evidenceBaseSha = checked.baseSha;
  } catch (e) {
    console.log(
      JSON.stringify({ posted: false, reason: (e as Error).message }),
    );
    Deno.exit(2);
  }

  // The policy (owner holds, trusted logins, service-account exclusions) is read
  // from --config before anything is filed or posted; a missing or malformed one
  // fails loud here (Issues #4655, #5174).
  let policy: EffectiveTestPolicy;
  try {
    policy = await postTestPolicy(Deno.args);
  } catch (e) {
    console.error(`test-change policy: ${(e as Error).message}`);
    Deno.exit(1);
  }
  if (policy.legacyAutoRelease.length > 0) {
    console.error(
      "pr_reviewer_auto_release is no longer read (Issue #4655); the evidence-review policy applies to every repo",
    );
  }

  // Unrelated issues are pre-existing on the base branch, so they stand
  // whether or not the PR has since moved or merged: file them before the
  // head check, or a PR that merges mid-review loses the bug Fable found.
  const filedIssues = await fileUnrelatedIssues(pr, review);
  const first = await headStillCurrent(pr, (args) => run("gh", args));
  if (!first.ok) {
    console.log(
      JSON.stringify({
        posted: false,
        reason: first.reason,
        filedIssues: filedIssues.map((i) => i.url),
      }),
    );
    return;
  }

  const removed = pr.testChanges.removed;
  const decision = await decidePostOutcome(
    pr,
    review,
    removed,
    policy,
    (args) => run("gh", args),
  );
  if ("retry" in decision) {
    // A check could not run: nothing is posted, and the PR comes back next pass.
    console.log(
      JSON.stringify({ posted: false, reason: decision.retry, retry: true }),
    );
    Deno.exit(3);
  }
  const { outcome, testReview, hold, awaitingApproval } = decision;
  review = decision.review;
  const testPolicyRecord: TestPolicyRecord = {
    version: policy.version,
    mode: policy.mode,
    holdAllRepos: policy.holdAllRepos,
  };
  const testChangesReviewed = outcome === "approved" &&
    testReview !== undefined;
  const dir = Deno.args.find((a) => a.startsWith("--state-dir="))?.slice(12) ??
    await stateDir();
  const previous = latestByPr(await readLog(dir)).get(
    prKey(pr.repo, pr.number),
  );
  // The run footer: the round's attempt that is posting (its log sits beside
  // the input file in the round's directory), or an interactive
  // session. Its cost is added when the round ends (review_cost.ts).
  const roundDir = inputPath.includes("/")
    ? inputPath.replace(/\/[^/]*$/, "")
    : ".";
  const runInfo = await postRunInfo(roundDir);
  // Re-check the head just before posting: a head that moved during the review
  // is never approved (Issue #4655).
  const second = await headStillCurrent(pr, (args) => run("gh", args));
  if (!second.ok) {
    console.log(
      JSON.stringify({
        posted: false,
        reason: second.reason,
        filedIssues: filedIssues.map((i) => i.url),
      }),
    );
    return;
  }
  const live = second.live;

  const bodyFile = await Deno.makeTempFile({ suffix: ".md" });
  await Deno.writeTextFile(
    bodyFile,
    reviewBody(outcome, review, removed, filedIssues, {
      run: runInfo,
      testReview,
      hold,
      awaitingApproval,
    }),
  );
  await postReviewAtHead(pr, outcome, bodyFile, {
    auditDir: `${dir}/audit`,
    runId: `reviewer:${roundDir}`,
    runGh: (args) => run("gh", args),
  });
  await Deno.remove(bodyFile).catch(() => {});
  if (earlyWait) {
    await recordEarlyReview(dir, {
      repo: pr.repo,
      number: pr.number,
      headSha: pr.headSha,
      result: "posted",
      outcome,
      waitedSeconds: earlyWait.waitedSeconds,
    });
  }
  if (runInfo.kind === "round") {
    // Best effort: an unrecorded review just keeps "cost unknown".
    await recordPosted(roundDir, {
      repo: pr.repo,
      number: pr.number,
      attempt: runInfo.attempt,
    }).catch((e) =>
      console.error(`could not record the posted review: ${e.message}`)
    );
  }

  const claim = await releaseClaimAtHead(pr, (args) => run("gh", args));
  if (claim.error !== undefined) {
    console.error(
      `could not delete the review claim on ${pr.repo}#${pr.number}: ${claim.error}`,
    );
  }

  const label = await syncNeedsHumanLabel(
    outcome,
    previous,
    pr,
    (args) => run("gh", args),
  );
  if (label.labelError) {
    console.error(
      `could not ${label.labelError.action} needs-human on ${pr.repo}#${pr.number}: ${label.labelError.error}`,
    );
  }

  let branchUpdate: BranchUpdateResult | undefined;
  if (
    shouldUpdateBranch(
      outcome,
      live.mergeStateStatus,
      live.isDraft,
      live.mergeable,
    )
  ) {
    let reviewer = Deno.args.find((a) => a.startsWith("--reviewer="))?.slice(
      11,
    );
    try {
      reviewer ??= (await run("gh", ["api", "user", "--jq", ".login"])).trim();
    } catch (error) {
      branchUpdate = {
        updated: false,
        error: `branch refresh skipped: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
    if (reviewer !== undefined) {
      branchUpdate = await updateBranchOnce(
        { ...pr, baseRefName: pr.baseRef },
        dir,
        (args) => run("gh", args),
        undefined,
        reviewer,
        {
          auditDir: `${dir}/audit`,
          counterDir: `${dir}/audit`,
          runId: `reviewer:${roundDir}`,
        },
      );
    }
    if (branchUpdate?.updated === false) {
      console.error(
        `could not bring ${pr.repo}#${pr.number} up to date: ${branchUpdate.error}`,
      );
    }
  }

  const record: LogRecord = {
    at: new Date().toISOString(),
    repo: pr.repo,
    number: pr.number,
    title: pr.title,
    url: pr.url,
    headSha: pr.headSha,
    outcome,
    summary: review.summary,
    findings: review.findings,
    testChangeNotes: review.testChangeNotes,
    removedTests: removed,
    filedIssues,
    addedNeedsHuman: label.addedNeedsHuman,
    testPolicy: testPolicyRecord,
    ...(testChangesReviewed ? { testChangesReviewed: true as const } : {}),
    ...(outcome === "held" ? { holdPolicy: HOLD_POLICY_VERSION } : {}),
  };
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(
    `${dir}/${LOG_FILE}`,
    JSON.stringify(record) + "\n",
    {
      append: true,
    },
  );
  await writeSummary(dir, undefined, undefined, describeTestPolicy(policy));

  if (outcome === "changes_requested") {
    await notify(
      "Reviewer sent a PR back",
      `${pr.repo}#${pr.number}: ${review.findings.length} finding(s)`,
    );
  } else if (outcome === "held") {
    await notify(
      "PR held for you",
      `${pr.repo}#${pr.number}: held for owner review`,
    );
  }
  console.log(
    JSON.stringify(
      postedResult(outcome, filedIssues, label.labelError, branchUpdate, {
        testPolicy: testPolicyRecord,
        testChangesReviewed,
        ownerHold: hold?.reasons,
      }),
    ),
  );
}

if (import.meta.main) await main();
