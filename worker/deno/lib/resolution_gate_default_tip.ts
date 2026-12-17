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
 * The acceptance is fail closed. Only a non-zero exit that matches the tip's
 * exit code, with every failing-step line of the resolved tree also present
 * on the tip, is accepted. A tip that passes means the resolution introduced
 * the failure, and a failure the gate cannot name is never accepted.
 *
 * The resolution is already committed as a merge commit when the gate runs,
 * so `HEAD^2` is the default branch side. The tip is checked out in a detached
 * worktree beside the clone, with hooks disabled, so no hook the checked-out
 * code could have planted runs as the worker.
 *
 * The worktree is beside the clone rather than inside it, so the tip's tools
 * cannot resolve modules or configuration from the resolved tree above them.
 * Beside the clone, the gate credential source cannot name its repository,
 * so the tip run is handed the resolved tree's directory as the one its
 * declared `quality_credentials` come from: the two runs being compared get
 * the same credentials.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { dirname } from "node:path";
import { runGitCommand } from "./git_timeout.ts";
import { normaliseGateOutputLines } from "./baseline_gate.ts";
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

/**
 * Run a task on the default branch tip, in a detached worktree that is removed
 * whatever happens (Issue #5957).
 *
 * @param repoDir - Root of the resolved clone, whose HEAD is the merge commit
 * @param step - The task to run; its `dir` is replaced by the worktree, and
 *   its credentials stay those of its own `dir` (or `credentialDir`)
 * @param timeoutMs - The budget left for the task
 * @param runner - Runs the task (the production spawner, or a test fake)
 * @returns The tip's result, or the reason no tip result could be had
 */
export async function runQualityScriptAtDefaultTip(
  repoDir: string,
  step: ResolutionTask,
  timeoutMs: number,
  runner: ResolutionTaskRunner,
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
    reason: "the default branch tip could not be prepared for quality.sh",
  };
  try {
    tmp = await Deno.makeTempDir({
      dir: dirname(repoDir),
      prefix: ".vibe-default-tip-",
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
          `out for quality.sh${detail ? `: ${detail}` : ""}`,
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
          reason: `quality.sh could not be run on the default branch tip: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    }
  } catch (err) {
    outcome = {
      ok: false,
      reason: `the default branch tip could not be prepared for quality.sh: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  } finally {
    cleanupError = await removeTipWorktree(repoDir, tmp, registered);
  }
  return cleanupError === undefined ? outcome : { ...outcome, cleanupError };
}

/**
 * Remove the tip worktree and its directory, then prune git's record of it.
 * Only `NotFound` is tolerated when removing the directory; any other failure
 * is returned, so the caller reports it rather than leaving it silent.
 *
 * @returns The cleanup failures joined into one line, or `undefined` when
 *   everything was removed
 */
async function removeTipWorktree(
  repoDir: string,
  tmp: string | undefined,
  registered: boolean,
): Promise<string | undefined> {
  if (tmp === undefined) return undefined;
  const problems: string[] = [];
  if (registered) {
    const removed = await runGitCommand(
      ["worktree", "remove", "--force", tmp],
      { cwd: repoDir },
    );
    if (!removed.ok) {
      problems.push(`git worktree remove failed: ${removed.error.message}`);
    } else if (removed.value.code !== 0) {
      problems.push(
        `git worktree remove failed (exit ${removed.value.code}): ${removed.value.stderr.trim()}`,
      );
    }
  }
  try {
    await Deno.remove(tmp, { recursive: true });
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) {
      problems.push(
        `could not remove ${tmp}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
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
 * The failing-step lines of a gate run, with the tree's own path masked, so
 * the resolved tree and the default branch tip compare by content.
 *
 * Every occurrence of the tree's directory, and of its real path when that
 * differs, becomes `<tree>`. The output then goes through
 * {@link normaliseGateOutputLines}, which masks secrets, ANSI sequences and
 * durations. The lines carrying a failing-step mark are kept, de-duplicated,
 * in order.
 *
 * @param output - The gate's combined output
 * @param treeDir - The directory the task ran in
 * @returns The failing-step lines, in order, without repeats
 */
export function failingStepLines(output: string, treeDir: string): string[] {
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
  const lines = normaliseGateOutputLines(masked).filter((line) =>
    line.includes(FAILING_STEP_MARK)
  );
  return [...new Set(lines)];
}

/**
 * Whether a failing `quality.sh` on the resolved tree is the failure the
 * default branch tip already has (Issue #5957). Fail closed: accepted only
 * when the exit codes match, the resolved tree names at least one failing
 * step, and every one of those steps is also named by the tip.
 *
 * @param merged - The resolved tree's run: its exit code, output and directory
 * @param tip - The default branch tip's run, in the same shape
 * @returns `accepted` with the resolved tree's failing-step lines, or the
 *   reason the failure is refused
 */
export function decideSharedQualityFailure(
  merged: { code: number; output: string; dir: string },
  tip: { code: number; output: string; dir: string },
):
  | { accepted: true; lines: string[] }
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
  const lines = failingStepLines(merged.output, merged.dir);
  if (lines.length === 0) {
    return { accepted: false, reason: "no ❌ failing-step line to compare" };
  }
  const tipLines = new Set(failingStepLines(tip.output, tip.dir));
  for (const line of lines) {
    if (!tipLines.has(line)) {
      return {
        accepted: false,
        reason:
          `the resolved tree fails at '${line}', which the default branch tip does not`,
      };
    }
  }
  return { accepted: true, lines };
}
