/**
 * Preserve an interrupted run's uncommitted work (Issues #47, #148, #218).
 *
 * The guarantee is simple and unconditional: a run that ends without raising
 * a PR must never discard what the agent produced. The work goes onto the
 * claim-locked issue branch as one `wip:` commit, pushed through the guarded
 * `commitAndPushPending` chokepoint, and the caller reports the result in the
 * release comment so the next claim (or a human) knows where the work is.
 *
 * Extracted from the execute phase's timeout branch (Issue #218) because the
 * completion phase needs exactly the same behaviour: its "no commits ahead …
 * uncommitted changes are present" failure described the loss without doing
 * anything about it, and on VibeCoder#185 51 minutes of work went with it.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type {
  IssueContext,
  PhaseResult,
  PhaseState,
} from "../issue_worker_types.ts";
import type { WorkerDeps } from "../issue_worker_wiring.ts";
import {
  buildInterruptedWipCommitMessage,
  preserveTimedOutWip,
  type WipPreservationCause,
} from "../wip_checkpoint.ts";
import {
  describeHandoverFile,
  handoverFilePath,
  handoverFileUrl,
  type PreservedWip,
} from "../preserved_wip_branch.ts";
import { computeWorkFingerprint } from "../work_fingerprint.ts";
import { type BlockedGate, writeHandoverNote } from "../handover_note.ts";
import type { HostDiskParkError } from "../heavy_build_gate.ts";
import { buildScheduledReleaseReason } from "../failure_diagnosis.ts";
import { classifyRunFailure } from "../run_outcome_classifier.ts";
import { formatDetailedFailureMessage } from "../failure_message.ts";
import { redactedTail } from "../redacted_text.ts";

/** What stopped the run, for {@link releaseInterruptedRun}. */
export interface InterruptedRunRelease {
  category: "interrupted" | "host_disk";
  cause: Extract<
    WipPreservationCause,
    | "turn-limit"
    | "executor-unfinished"
    | "host-disk-park"
    | "guest-memory-floor"
  >;
  prefix: string;
  detail?: string;
  logMessage: string;
  /** The agent process had started, so the tree holds its work (Issue #5077). */
  agentStarted?: boolean;
  /** A worker gate still blocking the branch, for the handover (Issue #6086). */
  blockedGate?: BlockedGate;
  /** Why the work must stay in the local clone; nothing is pushed when set. */
  withholdPush?: string;
  error: { message: string; executionResult?: { output: string } };
}

/**
 * Release a run whose agent work was stopped by a policy or protective stop,
 * keeping the work on the issue branch (Issues #4949, #5048, #5077, #4815).
 *
 * The execute phase releases its turn-limit, unfinished-executor, host-disk
 * and guest-memory stops here, and the quality gate and completion phase
 * release a host-disk park the same way (Issues #5739, #6086): a `wip:` commit
 * and handover note on the issue branch, and a `host_disk` or `interrupted` failure that is never a worker
 * crash and is not retried in-process.
 *
 * @param onPreserved - Refreshes durable resume state after a successful push.
 */
export async function releaseInterruptedRun(
  ctx: IssueContext,
  state: PhaseState,
  deps: WorkerDeps,
  failure: InterruptedRunRelease,
  onPreserved?: () => Promise<void>,
): Promise<PhaseResult> {
  deps.logger.warn(failure.logMessage, {
    issueNumber: ctx.issueNumber,
    error: failure.error.message,
  });
  const elapsedSeconds = state.executeStartTime > 0
    ? Math.round((Date.now() - state.executeStartTime) / 1000)
    : 0;
  // This invocation's output is on the error, not on state: the failed
  // invocation never reached the success path that fills state.claudeOutput.
  const interruptedOutput = failure.error.executionResult?.output ||
    state.claudeOutput || "";
  const wip = failure.withholdPush
    ? { wipNote: failure.withholdPush }
    : await preserveRunWip({
      state,
      deps,
      issueNumber: ctx.issueNumber,
      repo: ctx.repo,
      inspectWorkingTree: failure.agentStarted === true ||
        interruptedOutput.length > 0,
      buildMessage: (dirtyFiles) =>
        buildInterruptedWipCommitMessage({
          cause: failure.cause,
          elapsedSeconds,
          dirtyFiles,
        }),
      handover: {
        cause: failure.cause,
        elapsedSeconds,
        ...(failure.blockedGate ? { blockedGate: failure.blockedGate } : {}),
      },
      ...(onPreserved ? { onPreserved } : {}),
    });
  const reason = formatDetailedFailureMessage(
    `${failure.prefix}${failure.detail ? ` ${failure.detail}` : ""}` +
      (wip.wipNote ? ` — ${wip.wipNote}` : ""),
    {
      elapsedSeconds,
      outputSize: interruptedOutput.length,
      clarityStatus: state.clarityStatus,
      lastOutputSnippet: redactedTail(interruptedOutput, 500) || undefined,
    },
  );
  return {
    category: failure.category,
    status: "failure",
    reason,
    classification: classifyRunFailure(failure.category, reason, true),
  };
}

