/**
 * The milestone sync must leave the default branch in the branch's ancestry,
 * and must never revive a file the default branch deleted (Issue #1048).
 *
 * Real git repositories throughout: a bare remote, a clone, a milestone branch
 * and a default branch that has moved on — the state every sync cycle starts
 * from. The two properties pinned here are the ones the squash sync broke:
 *
 *   1. `git merge-base --is-ancestor <default> <milestone>` holds afterwards.
 *   2. A modify/delete conflict resolves as a **delete**, not as "keep it".
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { syncMilestoneBranchWithDefault } from "../lib/git_pull.ts";
import { _resetGhSpawnRunner, _setGhSpawnRunner } from "../lib/gh_spawn.ts";
import { isConflictEscalation } from "../lib/milestone_conflict_triage.ts";
import type { MergeGateFn } from "../lib/milestone_merge_gate.ts";
import {
  NO_HOST_GIT_CONFIG,
  NO_HOST_HOOKS_ARGS,
} from "./support/no_host_git_config.ts";
import {
  isMilestoneSyncBranch,
  mergeMethodFlagForHead,
  raiseMilestoneSyncPr,
  syncBranchFor,
} from "../lib/milestone_sync_pr.ts";
import { writeExecutableScript } from "../lib/executable_script.ts";

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

async function git(
  args: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const out = await new Deno.Command("git", {
    args: [...NO_HOST_HOOKS_ARGS, ...args],
    cwd,
    env: NO_HOST_GIT_CONFIG,
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    code: out.code,
    stdout: new TextDecoder().decode(out.stdout),
    stderr: new TextDecoder().decode(out.stderr),
  };
}

async function gitOk(args: string[], cwd: string): Promise<string> {
  const r = await git(args, cwd);
  if (r.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${r.stderr}`);
  }
  return r.stdout;
}

interface Fixture {
  root: string;
  clone: string;
  cleanup: () => Promise<void>;
}

/**
 * `main` carries `lib/fleet_health.ts`; `milestone/1048` forks from it, then
 * `main` deletes the file — the exact starting state of the live fault.
 */
async function setupDeletedOnMain(): Promise<Fixture> {
  const root = await Deno.makeTempDir({ prefix: "issue-1048-sync-" });
  const remote = `${root}/remote.git`;
  const clone = `${root}/clone`;

  await gitOk(["init", "--bare", "-b", "main", remote], root);
  await gitOk(["clone", remote, clone], root);
  await gitOk(["config", "user.email", "t@example.com"], clone);
  await gitOk(["config", "user.name", "Test"], clone);
  await gitOk(["config", "commit.gpgsign", "false"], clone);

  await Deno.mkdir(`${clone}/lib`, { recursive: true });
  await Deno.writeTextFile(`${clone}/README.md`, "seed\n");
  await Deno.writeTextFile(
    `${clone}/lib/fleet_health.ts`,
    "export const a=1;\n",
  );
  await gitOk(["add", "."], clone);
  await gitOk(["commit", "-m", "seed with the fleet-health subsystem"], clone);
  await gitOk(["push", "-u", "origin", "main"], clone);

  await gitOk(["checkout", "-b", "milestone/1048"], clone);
  await Deno.writeTextFile(`${clone}/milestone.txt`, "milestone work\n");
  await gitOk(["add", "milestone.txt"], clone);
  await gitOk(["commit", "-m", "milestone work"], clone);
  await gitOk(["push", "-u", "origin", "milestone/1048"], clone);

  // main deletes the subsystem and moves on.
  await gitOk(["checkout", "main"], clone);
  await gitOk(["rm", "lib/fleet_health.ts"], clone);
  await gitOk(["commit", "-m", "Remove the fleet-health subsystem"], clone);
  await gitOk(["push", "origin", "main"], clone);
  await gitOk(["checkout", "milestone/1048"], clone);

  return {
    root,
    clone,
    cleanup: async () => {
      await Deno.remove(root, { recursive: true }).catch(() => {});
    },
  };
}

