/**
 * Tests for lane_worktree.ts — per-lane worktrees off the shared clone
 * (Issue #394).
 *
 * Real git repositories throughout: the point of the module is that another
 * lane can no longer move `HEAD`, the index or the working tree underneath
 * the lane that is working, and only real git can demonstrate that.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { setupRepo } from "../commands/git_operations.ts";
import { createFeatureBranchFromBase } from "../lib/git_branch.ts";
import {
  detachLaneWorktreeHead,
  ensureLaneWorktree,
  isInvalidHeadReference,
  LANE_WORKTREE_ROOT,
  laneWorktreeHoldingBranch,
  laneWorktreePath,
  PR_BRANCH_UPDATE_LANE_ID,
  worktreeAddFailureDetail,
} from "../lib/lane_worktree.ts";
import { runGitCommand } from "../lib/git_timeout.ts";
import { runFixtureGit } from "./support/no_host_git_config.ts";
import { isReservedWorkRootEntry } from "../lib/work_root_reserved.ts";

/** A clone with one commit on `main`, plus a feature branch on origin. */
async function setupClone(): Promise<{ workDir: string; repoPath: string }> {
  const raw = await Deno.makeTempDir({ prefix: "lane_worktree_" });
  const workDir = await Deno.realPath(raw);
  const remotePath = `${workDir}/remote.git`;
  const repoPath = `${workDir}/demo`;

  await Deno.mkdir(remotePath, { recursive: true });
  await runFixtureGit(["init", "--bare"], { cwd: remotePath });
  await runFixtureGit(["symbolic-ref", "HEAD", "refs/heads/main"], {
    cwd: remotePath,
  });
  await runFixtureGit(["clone", remotePath, repoPath], { cwd: workDir });
  await runFixtureGit(["config", "user.email", "test@example.com"], {
    cwd: repoPath,
  });
  await runFixtureGit(["config", "user.name", "Test User"], { cwd: repoPath });
  await Deno.writeTextFile(`${repoPath}/base.txt`, "base\n");
  await runFixtureGit(["add", "."], { cwd: repoPath });
  await runFixtureGit(["commit", "-m", "initial"], { cwd: repoPath });
  await runFixtureGit(["push", "origin", "main"], { cwd: repoPath });
  // A clone of a non-empty remote gets `origin/HEAD` from `git clone`; this
  // fixture cloned while the remote was still empty, so set it the same way
  // a real clone has it — the default-branch resolver reads it (Issue #3630).
  await runFixtureGit(
    ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
    { cwd: repoPath },
  );

  return { workDir, repoPath };
}

async function head(cwd: string): Promise<string> {
  const result = await runFixtureGit(["rev-parse", "HEAD"], { cwd });
  return result.ok ? result.value.stdout.trim() : "";
}

Deno.test("laneWorktreePath - lands under the reserved work-root directory", () => {
  const path = laneWorktreePath("/work", "owner/demo", "pr-branch-update");
  assertEquals(path, `/work/${LANE_WORKTREE_ROOT}/pr-branch-update/demo`);
});

Deno.test("the lane worktree root is reserved, so housekeeping sweeps leave it alone", () => {
  assertEquals(isReservedWorkRootEntry(LANE_WORKTREE_ROOT), true);
});

Deno.test("laneWorktreePath - refuses a path segment that escapes the work root", () => {
  let message = "";
  try {
    laneWorktreePath("/work", "owner/..", PR_BRANCH_UPDATE_LANE_ID);
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }
  assertStringIncludes(message, "unsafe repo segment");

  let laneMessage = "";
  try {
    laneWorktreePath("/work", "owner/demo", "../escape");
  } catch (err) {
    laneMessage = err instanceof Error ? err.message : String(err);
  }
  assertStringIncludes(laneMessage, "unsafe lane id");
});

