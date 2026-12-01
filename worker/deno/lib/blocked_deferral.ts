/**
 * Deferral of a `work-on` issue that is blocked on another issue (Issue #222).
 *
 * The no-changes handler had two endings — close ("already complete") and
 * `needs-human` ("analysis-only"). Neither fits a run whose agent correctly
 * found the work blocked on unfinished dependency work: closing it discards a
 * live task, and `needs-human` strips the discovery label and parks it on a
 * human who can do nothing until the dependency lands.
 *
 * A deferral is the third ending:
 *   * the issue stays **open**, with its discovery label untouched — no
 *     `needs-human`, so `stripDiscoveryLabelsOnEscalation` never fires;
 *   * `Depends on owner/repo#N` is recorded in the body, the exact form
 *     `isDependencyBlocked` reads, so the next scan skips the issue until the
 *     dependency closes (a `blocked` label is the fallback when the body
 *     cannot be edited);
 *   * the claim is released with the outcome
 *     `deferred: depends on owner/repo#N`, which the release comment states.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  type BlockedOutcome,
  buildDependencyLine,
  formatDependencyRef,
} from "./blocked_outcome.ts";
import { extractDependencyReferencesDetailed } from "./issue_dependencies.ts";
import { expectedNoPrOutcome, type RunOutcome } from "./run_outcome.ts";
import { releaseClaim as defaultReleaseClaim } from "./claim_release.ts";
import { isFleetAuthor } from "./fleet_authors.ts";
import { assertWorkerCanApplyLabel } from "./worker_label_guard.ts";
import { upsertWorkerRecordLine } from "./worker_record_block.ts";
import {
  escalateToHuman,
  type EscalateToHumanDeps,
} from "./needs_human_escalation.ts";
import type { GitHubClient, Logger, Result } from "../types.ts";

/** Label applied when the dependency line cannot be written to the body. */
export const BLOCKED_LABEL = "blocked";

/**
 * Marker prefix embedded in the deferral comment — the loop guard's signal.
 *
 * Issue #842: this deviates from the documented `vibe-*` grammar, carrying a
 * colon-delimited payload rather than `key="value"` attributes. The shape is
 * **frozen**, not an oversight. A later run reads it back out of comments
 * already posted to decide whether it has been here before, so changing the
 * literal would make every marker in the wild invisible to the guard and the
 * worker would defer the same dependency again on every scan — spinning an
 * expensive agent run each time. The compatibility cost falls on live data;
 * the consistency benefit is cosmetic.
 *
 * `marker_grammar_test.ts` pins this as one of a closed set of accepted
 * deviations, so a new marker cannot quietly add a third convention.
 */
export const BLOCKED_DEFERRAL_MARKER_PREFIX = "<!-- vibe-blocked-deferral:";

/**
 * The hidden marker a deferral comment carries, naming the dependency.
 *
 * A later run reads it to tell a first deferral from a repeat one.
 */
export function buildDeferralMarker(ref: string): string {
  return `${BLOCKED_DEFERRAL_MARKER_PREFIX}${ref.toLowerCase()} -->`;
}

/**
 * Loop guard — has this issue already been deferred on the same dependency?
 *
 * A deferral holds only while the dependency gate skips the issue. If the run
 * is back here on the *same* dependency, the gate did not hold (the dependency
 * closed and the work is still reported blocked, or the record was lost), and
 * deferring again would spin an expensive agent run every scan. The caller
 * does not defer again: the issue is retried as not finished on the failure
 * ladder (Issue #4227), whose cooldown spaces the attempts, rather than
 * quietly repeating.
 *
 * @param comments - Comment text to search — the full thread where available,
 *   the budgeted prompt blob otherwise (see {@link countFleetDeferralsOnThread}).
 * @param ref - `owner/repo#N` of the dependency this run reports.
 */
export function hasPriorDeferral(comments: string, ref: string): boolean {
  if (!comments) return false;
  return comments.toLowerCase().includes(buildDeferralMarker(ref));
}