const passingGate: MergeGateFn = () =>
  Promise.resolve({ status: "passed" as const, detail: "checked", output: "" });

// ---------------------------------------------------------------------------
// The ancestry assertion
// ---------------------------------------------------------------------------

Deno.test(
  "syncMilestoneBranchWithDefault - leaves the default branch an ancestor of the milestone branch",
  async () => {
    const fx = await setupDeletedOnMain();
    try {
      const result = await syncMilestoneBranchWithDefault(
        "milestone/1048",
        "main",
        { cwd: fx.clone, env: NO_HOST_GIT_CONFIG },
        undefined,
        passingGate,
      );
      assert(
        result.ok,
        `expected a successful sync: ${!result.ok && result.error.message}`,
      );

      const ancestry = await git(
        ["merge-base", "--is-ancestor", "main", "milestone/1048"],
        fx.clone,
      );
      assertEquals(
        ancestry.code,
        0,
        "a squash sync would leave main outside the branch's ancestry",
      );
    } finally {
      await fx.cleanup();
    }
  },
);

// ---------------------------------------------------------------------------
// Modify/delete must resolve as a delete
// ---------------------------------------------------------------------------

Deno.test(
  "syncMilestoneBranchWithDefault - a file the default branch deleted stays deleted",
  async () => {
    const fx = await setupDeletedOnMain();
    try {
      // The milestone branch edits the file main deleted — modify/delete.
      await Deno.mkdir(`${fx.clone}/lib`, { recursive: true });
      await Deno.writeTextFile(
        `${fx.clone}/lib/fleet_health.ts`,
        "export const a=2;\n",
      );
      await gitOk(["add", "lib/fleet_health.ts"], fx.clone);
      await gitOk(["commit", "-m", "Issue #869: tweak fleet health"], fx.clone);
      await gitOk(["push", "origin", "milestone/1048"], fx.clone);

      const result = await syncMilestoneBranchWithDefault(
        "milestone/1048",
        "main",
        { cwd: fx.clone, env: NO_HOST_GIT_CONFIG },
        undefined,
        passingGate,
      );
      assert(
        result.ok,
        `expected a successful sync: ${!result.ok && result.error.message}`,
      );
      assertStringIncludes(result.value.message, "lib/fleet_health.ts");

      const tree = await gitOk(
        ["ls-tree", "-r", "--name-only", "milestone/1048"],
        fx.clone,
      );
      assert(
        !tree.split("\n").includes("lib/fleet_health.ts"),
        `the deleted file must not come back; tree was:\n${tree}`,
      );
    } finally {
      await fx.cleanup();
    }
  },
);

Deno.test(
  "syncMilestoneBranchWithDefault - a content conflict neither side contains is left for a human (Issue #1559)",
  async () => {
    // Business-logic change (Issue #1559): this case used to take the default
    // branch's side wholesale, which is a decision nobody made. Two designs
    // for the same problem now reach a human, and the branch is untouched.
    const fx = await setupDeletedOnMain();
    try {
      await gitOk(["checkout", "main"], fx.clone);
      await Deno.writeTextFile(`${fx.clone}/shared.txt`, "main side\n");
      await gitOk(["add", "shared.txt"], fx.clone);
      await gitOk(["commit", "-m", "main edits shared"], fx.clone);
      await gitOk(["push", "origin", "main"], fx.clone);
      await gitOk(["checkout", "milestone/1048"], fx.clone);
      await Deno.writeTextFile(`${fx.clone}/shared.txt`, "milestone side\n");
      await gitOk(["add", "shared.txt"], fx.clone);
      await gitOk(["commit", "-m", "milestone edits shared"], fx.clone);
      await gitOk(["push", "origin", "milestone/1048"], fx.clone);
      const published = (await gitOk(["rev-parse", "milestone/1048"], fx.clone))
        .trim();

      const result = await syncMilestoneBranchWithDefault(
        "milestone/1048",
        "main",
        { cwd: fx.clone, env: NO_HOST_GIT_CONFIG },
        undefined,
        passingGate,
      );

      assert(!result.ok, "a conflict only a human can settle is not resolved");
      assert(isConflictEscalation(result.error));
      assertEquals(
        (await gitOk(["rev-parse", "HEAD"], fx.clone)).trim(),
        published,
        "the merge is aborted, so the branch is exactly as it was",
      );
      assertEquals(
        await Deno.readTextFile(`${fx.clone}/shared.txt`),
        "milestone side\n",
        "the branch's own version survives an escalated conflict",
      );
    } finally {
      await fx.cleanup();
    }
  },
);

