/**
 * The default branch tip as the reference for a failing `quality.sh` (Issue
 * #5957).
 *
 * `quality.sh` is the whole verification of a Node repository (Issue #5731).
 * When it fails on a resolved tree, the failure may have nothing to do with
 * the resolution: a step the default branch itself cannot pass on this host
 * (Cypress unable to install its binary, say) fails the same way on the
 * default branch tip. Refusing every resolution for such a failure leaves the
 * milestone stuck for good, so the gate runs the same script on the default
 * branch tip and accepts a failure that tip already has.
 *
 * The acceptance is fail closed. It needs a non-zero tip exit equal to the
 * resolved tree's; every `❌` failing-step line of the tree on the tip; every
 * failure diagnostic (an unmarked line with a failure word, at least one) of
 * the tree on the tip; every line of a failing step on the tip; and at least
 * one `✅` step passed on the tree, with every step the tip passes also passed
 * on the tree (durations and test counts masked). Matching `❌` labels alone
 * is no proof, and a step that never ran verified nothing, so the accepted
 * tree is verified only by its `✅` steps and the rest is left to CI.
 *
 * The `❌` failing-step lines, the failure diagnostics and the failing-step
 * output are compared exactly: only tree paths are masked, ANSI sequences are
 * stripped, whitespace is collapsed and `⏱` timing lines are dropped. No
 * duration is masked and no secret is redacted, so a changed value is a
 * different line. Secrets are redacted only in what is printed. A `✅` step's
 * identity masks durations and test counts, because that decides whether it is
 * the same step, not whether a failure is the same.
 *
 * The resolution is already committed as a merge commit when the gate runs,
 * so `HEAD^2` is the default branch side. The tip is checked out in a detached
 * worktree beside the clone, with hooks disabled, so no hook the checked-out
 * code could have planted runs as the worker. What `quality.sh` writes there
 * as the untrusted account the worker cannot always remove, so the worktree is
 * removed as that account first where the worker is refused. Its random name
 * is masked to a fixed token in every reason and cleanup failure, because a
 * refusal's detail is the identity the repeated-refusal record compares.
 *
 * The worktree is beside the clone rather than inside it, so the tip's tools
 * cannot resolve modules or configuration from the resolved tree above them.
 * Beside the clone, the gate credential source cannot name its repository,
 * so the tip run is handed the resolved tree's directory as the one its
 * declared `quality_credentials` come from: the two runs being compared get
 * the same credentials.
 *
 * A failing Deno unit suite is compared with the tip the same way, through
 * {@link decideSharedUnitSuiteFailure} (Issue #6358): CI's warm-ups and then
 * only its failing tests are run on the tip, in the project's own directory
 * of the worktree, and each must fail there in the same file with the same
 * error lines.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { basename, dirname, join, relative } from "node:path";
import { runGitCommand } from "./git_timeout.ts";
import { targetDirRemovalAsAccount } from "./heavy_build_gate.ts";
import { UNTRUSTED_USER } from "./untrusted_command_env.ts";
import {
  exactGateOutputLines,
  normaliseGateOutputLines,
} from "./baseline_gate.ts";
import { redactSecrets } from "./secret_redaction.ts";
import type {
  ResolutionTask,
  ResolutionTaskRunner,
} from "./milestone_resolution_gate.ts";

/** What one run of the tip's `quality.sh` reported. */
type TipRunResult = Awaited<ReturnType<ResolutionTaskRunner>>;

/** The outcome of running a task on the default branch tip. */
export type DefaultTipRun =
  | {
    ok: true;
    /** The default branch tip commit the worktree was checked out at. */
    sha: string;
    /** The worktree the task ran in. It is removed before this returns. */
    dir: string;
    result: TipRunResult;
    /** Set when the worktree could not be fully removed. */
    cleanupError?: string;
  }
  | { ok: false; reason: string; cleanupError?: string };

