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
 * {@link decideSharedUnitSuiteFailure} (Issue #6351): only its failing tests
 * are run on the tip, and each must fail there in the same file with the same
 * error lines.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { basename, dirname } from "node:path";
import { runGitCommand } from "./git_timeout.ts";
import { targetDirRemovalAsAccount } from "./heavy_build_gate.ts";
import { UNTRUSTED_USER } from "./untrusted_command_env.ts";
import {
  exactGateOutputLines,
  normaliseGateOutputLines,
} from "./baseline_gate.ts";
import { redactSecrets } from "./secret_redaction.ts";
import { denoTestFailureKeys, hasUncaughtError } from "./deno_test_baseline.ts";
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
  /** How the task is named in a reason; a Deno unit suite passes its own (Issue #6351). */
  label = "quality.sh",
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
        const result = await runner({
          ...step,
          dir: tmp,
          credentialDir: step.credentialDir ?? step.dir,
          timeoutMs,
        });
        outcome = { ok: true, sha, dir: tmp, result };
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
// A failing Deno unit suite the default branch tip fails too (Issue #6351)
// ---------------------------------------------------------------------------

// deno-lint-ignore no-control-regex
const ANSI_SEQUENCE = /\x1b\[[0-9;]*m/g;

/** Deno's line for a failed test: `<name> => ./<file>:<line>:<col>`. */
const DENO_FAILED_TEST = /^(.+?) => (\.\/[^\s:]+\.ts):\d+:\d+$/;

/** A stack frame line under a failed test's error. */
const STACK_FRAME = /^at\s/;

/** The tree directory as it is shown in a compared error line. */
const TREE_DIR_TOKEN = "<tree>";

/**
 * Each failed test of a `deno test` output, keyed `<name> => <file>` (the line
 * and column dropped), with the error Deno printed for it under `ERRORS`: the
 * lines after the test's line up to its first stack frame, blank lines
 * dropped and the tree directory masked. The `FAILURES` list repeats the keys
 * with no error after them, so a key keeps the first error it was given.
 */
function denoFailureErrors(
  output: string,
  dir: string,
): Map<string, string[]> {
  const lines = output.replace(ANSI_SEQUENCE, "").split("\n").map((line) =>
    line.replace(/\r$/, "").trim()
  );
  const mask = (line: string) => line.split(dir).join(TREE_DIR_TOKEN);
  const errors = new Map<string, string[]>();
  for (let i = 0; i < lines.length; i++) {
    const match = DENO_FAILED_TEST.exec(lines[i] ?? "");
    if (!match) continue;
    const key = `${match[1]} => ${match[2]}`;
    const error: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j] ?? "";
      if (DENO_FAILED_TEST.test(line) || STACK_FRAME.test(line)) break;
      if (line === "FAILURES" || line === "ERRORS") break;
      if (line !== "") error.push(mask(line));
    }
    const known = errors.get(key);
    if (known === undefined || known.length === 0) errors.set(key, error);
  }
  return errors;
}

/**
 * The top-level names of the tests a `deno test` output says failed, for a
 * `--filter` that runs them on the default branch tip (Issue #6351). A failed
 * step is listed as `<test> ... <step>`; the filter names the test.
 */
export function failedTopLevelTests(output: string): string[] {
  return [
    ...new Set(
      [...denoTestFailureKeys(output)].map((key) =>
        key.split(" => ")[0]!.split(" ... ")[0]!
      ),
    ),
  ];
}

/**
 * Whether a failing Deno unit suite on the resolved tree fails only where the
 * default branch tip fails too (Issue #6351).
 *
 * A unit suite can fail on a host for a reason the merge did not bring: the
 * default branch's own tests need a native library that the repository's CI
 * builds in a step the gate does not repeat, and the host does not have it.
 * Every resolution was refused for that, three cycles in a row, and the
 * milestone was rolled back. The gate runs the same failing tests on the tip
 * and accepts the failure only when, fail closed:
 *
 * - the resolved tree's output names at least one failed test, and no test
 *   module failed outside a test;
 * - the tip's run fails, and no test module failed outside a test there;
 * - every failed test of the tree failed on the tip too, in the same file,
 *   with the same error lines (the text between the test's line and its first
 *   stack frame, each tree directory masked).
 *
 * The tests that passed on the tree verified it. The shared failures did not
 * verify anything, so the caller leaves them to the milestone PR's CI.
 *
 * @param merged - The resolved tree's run: its output and directory
 * @param tip - The default branch tip's run of the same tests
 * @returns `accepted` with the shared failure keys, or the reason it is refused
 */
export function decideSharedUnitSuiteFailure(
  merged: { output: string; dir: string },
  tip: { code: number; output: string; dir: string },
):
  | { accepted: true; failing: string[] }
  | { accepted: false; reason: string } {
  if (hasUncaughtError(merged.output)) {
    return {
      accepted: false,
      reason:
        "a test module failed outside any test, so the failure cannot be matched to the default branch tip's",
    };
  }
  const m = denoFailureErrors(merged.output, merged.dir);
  if (m.size === 0) {
    return {
      accepted: false,
      reason:
        "the output names no failed test, so the failure cannot be matched to the default branch tip's",
    };
  }
  if (tip.code === 0) {
    return {
      accepted: false,
      reason:
        "the failing tests pass on the default branch tip, so the resolution introduced the failure",
    };
  }
  if (hasUncaughtError(tip.output)) {
    return {
      accepted: false,
      reason:
        "a test module failed outside any test on the default branch tip, so the failures cannot be matched",
    };
  }
  const t = denoFailureErrors(tip.output, tip.dir);
  for (const [key, error] of m) {
    const tipError = t.get(key);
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
  return { accepted: true, failing: [...m.keys()].map(redactSecrets) };
}
