/**
 * `trialMergeAtReviewedHead` confirms the trial merged the base commit the
 * delivered-fix check cleared (Issue #5691). Real git decides which commit
 * `refs/remotes/origin/<base>` names; the guard itself is a pass-through.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import { git, head, withTempDir } from "./support/delivered_fix_fixture.ts";
import { trialMergeAtReviewedHead } from "../lib/git_pull.ts";

const HEAD_SHA = "a".repeat(40);

const clears = () => Promise.resolve({ ok: true as const });

/** A repository whose `origin/main` has moved from `cleared` to `moved`. */
async function repoWithMovedBase(dir: string) {
  await git(dir, ["init", "-q"]);
  await Deno.writeTextFile(`${dir}/a.txt`, "one\n");
  await git(dir, ["add", "."]);
  await git(dir, [
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.test",
    "commit",
    "-q",
    "-m",
    "cleared",
  ]);
  const cleared = await head(dir);
  await Deno.writeTextFile(`${dir}/a.txt`, "two\n");
  await git(dir, [
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.test",
    "commit",
    "-q",
    "-am",
    "delivered while the trial ran",
  ]);
  const moved = await head(dir);
  return { cleared, moved };
}

const trial = (dir: string, baseSha: string) =>
  trialMergeAtReviewedHead("feature", "main", HEAD_SHA, {
    cwd: dir,
    check: clears,
    readHead: () => Promise.resolve(HEAD_SHA),
    baseSha,
  });

Deno.test("Issue #5691: a trial whose origin base is the cleared commit passes", async () => {
  await withTempDir(async (dir) => {
    const { cleared } = await repoWithMovedBase(dir);
    await git(dir, ["update-ref", "refs/remotes/origin/main", cleared]);

    assertEquals(await trial(dir, cleared), { ok: true });
  });
});

Deno.test("Issue #5691: a trial whose origin base moved past the cleared commit is retryable", async () => {
  await withTempDir(async (dir) => {
    const { cleared, moved } = await repoWithMovedBase(dir);
    await git(dir, ["update-ref", "refs/remotes/origin/main", moved]);

    assertEquals(await trial(dir, cleared), {
      ok: false,
      detail: "PR base changed before trial",
      retryable: true,
    });
  });
});

Deno.test("Issue #5691: a trial with no origin base ref could not run and is retryable", async () => {
  await withTempDir(async (dir) => {
    const { cleared } = await repoWithMovedBase(dir);

    const result = await trial(dir, cleared);

    assertEquals(result.ok, false);
    if (result.ok) return;
    assertEquals(result.retryable, true);
    assertStringIncludes(result.detail, "trial merge could not run");
  });
});
