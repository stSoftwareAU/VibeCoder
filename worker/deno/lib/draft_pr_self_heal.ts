/**
 * Ready an orphaned fleet draft PR so the auto-merge sweep can arm it
 * (Issue #4952).
 *
 * A fleet draft is normally a draft continuation (Issue #4146), and the
 * completion path marks it ready when its issue finishes. A draft whose issue
 * has no live claim and whose body lacks the draft-continuation marker is
 * different:
 * nothing will ever mark it ready, the sweep skips every draft (Issue #1800),
 * and it sits as a draft forever. This module is the narrow self-heal for
 * that case. It marks such a PR ready, waits for the ready-for-review CI to
 * start (Issue #4160), and reports whether the sweep may arm it straight away.
 *
 * A PR is healed only when every rule below holds; any doubt leaves it a draft:
 * - it is a draft, and its head branch names an issue (`issue-<N>-…`);
 * - its body does not open with `DRAFT_CONTINUATION_MARKER`. The check is
 *   anchored, not a substring match: every hold body the worker writes puts the
 *   marker on its first line (`buildDraftContinuationBody` in
 *   `draft_continuation_pr.ts`, and the hold bodies written before Issue #5095
 *   retired the mutation hold), and the PR-body sync
 *   keeps a leading marker when it rebuilds a body
 *   (`buildSyncedPrBodyCandidate`), so a held draft
 *   stays held after a merge-conflict repair or a completion exit. A body that
 *   merely quotes the marker mid-body, in a code span or in prose, is not a
 *   hold and may be healed. A body that opens with it, after any leading
 *   whitespace, is held. A false hold leaves a draft for a human or the next
 *   run, which is the safe direction, whereas a false heal would publish a
 *   deliberate hold. The one exception (Issue #5996) is a draft whose
 *   completion finished but whose `gh pr ready` failed: completion leaves a
 *   fleet-authored promotion record comment (`ready_promotion_record.ts`) and
 *   the sweep retries it only when every extra check holds: trust (the record
 *   comment's author is a fleet author), the live head equals the record's
 *   head, the backoff time has passed, the attempts are below the bound, and
 *   the PR's review decision does not request changes and it carries no live
 *   `needs-human` label (Issue #5996; a read that fails or lacks the
 *   `reviewDecision` or `labels` field stays held and counts a failed
 *   attempt when the record write succeeds, so its retries are bounded by the
 *   backoff and attempt limit (once exhausted the draft waits for the next
 *   completion run); if the record write fails, no attempt is counted, it is
 *   logged and reported, and the sweep re-reads on its next pass;
 *   changes-requested and needs-human count none).
 *   A marker body with no record stays held, so an intentional hold (e.g. a
 *   security rollout draft) is never published. It is logged and reported as
 *   a `held_no_record` event with its age (from the PR's `createdAt`), reason
 *   and resume condition on each pass when its issue is closed (whatever its
 *   assignees), when its branch names no issue, or when its issue is open and
 *   no fleet author holds the claim (each with its next action: a completion
 *   run, or none). A due promotion record whose issue is closed, or whose
 *   branch names no issue, is logged and reported as a `ready_retry` event with
 *   a `none:` next action and counts no attempt (Issue #5996). An open issue a
 *   fleet author holds is not reported (that
 *   run is still working on it). A failed, assignee-less or state-less issue
 *   read is only logged, and the next pass re-reads. The blockers are
 *   the `Depends on` / `Blocked by` references (outside code spans) in the PR
 *   body then the issue body (`gh issue view --json state,assignees,body`).
 *   The open-unclaimed path reads each blocker's state (`gh issue view <N>
 *   --json state`): a closed one is listed apart (`closedBlockers`), and the
 *   resume condition names only the open or unreadable ones (an unreadable,
 *   missing or unrecognised state fails closed and stays a blocker). `markDraftReadyAndAwaitCi`
 *   re-verifies the head (`expectedHead`) immediately before `gh pr ready`.
 *   The PR body, including `Part of #N`, is never rewritten;
 * - the issue is OPEN and no assignee is a fleet author (case-insensitive).
 *   A fleet-author assignee is a live claim (see `claim_issue.ts`). An issue
 *   read without an `assignees` array is a malformed response, so it is
 *   refused rather than read as unclaimed.
 *
 * Never throws: every failure is logged and reported as `false`.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  errText,
  markDraftReadyAndAwaitCi,
  type MarkReadyResult,
  opensWithDraftContinuationMarker,
} from "./draft_continuation_pr.ts";
import { formatDependencyRef } from "./blocked_outcome.ts";
import { isFleetAuthor } from "./fleet_authors.ts";
import { issueNumberFromBranch } from "./issue_branch_candidates.ts";
import {
  type DependencyReference,
  extractDependencyReferencesDetailed,
} from "./issue_dependencies.ts";
import { sanitiseLogField } from "./issue_finder_logger.ts";
import { extractPartOfIssueNumbers } from "./missing_criterion_close_guard.ts";
import {
  decidePromotion,
  markPromotionDone,
  type PromotionRecord,
  promotionTelemetry,
  readLatestPromotionRecord,
  recordFailedPromotion,
} from "./ready_promotion_record.ts";
import {
  emitSelfHealEventAuto,
  type SelfHealEvent,
} from "./self_heal_events.ts";

/** Names the failed step in the record when the review read is unreadable. */
const REVIEW_READ_STEP = "the review-decision read before `gh pr ready`";

