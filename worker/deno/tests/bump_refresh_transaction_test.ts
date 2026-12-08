/** Production dependency refresh transactions (Issue #5751). */
import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { runBumpDeps } from "../lib/bump_deps.ts";
import { createBumpDepsRuntimeDeps } from "../lib/phases/bump_deps_phase.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import { detectFailureCategory } from "../lib/failure_diagnosis.ts";

import {
  NO_HOST_GIT_CONFIG,
  NO_HOST_HOOKS_ARGS,
  runFixtureGit,
} from "./support/no_host_git_config.ts";

const ORIGINAL = '{"imports":{"chalk":"npm:chalk@5.0.0"}}\n';
const DELIBERATE = '{"imports":{"chalk":"npm:chalk@5.5.0"}}\n';
const BUMPED = '{"imports":{"chalk":"npm:chalk@5.6.2"}}\n';
const NOW = new Date("2026-12-07T00:00:00Z");

async function withRefreshRepo(
  script: string,
  run: (
    dir: string,
    git: (...args: string[]) => Promise<string>,
  ) => Promise<void>,
) {
  const dir = await Deno.makeTempDir({ prefix: "bump-transaction-" });
  const git = async (...args: string[]) => {
    const out = await new Deno.Command("git", {
      args: [...NO_HOST_HOOKS_ARGS, ...args],
      cwd: dir,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      clearEnv: true,
      env: {
        ...NO_HOST_GIT_CONFIG,
        PATH: Deno.env.get("PATH") ?? "",
        GIT_AUTHOR_NAME: "test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
    }).output();
    if (!out.success) throw new Error(new TextDecoder().decode(out.stderr));
    return new TextDecoder().decode(out.stdout).trim();
  };
  try {
    await git("init", "-q");
    await git("config", "user.name", "test");
    await git("config", "user.email", "test@example.invalid");
    await Deno.writeTextFile(`${dir}/deno.json`, ORIGINAL);
    await Deno.writeTextFile(
      `${dir}/bump-deps.sh`,
      `#!/bin/bash\nset -euo pipefail\n${script}\n`,
    );
    await git("add", "deno.json", "bump-deps.sh");
    await git("commit", "-qm", "initial");
    await Deno.writeTextFile(`${dir}/deno.json`, DELIBERATE);
    await Deno.writeTextFile(`${dir}/feature.txt`, "substantive work\n");
    await run(dir, git);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const UPDATE = `printf '%s\\n' '${BUMPED.trim()}' > deno.json`;
const runtime = (publishedAt: string | undefined = "2026-12-01T00:00:00Z") =>
  createBumpDepsRuntimeDeps(
    createMockDeps({ git: { runGitCommand: runFixtureGit } }),
    {
      now: () => NOW,
      fetchPublishTime: () => Promise.resolve(publishedAt),
    },
  );

Deno.test("runBumpDeps production - rejected refresh preserves deliberate working graph", async () => {
  await withRefreshRepo(
    `${UPDATE}\nprintf '%s' 'fixture rate limit'\nexit 1`,
    async (dir, git) => {
      const result = await runBumpDeps({ repoPath: dir }, runtime());
      assertEquals(result.status, "rejected_by_script");
      assertStringIncludes(result.rejectionReason ?? "", "fixture rate limit");
      assertEquals(
        detectFailureCategory(result.rejectionReason ?? ""),
        "dependency_selection",
      );
      assertEquals(await Deno.readTextFile(`${dir}/deno.json`), DELIBERATE);
      assertEquals(
        await Deno.readTextFile(`${dir}/feature.txt`),
        "substantive work\n",
      );
      assertEquals(await git("show", "HEAD:deno.json"), DELIBERATE.trim());
      assertEquals(await git("status", "--porcelain"), "");
    },
  );
});

Deno.test("runBumpDeps production - age and unknown-registry refusals restore the saved graph", async () => {
  for (const date of ["2026-12-06T23:00:00Z", undefined]) {
    await withRefreshRepo(UPDATE, async (dir, git) => {
      // Explicit undefined must reach the real audit rather than a defaulted fixture.
      const deps = createBumpDepsRuntimeDeps(
        createMockDeps({ git: { runGitCommand: runFixtureGit } }),
        {
          now: () => NOW,
          fetchPublishTime: () => Promise.resolve(date),
        },
      );
      const result = await runBumpDeps({ repoPath: dir }, deps);
      assertEquals(result.status, "rejected_by_quarantine");
      assertStringIncludes(
        result.rejectionReason ?? "",
        date ? "earliest eligibility" : "could not be verified",
      );
      assertEquals(await Deno.readTextFile(`${dir}/deno.json`), DELIBERATE);
      assertEquals(await git("status", "--porcelain"), "");
    });
  }
});

Deno.test("runBumpDeps production - reverting an eligible optional bump retains intentional edits", async () => {
  await withRefreshRepo(UPDATE, async (dir, git) => {
    await git("add", "feature.txt");
    const result = await runBumpDeps({ repoPath: dir }, runtime());
    assertEquals(result.status, "applied");
    assertEquals(result.files, ["deno.json"]);
    assertEquals(await Deno.readTextFile(`${dir}/deno.json`), BUMPED);
    await git("revert", "--no-edit", result.sha!);
    assertEquals(await Deno.readTextFile(`${dir}/deno.json`), DELIBERATE);
    assertEquals(
      await Deno.readTextFile(`${dir}/feature.txt`),
      "substantive work\n",
    );
    assertEquals(await git("status", "--porcelain"), "");
  });
});

Deno.test("runBumpDeps production - staged optional additions and deletions are rolled back", async () => {
  await withRefreshRepo(
    `${UPDATE}
rm feature.txt
printf '%s' 'new dependency metadata' > 'new file.txt'
git add -- deno.json feature.txt 'new file.txt'
exit 1`,
    async (dir, git) => {
      const result = await runBumpDeps({ repoPath: dir }, runtime());
      assertEquals(result.status, "rejected_by_script");
      assertEquals(await Deno.readTextFile(`${dir}/deno.json`), DELIBERATE);
      assertEquals(
        await Deno.readTextFile(`${dir}/feature.txt`),
        "substantive work\n",
      );
      await assertRejects(
        () => Deno.stat(`${dir}/new file.txt`),
        Deno.errors.NotFound,
      );
      assertEquals(await git("status", "--porcelain"), "");
    },
  );
});

Deno.test("runBumpDeps production - an unsafe pending path prevents refresh without staging it", async () => {
  await withRefreshRepo(UPDATE, async (dir, git) => {
    await Deno.writeTextFile(`${dir}/.env`, "TEST_VALUE=fixture\n");
    const result = await runBumpDeps({ repoPath: dir }, runtime());
    assertEquals(result.status, "rejected_by_script");
    assertStringIncludes(
      result.rejectionReason ?? "",
      "Pre-refresh checkpoint failed",
    );
    assertStringIncludes(
      result.rejectionReason ?? "",
      "refused to commit unsafe paths",
    );
    assertEquals(await Deno.readTextFile(`${dir}/deno.json`), DELIBERATE);
    assertEquals(await git("diff", "--cached", "--name-only"), "");
    assertEquals(
      await Deno.readTextFile(`${dir}/.env`),
      "TEST_VALUE=fixture\n",
    );
  });
});

Deno.test("runBumpDeps production - a script committing its own changes refuses automatic rollback", async () => {
  await withRefreshRepo(
    `${UPDATE}
git add -- deno.json
git -c user.name=test -c user.email=test@example.invalid commit -qm 'script commit'
exit 1`,
    async (dir, git) => {
      await assertRejects(
        () => runBumpDeps({ repoPath: dir }, runtime()),
        Error,
        "Dependency refresh changed HEAD or HEAD could not be verified; automatic rollback refused",
      );
      assertEquals(await Deno.readTextFile(`${dir}/deno.json`), BUMPED);
      assertEquals(await git("show", "HEAD:feature.txt"), "substantive work");
    },
  );
});