/** Options accepted by {@link countFleetDeferralsOnThread}. */
export interface PriorDeferralLookup {
  ghClient: Pick<GitHubClient, "getIssueComments">;
  repo: string;
  issueNumber: number;
  /** `owner/repo#N` of the dependency this run reports. */
  ref: string;
  /** The run's budgeted prompt comment blob — used only if the fetch fails. */
  fallbackComments: string;
  logger: Logger;
}

/**
 * Loop guard, read off the full comment thread (Issue #2936).
 *
 * `ctx.issueComments` is the implementation prompt's blob, capped at
 * `IMPLEMENTATION_COMMENT_LIMITS` (20 comments / 12,000 chars). On a busy
 * thread that cap drops the earlier `vibe-blocked-deferral` marker, and
 * {@link hasPriorDeferral} over that blob alone never sees the repeat — so the
 * worker would defer the same dependency again on every scan. The issue's
 * whole comment history is read instead, and every fleet account's comments
 * count: a fleet runs several worker accounts, so restricting the scan to this
 * host's login would miss a marker a sibling posted.
 */
/** What {@link countFleetDeferralsOnThread} found. */
export interface FleetDeferralCount {
  /** Earlier deferrals on `ref` posted by a fleet account. */
  count: number;
  /**
   * True when the count was read off the thread with each comment's author
   * checked. False when the thread could not be read and the count came from
   * the budgeted prompt blob, which carries no author — such a count may still
   * stop a re-deferral, but never authorises a `needs-human` hand-off.
   */
  verified: boolean;
}

/**
 * How many earlier deferrals on `ref` the fleet itself posted on the thread.
 *
 * The loop guard needs the count, not just the yes/no, to tell a deferral
 * that never reached the issue body (Issue #5684: the body edit failed under
 * an exhausted GraphQL quota, so the gate had nothing to hold on) from a
 * deferral that did and still came back. The first is re-deferred, up to
 * {@link MAX_UNRECORDED_DEFERRALS} times; the second is the loop the guard
 * exists for, and is handed to a human.
 *
 * Because the count can now park an issue with `needs-human`, only markers
 * from `fleetAuthors` count (this host, its siblings and the service
 * accounts): anyone who can comment can paste the marker, and a forged one
 * must not hand a legitimately blocked issue to a human.
 *
 * Falls back to the budgeted prompt blob when the thread cannot be read; the
 * blob counts each marker occurrence once and is reported `verified: false`.
 */
export async function countFleetDeferralsOnThread(
  opts: PriorDeferralLookup & { fleetAuthors: readonly string[] },
): Promise<FleetDeferralCount> {
  const { ghClient, repo, issueNumber, ref, fallbackComments, logger } = opts;
  const fleet = [...opts.fleetAuthors];
  try {
    const comments = await ghClient.getIssueComments(repo, issueNumber);
    const count = comments.filter((c) =>
      typeof c.body === "string" && hasPriorDeferral(c.body, ref) &&
      isFleetAuthor(c.author, fleet)
    ).length;
    return { count, verified: true };
  } catch (err) {
    logger.warn(
      "Failed to read the full comment thread for the deferral loop guard " +
        "— falling back to the budgeted prompt comments",
      {
        repo,
        issueNumber,
        ref,
        error: err instanceof Error ? err.message : String(err),
      },
    );
    const count = fallbackComments
      ? fallbackComments.toLowerCase().split(buildDeferralMarker(ref)).length -
        1
      : 0;
    return { count, verified: false };
  }
}

/**
 * How many deferrals on one dependency may be posted while the issue body
 * still does not declare it (Issue #5684). Each one means the body edit
 * failed, so the gate never held; past this many the body edit is evidently
 * failing for a reason a retry will not clear, and the usual repeat handling
 * (the failure ladder and its cooldown) takes over rather than an agent run
 * on every scan.
 */
export const MAX_UNRECORDED_DEFERRALS = 3;