/** Next-action text for a freshly recorded failed attempt. */
function failedAttemptNextAction(
  record: PromotionRecord,
  issueNumber: number,
): string {
  return record.status === "exhausted"
    ? `sweep stopped; next completion run of #${issueNumber} retries`
    : `sweep retries after ${record.nextAfter}`;
}

/** Arguments for {@link readyOrphanedDraftPr}. */
export interface ReadyOrphanedDraftArgs {
  /** Repository in `owner/repo` format. */
  repo: string;
  /** The draft PR's number. */
  prNumber: number;
  /** Head branch from the sweep's listing; the live read is preferred. */
  headRefName?: string;
  /** Runs `gh` and returns its stdout. */
  gh: (args: string[]) => Promise<string>;
  /** Fleet logins; an assignee among them is a live claim. */
  fleetAuthors: readonly string[];
  /** Warnings: a failure the operator should see. */
  log: (message: string) => void;
  /** Informational lines, e.g. the success line. Defaults to `log`. */
  info?: (message: string) => void;
  /** Waits between CI polls. Defaults to a real `setTimeout` sleep. */
  sleep?: (ms: number) => Promise<void>;
  /** Clock for promotion-record decisions. Defaults to `new Date()`. */
  now?: () => Date;
  /** Telemetry sink. Defaults to `emitSelfHealEventAuto`. */
  emitEvent?: (event: Omit<SelfHealEvent, "timestamp">) => Promise<unknown>;
}

function ageHours(since: string, now: Date): string {
  const ms = now.getTime() - Date.parse(since);
  return (Number.isNaN(ms) ? 0 : Math.round(ms / 3_600_000 * 10) / 10)
    .toString();
}

/**
 * Mark an orphaned fleet draft ready and report whether its CI started.
 *
 * Returns `true` only when the PR was marked ready and its ready-for-review CI
 * started, so the sweep can arm auto-merge in the same pass. Returns `false`
 * for every other outcome, including a draft that is held, claimed, closed,
 * off-convention or unreadable: the sweep then skips it as before.
 *
 * A held draft with a promotion record (Issue #5996) is readied only after its
 * review decision is re-read: `CHANGES_REQUESTED` keeps it a draft and counts
 * no attempt (as does a live `needs-human` label, which a person resolves).
 * A read that fails, or has no string `reviewDecision` or no `labels` array,
 * fails closed and counts a failed attempt when the record write succeeds, so
 * its retries are bounded by the backoff and attempt limit (once exhausted the
 * draft waits for the next completion run). If the record write fails, no
 * attempt is counted, it is logged and reported, and the sweep re-reads on its
 * next pass. `APPROVED`, `REVIEW_REQUIRED` and `""` proceed, because GitHub
 * still enforces review and required checks at merge.
 *
 * A due record whose issue is closed, or whose branch names no issue, returns
 * `false` before any review read: it is logged and reported as a `ready_retry`
 * event with a `none:` next action and counts no attempt.
 */