/** Where a host-disk park met the run, for {@link releaseHostDiskPark}. */
export interface HostDiskParkSite {
  /** The step that was parked, for the log: `the quality gate`. */
  at: string;
  /** The gate whose recovery turn the park refused, still blocking. */
  blockedGate?: BlockedGate;
  /** See {@link InterruptedRunRelease.withholdPush}. */
  withholdPush?: string;
}

/**
 * Release the run for a host-disk park after the agent has produced its work,
 * keeping that work on the issue branch (Issues #5077, #5739, #6086).
 */
export function releaseHostDiskPark(
  ctx: IssueContext,
  state: PhaseState,
  deps: WorkerDeps,
  stop: HostDiskParkError,
  site: HostDiskParkSite,
): Promise<PhaseResult> {
  const { at, blockedGate, withholdPush } = site;
  if (blockedGate) {
    // The handover carries this too; the log keeps it when that write fails.
    deps.logger.warn(
      `The ${blockedGate.name} is still blocking the parked branch: ` +
        blockedGate.output,
      { issueNumber: ctx.issueNumber },
    );
  }
  return releaseInterruptedRun(ctx, state, deps, {
    category: "host_disk",
    cause: "host-disk-park",
    prefix: blockedGate
      ? `The ${blockedGate.name} did not pass and its recovery turn could ` +
        `not finish: ${stop.message}`
      : stop.message,
    logMessage: `The host-disk guard stopped the run at ${at}; parking ` +
      (withholdPush
        ? "without pushing the work"
        : "and preserving the work for the next claim (Issue #5739)"),
    agentStarted: true,
    ...(blockedGate ? { blockedGate } : {}),
    ...(withholdPush ? { withholdPush } : {}),
    error: stop,
  });
}

/** Preserve a follow-up agent's work before ending at the run's finish. */
export async function releaseRunAtFinishDeadline(
  ctx: IssueContext,
  state: PhaseState,
  deps: WorkerDeps,
): Promise<PhaseResult> {
  const elapsedSeconds = state.executeStartTime > 0
    ? Math.max(0, Math.round((Date.now() - state.executeStartTime) / 1000))
    : 0;
  const wip = await preserveRunWip({
    state,
    deps,
    issueNumber: ctx.issueNumber,
    repo: ctx.repo,
    buildMessage: (dirtyFiles) =>
      buildInterruptedWipCommitMessage({
        cause: "scheduled-release",
        elapsedSeconds,
        dirtyFiles,
      }),
    handover: { cause: "scheduled-release", elapsedSeconds },
  });
  const reason = buildScheduledReleaseReason(
    "finish-deadline",
    wip.wipNote ?? "the next claim resumes this issue",
  );
  deps.logger.info(reason);
  return {
    status: "failure",
    category: "scheduled_release",
    reason,
    classification: classifyRunFailure("scheduled_release", reason, true),
  };
}

/** What preservation found and did. */
export interface PreservedRunWip {
  /**
   * Release-comment note naming what was preserved (or why preservation
   * failed). Absent only when there was nothing at all to preserve. It is
   * posted on the target repo's issue, so it cites no fixed VibeCoder issue
   * number (Issue #3665).
   */
  wipNote?: string;
  /**
   * Where the work now lives (Issue #770). Set ONLY when the work is on the
   * branch this run pushed — never when preservation failed and the work is
   * still local, because a comment naming a branch that was never pushed
   * sends a reader to a dead ref.
   */
  preserved?: PreservedWip;
  /** Uncommitted files present before preservation ran. */
  dirtyFiles: number;
  /** Commits this run had already added to the branch (#4170 checkpoints). */
  wipCommits: number;
  /** True when the working tree's work reached the remote branch. */
  pushed: boolean;
}