/** Marks a failing-step line in a gate's output. */
const FAILING_STEP_MARK = "❌";

/** The tip worktree's directory name, before its random suffix. */
const TIP_DIR_PREFIX = ".vibe-default-tip-";

/**
 * Run a task on the default branch tip, in a detached worktree that is removed
 * whatever happens (Issue #5957).
 *
 * @param repoDir - Root of the resolved clone, whose HEAD is the merge commit
 * @param step - The task to run; its `dir` is replaced by the worktree, and
 *   its credentials stay those of its own `dir` (or `credentialDir`)
 * @param timeoutMs - The budget left for the task
 * @param runner - Runs the task (the production spawner, or a test fake)
 * @param label - What the task is called in a reason (`quality.sh` unless given)
 * @returns The tip's result, or the reason no tip result could be had
 */
export async function runQualityScriptAtDefaultTip(
  repoDir: string,
  step: ResolutionTask,
  timeoutMs: number,
  runner: ResolutionTaskRunner,
  /** How the task is named in a reason; a Deno unit suite passes its own (Issue #6358). */
  label = "quality.sh",
  /**
   * CI's warm-ups, run in the tip worktree before `step`, each in its own
   * directory there (Issue #6358). One that does not pass leaves no tip result.
   */
  before: readonly ResolutionTask[] = [],
): Promise<DefaultTipRun> {
  const head = await runGitCommand(
    ["rev-parse", "--verify", "--quiet", "HEAD^2^{commit}"],
    { cwd: repoDir },
  );
  const sha = head.ok && head.value.code === 0 ? head.value.stdout.trim() : "";
  if (sha === "") {
    return {
      ok: false,
      reason:
        "HEAD is not a merge commit, so the default branch tip could not be found",
    };
  }

  let tmp: string | undefined;
  let registered = false;
  let cleanupError: string | undefined;
  let outcome: DefaultTipRun = {
    ok: false,
    reason: `the default branch tip could not be prepared for ${label}`,
  };
  try {
    tmp = await Deno.makeTempDir({
      dir: dirname(repoDir),
      prefix: TIP_DIR_PREFIX,
    });
    // The untrusted gate account reaches the worktree as it reaches the clone.
    // A host without a mode reads as 0, which leaves the worktree unreachable
    // and so refuses the run rather than widening access.
    await Deno.chmod(tmp, ((await Deno.stat(repoDir)).mode ?? 0) & 0o7777);
    const added = await runGitCommand(
      [
        "-c",
        "core.hooksPath=/dev/null",
        "worktree",
        "add",
        "--detach",
        tmp,
        sha,
      ],
      { cwd: repoDir },
    );
    if (!added.ok || added.value.code !== 0) {
      const detail = added.ok ? added.value.stderr.trim() : added.error.message;
      outcome = {
        ok: false,
        reason:
          `the default branch tip ${sha.slice(0, 12)} could not be checked ` +
          `out for ${label}${detail ? `: ${detail}` : ""}`,
      };
    } else {
      registered = true;
      try {
        // The worktree sits beside the clone, where the credential source
        // finds no repository, so the tip run takes the resolved tree's
        // declared credentials explicitly: both runs get the same ones.
        // A task in a nested project runs in the same directory of the tip
        // (Issue #6358); quality.sh runs at the root, as before.
        const worktree = tmp;
        const inTip = (task: ResolutionTask): ResolutionTask => ({
          ...task,
          dir: join(worktree, relative(repoDir, task.dir)),
          credentialDir: task.credentialDir ?? task.dir,
        });
        const deadline = Date.now() + timeoutMs;
        let warmupFailure: string | undefined;
        for (const warmup of before) {
          const left = deadline - Date.now();
          const ran = left > 0
            ? await runner({ ...inTip(warmup), timeoutMs: left })
            : undefined;
          if (
            ran === undefined || ran.code !== 0 || ran.timedOut ||
            ran.unrunnable || ran.accountUnavailable
          ) {
            warmupFailure = `CI's warm-up 'deno task ${warmup.task}' did not ` +
              `pass on the default branch tip, so ${label} was not compared`;
            break;
          }
        }
        if (warmupFailure !== undefined) {
          outcome = { ok: false, reason: warmupFailure };
        } else {
          const result = await runner({
            ...inTip(step),
            timeoutMs: Math.max(1, deadline - Date.now()),
          });
          outcome = { ok: true, sha, dir: tmp, result };
        }
      } catch (err) {
        outcome = {
          ok: false,
          reason: `${label} could not be run on the default branch tip: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    }
  } catch (err) {
    outcome = {
      ok: false,
      reason: `the default branch tip could not be prepared for ${label}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  } finally {
    cleanupError = await removeTipWorktree(repoDir, tmp, registered);
  }
  if (tmp === undefined) return outcome;
  // The worktree's random name changes every run. A refusal's detail is the
  // identity the repeated-refusal record compares exactly (Issue #2388), so
  // the name is replaced by a fixed token in everything that can reach it:
  // git's stderr in the reason, and the cleanup failures.
  const masked = maskTipDir(tmp);
  const shownOutcome: DefaultTipRun = outcome.ok
    ? outcome
    : { ...outcome, reason: masked(outcome.reason) };
  return cleanupError === undefined
    ? shownOutcome
    : { ...shownOutcome, cleanupError: masked(cleanupError) };
}

/** What the tip worktree's random directory name is shown as (Issue #5957). */
export const TIP_DIR_TOKEN = `${TIP_DIR_PREFIX}*`;

/**
 * Replace the tip worktree's random directory name with {@link TIP_DIR_TOKEN}
 * wherever it appears, whatever form of the path holds it.
 */
function maskTipDir(tmp: string): (text: string) => string {
  const name = basename(tmp);
  return (text) => text.split(name).join(TIP_DIR_TOKEN);
}

/** How the tip worktree's directory is removed (Issue #5957). */
export interface TipDirRemoval {
  /** Removes the directory as the worker. */
  remove: (path: string) => Promise<void>;
  /** Removes what the untrusted account wrote, as that account. */
  removeAsAccount: (account: string, path: string) => Promise<void>;
}

/**
 * The real removal. The as-account half is the Issue #5105 remover, rooted at
 * the directory the worktree was made in, so it refuses anything but a plain
 * entry directly inside it.
 */
const productionTipDirRemoval = (root: string): TipDirRemoval => ({
  remove: (path) => Deno.remove(path, { recursive: true }),
  removeAsAccount: (account, path) =>
    targetDirRemovalAsAccount({ root })(account, path),
});

/**
 * Remove the tip worktree and its directory, then prune git's record of it.
 *
 * `quality.sh` runs as the untrusted account where the host has one, and what
 * it writes (a Node install's `node_modules`, say) is that account's, in
 * directories the worker cannot empty. So when the worker is refused, what
 * that account wrote is removed as that account, and the worker then removes
 * the rest (Issue #5957). `git worktree remove` failing is not reported once
 * the directory is gone, because the prune then drops git's record of it.
 * Only `NotFound` is tolerated when removing the directory; any other failure
 * is returned, so the caller reports it rather than leaving it silent.
 *
 * @returns The cleanup failures joined into one line, or `undefined` when
 *   everything was removed
 */
export async function removeTipWorktree(
  repoDir: string,
  tmp: string | undefined,
  registered: boolean,
  removal: TipDirRemoval = productionTipDirRemoval(dirname(repoDir)),
): Promise<string | undefined> {
  if (tmp === undefined) return undefined;
  const problems: string[] = [];
  let gitRemoveProblem: string | undefined;
  if (registered) {
    const removed = await runGitCommand(
      ["worktree", "remove", "--force", tmp],
      { cwd: repoDir },
    );
    if (!removed.ok) {
      gitRemoveProblem = `git worktree remove failed: ${removed.error.message}`;
    } else if (removed.value.code !== 0) {
      gitRemoveProblem =
        `git worktree remove failed (exit ${removed.value.code}): ${removed.value.stderr.trim()}`;
    }
  }
  const message = (err: unknown) =>
    err instanceof Error ? err.message : String(err);
  // Removes the directory as the worker: undefined once it is gone.
  const removeAsWorker = async (): Promise<unknown> => {
    try {
      await removal.remove(tmp);
      return undefined;
    } catch (err) {
      return err instanceof Deno.errors.NotFound ? undefined : err;
    }
  };
  let failure = await removeAsWorker();
  let accountProblem: string | undefined;
  if (failure instanceof Deno.errors.PermissionDenied) {
    try {
      await removal.removeAsAccount(UNTRUSTED_USER, tmp);
    } catch (err) {
      // The account cannot remove what the worker wrote where it may not
      // write, so a partial removal is expected; only a directory still
      // there after the worker's second pass is a failure.
      accountProblem = message(err);
    }
    failure = await removeAsWorker();
  }
  if (failure !== undefined) {
    if (gitRemoveProblem !== undefined) problems.push(gitRemoveProblem);
    problems.push(
      `could not remove ${tmp}: ${message(failure)}` +
        (accountProblem === undefined
          ? ""
          : `; removing it as ${UNTRUSTED_USER} also failed: ${accountProblem}`),
    );
  }
  const pruned = await runGitCommand(["worktree", "prune"], { cwd: repoDir });
  if (!pruned.ok) {
    problems.push(`git worktree prune failed: ${pruned.error.message}`);
  } else if (pruned.value.code !== 0) {
    problems.push(
      `git worktree prune failed (exit ${pruned.value.code}): ${pruned.value.stderr.trim()}`,
    );
  }
  return problems.length > 0 ? problems.join("; ") : undefined;
}

/**
 * The words that make a line without a step mark a failure diagnostic. A plain
 * word-bounded alternation with no nested quantifiers, so no input makes it
 * backtrack badly.
 */
const FAILURE_WORD =
  /\b(?:fail(?:s|ed|ing|ures?)?|errors?|cannot|could not|unable|not installed|not found|exception|denied|refused|blocked|unauthori[sz]ed|fatal|panic(?:ked)?)\b/i;

/** Marks a passed-step line in a gate's output. */
const PASSED_STEP_MARK = "✅";

/** One gate run's output, sorted into the kinds of line that are compared. */
interface ClassifiedRun {
  /** Failing-step lines (exact), in order, without repeats. */
  failing: string[];
  /** Passed-step identities (durations and test counts masked), in order, without repeats. */
  passed: string[];
  /** Unmarked lines naming a failure (exact), in order, without repeats. */
  diagnostics: string[];
  /** Unmarked output associated with failing steps (exact), even without failure words. */
  failureOutput: string[];
  /** Each comparison key's redacted form, the only form printed. */
  display: ReadonlyMap<string, string>;
}

/**
 * Normalise a gate run's output once, then classify its lines.
 *
 * Every occurrence of the tree's directory, and of its real path when that
 * differs, becomes `<tree>`. The output then goes through
 * {@link exactGateOutputLines}, which masks no duration and redacts no secret,
 * so the comparison keys are exact. Lines that begin with `❌` are failing
 * steps, and they are compared exactly. Lines that begin with `✅` are passed
 * steps, keyed by their step identity, which masks durations and test counts.
 * A mark inside a line does not make it a step. The remaining lines
 * that match {@link FAILURE_WORD} are failure diagnostics. Each key's redacted
 * form is kept for display only.
 *
 * @param output - The gate's combined output
 * @param treeDir - The directory the task ran in
 * @returns The classified lines
 */
function classifyRun(output: string, treeDir: string): ClassifiedRun {
  const forms = [treeDir];
  try {
    const real = Deno.realPathSync(treeDir);
    if (real !== treeDir) forms.push(real);
  } catch {
    // An unresolvable real path leaves the directory as given.
  }
  // The longer form first, so a path that contains another is masked whole.
  forms.sort((a, b) => b.length - a.length);
  let masked = output;
  for (const form of forms) {
    if (form !== "") masked = masked.split(form).join("<tree>");
  }
  const failing = new Set<string>();
  const passed = new Set<string>();
  const diagnostics = new Set<string>();
  const failureOutput = new Set<string>();
  const display = new Map<string, string>();
  // Adds a comparison key, and remembers its redacted form for display.
  const keep = (set: Set<string>, key: string, line: string) => {
    set.add(key);
    if (!display.has(key)) display.set(key, redactSecrets(line));
  };
  let pending: string[] = [];
  let lastStepFailed = false;
  for (const line of exactGateOutputLines(masked)) {
    if (line.startsWith(FAILING_STEP_MARK)) {
      keep(failing, line, line);
      for (const output of pending) keep(failureOutput, output, output);
      pending = [];
      lastStepFailed = true;
    } else if (line.startsWith(PASSED_STEP_MARK)) {
      // Output printed after a failing step belongs to that step, up to the
      // next step mark, so it is compared rather than dropped.
      if (lastStepFailed) {
        for (const output of pending) keep(failureOutput, output, output);
      }
      const identity = stepIdentity(normaliseGateOutputLines(line).join(" "));
      keep(passed, identity, line);
      // Output from a successful step may genuinely differ on the new tree.
      pending = [];
      lastStepFailed = false;
    } else {
      pending.push(line);
      if (FAILURE_WORD.test(line)) keep(diagnostics, line, line);
    }
  }
  // A failing stage can print its diagnostic details after the stage marker.
  if (lastStepFailed) {
    for (const output of pending) keep(failureOutput, output, output);
  }
  return {
    failing: [...failing],
    passed: [...passed],
    diagnostics: [...diagnostics],
    failureOutput: [...failureOutput],
    display,
  };
}

/**
 * The redacted form of a comparison key, the only form a reason or a returned
 * line may print. Never the raw exact line.
 */
function shown(run: ClassifiedRun, key: string): string {
  return run.display.get(key) ?? redactSecrets(key);
}

/** Mask reported test counts, not digits that identify the step itself. */
function stepIdentity(line: string): string {
  return line.replace(/\b\d+(?=\s+(?:tests?|specs?|assertions?)\b)/gi, "N");
}

/**
 * Whether a failing `quality.sh` on the resolved tree is the failure the
 * default branch tip already has (Issue #5957). Fail closed: accepted only
 * when all of these hold.
 *
 * - The tip exits non-zero, with the same exit code as the resolved tree.
 * - The resolved tree has at least one `❌` failing-step line, and the tip has
 *   every one of them.
 * - The resolved tree has at least one failure diagnostic (an unmarked line
 *   with a failure word), and the tip has every one of them. A dropped test
 *   that prints its own `FAIL` line behind a shared `❌` label is refused here.
 * - Every line of the failing step's output must appear, exactly, in the
 *   tip's failing-step output too. Diagnostic details such as expected and
 *   received values need not contain a failure word. Successful-step logs
 *   are not compared.
 * - The resolved tree has at least one `✅` passed-step line, and has every
 *   passed step the tip has (compared by step identity, with durations and
 *   test counts masked, so a changed test count is the same step). A step
 *   that was not reached verified nothing.
 *
 * The `❌` failing-step lines, the failure diagnostics and the failing-step
 * output are compared exactly: only tree paths are masked, ANSI sequences are
 * stripped, whitespace is collapsed and `⏱` timing lines are dropped. No
 * duration is masked and no secret is redacted, so a changed value is a
 * different line. Secrets are redacted only in what is printed.
 *
 * @param merged - The resolved tree's run: its exit code, output and directory
 * @param tip - The default branch tip's run, in the same shape
 * @returns `accepted` with the resolved tree's failing-step and passed-step
 *   lines in redacted display form, or the redacted reason the failure is
 *   refused
 */
export function decideSharedQualityFailure(
  merged: { code: number; output: string; dir: string },
  tip: { code: number; output: string; dir: string },
):
  | { accepted: true; failing: string[]; passed: string[] }
  | { accepted: false; reason: string } {
  if (tip.code === 0) {
    return {
      accepted: false,
      reason:
        "the default branch tip passes quality.sh, so the resolution introduced the failure",
    };
  }
  if (merged.code !== tip.code) {
    return {
      accepted: false,
      reason:
        `the default branch tip exits ${tip.code} where the resolved tree exits ${merged.code}, so the failures differ`,
    };
  }
  const m = classifyRun(merged.output, merged.dir);
  const t = classifyRun(tip.output, tip.dir);
  if (m.failing.length === 0) {
    return { accepted: false, reason: "no ❌ failing-step line to compare" };
  }
  const tipFailing = new Set(t.failing);
  for (const line of m.failing) {
    if (!tipFailing.has(line)) {
      return {
        accepted: false,
        reason: `the resolved tree fails at '${
          shown(m, line)
        }', which the default branch tip does not`,
      };
    }
  }
  if (m.diagnostics.length === 0) {
    return {
      accepted: false,
      reason:
        "the resolved tree's output names no failure diagnostic beyond its ❌ step line, so the failure cannot be matched to the default branch tip's",
    };
  }
  const tipDiagnostics = new Set(t.diagnostics);
  for (const line of m.diagnostics) {
    if (!tipDiagnostics.has(line)) {
      return {
        accepted: false,
        reason: `the resolved tree reports '${
          shown(m, line)
        }', which the default branch tip does not`,
      };
    }
  }
  const tipFailureOutput = new Set(t.failureOutput);
  for (const line of m.failureOutput) {
    if (!tipFailureOutput.has(line)) {
      return {
        accepted: false,
        reason: `the resolved tree's failing-step output includes '${
          shown(m, line)
        }', which the default branch tip does not`,
      };
    }
  }
  if (m.passed.length === 0) {
    return {
      accepted: false,
      reason:
        "no ✅ step passed on the resolved tree before the shared failure, so nothing verified the resolution",
    };
  }
  // The passed keys are already step identities (durations and test counts masked).
  const mergedIdentities = new Set(m.passed);
  for (const identity of t.passed) {
    if (!mergedIdentities.has(identity)) {
      return {
        accepted: false,
        reason: `the default branch tip passes '${
          shown(t, identity)
        }', which the resolved tree did not reach or pass`,
      };
    }
  }
  return {
    accepted: true,
    failing: m.failing.map((line) => shown(m, line)),
    passed: m.passed.map((identity) => shown(m, identity)),
  };
}
// ---------------------------------------------------------------------------
// A failing Deno unit suite the default branch tip fails too (Issue #6358)
// ---------------------------------------------------------------------------

// deno-lint-ignore no-control-regex
const ANSI_SEQUENCE = /\x1b\[[0-9;]*m/g;

/**
 * Deno's line for a failed test: `<name> => ./<file>:<line>:<col>`, for every
 * extension `deno test` runs.
 */
const DENO_FAILED_TEST =
  /^(.+?) => (\.\/[^\s:]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)):\d+:\d+$/;

/** Deno's closing summary: `FAILED | 1 passed (2 steps) | 3 failed (7ms)`. */
const DENO_SUMMARY =
  /^(?:ok|FAILED) \| (\d+) passed\b.*?(?:\| (\d+) failed\b|$)/;

/** A stack frame line under a failed test's error. */
const STACK_FRAME = /^at\s/;

/** The tree directory as it is shown in a compared error line. */
const TREE_DIR_TOKEN = "<tree>";

/** A test module that failed outside any test (a top-level throw, say). */
const UNCAUGHT_MODULE_ERROR =
  /^(?:\S+ \(uncaught error\)|Uncaught error from \S+ FAILED)$/;

/** Output lines with ANSI sequences and surrounding space removed. */
function plainLines(output: string): string[] {
  return output.replace(ANSI_SEQUENCE, "").split("\n").map((line) =>
    line.replace(/\r$/, "").trim()
  );
}

/** What one `deno test` output says failed, read fail closed. */
interface DenoFailureReport {
  /** Each failed test, `<name> => <file>`, with its masked error lines. */
  errors: Map<string, string[]>;
  /** Why the output cannot be compared, when it cannot. */
  unreadable?: string;
  /** Tests the summary counts as passed. */
  passed: number;
}

/**
 * Read a `deno test` output (Issue #6358). The closing `FAILURES` list names
 * every failed test; each must parse, and their top-level tests must number
 * exactly the summary's failed count, so no failure goes unaccounted for. The
 * output must hold exactly one summary, so a task that ran a second suite, or
 * stopped before it, is not read as one run. Each failed test's error is its
 * whole block under `ERRORS`, up to the next failed test or the `FAILURES`
 * list, with stack frames and blank lines dropped and the tree directory
 * masked, so a `Caused by:` line or a further aggregated error is compared.
 */
function readDenoFailures(output: string, dir: string): DenoFailureReport {
  const lines = plainLines(output);
  const errors = new Map<string, string[]>();
  const fail = (unreadable: string): DenoFailureReport => ({
    errors,
    unreadable,
    passed: 0,
  });
  if (lines.some((line) => UNCAUGHT_MODULE_ERROR.test(line))) {
    return fail("a test module failed outside any test");
  }
  const summaries = lines.flatMap((line) => {
    const match = DENO_SUMMARY.exec(line);
    return match ? [match] : [];
  });
  if (summaries.length !== 1) {
    return fail(
      `the output holds ${summaries.length} test summaries, not one`,
    );
  }
  const summary = summaries[0]!;
  const passed = Number(summary[1]);
  const failedCount = Number(summary[2] ?? "0");
  const start = lines.lastIndexOf("FAILURES");
  if (start === -1) return fail("the output has no FAILURES list");
  const listed: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line === "") {
      if (listed.length === 0) continue;
      break;
    }
    const match = DENO_FAILED_TEST.exec(line);
    if (!match) return fail(`'${redactSecrets(line)}' is not a failed test`);
    listed.push(`${match[1]} => ${match[2]}`);
  }
  const topLevel = new Set(listed.map((key) => key.split(" ... ")[0]!));
  if (listed.length === 0 || topLevel.size !== failedCount) {
    return fail(
      `the FAILURES list names ${topLevel.size} test(s) where the summary ` +
        `counts ${failedCount}`,
    );
  }
  const mask = (line: string) => line.split(dir).join(TREE_DIR_TOKEN);
  for (const key of listed) errors.set(key, []);
  for (let i = 0; i < start; i++) {
    const match = DENO_FAILED_TEST.exec(lines[i] ?? "");
    if (!match) continue;
    const key = `${match[1]} => ${match[2]}`;
    const known = errors.get(key);
    if (known === undefined || known.length > 0) continue;
    for (let j = i + 1; j < start; j++) {
      const line = lines[j] ?? "";
      if (DENO_FAILED_TEST.test(line)) break;
      // Frames carry line numbers; the text between and after them (a
      // `Caused by:` line, a further aggregated error) is compared.
      if (line !== "" && !STACK_FRAME.test(line)) known.push(mask(line));
    }
  }
  return { errors, passed };
}

/**
 * The top-level names of the tests a `deno test` output says failed, for a
 * `--filter` that runs them on the default branch tip (Issue #6358). A failed
 * step is listed as `<test> ... <step>`; the filter names the test. Empty when
 * the output cannot be read fail closed.
 */
export function failedTopLevelTests(output: string): string[] {
  const report = readDenoFailures(output, "\0");
  if (report.unreadable !== undefined) return [];
  return [
    ...new Set(
      [...report.errors.keys()].map((key) =>
        key.split(" => ")[0]!.split(" ... ")[0]!
      ),
    ),
  ];
}

/**
 * Whether a unit-suite task's command is one plain `deno test` run (Issue
 * #6358): optional `NAME=value` assignments, then `deno test`, with no command
 * chained after it, no `--fail-fast` and no task dependencies. Only then does
 * one summary show that every test of the suite ran.
 */
export function isSingleDenoTestCommand(
  command: string,
  hasDependencies: boolean,
): boolean {
  if (hasDependencies) return false;
  if (/[;&|\n`]|\$\(/.test(command)) return false;
  if (/(?:^|\s)--fail-fast\b/.test(command)) return false;
  const words = command.trim().split(/\s+/);
  let i = 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!)) i++;
  return words[i] === "deno" && words[i + 1] === "test";
}

/**
 * Whether a failing Deno unit suite on the resolved tree fails only where the
 * default branch tip fails too (Issue #6358).
 *
 * A unit suite can fail on a host for a reason the merge did not bring: the
 * default branch's own tests need a native library that the repository's CI
 * builds in a setup step the gate does not repeat, and the host does not have
 * it. Every resolution was refused for that, three cycles in a row, and the
 * milestone was rolled back. The gate runs the same failing tests on the tip,
 * after the same CI warm-ups, and accepts the failure only when, fail closed:
 *
 * - each output holds one summary, its `FAILURES` list parses in full and
 *   accounts for the summary's failed count, and no test module failed
 *   outside a test;
 * - at least one test passed on the resolved tree, so something verified it;
 * - the tip's run fails, and every failed test of the tree failed on the tip
 *   too, in the same file, with the same error lines (its whole `ERRORS`
 *   block less stack frames, each tree directory masked).
 *
 * The caller also requires the task to be one plain `deno test` run
 * ({@link isSingleDenoTestCommand}), so the summary covers the whole suite.
 *
 * @param merged - The resolved tree's run: its output and the clone's root
 * @param tip - The default branch tip's run of the same tests, and its root
 * @returns `accepted` with the shared failure keys, or the reason it is refused
 */
export function decideSharedUnitSuiteFailure(
  merged: { output: string; dir: string },
  tip: { code: number; output: string; dir: string },
):
  | { accepted: true; failing: string[] }
  | { accepted: false; reason: string } {
  const m = readDenoFailures(merged.output, merged.dir);
  if (m.unreadable !== undefined) {
    return {
      accepted: false,
      reason: `the resolved tree's run cannot be compared: ${m.unreadable}`,
    };
  }
  if (m.passed === 0) {
    return {
      accepted: false,
      reason:
        "no test passed on the resolved tree, so nothing verified the resolution",
    };
  }
  if (tip.code === 0) {
    return {
      accepted: false,
      reason:
        "the failing tests pass on the default branch tip, so the resolution introduced the failure",
    };
  }
  const t = readDenoFailures(tip.output, tip.dir);
  if (t.unreadable !== undefined) {
    return {
      accepted: false,
      reason:
        `the default branch tip's run cannot be compared: ${t.unreadable}`,
    };
  }
  for (const [key, error] of m.errors) {
    const tipError = t.errors.get(key);
    if (tipError === undefined) {
      return {
        accepted: false,
        reason: `'${
          redactSecrets(key)
        }' fails on the resolved tree but not on the default branch tip`,
      };
    }
    if (tipError.join("\n") !== error.join("\n")) {
      return {
        accepted: false,
        reason: `'${
          redactSecrets(key)
        }' fails differently on the default branch tip`,
      };
    }
  }
  return { accepted: true, failing: [...m.errors.keys()].map(redactSecrets) };
}