Deno.test("ensureLaneWorktree - creates a detached worktree sharing the clone's objects", async () => {
  const { workDir, repoPath } = await setupClone();
  try {
    const result = await ensureLaneWorktree({
      workDir,
      repo: "owner/demo",
      laneId: PR_BRANCH_UPDATE_LANE_ID,
      repoPath,
    });

    assert(result.ok, `expected a worktree: ${!result.ok && result.error}`);
    if (!result.ok) return;

    assertEquals(
      result.value,
      `${workDir}/${LANE_WORKTREE_ROOT}/${PR_BRANCH_UPDATE_LANE_ID}/demo`,
    );
    // Same commit, own HEAD, and no branch claimed.
    assertEquals(await head(result.value), await head(repoPath));
    const symbolic = await runFixtureGit(
      ["symbolic-ref", "--quiet", "HEAD"],
      { cwd: result.value },
    );
    assert(
      symbolic.ok && symbolic.value.code !== 0,
      "the lane worktree must start detached",
    );
    // No second object store: the worktree links back to the clone.
    const commonDir = await runFixtureGit(
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { cwd: result.value },
    );
    assert(commonDir.ok && commonDir.value.code === 0);
    assertEquals(
      await Deno.realPath(commonDir.value.stdout.trim()),
      await Deno.realPath(`${repoPath}/.git`),
    );
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("ensureLaneWorktree - reuses an existing worktree instead of recreating it", async () => {
  const { workDir, repoPath } = await setupClone();
  try {
    const first = await ensureLaneWorktree({
      workDir,
      repo: "owner/demo",
      laneId: PR_BRANCH_UPDATE_LANE_ID,
      repoPath,
    });
    assert(first.ok);
    if (!first.ok) return;

    // A marker file survives only if the directory was not recreated.
    await Deno.writeTextFile(`${first.value}/.lane-marker`, "kept\n");

    const second = await ensureLaneWorktree({
      workDir,
      repo: "owner/demo",
      laneId: PR_BRANCH_UPDATE_LANE_ID,
      repoPath,
    });
    assert(second.ok);
    if (!second.ok) return;
    assertEquals(second.value, first.value);
    assertEquals(
      await Deno.readTextFile(`${first.value}/.lane-marker`),
      "kept\n",
    );
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("ensureLaneWorktree - the lane's checkout does not move the shared clone's HEAD or tree (Issue #394)", async () => {
  const { workDir, repoPath } = await setupClone();
  try {
    // The shared clone stands in for an issue slot mid-run: on its own
    // branch, with uncommitted work in the tree.
    await runFixtureGit(["checkout", "-b", "issue-1-slot-work"], {
      cwd: repoPath,
    });
    await Deno.writeTextFile(`${repoPath}/base.txt`, "slot edit in progress\n");

    const worktree = await ensureLaneWorktree({
      workDir,
      repo: "owner/demo",
      laneId: PR_BRANCH_UPDATE_LANE_ID,
      repoPath,
    });
    assert(worktree.ok);
    if (!worktree.ok) return;

    // The lane does what the branch-update pass does: create and check out a
    // PR branch, commit, and move on.
    await runFixtureGit(["checkout", "-b", "issue-2-pr-branch"], {
      cwd: worktree.value,
    });
    await Deno.writeTextFile(`${worktree.value}/lane.txt`, "lane work\n");
    await runFixtureGit(["add", "."], { cwd: worktree.value });
    await runFixtureGit(
      [
        "-c",
        "user.email=lane@example.com",
        "-c",
        "user.name=Lane",
        "commit",
        "-m",
        "lane commit",
      ],
      { cwd: worktree.value },
    );

    // The slot's branch, HEAD and uncommitted edit are all untouched.
    const branch = await runFixtureGit(
      ["rev-parse", "--abbrev-ref", "HEAD"],
      { cwd: repoPath },
    );
    assert(branch.ok);
    assertEquals(branch.value.stdout.trim(), "issue-1-slot-work");
    assertEquals(
      await Deno.readTextFile(`${repoPath}/base.txt`),
      "slot edit in progress\n",
    );
    // And the lane's file never appeared in the slot's working tree.
    let laneFileLeaked = true;
    try {
      await Deno.stat(`${repoPath}/lane.txt`);
    } catch {
      laneFileLeaked = false;
    }
    assertEquals(laneFileLeaked, false);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("detachLaneWorktreeHead - frees the branch the lane had checked out", async () => {
  const { workDir, repoPath } = await setupClone();
  try {
    const worktree = await ensureLaneWorktree({
      workDir,
      repo: "owner/demo",
      laneId: PR_BRANCH_UPDATE_LANE_ID,
      repoPath,
    });
    assert(worktree.ok);
    if (!worktree.ok) return;

    await runFixtureGit(["checkout", "-b", "issue-3-held"], {
      cwd: worktree.value,
    });
    // While the lane holds it, the shared clone cannot check the branch out.
    const blocked = await runFixtureGit(["checkout", "issue-3-held"], {
      cwd: repoPath,
    });
    assert(blocked.ok && blocked.value.code !== 0);

    assertEquals(await detachLaneWorktreeHead(worktree.value), true);

    const allowed = await runFixtureGit(["checkout", "issue-3-held"], {
      cwd: repoPath,
    });
    assert(
      allowed.ok && allowed.value.code === 0,
      `the branch should be free once the lane detaches: ${
        allowed.ok ? allowed.value.stderr : allowed.error.message
      }`,
    );
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("ensureLaneWorktree - fails loud when the clone is not a repository", async () => {
  const raw = await Deno.makeTempDir({ prefix: "lane_worktree_bad_" });
  const workDir = await Deno.realPath(raw);
  try {
    await Deno.mkdir(`${workDir}/demo`, { recursive: true });
    const result = await ensureLaneWorktree({
      workDir,
      repo: "owner/demo",
      laneId: PR_BRANCH_UPDATE_LANE_ID,
      repoPath: `${workDir}/demo`,
    });
    assertEquals(result.ok, false);
    if (!result.ok) {
      assertStringIncludes(result.error.message, "owner/demo");
    }
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// Orphaned target directory (Issue #1561)
//
// `git worktree add` refuses a path that already exists as a directory, and
// `--force` does not override that — it overrides an already-checked-out
// branch and an already-registered path, not a stray directory. `worktree
// prune` does not help either: it drops administration for worktrees whose
// directory has *gone*, and this directory has not gone.
//
// So a leftover directory — a container killed mid-run, or a shared clone
// recreated underneath its linked worktrees — wedges the lane permanently.
// Every cycle dies in phase `setup` within a minute, releases the claim with
// no PR, and leaves the same issue for the next cycle to fail on identically.
// ---------------------------------------------------------------------------

Deno.test("ensureLaneWorktree - clears an orphaned directory at the target path (Issue #1561)", async () => {
  const { workDir, repoPath } = await setupClone();
  try {
    const path = laneWorktreePath(workDir, "owner/demo", "s2");
    // A directory left behind by a killed container: no git administration
    // anywhere, just files sitting where the worktree needs to go.
    await Deno.mkdir(path, { recursive: true });
    await Deno.writeTextFile(`${path}/leftover.txt`, "from a killed run\n");

    const result = await ensureLaneWorktree({
      workDir,
      repo: "owner/demo",
      laneId: "s2",
      repoPath,
    });

    assertEquals(result.ok, true, JSON.stringify(result));
    if (result.ok) {
      assertEquals(result.value, path);
      // A real, linked worktree — not the stale directory left in place.
      const inside = await runFixtureGit(
        ["rev-parse", "--is-inside-work-tree"],
        { cwd: path },
      );
      assert(inside.ok && inside.value.stdout.trim() === "true");
      assertEquals(await head(path), await head(repoPath));
      // The stale content is gone, so the lane does not inherit it.
      await assertRejects(() => Deno.stat(`${path}/leftover.txt`));
    }
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("ensureLaneWorktree - recovers when the shared clone was recreated under the worktree (Issue #1561)", async () => {
  const { workDir, repoPath } = await setupClone();
  try {
    const path = laneWorktreePath(workDir, "owner/demo", "s2");
    const first = await ensureLaneWorktree({
      workDir,
      repo: "owner/demo",
      laneId: "s2",
      repoPath,
    });
    assertEquals(first.ok, true);

    // The clone is re-made, so the worktree's `.git` file points at
    // administration that no longer exists. `rev-parse` in the worktree now
    // fails outright — it is neither a valid worktree nor an empty path.
    await Deno.remove(`${repoPath}/.git/worktrees`, { recursive: true });

    const second = await ensureLaneWorktree({
      workDir,
      repo: "owner/demo",
      laneId: "s2",
      repoPath,
    });

    assertEquals(second.ok, true, JSON.stringify(second));
    if (second.ok) {
      const inside = await runFixtureGit(
        ["rev-parse", "--is-inside-work-tree"],
        { cwd: path },
      );
      assert(inside.ok && inside.value.stdout.trim() === "true");
    }
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("worktreeAddFailureDetail - leads with the cause, not git's preamble (Issue #1561)", () => {
  // Exactly what `git worktree add --detach --force <existing-dir> HEAD`
  // writes to stderr, reproduced against real git.
  const stderr = [
    "Preparing worktree (detached HEAD 698531e)",
    "fatal: '/home/vibe/auto-issue-work/worktrees/s2/NEAT-AI-core' already exists",
  ].join("\n");

  const detail = worktreeAddFailureDetail({
    ok: true,
    value: { code: 128, stdout: "", stderr },
  });

  // The preamble is what truncation left behind on Issue #1561; the `fatal:`
  // is the half that says what to do.
  assertEquals(detail.includes("Preparing worktree"), false);
  assertStringIncludes(detail, "already exists");
});

Deno.test("worktreeAddFailureDetail - falls back to the exit code when git said nothing", () => {
  assertEquals(
    worktreeAddFailureDetail({
      ok: true,
      value: {
        code: 128,
        stdout: "",
        stderr: "Preparing worktree (detached HEAD 698531e)\n",
      },
    }),
    "exit 128",
  );
});

Deno.test("worktreeAddFailureDetail - keeps every line git wrote bar the preamble", () => {
  const detail = worktreeAddFailureDetail({
    ok: true,
    value: {
      code: 128,
      stdout: "",
      stderr: [
        "Preparing worktree (detached HEAD 698531e)",
        "warning: something unfamiliar",
        "fatal: could not create directory",
      ].join("\n"),
    },
  });
  assertStringIncludes(detail, "warning: something unfamiliar");
  assertStringIncludes(detail, "fatal: could not create directory");
});

// ---------------------------------------------------------------------------
// laneWorktreeHoldingBranch (Issue #1564, Issue #1677)
// ---------------------------------------------------------------------------

Deno.test("laneWorktreeHoldingBranch - names the lane worktree git says holds the branch", () => {
  assertEquals(
    laneWorktreeHoldingBranch(
      "fatal: 'issue-171-fix' is already used by worktree at " +
        "'/home/vibe/auto-issue-work/worktrees/s1/NEAT-AI-Ockham'",
    ),
    "/home/vibe/auto-issue-work/worktrees/s1/NEAT-AI-Ockham",
  );
});

Deno.test("laneWorktreeHoldingBranch - only a <work root>/worktrees/<lane>/<repo> path qualifies", () => {
  // A developer's own worktree: reported, never wrenched away.
  assertEquals(
    laneWorktreeHoldingBranch(
      "fatal: 'x' is already used by worktree at '/home/dev/checkouts/NEAT-AI-Ockham'",
    ),
    undefined,
  );
  // The lane root in the wrong position does not qualify either.
  assertEquals(
    laneWorktreeHoldingBranch(
      `fatal: 'x' is already used by worktree at '/work/${LANE_WORKTREE_ROOT}/demo'`,
    ),
    undefined,
  );
  // The path the module itself builds does.
  const own = laneWorktreePath("/work", "owner/demo", "s2");
  assertEquals(
    laneWorktreeHoldingBranch(
      `fatal: 'x' is already used by worktree at '${own}'`,
    ),
    own,
  );
});

Deno.test("laneWorktreeHoldingBranch - any other refusal is not a held branch", () => {
  assertEquals(laneWorktreeHoldingBranch(""), undefined);
  assertEquals(
    laneWorktreeHoldingBranch(
      "error: pathspec 'issue-1' did not match any file(s) known to git",
    ),
    undefined,
  );
});

Deno.test("detachLaneWorktreeHead - detaches through the runner it is given (Issue #1677)", async () => {
  const calls: { args: string[]; cwd?: string }[] = [];
  const run = ((args: string[], options?: { cwd?: string }) => {
    calls.push({ args, cwd: options?.cwd });
    return Promise.resolve({
      ok: true as const,
      value: { code: 0, stdout: "", stderr: "" },
    });
  }) as unknown as typeof runGitCommand;

  assertEquals(
    await detachLaneWorktreeHead("/work/worktrees/s1/demo", run),
    true,
  );
  assertEquals(calls, [
    { args: ["checkout", "--detach"], cwd: "/work/worktrees/s1/demo" },
  ]);
});

Deno.test("ensureLaneWorktree - heals a clone whose HEAD dangles and retries once (Issue #3630)", async () => {
  const { workDir, repoPath } = await setupClone();
  try {
    // Milestone sync leaves the clone's HEAD on a branch that later goes;
    // the symref then dangles and every worktree add fails permanently.
    await runFixtureGit(
      ["symbolic-ref", "HEAD", "refs/heads/gone-branch"],
      { cwd: repoPath },
    );

    const result = await ensureLaneWorktree({
      workDir,
      repo: "owner/demo",
      laneId: "s2",
      repoPath,
    });

    assertEquals(result.ok, true, JSON.stringify(result));
    if (result.ok) {
      const inside = await runFixtureGit(
        ["rev-parse", "--is-inside-work-tree"],
        { cwd: result.value },
      );
      assert(inside.ok && inside.value.stdout.trim() === "true");
      // The clone's HEAD is healed to the default branch, not left dangling.
      const healed = await runFixtureGit(["symbolic-ref", "HEAD"], {
        cwd: repoPath,
      });
      assert(healed.ok);
      assertEquals(healed.value.stdout.trim(), "refs/heads/main");
    }
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("ensureLaneWorktree - a worktree add failure that is not a dangling HEAD is not healed (Issue #3630)", async () => {
  const { workDir, repoPath } = await setupClone();
  try {
    const result = await ensureLaneWorktree({
      workDir,
      repo: "owner/demo",
      laneId: "s2",
      repoPath: `${repoPath}/missing`,
    });

    assertEquals(result.ok, false);
    if (!result.ok) {
      // The failure is reported as today; nothing about the clone is healed.
      assert(
        !result.error.message.includes("heal"),
        `a non-HEAD failure must not claim a heal: ${result.error.message}`,
      );
    }
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("isInvalidHeadReference - matches both git wordings for a dangling HEAD (Issue #3630)", () => {
  const refused = (stderr: string) => ({
    ok: true as const,
    value: { code: 1, stdout: "", stderr },
  });
  // The container's git: a fatal refusal naming the ref.
  assert(isInvalidHeadReference(refused(
    "Preparing worktree (detached HEAD)\nfatal: invalid reference: HEAD\n",
  )));
  // Newer git versions: a warning with the exit still failing.
  assert(isInvalidHeadReference(refused(
    "Preparing worktree (detached HEAD)\nwarning: HEAD points to an invalid (or orphaned) reference.\n",
  )));
  // An unrelated refusal is not a dangling HEAD.
  assert(
    !isInvalidHeadReference(refused(
      "fatal: 'owner/demo' is already checked out at '/other/path'\n",
    )),
  );
});

/** Leave an `index.lock` in `gitDir` whose age is `ageMs`. */
async function leaveIndexLock(gitDir: string, ageMs: number): Promise<string> {
  const lock = `${gitDir}/index.lock`;
  await Deno.writeTextFile(lock, "");
  const at = new Date(Date.now() - ageMs);
  await Deno.utime(lock, at, at);
  return lock;
}

const HOUR_MS = 60 * 60 * 1000;

Deno.test("ensureLaneWorktree - a lane whose last run was stopped mid-git can create its feature branch (Issue #6166)", async () => {
  const { workDir, repoPath } = await setupClone();
  try {
    const request = { workDir, repo: "owner/demo", laneId: "s2", repoPath };
    const first = await ensureLaneWorktree(request);
    assert(first.ok);
    const lock = await leaveIndexLock(
      `${repoPath}/.git/worktrees/demo`,
      HOUR_MS,
    );

    const again = await ensureLaneWorktree(request);
    assert(again.ok);
    const branch = await createFeatureBranchFromBase("issue-1-x", "main", {
      cwd: again.value,
    });
    assert(branch.ok, branch.ok ? "" : branch.error.message);
    const current = await runFixtureGit(["branch", "--show-current"], {
      cwd: again.value,
    });
    assert(current.ok);
    assertEquals(current.value.stdout.trim(), "issue-1-x");
    await assertRejects(() => Deno.stat(lock), Deno.errors.NotFound);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("ensureLaneWorktree - a fresh index.lock may belong to a running git and is kept (Issue #6166)", async () => {
  const { workDir, repoPath } = await setupClone();
  try {
    const request = { workDir, repo: "owner/demo", laneId: "s2", repoPath };
    assert((await ensureLaneWorktree(request)).ok);
    const lock = await leaveIndexLock(`${repoPath}/.git/worktrees/demo`, 0);

    assert((await ensureLaneWorktree(request)).ok);
    assert((await Deno.stat(lock)).isFile);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("ensureLaneWorktree - another lane's index.lock is not touched (Issue #6166)", async () => {
  const { workDir, repoPath } = await setupClone();
  try {
    const base = { workDir, repo: "owner/demo", repoPath };
    assert((await ensureLaneWorktree({ ...base, laneId: "s1" })).ok);
    const second = await ensureLaneWorktree({ ...base, laneId: "s2" });
    assert(second.ok);
    const lock = await leaveIndexLock(
      `${repoPath}/.git/worktrees/demo`,
      HOUR_MS,
    );

    assert((await ensureLaneWorktree({ ...base, laneId: "s2" })).ok);
    assert((await Deno.stat(lock)).isFile);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("setupRepo - an abandoned index.lock in the shared clone is cleared (Issue #6166)", async () => {
  const { workDir, repoPath } = await setupClone();
  try {
    const lock = await leaveIndexLock(`${repoPath}/.git`, HOUR_MS);
    const result = await setupRepo("owner/demo", workDir);
    assert(result.success, result.message);
    await assertRejects(() => Deno.stat(lock), Deno.errors.NotFound);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});