/**
 * Commits the current run added to the branch since the execute phase began
 * (VibeCoder#174) — i.e. WIP checkpoints (#4170) pushed while or after the
 * agent ran. Best effort: no start SHA or any git error resolves to 0.
 */
export async function commitsSinceExecuteStart(
  state: PhaseState,
  deps: WorkerDeps,
): Promise<number> {
  if (!state.executeStartHeadSha) return 0;
  const log = await deps.git.runGitCommand(
    ["rev-list", "--count", `${state.executeStartHeadSha}..HEAD`],
    { cwd: state.repoPath },
  );
  if (!log.ok || log.value.code !== 0) return 0;
  const n = parseInt(log.value.stdout.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Repo-relative paths of the uncommitted files in the clone, or `null` when
 * git could not be asked.
 *
 * Preservation still treats `null` as "nothing to preserve" — that is the
 * long-standing behaviour, and a rescue must not throw — but the handover
 * note must not turn a failed `git status` into "the working tree was clean"
 * in a permanent record, so the failure is distinguished and logged.
 */
async function listDirtyFiles(
  state: PhaseState,
  deps: WorkerDeps,
): Promise<string[] | null> {
  const statusResult = await deps.git.runGitCommand(
    ["status", "--porcelain"],
    { cwd: state.repoPath },
  );
  if (!statusResult.ok || statusResult.value.code !== 0) {
    deps.logger.warn(
      "Could not list the uncommitted files before preserving the run — the " +
        "handover note records the working tree as unknown (Issue #769)",
      {
        error: statusResult.ok
          ? `git status exited ${statusResult.value.code}: ` +
            (statusResult.value.stderr.trim() || "(no output)")
          : statusResult.error.message,
      },
    );
    return null;
  }
  return statusResult.value.stdout.split("\n")
    .filter((line) => line.trim().length > 0)
    // Porcelain v1: two status columns, a space, then the path. A rename
    // reads `R  old -> new`; the new path is the one that matters.
    .map((line) => line.slice(3).trim())
    .map((path) => path.split(" -> ").pop() ?? path)
    .map(decodePorcelainPath)
    .filter((path) => path.length > 0);
}

/** The one-character escapes git's C-style quoting emits. */
const C_QUOTE_ESCAPES: Record<string, number> = {
  n: 0x0a,
  t: 0x09,
  r: 0x0d,
  f: 0x0c,
  b: 0x08,
  v: 0x0b,
  a: 0x07,
  '"': 0x22,
  "\\": 0x5c,
};

/**
 * Undo git's C-style quoting of a porcelain path, so a path with a space or a
 * non-ASCII character reads as itself in the handover note rather than as its
 * escape sequence.
 *
 * Git quotes each non-ASCII *byte* as a three-digit octal escape, so the
 * escapes are decoded to bytes and the bytes decoded as UTF-8 — `JSON.parse`
 * cannot do this, because `\303` is not a JSON escape.
 */
function decodePorcelainPath(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"')) return path;
  const body = path.slice(1, -1);
  const encoder = new TextEncoder();
  const bytes: number[] = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== "\\") {
      bytes.push(...encoder.encode(body[i]));
      continue;
    }
    const next = body[++i];
    if (next === undefined) break;
    const simple = C_QUOTE_ESCAPES[next];
    if (simple !== undefined) {
      bytes.push(simple);
      continue;
    }
    const octal = body.slice(i, i + 3);
    if (/^[0-7]{3}$/.test(octal)) {
      bytes.push(parseInt(octal, 8));
      i += 2;
      continue;
    }
    bytes.push(...encoder.encode(next));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/**
 * Subjects of the commits this run added to the branch, newest first — the
 * "what was done" the handover note reports (Issue #769) — or `null` when the
 * log could not be read, for the same reason as {@link listDirtyFiles}.
 */
async function wipCommitSubjects(
  state: PhaseState,
  deps: WorkerDeps,
): Promise<string[] | null> {
  if (!state.executeStartHeadSha) return null;
  const log = await deps.git.runGitCommand(
    ["log", "--format=%s", `${state.executeStartHeadSha}..HEAD`],
    { cwd: state.repoPath },
  );
  if (!log.ok || log.value.code !== 0) {
    deps.logger.warn(
      "Could not read the commits this run added — the handover note records " +
        "what was done as unknown (Issue #769)",
      {
        error: log.ok
          ? `git log exited ${log.value.code}: ` +
            (log.value.stderr.trim() || "(no output)")
          : log.error.message,
      },
    );
    return null;
  }
  return log.value.stdout.split("\n").map((s) => s.trim()).filter((s) =>
    s.length > 0
  );
}

export interface PreserveRunWipOptions {
  state: PhaseState;
  deps: WorkerDeps;
  /** Commit subject for the one-shot preservation commit. */
  buildMessage: (dirtyFiles: number) => string;
  /**
   * The issue being worked (Issue #770) — used to look up the handover file
   * on the branch. Absent → the note names the branch alone.
   */
  issueNumber?: number;
  /** `owner/repo`, so the handover file can be linked rather than just named. */
  repo?: string;
  /**
   * Skip the working-tree inspection entirely (the execute phase's
   * zero-output timeout: the agent produced nothing, so anything dirty is
   * not its work). Defaults to true — inspect.
   */
  inspectWorkingTree?: boolean;
  /** Refresh durable resume state after a successful push (Issue #4170). */
  onPreserved?: () => Promise<void>;
  /**
   * Facts for the portable handover note committed beside the work
   * (Issue #769). Omitted — as the completion phase's #218 rescue omits it —
   * no note is written and preservation behaves exactly as it did before.
   * The issue the note is written for is `issueNumber` above, so the note
   * and the release comment can never name different files.
   */
  handover?: {
    /** What stopped the run. */
    cause: WipPreservationCause;
    /** Seconds the execute ran before it was stopped. */
    elapsedSeconds: number;
    /** The gate still blocking the branch, when one was (Issue #6086). */
    blockedGate?: BlockedGate;
  };
}

/**
 * Commit subject when the handover note is the only thing to commit. It cites
 * only the run's own issue, no fixed VibeCoder number, because it lands in the
 * target repo (Issue #3499).
 */
function buildHandoverOnlyWipCommitMessage(issueNumber: number): string {
  return `wip: handover note for the interrupted run on issue ` +
    `#${issueNumber}`;
}

/**
 * Where the work now is, plus its fingerprint (Issue #5726): the branch and
 * handover file from {@link resolvePreservedBranch} and the hash of the branch
 * tree from {@link resolveWorkFingerprint}, so a later claim can tell a
 * productive timeout from a repeat of identical work.
 */
async function resolvePreservedWip(
  options: PreserveRunWipOptions,
): Promise<PreservedWip> {
  const wip = await resolvePreservedBranch(options);
  const workFingerprint = await resolveWorkFingerprint(options);
  return workFingerprint ? { ...wip, workFingerprint } : wip;
}

/**
 * Fingerprint of the branch tree, excluding the handover note which changes
 * every run (Issue #5726). Undefined when git cannot be asked — never guessed.
 */
async function resolveWorkFingerprint(
  options: PreserveRunWipOptions,
): Promise<string | undefined> {
  const { state, deps, issueNumber } = options;
  const tree = await deps.git.runGitCommand(["ls-tree", "-r", "HEAD"], {
    cwd: state.repoPath,
  });
  if (!tree.ok || tree.value.code !== 0) {
    deps.logger.warn(
      "Could not fingerprint the preserved branch — the release records no " +
        "work fingerprint (Issue #5726)",
      {
        branch: state.branchName,
        error: tree.ok
          ? `git ls-tree exited ${tree.value.code}: ` +
            (tree.value.stderr.trim() || "(no output)")
          : tree.error.message,
      },
    );
    return undefined;
  }
  return await computeWorkFingerprint(
    tree.value.stdout,
    issueNumber !== undefined ? [handoverFilePath(issueNumber)] : [],
  );
}

/**
 * Describe where the work now is (Issue #770): the branch this run pushed,
 * plus the handover file (#769) when one is committed on it.
 *
 * The handover lookup asks git what is IN the branch's tree rather than what
 * is on disk, so the comment can only advertise a file a reader will actually
 * find there. Any git trouble degrades to "no handover file" — naming the
 * branch alone is correct, a broken link is not.
 */
async function resolvePreservedBranch(
  options: PreserveRunWipOptions,
): Promise<PreservedWip> {
  const { state, deps, issueNumber, repo } = options;
  const branch = state.branchName;
  if (issueNumber === undefined) return { branch };
  const path = handoverFilePath(issueNumber);
  const listed = await deps.git.runGitCommand(
    ["ls-tree", "--name-only", "HEAD", "--", path],
    { cwd: state.repoPath },
  );
  if (!listed.ok || listed.value.code !== 0) {
    // Degrading to "no handover file" is right — a broken link is worse than
    // none — but the lookup failing is not the same as the file being absent,
    // so say so rather than letting a git fault pass for a clean answer.
    deps.logger.warn(
      "Could not look up the handover file on the preserved branch — the " +
        "release comment names the branch alone (Issue #770)",
      {
        branch,
        path,
        error: listed.ok
          ? `git ls-tree exited ${listed.value.code}: ` +
            (listed.value.stderr.trim() || "(no output)")
          : listed.error.message,
      },
    );
    return { branch };
  }
  if (listed.value.stdout.trim() !== path) return { branch };
  return {
    branch,
    handoverPath: path,
    ...(repo ? { handoverUrl: handoverFileUrl(repo, branch, path) } : {}),
  };
}

/**
 * The one sentence naming the checkpoint commits already on the branch —
 * shared so the "clean tree" and "note-only commit" wordings cannot drift.
 * The checkpoints are the periodic WIP commits from `wip_checkpoint.ts`; the
 * sentence cites no VibeCoder issue number because it is posted on the target
 * repo's issue (Issue #3665).
 */
function describeCheckpointCommits(commits: number, branch: string): string {
  return `WIP preserved: ${commits} checkpoint commit` +
    `${commits === 1 ? "" : "s"} pushed to '${branch}' ` +
    `— the next claim resumes from that branch.`;
}

/**
 * Write the portable handover note into the tree, before any commit runs, so
 * the preserving `commitAndPushPending` carries it to the branch (Issue
 * #769). Returns true when a note is now on disk waiting to be committed.
 *
 * Written whenever this run has something to hand over — uncommitted work, or
 * checkpoint commits a later claim will resume from — and the working tree is
 * this run's to touch. A failure is logged inside `writeHandoverNote` and
 * reported as `false`: losing the note must never cost the code.
 */
async function writeHandoverForRun(
  options: PreserveRunWipOptions,
  dirtyPaths: readonly string[] | null,
  wipCommits: number,
): Promise<boolean> {
  const { state, deps, handover, issueNumber } = options;
  if (!handover || issueNumber === undefined) return false;
  // `inspectWorkingTree: false` means the tree is not this run's work and must
  // be left alone (the zero-output timeout). Writing a note there would force
  // a commit whose `git add -A` sweeps in exactly the files that guard
  // excludes, so the note is skipped rather than the guard broken.
  if (options.inspectWorkingTree === false) return false;
  if ((dirtyPaths?.length ?? 0) === 0 && wipCommits === 0) return false;
  const outcome = await writeHandoverNote({
    repoPath: state.repoPath,
    facts: {
      issueNumber,
      branch: state.branchName,
      cause: handover.cause,
      elapsedSeconds: handover.elapsedSeconds,
      interruptedAtIso: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
      dirtyFiles: dirtyPaths,
      ...(handover.blockedGate ? { blockedGate: handover.blockedGate } : {}),
      wipCommitSubjects: await wipCommitSubjects(state, deps),
    },
    logger: {
      info: (m: string) => deps.logger.info(m),
      warn: (m: string) => deps.logger.warn(m),
    },
  });
  return outcome.kind === "written";
}

/**
 * Preserve the working tree onto the claim-locked branch and describe the
 * outcome.
 *
 * Never throws and never fails the caller's phase: preservation is a
 * best-effort rescue, and a failure is reported in `wipNote` (Issue #47's
 * "uncommitted work remains only in the local clone") rather than swallowed.
 */
export async function preserveRunWip(
  options: PreserveRunWipOptions,
): Promise<PreservedRunWip> {
  const { state, deps } = options;
  const logger = deps.logger;
  const dirtyPaths = options.inspectWorkingTree === false
    ? []
    : await listDirtyFiles(state, deps);
  const dirtyFiles = dirtyPaths?.length ?? 0;
  // The phase-end checkpoint (#4170) may already have committed and pushed
  // the run's work before this counted dirty files — on VibeCoder#174 the
  // tree was clean, a WIP commit was on the branch, and the release comment
  // still said "without creating changes". Count what the run added so the
  // message tells the truth.
  const wipCommits = await commitsSinceExecuteStart(state, deps);
  // Written before any commit, so the same preserving commit carries it
  // (Issue #769). A clean tree that gained only the note is still committed
  // below — otherwise the note would never reach the branch on the very path
  // the issue names.
  const noteWritten = await writeHandoverForRun(
    options,
    dirtyPaths,
    wipCommits,
  );

  // Commits a gate held back are local only, so a note that was wanted but not
  // written (a full disk) must not end preservation before the push below
  // (Issue #6086).
  const commitsMayBeLocal = wipCommits > 0 && options.handover !== undefined &&
    options.inspectWorkingTree !== false;
  if (dirtyFiles === 0 && !noteWritten && !commitsMayBeLocal) {
    if (wipCommits === 0) {
      // A resumed run that changed nothing leaves HEAD on the already-pushed
      // branch tip, so it can still be fingerprinted — the no-progress case
      // the self-heal decision needs (Issue #5726). Only the fingerprint is
      // recorded, on `state.workFingerprint` (kept apart from `preservedWip`,
      // which means "this run put work on a pushed branch"): nothing was
      // preserved, so `preserved` stays unset and no draft PR follows.
      if (!state.resumedFromCheckpoint) {
        return { dirtyFiles, wipCommits, pushed: false };
      }
      const workFingerprint = await resolveWorkFingerprint(options);
      if (workFingerprint) state.workFingerprint = workFingerprint;
      return { dirtyFiles, wipCommits, pushed: false };
    }
    const preserved = await resolvePreservedWip(options);
    state.preservedWip = preserved;
    return {
      wipNote: describeCheckpointCommits(wipCommits, state.branchName) +
        describeHandoverFile(preserved),
      preserved,
      dirtyFiles,
      wipCommits,
      pushed: false,
    };
  }

  const preserved = await preserveTimedOutWip({
    repoPath: state.repoPath,
    branchName: state.branchName,
    // A clean tree still needs a commit when the note is the only new file;
    // the note only exists when `issueNumber` was supplied, so the subject
    // always names the real issue.
    message: dirtyFiles > 0 || options.issueNumber === undefined
      ? options.buildMessage(dirtyFiles)
      : buildHandoverOnlyWipCommitMessage(options.issueNumber),
    logger: {
      info: (m: string) => logger.info(m),
      warn: (m: string) => logger.warn(m),
    },
    deps: {
      currentBranch: async (repoPath: string) => {
        const head = await deps.git.runGitCommand(
          ["rev-parse", "--abbrev-ref", "HEAD"],
          { cwd: repoPath },
        );
        if (!head.ok || head.value.code !== 0) return null;
        const branch = head.value.stdout.trim();
        return branch.length > 0 ? branch : null;
      },
      commitAndPush: (branch, message, repoPath) =>
        deps.git.commitAndPushPending(branch, message, { cwd: repoPath }),
    },
  });

  if (preserved.kind === "pushed") {
    await options.onPreserved?.().catch(() => undefined);
    const onBranch = await resolvePreservedWip(options);
    state.preservedWip = onBranch;
    return {
      wipNote: (dirtyFiles > 0
        ? `WIP preserved: committed and pushed to '${state.branchName}' ` +
          `— the next claim resumes from that branch.`
        // Nothing was dirty: the checkpoints already hold the work and this
        // commit carried the note alone. Say so, rather than claiming the
        // working tree was rescued.
        : describeCheckpointCommits(wipCommits, state.branchName)) +
        describeHandoverFile(onBranch),
      preserved: onBranch,
      dirtyFiles,
      wipCommits,
      pushed: true,
    };
  }
  if (preserved.kind === "clean") {
    const onBranch = await resolvePreservedWip(options);
    state.preservedWip = onBranch;
    return {
      wipNote: `WIP already checkpointed on '${state.branchName}'.` +
        describeHandoverFile(onBranch),
      preserved: onBranch,
      dirtyFiles,
      wipCommits,
      pushed: false,
    };
  }
  return {
    wipNote:
      `WIP preservation failed (${
        "reason" in preserved ? preserved.reason : preserved.kind
      }) — uncommitted ` +
      `work remains only in the local clone`,
    dirtyFiles,
    wipCommits,
    pushed: false,
  };
}