Deno.test(
  "syncMilestoneBranchWithDefault - a conflict the default branch subsumes still resolves and lands (Issue #1559)",
  async () => {
    const fx = await setupDeletedOnMain();
    try {
      await gitOk(["checkout", "main"], fx.clone);
      await Deno.writeTextFile(
        `${fx.clone}/shared.txt`,
        "shared line\nmain adds a line\n",
      );
      await gitOk(["add", "shared.txt"], fx.clone);
      await gitOk(["commit", "-m", "main edits shared"], fx.clone);
      await gitOk(["push", "origin", "main"], fx.clone);
      await gitOk(["checkout", "milestone/1048"], fx.clone);
      await Deno.writeTextFile(`${fx.clone}/shared.txt`, "shared line\n");
      await gitOk(["add", "shared.txt"], fx.clone);
      await gitOk(["commit", "-m", "milestone edits shared"], fx.clone);
      await gitOk(["push", "origin", "milestone/1048"], fx.clone);

      const result = await syncMilestoneBranchWithDefault(
        "milestone/1048",
        "main",
        { cwd: fx.clone, env: NO_HOST_GIT_CONFIG },
        undefined,
        passingGate,
      );

      assert(
        result.ok,
        `expected a successful sync: ${!result.ok && result.error.message}`,
      );
      assertEquals(
        await Deno.readTextFile(`${fx.clone}/shared.txt`),
        "shared line\nmain adds a line\n",
        "the side that keeps every line of the other is taken",
      );
      assertEquals(result.value.conflict?.resolution, "auto");
      const reasoning = await gitOk(
        ["log", "-1", "--format=%B", "milestone/1048"],
        fx.clone,
      );
      assertStringIncludes(reasoning, "shared.txt");
      assertStringIncludes(reasoning, "superset");
    } finally {
      await fx.cleanup();
    }
  },
);

Deno.test(
  "syncMilestoneBranchWithDefault - a rule-refused push says the sync PR was raised (Issues #589, #3690)",
  async () => {
    const fx = await setupDeletedOnMain();
    // The `milestone/**` ruleset as git sees it: only the milestone ref is
    // refused, so the sync branch push lands.
    const hook = `${fx.root}/remote.git/hooks/pre-receive`;
    await writeExecutableScript(
      hook,
      [
        "#!/bin/sh",
        "while read -r old new ref; do",
        '  case "$ref" in',
        "    refs/heads/milestone/*)",
        '      echo "! [remote rejected] $ref (push declined due to repository rule violations)" >&2',
        "      exit 1;;",
        "  esac",
        "done",
        "exit 0",
      ].join("\n") + "\n",
    );
    // Stub the `gh` process boundary only.
    const ghCalls: string[][] = [];
    _setGhSpawnRunner((args) => {
      ghCalls.push([...args]);
      const stdout = args[1] === "list"
        ? "[]"
        : args[1] === "create"
        ? "https://github.com/owner/repo/pull/77\n"
        : "";
      return Promise.resolve({ code: 0, success: true, stdout, stderr: "" });
    });
    try {
      const result = await syncMilestoneBranchWithDefault(
        "milestone/1048",
        "main",
        { cwd: fx.clone, env: NO_HOST_GIT_CONFIG },
        "owner/repo",
        passingGate,
      );
      assert(
        result.ok,
        `expected a successful sync: ${!result.ok && result.error.message}`,
      );
      assertStringIncludes(
        result.value.message,
        `RAISED a sync PR from '${syncBranchFor("milestone/1048")}'`,
      );
      assert(ghCalls.some((args) => args[1] === "create"));
    } finally {
      _resetGhSpawnRunner();
      await fx.cleanup();
    }
  },
);