/** Injectable dependencies for {@link deferBlockedIssue} (testing). */
export interface DeferBlockedIssueDeps {
  /** Override the claim-release helper. Defaults to {@link releaseClaim}. */
  releaseClaim?: typeof defaultReleaseClaim;
  /** Ensure the `blocked` label exists before it is applied. */
  ensureLabelExists?: (
    repo: string,
    labelName: string,
    colour?: string,
    description?: string,
  ) => Promise<Result<void>>;
  /**
   * Capture the `[SECURITY] [WORKER_LABEL_REFUSED]` line the label guard
   * emits, instead of inheriting the real `console.warn` (Issue #1219).
   */
  labelGuardLogFn?: (line: string) => void;
  /**
   * Override the label allowlist check. Defaults to
   * {@link assertWorkerCanApplyLabel}.
   *
   * `blocked` is on the allowlist, so the real guard cannot refuse it and the
   * refusal branch below is unreachable in production — it is defence in
   * depth against a future edit that drops `blocked` from the list. This seam
   * exists so that branch is *tested* rather than merely asserted: a refusing
   * guard must stop both the label creation and the label add (Issue #1219).
   */
  assertLabelAllowed?: typeof assertWorkerCanApplyLabel;
}

/** Options accepted by {@link deferBlockedIssue}. */
export interface DeferBlockedIssueOptions {
  ghClient: GitHubClient;
  repo: string;
  issueNumber: number;
  githubUser: string;
  /** The detected blocked outcome — its dependency drives everything. */
  blocked: BlockedOutcome;
  /** Redacted tail of the agent's output, embedded in the comment. */
  outputSnippet: string;
  logger: Logger;
  deps?: DeferBlockedIssueDeps;
  /**
   * The branch a committed run already pushed (Issue #3088). When set, the
   * comment names it and the outcome phase is `declared_handoff`.
   */
  committedBranch?: string;
}

/** How the deferral was recorded so the dependency gate can see it. */
export type DeferralRecord = "body" | "label" | "none";

/** What {@link deferBlockedIssue} did. */
export interface DeferBlockedIssueResult {
  /** Where the dependency was recorded. */
  recorded: DeferralRecord;
  /** `owner/repo#N` of the dependency deferred on. */
  ref: string;
  /** Outcome forwarded to the claim-release comment. */
  outcome: RunOutcome;
}

/** The release-comment summary — the wording the acceptance criteria name. */
export function buildDeferralSummary(ref: string): string {
  return `deferred: depends on ${ref}`;
}

/** The public comment explaining the deferral, quoting the agent's reason. */
export function buildDeferralComment(
  blocked: BlockedOutcome,
  ref: string,
  outputSnippet: string,
  /**
   * Set on a committed run (Issue #3088). The comment then names that
   * branch instead of saying no code changed.
   */
  committedBranch?: string,
): string {
  const lead = committedBranch
    ? `This run committed work on \`${committedBranch}\` and reported the ` +
      `work blocked on another issue, `
    : `No code changes: this run reported the work blocked on another issue, `;
  return `## Deferred — blocked on ${ref}\n\n` +
    lead +
    `so the issue stays open and keeps its discovery label. ` +
    `\`Depends on ${ref}\` is recorded below, and the dependency gate skips ` +
    `this issue until ${ref} closes — no human action is needed.\n\n` +
    `**Reason given by the run:**\n\n` +
    `${blocked.reason.split("\n").map((l) => `> ${l}`).join("\n")}\n\n` +
    `<details>\n<summary>Full output</summary>\n\n` +
    `\`\`\`\n${outputSnippet}\n\`\`\`\n\n</details>\n\n` +
    `${buildDeferralMarker(ref)}`;
}

/** True when `body` already declares `dep` in a form the gate reads. */
export function bodyDeclaresDependency(
  body: string,
  blocked: BlockedOutcome,
): boolean {
  const wanted = formatDependencyRef(blocked.dependency).toLowerCase();
  return extractDependencyReferencesDetailed(body).some((ref) =>
    `${ref.repo ?? ""}#${ref.number}`.toLowerCase() === wanted
  );
}

/**
 * Record the dependency in the issue body, so `isDependencyBlocked` sees it.
 *
 * @returns `true` when the body now declares the dependency.
 */
