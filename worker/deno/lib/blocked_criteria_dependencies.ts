/**
 * Record a merged PR's blocked acceptance criteria as issue dependencies
 * (Issue #5892).
 *
 * A PR's own `## Acceptance Criteria` block can mark a criterion `partial` or
 * `missing` with a reason that starts `blocked: owner/repo#N` (or
 * `blocked: #N`). The merge leaves the issue open (Issue #3177), but without a
 * `Depends on` line the dependency gate never holds it, so every scan
 * re-queues it. These helpers read the blocked references and write them into
 * the issue body's machine-owned worker record block, where
 * `isDependencyBlocked` holds the issue until the dependency closes.
 *
 * The rule (Issue #5892): `Depends on` lines are recorded only when every
 * unmet entry is blocked or external — its `reason:` starts `blocked:` or
 * `external:`. An entry with any other reason, or no `reason:` field, is
 * doable work. While one remains nothing is recorded and no gh call is made,
 * so the issue stays queued for the next run to finish the doable part.
 *
 * The hold (Issue #6094): when every unmet entry is blocked or external and at
 * least one is `external:`,
 * the worker also records `Awaiting external action from #<pr>`
 * in the record block and posts one comment naming the step, so discovery
 * skips the issue until a trusted login deletes the line. A trusted deletion
 * is respected: the comment marker shows the hold was already announced, so
 * it is not added back for that PR. A deletion by an untrusted or
 * unattributable editor is not a release: the line is written back and no
 * second comment is posted. A process that has published no trust snapshot
 * cannot tell the two apart, so it leaves the deletion alone for one that has.
 *
 * Required checks (Issue #6334, `requiredCheckWaits`): an entry waiting on a
 * required check only an administrator can configure counts as external, and
 * its hold line names the check, so discovery releases it once the check is
 * required on the default branch.
 *
 * Unknown evidence (Issue #6334, `partitionUnmetCriteria`) is not a step
 * anyone is asked to take: it is dropped before anything is counted, so it
 * never records a dependency or a hold. Every other `external:` entry is held.
 */

import {
  type BlockedDependency,
  buildDependencyLine,
  formatDependencyRef,
} from "./blocked_outcome.ts";
import { bodyDeclaresDependency } from "./blocked_deferral.ts";
import {
  BLOCKED_PREFIX_RE,
  EXTERNAL_PREFIX_RE,
  fieldValue,
} from "./closure_entry_grammar.ts";
import { upsertWorkerRecordLine } from "./worker_record_block.ts";
import {
  buildExternalActionHoldComment,
  buildExternalActionHoldLine,
  externalActionHoldMarker,
  externalActionHoldPrs,
} from "./external_action_hold.ts";
import {
  partitionUnmetCriteria,
  type RequiredCheckWait,
  requiredCheckWaits,
} from "./mixed_verification_intake.ts";
import { subjectOf } from "./closure_criterion_match.ts";
import { issueCommentsContainMarker } from "./issue_comment_pages.ts";
import {
  type AlertDedupAuthorOptions,
  resolveAlertDedupAuthors,
} from "./alert_dedup_authors.ts";
import { resolveLastIssueEditor } from "./issue_edit_actor.ts";
import {
  liveTrustedAuthorsFor,
  readLiveTrustedAuthors,
} from "./trust_snapshot.ts";

const URL_REF_RE =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100})\/issues\/(\d{1,9})(?!\d)/i;
const SHORT_REF_RE =
  /^(?:([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}))?#(\d{1,9})(?!\d)/;

const UNREADABLE_CAP = 200;

/**
 * The dependencies the unmet closure entries say they are blocked on, and how
 * many entries are doable work (Issue #5892).
 *
 * An entry is blocked or external when its `reason:` starts `blocked:` or
 * `external:`, or it waits on a required check (Issue #6334). An entry with no
 * `reason:` field, or with any other reason, is doable.
 *
 * @param unmetEntries - Closure-entry texts that are partial or missing.
 * @returns De-duplicated (case-insensitive) references in entry order, the
 *   `blocked:` reasons that name no readable issue reference, the number of
 *   doable entries, and the full text of each `external:` entry in order
 *   (Issue #6094).
 */