// ---------------------------------------------------------------------------
// The sync PR lands as a merge commit
// ---------------------------------------------------------------------------

Deno.test("mergeMethodFlagForHead - only a same-repository milestone sync branch merges", () => {
  // Since Issue #1249 the deviation also needs the head to live in this
  // repository — a fork names its own branches — so the second argument is
  // part of the answer, and its default is the restrictive one.
  assertEquals(
    mergeMethodFlagForHead(syncBranchFor("milestone/863"), true),
    "--merge",
  );
  assertEquals(
    mergeMethodFlagForHead(syncBranchFor("milestone/863"), false),
    "--squash",
  );
  assertEquals(
    mergeMethodFlagForHead(syncBranchFor("milestone/863")),
    "--squash",
  );
  assertEquals(mergeMethodFlagForHead("issue-1048-fix", true), "--squash");
  assertEquals(mergeMethodFlagForHead("milestone/863", true), "--squash");
  assertEquals(mergeMethodFlagForHead(undefined, true), "--squash");
  assertEquals(mergeMethodFlagForHead("", true), "--squash");
  assert(isMilestoneSyncBranch("sync/milestone-863"));
  assert(!isMilestoneSyncBranch("sync/other"));
});

Deno.test("raiseMilestoneSyncPr - arms auto-merge as a merge commit, not a squash", async () => {
  const ghCalls: string[][] = [];
  const result = await raiseMilestoneSyncPr(
    "owner/repo",
    "milestone/863",
    "main",
    {
      git: () => Promise.resolve({ code: 0, stderr: "" }),
      gh: (args) => {
        ghCalls.push(args);
        if (args[1] === "list") return Promise.resolve("[]");
        if (args[1] === "create") {
          return Promise.resolve("https://github.com/owner/repo/pull/77\n");
        }
        return Promise.resolve("");
      },
    },
  );

  assert(result.ok);
  const merge = ghCalls.find((args) => args[1] === "merge");
  assert(merge, "auto-merge must be armed");
  assert(
    merge.includes("--merge"),
    `expected a merge commit, got: ${merge.join(" ")}`,
  );
  assert(
    !merge.includes("--squash"),
    "a squashed sync is what put main outside the branch's ancestry",
  );
});

Deno.test("raiseMilestoneSyncPr - a repo that forbids merge commits gets a loud squash", async () => {
  const attempted: string[] = [];
  const logged: string[] = [];
  const result = await raiseMilestoneSyncPr(
    "owner/repo",
    "milestone/863",
    "main",
    {
      git: () => Promise.resolve({ code: 0, stderr: "" }),
      gh: (args) => {
        if (args[1] === "list") return Promise.resolve("[]");
        if (args[1] === "create") {
          return Promise.resolve("https://github.com/owner/repo/pull/78\n");
        }
        if (args[1] === "merge") {
          const method = args.includes("--merge") ? "--merge" : "--squash";
          attempted.push(method);
          if (method === "--merge") {
            return Promise.reject(
              new Error("Merge commits are not allowed on this repository"),
            );
          }
        }
        return Promise.resolve("");
      },
      log: (message) => logged.push(message),
    },
  );

  assert(result.ok);
  assertEquals(attempted, ["--merge", "--squash"]);
  assert(
    logged.some((line) => line.includes("armed as a SQUASH")),
    `the downgrade must be loud; logged: ${JSON.stringify(logged)}`,
  );
});