export async function readyOrphanedDraftPr(
  args: ReadyOrphanedDraftArgs,
): Promise<boolean> {
  const { repo, prNumber, gh, fleetAuthors, log } = args;
  const info = args.info ?? log;
  const sleep = args.sleep ?? realSleep;
  const now = args.now ?? (() => new Date());
  const baseEmit = args.emitEvent ?? emitSelfHealEventAuto;
  // Issue #5996: stamp the repo so self-heal-summary keys each PR's events together.
  const emitEvent = (event: Omit<SelfHealEvent, "timestamp">) =>
    baseEmit(
      event.details && !("repo" in event.details)
        ? { ...event, details: { ...event.details, repo } }
        : event,
    );
  const pr = String(prNumber);
  try {
    let view: {
      body?: unknown;
      isDraft?: unknown;
      headRefName?: unknown;
      headRefOid?: unknown;
      createdAt?: unknown;
    };
    try {
      view = JSON.parse(
        await gh([
          "pr",
          "view",
          pr,
          "--repo",
          repo,
          "--json",
          "body,isDraft,headRefName,headRefOid,createdAt",
        ]),
      ) as typeof view;
    } catch (err) {
      log(
        `could not read PR #${prNumber} to judge whether its draft is ` +
          `orphaned, so it stays a draft (Issue #4952): ${errText(err)}`,
      );
      return false;
    }
    if (view.isDraft !== true) return false;
    if (typeof view.body !== "string") {
      log(
        `PR #${prNumber}'s body was unreadable, so its draft stays a draft ` +
          "(Issue #4952)",
      );
      return false;
    }
    // Fail closed on a hold: the worker writes the marker as the first line,
    // so a body that opens with it (after leading whitespace) is held. A body
    // that only quotes the marker mid-body is not a hold (see module doc).
    // Issue #5996: the one exception is a fleet-authored promotion record for
    // the live head, written when completion finished but `gh pr ready` failed.
    let record: PromotionRecord | null = null;
    let commentId = 0;
    let recordBase = "";
    let recordlessHold: {
      partOf: number | undefined;
      blockers: DependencyReference[];
      createdAt: string | null;
      heldAge: number | null;
    } | null = null;
    if (opensWithDraftContinuationMarker(view.body)) {
      const found = await readLatestPromotionRecord({
        repo,
        prNumber,
        gh,
        fleetAuthors,
      });
      if (found === "unreadable") {
        log(
          `could not read PR #${prNumber}'s comments to look for a ready ` +
            "promotion record, so its held draft stays a draft (Issue #5996)",
        );
        return false;
      }
      if (found === null) {
        // Issue #5996: a marker body with no record is held. The hold may be
        // intentional (e.g. a security rollout), so its cause is not assumed.
        // It is reported below, once the issue read shows whether a live
        // claim's run is still working on it (a claim keeps it silent).
        const partOf = extractPartOfIssueNumbers(view.body)[0];
        const blockers = extractDependencyReferencesDetailed(view.body);
        // An absent or unparseable `createdAt` is an unknown age, never 0,
        // so a stranded draft is not reported as brand new.
        const createdAt = typeof view.createdAt === "string" &&
            !Number.isNaN(Date.parse(view.createdAt))
          ? view.createdAt
          : null;
        recordlessHold = {
          partOf,
          blockers,
          createdAt,
          heldAge: createdAt === null
            ? null
            : Number(ageHours(createdAt, now())),
        };
      } else {
        const liveHead = typeof view.headRefOid === "string"
          ? view.headRefOid.toLowerCase()
          : "";
        const decision = decidePromotion(found.record, liveHead, now());
        const age = ageHours(found.record.since, now());
        const base = `PR #${prNumber} promotion record (head ` +
          `${found.record.head}, live head ${liveHead || "unknown"}, cause ` +
          `${found.record.cause}, age ${age}h)`;
        if (decision.action !== "promote") {
          if (decision.action === "wait") {
            info(
              `${base}: waiting; next action: retry after ${decision.until} ` +
                "(Issue #5996)",
            );
          } else if (decision.action === "done") {
            info(
              `${base}: already promoted; next action: none (Issue #5996)`,
            );
          } else {
            // A stale-head or exhausted record is a stranded draft: surface its
            // age, cause and next action in fleet telemetry, not only the log.
            const nextAction = decision.action === "stale-head"
              ? `none until the next completion run of the issue records live ` +
                `head ${decision.liveHead || "unknown"}`
              : "the next completion run of the issue retries";
            log(
              `${base}: ${
                decision.action === "stale-head"
                  ? `record head ${decision.recordHead} is stale`
                  : "retries exhausted"
              }; next action: ${nextAction} (Issue #5996)`,
            );
            await emitEvent(promotionTelemetry(
              {
                ...found.record,
                ...(decision.action === "exhausted"
                  ? { status: "exhausted" as const }
                  : {}),
              },
              now(),
              nextAction,
            ));
          }
          return false;
        }
        record = found.record;
        commentId = found.commentId;
        recordBase = base;
      }
    }

    const branch = typeof view.headRefName === "string"
      ? view.headRefName
      : (args.headRefName ?? "");
    const issueNumber = issueNumberFromBranch(branch);

    // Issue #5996: report a record-less hold (same log and event shape at
    // every site). Blockers are the PR-body refs then the issue-body refs.
    const reportRecordlessHold = async (
      nextAction: string,
      issueBody?: unknown,
    ): Promise<void> => {
      if (!recordlessHold) return;
      const { partOf, createdAt, heldAge } = recordlessHold;
      const declared: DependencyReference[] = [];
      const seen = new Set<string>();
      const add = (ref: DependencyReference) => {
        const text = formatDependencyRef(ref).toLowerCase();
        if (seen.has(text)) return;
        seen.add(text);
        declared.push(ref);
      };
      recordlessHold.blockers.forEach(add);
      if (typeof issueBody === "string") {
        extractDependencyReferencesDetailed(issueBody).forEach(add);
      }
      let blockers: string[] = declared.map(formatDependencyRef);
      const closedBlockers: string[] = [];
      if (!nextAction.startsWith("none:")) {
        // SIMPLE-ON-PURPOSE: one state read per declared blocker per pass, fine for a handful — upgrade when held drafts declare more than 10 blockers
        const open: string[] = [];
        for (const ref of declared) {
          const text = formatDependencyRef(ref);
          try {
            const read = JSON.parse(
              await gh([
                "issue",
                "view",
                String(ref.number),
                "--repo",
                ref.repo ?? repo,
                "--json",
                "state",
              ]),
            ) as { state?: unknown } | null;
            const state = read?.state;
            if (typeof state !== "string") {
              throw new Error("the response has no string state field");
            }
            const upper = state.toUpperCase();
            if (upper === "OPEN") open.push(text);
            else if (upper === "CLOSED" || upper === "MERGED") {
              closedBlockers.push(text);
            } else {
              throw new Error(`unrecognised state "${state.slice(0, 40)}"`);
            }
          } catch (err) {
            log(
              `could not read the state of blocker ${text} for PR ` +
                `#${prNumber}, so it is kept as a blocker (Issue #5996): ${
                  errText(err)
                }`,
            );
            open.push(text);
          }
        }
        blockers = open;
      }
      const partOfNote = partOf === undefined ? "" : ` (Part of #${partOf})`;
      const resume = nextAction.startsWith("none:")
        ? nextAction
        : blockers.length === 0
        ? nextAction
        : `its blockers (${blockers.join(", ")}) close, then ${nextAction}`;
      info(
        `PR #${prNumber} stays held${partOfNote}: its body opens with the ` +
          "draft-continuation marker and it has no fleet-authored ready " +
          `promotion record (age ${heldAge ?? "unknown"}h; ${
            blockers.length === 0
              ? closedBlockers.length === 0
                ? "no declared blocker"
                : "no open blocker"
              : `blockers: ${blockers.join(", ")}`
          }${
            closedBlockers.length === 0
              ? ""
              : `; closed blockers: ${closedBlockers.join(", ")}`
          }); resume condition: ${resume} (Issue #5996)`,
      );
      // Surface the stranded hold in fleet telemetry with its age, blockers,
      // reason and next action, so it is visible, not only logged.
      await emitEvent({
        module: "draft_promotion",
        action: "held_no_record",
        reason: `PR #${prNumber} held: draft-continuation marker with no ` +
          "ready promotion record",
        result: "skipped",
        details: {
          repo,
          prNumber,
          partOf: partOf ?? null,
          createdAt,
          ageHours: heldAge,
          blockers,
          closedBlockers,
          nextAction: resume,
        },
      });
    };
    // Issue #5996: a due promotion record that no completion run can retry is
    // logged and reported, never silently dropped. It counts no attempt.
    const reportStrandedRecord = async (
      nextAction: string,
      why: string,
    ): Promise<void> => {
      if (!record) return;
      log(
        `${recordBase}: due, but ${why}; next action: ${nextAction} ` +
          "(Issue #5996)",
      );
      await emitEvent(promotionTelemetry(record, now(), nextAction));
    };
    if (issueNumber === null) {
      await reportStrandedRecord(
        "none: its head branch names no issue, so no completion run can " +
          "retry the promotion",
        "its head branch names no issue",
      );
      await reportRecordlessHold(
        "none: its head branch names no issue, so no completion run can " +
          "record a ready promotion",
      );
      return false;
    }

    let issue: { state?: unknown; assignees?: unknown; body?: unknown };
    try {
      issue = JSON.parse(
        await gh([
          "issue",
          "view",
          String(issueNumber),
          "--repo",
          repo,
          "--json",
          "state,assignees,body",
        ]),
      ) as typeof issue;
    } catch (err) {
      log(
        `could not read issue #${issueNumber} for PR #${prNumber}, so its ` +
          `draft stays a draft (Issue #4952): ${errText(err)}`,
      );
      return false;
    }
    // Only a CLOSED state is the closed hold. A missing or unrecognised state
    // is a malformed read: logged, not reported, and not treated as closed.
    if (issue.state === "CLOSED") {
      await reportStrandedRecord(
        `none: its issue #${issueNumber} is closed, so no completion run ` +
          "will retry the promotion",
        `its issue #${issueNumber} is closed`,
      );
      await reportRecordlessHold(
        `none: its issue #${issueNumber} is closed, so no completion run ` +
          "will record a ready promotion",
        issue.body,
      );
      return false;
    }
    if (issue.state !== "OPEN") {
      log(
        `issue #${issueNumber} read for PR #${prNumber} has no OPEN or ` +
          "CLOSED state field, so its draft stays a draft (Issue #4952)",
      );
      return false;
    }
    if (!Array.isArray(issue.assignees)) {
      log(
        `issue #${issueNumber} read for PR #${prNumber} has no assignees ` +
          "field, so its draft stays a draft (Issue #4952)",
      );
      return false;
    }
    const claimed = issue.assignees.some((assignee) =>
      isFleetAuthor(
        (assignee as { login?: string | null } | null)?.login,
        [...fleetAuthors],
      )
    );
    // A live claim's run is still working on the draft: stay silent.
    if (claimed) return false;

    if (recordlessHold) {
      // An open, unclaimed issue is stranded: report it (Issue #5996).
      await reportRecordlessHold(
        "a completion run of its issue records a ready promotion for its head",
        issue.body,
      );
      return false;
    }

    if (record) {
      // Issue #5996: re-read the required review before readying the draft.
      // This runs after the claim check, so a closed or claimed issue never
      // reads the review. Fail closed: a read that throws, or a response
      // without a string `reviewDecision`, is not the empty state, so the
      // draft stays held.
      const unreadableNextAction =
        "the sweep re-reads the review decision on its next pass";
      // Issue #5996: an unreadable review counts a bounded failed attempt.
      const recordUnreadable = async (
        cause: string,
        errorText: string,
      ): Promise<void> => {
        const rec = await recordFailedPromotion({
          repo,
          prNumber,
          head: record.head,
          errorText,
          issueNumber,
          gh,
          fleetAuthors,
          now: now(),
          failedStep: REVIEW_READ_STEP,
        });
        const reason =
          `PR #${prNumber} ready promotion held: review decision unreadable`;
        if (rec.ok) {
          const nextAction = failedAttemptNextAction(rec.record, issueNumber);
          await emitEvent({
            ...promotionTelemetry(rec.record, now(), nextAction),
            reason,
          });
          log(
            `recorded draft PR #${prNumber} review read failure (${cause}, ` +
              `attempt ${rec.record.attempts}); ${nextAction} (Issue #5996)`,
          );
        } else {
          log(
            `could not record the unreadable review read for PR #${prNumber} ` +
              `(Issue #5996): ${rec.error}`,
          );
          await emitEvent({
            ...promotionTelemetry(record, now(), unreadableNextAction),
            reason,
          });
        }
      };
      let review: { reviewDecision?: unknown; labels?: unknown };
      try {
        review = JSON.parse(
          await gh([
            "pr",
            "view",
            pr,
            "--repo",
            repo,
            "--json",
            "reviewDecision,labels",
          ]),
        ) as typeof review;
      } catch (err) {
        log(
          `could not read PR #${prNumber}'s review decision, so its held ` +
            `draft stays a draft (Issue #5996): ${errText(err)}`,
        );
        await recordUnreadable("read failed", errText(err));
        return false;
      }
      if (
        typeof review?.reviewDecision !== "string" ||
        !Array.isArray(review.labels)
      ) {
        log(
          `PR #${prNumber}'s review decision is unreadable: the reviewDecision ` +
            "or labels field is missing or malformed, so its held draft " +
            "stays a draft (Issue #5996)",
        );
        await recordUnreadable(
          "malformed response",
          "review decision response has no reviewDecision string or labels array",
        );
        return false;
      }
      // Issue #5996: re-read the explicit hold at decision time. The sweep's
      // listing may predate a `needs-human` label added since, so the live
      // label set is checked here; no attempt is counted.
      const heldByPerson = review.labels.some((l: unknown) =>
        typeof (l as { name?: unknown })?.name === "string" &&
        (l as { name: string }).name.toLowerCase() === "needs-human"
      );
      if (heldByPerson) {
        const nextAction = "a person removes the needs-human label; the " +
          "sweep retries on its next pass after that";
        log(
          `${recordBase}: held by the needs-human label; next action: ` +
            `${nextAction} (Issue #5996)`,
        );
        await emitEvent({
          ...promotionTelemetry(record, now(), nextAction),
          reason: `PR #${prNumber} ready promotion held: needs-human label`,
        });
        return false;
      }
      if (review.reviewDecision === "CHANGES_REQUESTED") {
        // No attempt is counted and the record comment is left unedited.
        const nextAction = "address the requested review changes; the sweep " +
          "retries once the review no longer requests changes";
        log(
          `${recordBase}: review requests changes; next action: ${nextAction} ` +
            "(Issue #5996)",
        );
        await emitEvent({
          ...promotionTelemetry(record, now(), nextAction),
          reason:
            `PR #${prNumber} ready promotion held: review requests changes`,
        });
        return false;
      }
    }

    const result = await markDraftReadyAndAwaitCi({
      repo,
      prNumber,
      gh,
      sleep,
      log,
      ...(record ? { expectedHead: record.head } : {}),
    });
    if (record) {
      await finishRecordedPromotion({
        repo,
        prNumber,
        issueNumber,
        commentId,
        record,
        result,
        gh,
        fleetAuthors,
        log,
        info,
        now,
        emitEvent,
      });
      return result.ciStarted;
    }
    if (result.ready) {
      info(`Marked orphaned fleet draft PR #${prNumber} ready (Issue #4952)`);
    } else {
      log(
        `orphaned fleet draft PR #${prNumber} was not marked ready ` +
          "(Issue #4952)",
      );
    }
    return result.ciStarted;
  } catch (err) {
    log(
      `orphaned draft self-heal for PR #${prNumber} failed (Issue #4952): ` +
        sanitiseLogField(errText(err)),
    );
    return false;
  }
}

