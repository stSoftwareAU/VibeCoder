/**
 * A timed-out run keeps a draft PR so the issue continues (Issue #4146).
 *
 * The owner's clarification: when a run times out with its criteria unmet,
 * "it's ok to create a draft PR and then automatically continue. Do not raise
 * another issue." The work is already preserved on the issue branch (Issues
 * #47, #218); this makes it visible as a DRAFT that says `Part of #N` — never
 * a closing keyword, never auto-merge (the sweep skips drafts, Issue #1800).
 * The fleet's own draft never holds its issue (`getBlockingPRForIssue`), so
 * the next run re-claims the issue and resumes the branch (Issue #220). When
 * that run completes, completion marks the draft ready and it takes the
 * normal review and auto-merge path, even with a criterion still unmet
 * (Issue #4234); the body says `Closes #N` unless an entry is `partial` or
 * `missing`.
 * When marking a known draft ready fails, the run is not released as having
 * raised it ready: completion fails the run so the next run retries (Issue
 * #4952). A draft whose state could not be read is treated as a known draft
 * only when the ready step's own head read says `isDraft` is true; otherwise a
 * successful ready arms as before. Any failed ready fails the run, whatever the
 * draft state (the caller's rule).
 *
 * A failed ready on a completed continuation is recorded as a promotion record
 * the sweep resumes (Issue #5996, see `ready_promotion_record.ts`).
 *
 * Best-effort: the branch is the deliverable that matters, so a `gh` failure
 * is reported, never thrown.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  buildDraftBundleSection,
  parseBundleMarker,
  replaceBundlePrSection,
} from "./issue_bundling.ts";
import { buildPrTitle } from "./pr_title_build.ts";

/** Marks a PR body as a draft continuation (timed out, or criteria unmet). */
export const DRAFT_CONTINUATION_MARKER = "<!-- vibe-draft-continuation -->";

/**
 * True when `body` opens with {@link DRAFT_CONTINUATION_MARKER} after any
 * leading whitespace. Every hold body the worker writes puts the marker on its
 * first line; a body that only quotes it mid-body is not a hold. Shared by the
 * orphaned-draft self-heal (`draft_pr_self_heal.ts`) and the PR-body sync
 * (`pr_body_sync.ts`), so the two cannot disagree about what a hold is
 * (Issue #4952).
 */
export function opensWithDraftContinuationMarker(body: string): boolean {
  return body.trimStart().startsWith(DRAFT_CONTINUATION_MARKER);
}

/** What {@link ensureDraftContinuationPr} did. */
export type DraftContinuationResult =
  | { kind: "created"; prNumber: number }
  | { kind: "existing"; prNumber: number }
  | { kind: "failed"; error: string };

/**
 * Make the open PR on `branchName`, if there is one, hold `companions`
 * (Issue #6281). Its bundle marker gets the union of the issues it already
 * names and `companions`, so an edit never lets go of an issue whose work is
 * already on the branch. The body is left alone when it names them all.
 *
 * @returns The open PR's number, or `null` when the branch has none.
 * @throws When `gh` fails, as the callers' own `gh` calls do.
 */
export async function holdCompanionsOnOpenPr(args: {
  repo: string;
  branchName: string;
  companions: readonly number[];
  gh: (args: string[]) => Promise<string>;
}): Promise<number | null> {
  const { repo, branchName, companions, gh } = args;
  const listed = JSON.parse(
    await gh([
      "pr",
      "list",
      "--repo",
      repo,
      "--head",
      branchName,
      "--state",
      "open",
      "--json",
      "number,isDraft,body",
    ]),
  ) as { number?: unknown; body?: unknown }[];
  const existing = listed.find((p) => typeof p.number === "number");
  if (!existing) return null;
  const prNumber = existing.number as number;
  const body = typeof existing.body === "string" ? existing.body : "";
  const named = parseBundleMarker(body);
  const missing = companions.filter((n) => !named.includes(n));
  if (missing.length > 0) {
    await gh([
      "pr",
      "edit",
      String(prNumber),
      "--repo",
      repo,
      "--body",
      replaceBundlePrSection(
        body,
        buildDraftBundleSection([...named, ...missing]),
      ),
    ]);
  }
  return prNumber;
}

/**
 * Make sure the issue branch has an open PR: a draft `Part of #N` when it has
 * none, the existing one (draft or not) left as it is otherwise, except that
 * it is made to hold the run's bundled companions (Issue #6281).
 */