async function recordDependencyInBody(
  options: DeferBlockedIssueOptions,
  line: string,
): Promise<boolean> {
  const { ghClient, repo, issueNumber, blocked, logger } = options;
  const issue = await ghClient.getIssue(repo, issueNumber);
  const body = issue.body ?? "";
  if (bodyDeclaresDependency(body, blocked)) {
    logger.info("Issue body already declares the dependency", {
      repo,
      issueNumber,
    });
    return true;
  }
  // Issue #1631: the line goes inside the machine-owned record block, which
  // the content-approval gate strips before hashing. Appending it as loose
  // prose made the fleet's own bookkeeping write look like content changed
  // after approval, and the gate escalated on every deferral.
  await ghClient.editIssue(repo, issueNumber, {
    body: upsertWorkerRecordLine(body, line),
  });
  return true;
}

/**
 * Defer a blocked `work-on` issue instead of closing or escalating it.
 *
 * Every GitHub step is best-effort and non-fatal — a failure is logged and the
 * next step still runs — but the failure is never reported as success: the
 * returned `recorded` says exactly how the dependency was captured (`body`,
 * the `blocked` label fallback, or `none` when both failed), so the caller can
 * log a partial deferral rather than a clean one.
 */
export async function deferBlockedIssue(
  options: DeferBlockedIssueOptions,
): Promise<DeferBlockedIssueResult> {
  const {
    ghClient,
    repo,
    issueNumber,
    githubUser,
    blocked,
    outputSnippet,
    logger,
    deps,
    committedBranch,
  } = options;
  const releaseClaim = deps?.releaseClaim ?? defaultReleaseClaim;
  const ref = formatDependencyRef(blocked.dependency);
  const line = buildDependencyLine(blocked.dependency);

  try {
    await ghClient.postComment(
      repo,
      issueNumber,
      buildDeferralComment(blocked, ref, outputSnippet, committedBranch),
    );
  } catch (err) {
    logger.warn("Failed to post the deferral comment", {
      repo,
      issueNumber,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  let recorded: DeferralRecord = "none";
  try {
    if (await recordDependencyInBody(options, line)) recorded = "body";
  } catch (err) {
    logger.warn("Failed to record the dependency in the issue body", {
      repo,
      issueNumber,
      dependency: ref,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  if (recorded === "none") {
    // Fallback: the `blocked` label at least keeps the deferral visible.
    //
    // Issue #1219 (SEC-1219-02): `ghClient.addLabel` posts straight to the
    // labels API, so without this guard the invariant "every worker-applied
    // label passes through `assertWorkerCanApplyLabel`" would hold only for
    // `addLabelToIssue` callers — this was the one label write in `lib/`
    // that reached GitHub with no allowlist check at all. Refusing here
    // covers both mutations below (the repo label creation and the issue
    // label add) and emits a `[SECURITY] [WORKER_LABEL_REFUSED]` audit line
    // rather than failing quietly. Same shape as `escalateToHuman`.
    const assertLabelAllowed = deps?.assertLabelAllowed ??
      assertWorkerCanApplyLabel;
    const labelGuard = assertLabelAllowed(BLOCKED_LABEL, {
      caller: `deferBlockedIssue(${repo}#${issueNumber})`,
      logFn: deps?.labelGuardLogFn,
    });
    if (!labelGuard.ok) {
      logger.warn("Blocked label refused by the worker allowlist", {
        repo,
        issueNumber,
        label: BLOCKED_LABEL,
        error: labelGuard.error.message,
      });
    } else {
      try {
        await deps?.ensureLabelExists?.(
          repo,
          BLOCKED_LABEL,
          "d93f0b",
          "Blocked on another issue",
        );
        await ghClient.addLabel(repo, issueNumber, BLOCKED_LABEL);
        recorded = "label";
      } catch (err) {
        logger.warn("Failed to apply the blocked label", {
          repo,
          issueNumber,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  if (recorded === "none") {
    logger.warn(
      "Deferred a blocked issue but recorded the dependency nowhere — the " +
        "next scan will re-pick it up",
      { repo, issueNumber, dependency: ref },
    );
  }

  const outcome = expectedNoPrOutcome(
    committedBranch ? "declared_handoff" : "handle_no_changes",
    buildDeferralSummary(ref),
  );
  await releaseClaim(ghClient, repo, issueNumber, githubUser, logger, {
    outcome,
  });

  return { recorded, ref, outcome };
}

/** Options for {@link handOffDependencyLoop}. */
export interface DependencyLoopHandoffOptions {
  ghClient: GitHubClient;
  repo: string;
  issueNumber: number;
  githubUser: string;
  needsHumanLabel: string;
  /** `owner/repo#N` of the dependency the issue keeps coming back on. */
  ref: string;
  /** How many earlier deferrals on `ref` the thread carries. */
  priorDeferrals: number;
  /** Whether the issue body declares the dependency (so the gate could hold). */
  recordedInBody: boolean;
  /** Set when the run committed code; names the pushed branch. */
  committedBranch?: string;
  logger: Logger;
  deps?: EscalateToHumanDeps & {
    releaseClaim?: typeof defaultReleaseClaim;
  };
}

/**
 * Hand a dependency loop to a human (Issue #5684).
 *
 * A loop is a run that reports itself blocked on a dependency the thread has
 * already deferred it on: the gate either held and the issue came back anyway
 * (the dependency closed and the work still reads as blocked), or the
 * dependency line could not be written {@link MAX_UNRECORDED_DEFERRALS} times
 * running. Either way the worker cannot make progress by itself, and retrying
 * only re-runs an agent that gives the same answer — the owner's rule is that
 * a dependency loop is detected and labelled `needs-human`.
 *
 * The explanation is posted before the label (`commentFirst`), deduplicated
 * per dependency, and the claim is released with a `no_pr_expected` outcome so
 * the host's health board does not read a deliberate hand-off as a failure.
 *
 * @returns The outcome to report, or `undefined` when no `needs-human` label
 *   landed — the caller then falls back to its ordinary repeat handling.
 */
export async function handOffDependencyLoop(
  options: DependencyLoopHandoffOptions,
): Promise<RunOutcome | undefined> {
  const {
    ghClient,
    repo,
    issueNumber,
    githubUser,
    needsHumanLabel,
    ref,
    priorDeferrals,
    recordedInBody,
    committedBranch,
    logger,
    deps,
  } = options;
  const why = recordedInBody
    ? `This issue was deferred on ${ref} ${priorDeferrals} time(s) already, ` +
      `and the dependency gate let it through again: the run still reports it ` +
      `blocked on ${ref}. Retrying would only repeat the same answer.`
    : `This issue was deferred on ${ref} ${priorDeferrals} time(s), but the ` +
      `\`Depends on ${ref}\` line never reached the issue body, so the ` +
      `dependency gate had nothing to hold it on and it was picked up again ` +
      `each time.`;
  const branchNote = committedBranch
    ? ` The run's work is on branch \`${committedBranch}\`.`
    : "";
  const outcome = await escalateToHuman({
    ghClient,
    repo,
    target: { kind: "issue", number: issueNumber },
    needsHumanLabel,
    heading: `Dependency loop — blocked on ${ref}`,
    reason: why + branchNote,
    nextStep: `Check whether ${ref} really blocks this issue. If it does, ` +
      `record \`Depends on ${ref}\` in the issue body and remove ` +
      `\`${needsHumanLabel}\`; if it no longer does, say what changed in a ` +
      `comment and remove \`${needsHumanLabel}\`.`,
    dedupKey: `dependency-loop:${issueNumber}:${ref.toLowerCase()}`,
    commentFirst: true,
    githubUser,
    logger,
    ...(deps ? { deps } : {}),
  });
  if (!outcome.ok || !outcome.value.labelAdded) {
    logger.warn(
      "The dependency-loop hand-off added no needs-human label — falling " +
        "back to the repeat handling",
      {
        repo,
        issueNumber,
        dependency: ref,
        error: outcome.ok ? undefined : outcome.error.message,
      },
    );
    return undefined;
  }
  const runOutcome = expectedNoPrOutcome(
    committedBranch ? "declared_handoff" : "handle_no_changes",
    `dependency loop on ${ref} — handed to a human`,
  );
  const releaseClaim = deps?.releaseClaim ?? defaultReleaseClaim;
  await releaseClaim(ghClient, repo, issueNumber, githubUser, logger, {
    outcome: runOutcome,
  });
  logger.warn("Dependency loop handed to a human (Issue #5684)", {
    repo,
    issueNumber,
    dependency: ref,
    priorDeferrals,
    recordedInBody,
  });
  return runOutcome;
}