async function finishRecordedPromotion(c: {
  repo: string;
  prNumber: number;
  issueNumber: number;
  commentId: number;
  record: PromotionRecord;
  result: MarkReadyResult;
  gh: (args: string[]) => Promise<string>;
  fleetAuthors: readonly string[];
  log: (message: string) => void;
  info: (message: string) => void;
  now: () => Date;
  emitEvent: (event: Omit<SelfHealEvent, "timestamp">) => Promise<unknown>;
}): Promise<void> {
  const {
    repo,
    prNumber,
    issueNumber,
    commentId,
    record,
    result,
    gh,
    fleetAuthors,
    log,
    info,
    now,
    emitEvent,
  } = c;
  if (result.ready) {
    const done = await markPromotionDone({ repo, commentId, record, gh });
    if (!done.ok) {
      log(
        `could not mark PR #${prNumber}'s promotion record promoted ` +
          `(Issue #5996): ${done.error}`,
      );
    }
    await emitEvent(promotionTelemetry(
      { ...record, status: "promoted" },
      now(),
      "armed by the sweep once ready-for-review CI has started",
    ));
    info(
      `Marked recorded draft PR #${prNumber} ready on head ${record.head} ` +
        "(Issue #5996)",
    );
  } else if (result.headMoved) {
    log(
      `PR #${prNumber} head moved from ${record.head} to ` +
        `${result.headRefOid}; not marked ready, no attempt counted ` +
        "(Issue #5996)",
    );
  } else {
    const rec = await recordFailedPromotion({
      repo,
      prNumber,
      head: record.head,
      errorText: result.error ?? "",
      issueNumber,
      gh,
      fleetAuthors,
      now: now(),
    });
    if (rec.ok) {
      const nextAction = failedAttemptNextAction(rec.record, issueNumber);
      await emitEvent(promotionTelemetry(rec.record, now(), nextAction));
      log(
        `recorded draft PR #${prNumber} was not marked ready ` +
          `(${rec.record.cause}, attempt ${rec.record.attempts}); ` +
          `${nextAction} (Issue #5996)`,
      );
    } else {
      log(
        `could not record the failed ready attempt for PR #${prNumber} ` +
          `(Issue #5996): ${rec.error}`,
      );
    }
  }
}

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