export async function ensureDraftContinuationPr(args: {
  repo: string;
  issueNumber: number;
  issueTitle: string;
  branchName: string;
  baseBranch: string;
  gh: (args: string[]) => Promise<string>;
  /**
   * The bundled companions the run claimed (Issue #6281). The draft names
   * them in its bundle marker, so it holds them as it holds the lead.
   */
  companions?: readonly number[];
}): Promise<DraftContinuationResult> {
  const { repo, issueNumber, issueTitle, branchName, baseBranch, gh } = args;
  const companions = args.companions ?? [];
  try {
    const existing = await holdCompanionsOnOpenPr({
      repo,
      branchName,
      companions,
      gh,
    });
    if (existing !== null) return { kind: "existing", prNumber: existing };
    const url = await gh([
      "pr",
      "create",
      "--draft",
      "--repo",
      repo,
      "--base",
      baseBranch,
      "--head",
      branchName,
      "--title",
      // Issue #4679: scrubbed, so an issue-title `[#999]` is no reference.
      buildPrTitle(issueTitle, issueNumber),
      "--body",
      buildDraftContinuationBody(issueNumber, companions),
    ]);
    const prNumber = Number(url.trim().match(/\/pull\/(\d+)/)?.[1] ?? 0);
    return prNumber > 0
      ? { kind: "created", prNumber }
      : { kind: "failed", error: `unexpected gh output: ${url.trim()}` };
  } catch (err) {
    return {
      kind: "failed",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** What {@link markDraftReadyAndAwaitCi} reports (Issues #4160, #4952). */
export interface MarkReadyResult {
  /** False only when `gh pr ready` threw: the PR is still a draft. */
  ready: boolean;
  /** True once ready-for-review CI has started, so auto-merge may be armed. */
  ciStarted: boolean;
  /**
   * The head read's `isDraft`: true, false, or null when the read failed or
   * left it out (Issue #4952).
   */
  draft: boolean | null;
  /** The head the `gh pr view` read returned; null when the read failed. */
  headRefOid: string | null;
  /** The `gh pr ready` error text when it threw, else null. */
  error: string | null;
  /**
   * True only when `expectedHead` was given and the head read differs from it
   * (a push landed since the caller decided), so `gh pr ready` was not run.
   */
  headMoved: boolean;
}

/** The arguments of {@link markDraftReadyAndAwaitCi}. */
interface MarkReadyArgs {
  repo: string;
  prNumber: number;
  gh: (args: string[]) => Promise<string>;
  sleep: (ms: number) => Promise<void>;
  log: (message: string) => void;
  timeoutMs?: number;
  pollMs?: number;
  /**
   * The head the caller decided on. When set and the read head differs, or the
   * head cannot be read, `gh pr ready` is not called (Issue #5996).
   */
  expectedHead?: string;
}

/**
 * Mark a draft continuation ready and wait for its CI to start (Issues #4160,
 * #4952). Draft PRs skip CI (Issue #4152) and GitHub counts a skipped required
 * check as passing, so arming auto-merge straight after `gh pr ready` could
 * merge on the draft's skipped checks before the ready-for-review run
 * registers.
 *
 * One `gh pr view` reads the head commit and `isDraft`. When `isDraft` is
 * exactly `false` the PR is already ready: `gh pr ready` and the CI wait are
 * skipped and the result is `{ ready: true, ciStarted: true, draft: false }`.
 * With `expectedHead` set that shortcut is not taken: `isDraft: false` does not
 * show that the ready-for-review CI was observed, so a ready PR on the
 * expected head returns `{ ready: true, ciStarted: false }` and a moved head
 * returns `headMoved` (Issue #5996). When `isDraft` is missing, the draft is
 * marked ready as before.
 *
 * `ready` is `false` only when `gh pr ready` throws, so the PR is still a
 * draft; the caller decides whether that fails the run (Issue #4952).
 * `ciStarted` is `true` once the head commit carries a check run that was not
 * there before the PR was marked ready and was not skipped. It is `false` when
 * the check runs cannot be read, or when no such run appears within
 * `timeoutMs`. A caller that treats the PR as a draft must not arm auto-merge
 * when `ciStarted` is `false`; the sweep arms it once CI has run. `draft` is
 * what the head read said, so a caller whose draft state is unknown can apply
 * the same rule when `draft` is `true` (Issue #4952). Never throws.
 *
 * `headRefOid` is the head the read returned (null when it failed) and `error`
 * the `gh pr ready` error text when it threw. With `expectedHead` set, a read
 * head that differs returns `{ ready: false, headMoved: true }` without calling
 * `gh pr ready`, and an unreadable head returns `ready: false` with error
 * `head unverifiable: <read error>`, also without calling it (Issue #5996).
 */
export async function markDraftReadyAndAwaitCi(
  args: MarkReadyArgs,
): Promise<MarkReadyResult> {
  const { repo, prNumber, gh, sleep, log } = args;
  const timeoutMs = args.timeoutMs ?? 120_000;
  const pollMs = args.pollMs ?? 10_000;
  const pr = String(prNumber);
  let headRefOid = "";
  let readHead: string | null = null;
  let readError = "";
  let draft: boolean | null = null;
  let before: Set<number> | undefined;
  const checkRuns = async () =>
    JSON.parse(
      await gh([
        "api",
        `repos/${repo}/commits/${headRefOid}/check-runs?per_page=100`,
        "--jq",
        "[.check_runs[] | {id, conclusion}]",
      ]),
    ) as { id: number; conclusion: string | null }[];
  try {
    const view = JSON.parse(
      await gh([
        "pr",
        "view",
        pr,
        "--repo",
        repo,
        "--json",
        "headRefOid,isDraft",
      ]),
    ) as { headRefOid: string; isDraft?: unknown };
    headRefOid = view.headRefOid;
    readHead = view.headRefOid;
    draft = typeof view.isDraft === "boolean" ? view.isDraft : null;
    // Issue #4952: already ready, so there is nothing to mark and no CI wait.
    // With `expectedHead` set (Issue #5996) `isDraft: false` proves nothing
    // about CI: another party may have readied the PR before its
    // ready-for-review run registered, so the head check below runs first.
    if (draft === false && args.expectedHead === undefined) {
      return {
        ready: true,
        ciStarted: true,
        draft,
        headRefOid: readHead,
        error: null,
        headMoved: false,
      };
    }
    if (draft !== false) {
      before = new Set((await checkRuns()).map((run) => run.id));
    }
  } catch (err) {
    readError = errText(err);
    log(
      `could not read PR #${prNumber}'s check runs, so auto-merge is not ` +
        `armed this run (Issue #4160): ${errText(err)}`,
    );
  }
  if (args.expectedHead !== undefined) {
    if (readHead !== null && readHead !== args.expectedHead) {
      return {
        ready: false,
        ciStarted: false,
        draft,
        headRefOid: readHead,
        error: null,
        headMoved: true,
      };
    }
    if (readHead === null) {
      return {
        ready: false,
        ciStarted: false,
        draft,
        headRefOid: null,
        error: `head unverifiable: ${readError}`,
        headMoved: false,
      };
    }
    // Readied by another party on the verified head: nothing to mark, but its
    // CI was not observed, so the caller must not arm it on this pass.
    if (draft === false) {
      return {
        ready: true,
        ciStarted: false,
        draft,
        headRefOid: readHead,
        error: null,
        headMoved: false,
      };
    }
  }
  try {
    await gh(["pr", "ready", pr, "--repo", repo]);
  } catch (err) {
    log(`could not mark PR #${prNumber} ready: ${errText(err)}`);
    return {
      ready: false,
      ciStarted: false,
      draft,
      headRefOid: readHead,
      error: errText(err),
      headMoved: false,
    };
  }
  const base = { draft, headRefOid: readHead, error: null, headMoved: false };
  if (!before) return { ready: true, ciStarted: false, ...base };
  try {
    // Checked at once, then every `pollMs` up to and including `timeoutMs`.
    for (let waited = 0;; waited += pollMs) {
      const started = (await checkRuns()).some((run) =>
        !before.has(run.id) && run.conclusion !== "skipped"
      );
      if (started) return { ready: true, ciStarted: true, ...base };
      if (waited >= timeoutMs) break;
      await sleep(pollMs);
    }
    log(
      `PR #${prNumber}'s ready-for-review CI had not started after ` +
        `${timeoutMs / 1000}s; auto-merge not armed, the sweep arms it once ` +
        "CI has run (Issue #4160)",
    );
  } catch (err) {
    log(`could not read PR #${prNumber}'s check runs: ${errText(err)}`);
  }
  return { ready: true, ciStarted: false, ...base };
}

export function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The draft's body: work in progress, `Part of #N`, no closing keyword. */
export function buildDraftContinuationBody(
  issueNumber: number,
  companions: readonly number[] = [],
): string {
  return [
    DRAFT_CONTINUATION_MARKER,
    "",
    `Part of #${issueNumber}`,
    "",
    "**Work in progress.** The run timed out before every acceptance " +
    "criterion was met, so this PR is a draft and does not close the issue. " +
    "The issue stays under `work-on`: the next run resumes this branch; " +
    "when it completes, this PR is marked ready and auto-merge armed, even " +
    "with a criterion still unmet, and it says `Closes #N` unless a " +
    "criterion is owed (unmet, and not an unknown external result).",
  ].join("\n") + buildDraftBundleSection(companions);
}