export function blockedCriteriaDependencies(
  unmetEntries: readonly string[],
): {
  dependencies: BlockedDependency[];
  unreadable: string[];
  doable: number;
  external: string[];
} {
  const dependencies: BlockedDependency[] = [];
  const unreadable: string[] = [];
  const seen = new Set<string>();
  const external: string[] = [];
  let doable = 0;
  const waits = requiredCheckWaits(unmetEntries);
  for (const [at, text] of unmetEntries.entries()) {
    const reason = fieldValue(text, "reason");
    if (reason === null) {
      doable++;
      continue;
    }
    if (EXTERNAL_PREFIX_RE.test(reason) || waits[at] !== undefined) {
      external.push(text);
      continue;
    }
    const prefix = reason.match(BLOCKED_PREFIX_RE);
    if (!prefix) {
      doable++;
      continue;
    }
    const rest = reason.slice(prefix[0].length);
    const url = rest.match(URL_REF_RE);
    const short = url ? null : rest.match(SHORT_REF_RE);
    const repo = url ? url[1] : short?.[1];
    const num = url ? url[2] : short?.[2];
    if (num === undefined) {
      unreadable.push(reason.slice(0, UNREADABLE_CAP));
      continue;
    }
    const dep: BlockedDependency = repo
      ? { repo, number: Number(num) }
      : { number: Number(num) };
    const key = formatDependencyRef(dep).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    dependencies.push(dep);
  }
  return { dependencies, unreadable, doable, external };
}

/**
 * Add `Depends on` lines for the given dependencies to the worker record
 * block, skipping the issue itself and anything the body already declares.
 *
 * @param body - The issue body.
 * @param deps - Candidate dependencies.
 * @param self - The issue the body belongs to.
 * @returns The new body and the dependencies actually added.
 */
export function withBlockedDependencies(
  body: string,
  deps: readonly BlockedDependency[],
  self: { repo: string; issueNumber: number },
): { body: string; added: BlockedDependency[] } {
  const selfRepo = self.repo.toLowerCase();
  let next = body;
  const added: BlockedDependency[] = [];
  const batch = new Set<string>();
  for (const dep of deps) {
    const sameRepo = dep.repo === undefined ||
      dep.repo.toLowerCase() === selfRepo;
    if (sameRepo && dep.number === self.issueNumber) continue;
    const key = formatDependencyRef(dep).toLowerCase();
    if (batch.has(key)) continue;
    batch.add(key);
    if (
      bodyDeclaresDependency(next, {
        dependency: dep,
        dependencies: [dep],
        reason: "",
      })
    ) continue;
    next = upsertWorkerRecordLine(next, buildDependencyLine(dep));
    added.push(dep);
  }
  return { body: next, added };
}

/** Outcome of {@link recordBlockedCriteriaDependencies}. */
export interface BlockedDependencyRecord {
  recorded: string[];
  unreadable: string[];
  /**
   * The doable criteria that held back the `Depends on` lines (Issue #5892);
   * 0 when not applicable.
   */
  heldForDoable: number;
  /**
   * The external-action hold for the merged PR (Issue #6094), present only
   * when an `external:` step was left unmet: `recorded` when this
   * run added the hold line, `kept` when it was already there, `released`
   * when a trusted login deleted it (so it is not added back), `restored`
   * when an untrusted or unattributable edit deleted it and this run wrote it
   * back (`refusal` says why the deletion was not trusted), `unjudged` when
   * the line is gone but this process has published no trust snapshot, so it
   * neither accepts the deletion nor writes the line back.
   */
  externalHold?: {
    prNumber: number;
    actions: string[];
    /** Set when every hold line names a required check (Issue #6334). */
    requiredChecks?: string[];
    state: "recorded" | "kept" | "released" | "restored" | "unjudged";
    refusal?: string;
  };
  /**
   * Why the attempt did not finish, so the closer retries it. When only the
   * hold comment failed, `recorded` and `externalHold` still state what the
   * body edit before it wrote (Issue #6094); on any other failure they are
   * empty.
   */
  error?: string;
}

/**
 * Whether the record attempt edited the issue body, so cached issue data is
 * stale: a `Depends on` line was added, or the external-action hold line was
 * added or written back after an untrusted deletion (Issue #6094). True even
 * when the hold comment after the edit failed.
 */
export function dependencyRecordEditedBody(
  record: BlockedDependencyRecord,
): boolean {
  const state = record.externalHold?.state;
  return record.recorded.length > 0 || state === "recorded" ||
    state === "restored";
}

/**
 * Whether the external-action hold is unsettled, so a later pass must look at
 * the PR again: a deletion of its line is judged, and an untrusted one written
 * back, only when the PR is re-examined (Issue #6094). Only a released hold is
 * settled; an unjudged deletion still needs a pass that can judge it.
 */
export function externalHoldOutstanding(
  record: BlockedDependencyRecord,
): boolean {
  return record.externalHold !== undefined &&
    record.externalHold.state !== "released";
}

/**
 * Record the unmet entries' blocked references as `Depends on` lines, and any
 * `external:` step as an `Awaiting external action` hold (Issue #6094), in the
 * issue body. Unknown-evidence entries are ignored (Issue #6334). Nothing is
 * recorded, and no gh call is made, while any unmet entry is doable work
 * (Issue #5892). Never throws; a failure is returned in `error`.
 *
 * @param trustedEditors - Logins whose deletion of the hold line releases it.
 *   Omitted means the fleet identity plus this repository's own set in the
 *   process's live trusted-author snapshot (`liveTrustedAuthorsFor`), and a
 *   deletion is left `unjudged` while no snapshot is published; tests state
 *   the set.
 */
export async function recordBlockedCriteriaDependencies(
  repo: string,
  issueNumber: number,
  unmetEntries: readonly string[],
  ghCommandFn: (args: string[]) => Promise<string>,
  prNumber: number,
  authorOptions: AlertDedupAuthorOptions = {},
  trustedEditors?: readonly string[],
): Promise<BlockedDependencyRecord> {
  const { dependencies, unreadable, doable, external } =
    blockedCriteriaDependencies(partitionUnmetCriteria(unmetEntries).owed);
  if (dependencies.length === 0 && external.length === 0) {
    return { recorded: [], unreadable, heldForDoable: 0 };
  }
  // Issue #5892: a doable criterion keeps the issue queued, so its blocked
  // siblings are not held behind a dependency either.
  if (doable > 0) return { recorded: [], unreadable, heldForDoable: doable };
  try {
    const output = await ghCommandFn([
      "issue",
      "view",
      String(issueNumber),
      "--repo",
      repo,
      "--json",
      "body",
    ]);
    const data = JSON.parse(output) as { body?: unknown } | null;
    if (typeof data?.body !== "string") {
      return {
        recorded: [],
        unreadable,
        heldForDoable: 0,
        error:
          "issue view returned no body field — not editing the issue description",
      };
    }
    const next = withBlockedDependencies(data.body, dependencies, {
      repo,
      issueNumber,
    });
    let body = next.body;
    let externalHold: BlockedDependencyRecord["externalHold"];
    let commentToPost: string | undefined;
    if (external.length > 0) {
      const actions = external.map(externalActionOf);
      const { lines, requiredChecks } = holdLines(
        prNumber,
        requiredCheckWaits(external),
      );
      const checks = requiredChecks ? { requiredChecks } : {};
      const writeLines = () => {
        for (const line of lines) body = upsertWorkerRecordLine(body, line);
      };
      const present = externalActionHoldPrs(body).includes(prNumber);
      const commented = await issueCommentsContainMarker(
        repo,
        issueNumber,
        externalActionHoldMarker(prNumber),
        ghCommandFn,
        authorOptions,
      );
      const announcedButGone = !present && commented;
      // The set is resolved per process, so "no snapshot yet" is not evidence
      // that the deleting login is untrusted.
      const canJudge = trustedEditors !== undefined ||
        readLiveTrustedAuthors() !== null;
      const deletion = announcedButGone && canJudge
        ? await judgeHoldDeletion(
          repo,
          issueNumber,
          prNumber,
          ghCommandFn,
          trustedEditors ??
            await defaultTrustedEditors(repo, authorOptions),
        )
        : undefined;
      if (announcedButGone && !canJudge) {
        externalHold = { prNumber, actions, ...checks, state: "unjudged" };
      } else if (deletion?.trusted === true) {
        // A trusted login deleted the line after the hold was announced: do
        // not add it back.
        externalHold = { prNumber, actions, ...checks, state: "released" };
      } else if (deletion?.trusted === false) {
        // An untrusted or unattributable deletion is not a release: write
        // the line back. The hold was already announced, so no second comment.
        writeLines();
        externalHold = {
          prNumber,
          actions,
          ...checks,
          state: "restored",
          refusal: deletion.refusal,
        };
      } else {
        if (!present) writeLines();
        externalHold = {
          prNumber,
          actions,
          ...checks,
          state: present ? "kept" : "recorded",
        };
        if (!commented) {
          commentToPost = buildExternalActionHoldComment(
            prNumber,
            actions,
            dependencies.length > 0,
            requiredChecks,
          );
        }
      }
    }
    // Edit first, then comment, so a failed edit never leaves a marker that
    // suppresses the hold.
    if (body !== data.body) {
      await ghCommandFn([
        "issue",
        "edit",
        String(issueNumber),
        "--repo",
        repo,
        "--body",
        body,
      ]);
    }
    const record: BlockedDependencyRecord = {
      recorded: next.added.map(formatDependencyRef),
      unreadable,
      heldForDoable: 0,
      ...(externalHold ? { externalHold } : {}),
    };
    if (commentToPost !== undefined) {
      try {
        await ghCommandFn([
          "issue",
          "comment",
          String(issueNumber),
          "--repo",
          repo,
          "--body",
          commentToPost,
        ]);
      } catch (error) {
        // The body is already edited: keep that fact, so the closers drop
        // their cached issue data, and report the failure for a retry.
        record.error = `could not post the hold comment: ${
          error instanceof Error ? error.message : String(error)
        }`;
      }
    }
    return record;
  } catch (error) {
    return {
      recorded: [],
      unreadable,
      heldForDoable: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Why a deletion of the hold line was, or was not, a trusted release. */
type HoldDeletion = { trusted: true } | { trusted: false; refusal: string };

/**
 * The logins whose deletion of the hold line releases it, when the caller
 * states none: the fleet identity and `repo`'s own trusted authors in the live
 * snapshot, not the fleet-wide intersection, which refuses a genuine
 * maintainer of one repository (Issue #2734). Trust never widens: a repository
 * the resolve did not list falls back to the intersection. Called only once a
 * snapshot is published; before that the deletion is left `unjudged`.
 */
async function defaultTrustedEditors(
  repo: string,
  authorOptions: AlertDedupAuthorOptions,
): Promise<string[]> {
  const fleet = await resolveAlertDedupAuthors(
    authorOptions,
    (message) => console.warn(message),
  );
  return [...fleet, ...liveTrustedAuthorsFor(repo)];
}

/**
 * Judge who deleted PR #`prNumber`'s hold line (Issue #6094). The edit history
 * is read newest first with each body snapshot. The newest body edit whose
 * snapshot still carries the line is the edit the hold stood in, and the next
 * edit removed it, so only that edit must come from a trusted login: a later
 * unrelated edit, whoever made it, does not undo the release. Where the history
 * cannot single that edit out (an unreadable snapshot in between, or edits in
 * the same second, which have no recorded order), every edit that may have
 * removed the line must be trusted. Fails closed: an unresolvable history, no
 * readable snapshot carrying the line, or a removing edit with no attributable
 * login is not a trusted release, so the hold is kept.
 */
async function judgeHoldDeletion(
  repo: string,
  issueNumber: number,
  prNumber: number,
  ghCommandFn: (args: string[]) => Promise<string>,
  trustedEditors: readonly string[],
): Promise<HoldDeletion> {
  const lookup = await resolveLastIssueEditor(repo, issueNumber, ghCommandFn, {
    includeDiff: true,
  });
  if (!lookup.ok) {
    return {
      trusted: false,
      refusal: `the editor could not be resolved (${lookup.error.message})`,
    };
  }
  const edits = lookup.actors.filter((a) => a.source === "content-edit");
  const heldAt = edits.findIndex((edit) =>
    typeof edit.diff === "string" &&
    externalActionHoldPrs(edit.diff).includes(prNumber)
  );
  if (heldAt <= 0) {
    return {
      trusted: false,
      refusal: "no readable body edit removed the line after it was written",
    };
  }
  const trusted = new Set(trustedEditors.map((l) => l.toLowerCase()));
  // The line was gone by the oldest later snapshot that can be read; edits
  // after that moment cannot have removed it.
  const heldFrom = edits[heldAt]!.editedAt;
  const goneBy =
    edits.slice(0, heldAt).findLast((edit) => typeof edit.diff === "string")
      ?.editedAt ?? Infinity;
  const untrusted = edits.filter((edit, at) =>
    at !== heldAt && edit.editedAt >= heldFrom && edit.editedAt <= goneBy &&
    (edit.login === "" || !trusted.has(edit.login.toLowerCase()))
  );
  if (untrusted.length > 0) {
    const who = [
      ...new Set(untrusted.map((e) => e.login || "an unknown account")),
    ];
    return {
      trusted: false,
      refusal: `the line was removed in an edit by ${who.join(", ")}, ` +
        "which is not a trusted login",
    };
  }
  return { trusted: true };
}

/**
 * The hold lines for the external entries (Issue #6334). When any entry needs a
 * manual release (a step that is not a named required-check wait, or nothing
 * names a check), only the plain line is written, so the hold is released as any
 * other is (Issue #6094). Otherwise one line per named check, which
 * `requiredChecks` lists.
 */
function holdLines(
  prNumber: number,
  waits: readonly (RequiredCheckWait | undefined)[],
): { lines: string[]; requiredChecks?: string[] } {
  const checks = [...new Set(waits.flatMap((w) => w?.check ?? []))];
  if (checks.length === 0 || waits.some((w) => w === undefined)) {
    return { lines: [buildExternalActionHoldLine(prNumber)] };
  }
  return {
    lines: checks.map((c) => buildExternalActionHoldLine(prNumber, c)),
    requiredChecks: checks,
  };
}

/**
 * An external entry's reason with the `external:` prefix removed. A reason
 * without the prefix (a check wait, Issue #6334) is led by its criterion.
 */
function externalActionOf(entry: string): string {
  const reason = fieldValue(entry, "reason") ?? entry;
  if (EXTERNAL_PREFIX_RE.test(reason)) {
    return reason.replace(EXTERNAL_PREFIX_RE, "").trim();
  }
  const subject = subjectOf({
    status: "missing",
    hasEvidence: false,
    hasReason: true,
    text: entry,
  });
  // The subject keeps the separator dash that stood before `reason:`.
  const name = subject.replace(/\s?[—–-]$/, "");
  return name ? `${name}: ${reason.trim()}` : reason.trim();
}

/** The reason suffix describing a record attempt; empty when nothing applies. */
export function describeDependencyRecord(
  result: BlockedDependencyRecord,
): string {
  let note = "";
  const hold = result.externalHold;
  // An error beside a hold is the hold comment's: the body edit succeeded.
  if (result.error !== undefined && hold === undefined) {
    note += ` — could not record Depends on …: ${result.error}`;
  } else if (result.recorded.length > 0) {
    note += ` — recorded Depends on ${
      result.recorded.join(", ")
    } so the dependency gate holds it`;
  } else if (result.heldForDoable > 0) {
    const one = result.heldForDoable === 1;
    note += ` — not recording Depends on …: ${result.heldForDoable} ${
      one ? "criterion is" : "criteria are"
    } not blocked on another issue, so the issue stays queued to finish ${
      one ? "it" : "them"
    }`;
  }
  if (hold !== undefined) {
    note += hold.state === "released"
      ? ` — a trusted login removed PR #${hold.prNumber}'s external-action hold, so ` +
        "the issue stays queued and the hold is not added back (Issue #6094)"
      : hold.state === "restored"
      ? ` — wrote PR #${hold.prNumber}'s external-action hold back, because ` +
        `${hold.refusal ?? "the deletion was not trusted"} (Issue #6094)`
      : hold.state === "unjudged"
      ? ` — PR #${hold.prNumber}'s external-action hold line is gone, and this ` +
        "process has resolved no trusted logins to judge the deletion by, so " +
        "the issue description is left as it is for a later pass (Issue #6094)"
      : hold.requiredChecks
      ? ` — holding the issue for PR #${hold.prNumber}'s external step(s) until ` +
        `the required check(s) \`${hold.requiredChecks.join("\`, \`")}\` are ` +
        "required on the default branch, or a trusted login deletes the line " +
        `(Issue #6334): ${hold.actions.join("; ")}`
      : ` — holding the issue for PR #${hold.prNumber}'s external step(s) ` +
        `until a trusted login deletes the \`Awaiting external action from #${hold.prNumber}\` ` +
        `line (Issue #6094): ${hold.actions.join("; ")}`;
    if (result.error !== undefined) {
      note += ` — ${result.error}; a later pass retries it`;
    }
  }
  if (result.unreadable.length > 0) {
    note += ` — blocked reason(s) name no readable issue reference: ${
      result.unreadable.join("; ")
    }`;
  }
  return note;
}
