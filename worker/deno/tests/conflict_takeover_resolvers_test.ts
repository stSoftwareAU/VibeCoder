/**
 * Tests for the conflict takeover's production resolver bindings
 * (Issue #3001).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { HostDiskParkError } from "../lib/heavy_build_gate.ts";
import { GuestMemoryFloorError } from "../lib/guest_memory_floor.ts";
import { bindConflictTakeoverResolvers } from "../lib/conflict_takeover_resolvers.ts";
import {
  type ConflictTakeoverPr,
  runConflictTakeover,
} from "../lib/conflict_takeover.ts";
import type { Logger, Result } from "../types.ts";
import { runFixtureGit, runShieldedGit } from "./support/no_host_git_config.ts";

// ---------------------------------------------------------------------------
// Helpers — real git repos, mirroring worker/deno/tests/git_pull_conflict_test.ts
// ---------------------------------------------------------------------------

async function createTempDir(): Promise<string> {
  return await Deno.makeTempDir({
    prefix: "conflict_takeover_resolvers_test_",
  });
}

async function setupTestRepos(
  tmpDir: string,
): Promise<{ remotePath: string; localPath: string }> {
  const remotePath = `${tmpDir}/remote.git`;
  const localPath = `${tmpDir}/local`;

  await Deno.mkdir(remotePath, { recursive: true });
  await runFixtureGit(["init", "--bare"], { cwd: remotePath });
  await runFixtureGit(
    ["symbolic-ref", "HEAD", "refs/heads/main"],
    { cwd: remotePath },
  );
  await runFixtureGit(["clone", remotePath, localPath], { cwd: tmpDir });
  await runFixtureGit(
    ["config", "user.email", "test@example.com"],
    { cwd: localPath },
  );
  await runFixtureGit(["config", "user.name", "Test User"], {
    cwd: localPath,
  });
  await Deno.writeTextFile(`${localPath}/README.md`, "# Test Repo\n");
  await runFixtureGit(["add", "README.md"], { cwd: localPath });
  await runFixtureGit(["commit", "-m", "Initial commit"], { cwd: localPath });
  await runFixtureGit(["push", "origin", "main"], { cwd: localPath });

  return { remotePath, localPath };
}

async function cleanup(tmpDir: string): Promise<void> {
  try {
    await Deno.remove(tmpDir, { recursive: true });
  } catch {
    // Best-effort cleanup
  }
}

async function headSha(cwd: string, ref: string): Promise<string> {
  const result = await runFixtureGit(["rev-parse", ref], { cwd });
  return result.ok ? result.value.stdout.trim() : "";
}

function makePr(overrides: Partial<ConflictTakeoverPr>): ConflictTakeoverPr {
  return {
    repo: "acme/widgets",
    number: 42,
    headRefName: "milestone/x",
    baseRefName: "main",
    headSha: "0".repeat(40),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// resolveOnFixBranch — clean merge
// ---------------------------------------------------------------------------

Deno.test("resolveOnFixBranch - a clean merge lands on the fix branch and never touches the PR head", async () => {
  const tmpDir = await createTempDir();
  try {
    const { remotePath, localPath } = await setupTestRepos(tmpDir);

    // Gated head branch, diverging from main with its own commit.
    await runFixtureGit(["checkout", "-b", "milestone/x"], { cwd: localPath });
    await Deno.writeTextFile(`${localPath}/head.ts`, "export const h = 1;\n");
    await runFixtureGit(["add", "head.ts"], { cwd: localPath });
    await runFixtureGit(["commit", "-m", "Head change"], { cwd: localPath });
    await runFixtureGit(["push", "origin", "milestone/x"], { cwd: localPath });
    const headCommit = await headSha(localPath, "milestone/x");

    // Main advances with a non-conflicting change.
    await runFixtureGit(["checkout", "main"], { cwd: localPath });
    await Deno.writeTextFile(`${localPath}/main.ts`, "export const m = 1;\n");
    await runFixtureGit(["add", "main.ts"], { cwd: localPath });
    await runFixtureGit(["commit", "-m", "Main change"], { cwd: localPath });
    await runFixtureGit(["push", "origin", "main"], { cwd: localPath });

    const resolvers = bindConflictTakeoverResolvers({
      checkout: () => Promise.resolve(localPath),
      runGit: runShieldedGit,
    });

    const pr = makePr({ headSha: headCommit });
    const outcome = await resolvers.resolveOnFixBranch(pr, "milestone-fix/x-1");

    assertEquals(outcome.resolved, true, outcome.detail);

    // The fix branch exists on origin and carries both histories.
    const fixOnOrigin = await runFixtureGit(
      ["show", "origin/milestone-fix/x-1:head.ts"],
      { cwd: localPath },
    );
    assertEquals(fixOnOrigin.ok && fixOnOrigin.value.code, 0);
    const fixMain = await runFixtureGit(
      ["show", "origin/milestone-fix/x-1:main.ts"],
      { cwd: localPath },
    );
    assertEquals(fixMain.ok && fixMain.value.code, 0);

    // The PR's own head branch on origin is untouched.
    const remoteHead = await runFixtureGit(
      ["rev-parse", "refs/heads/milestone/x"],
      { cwd: remotePath },
    );
    assertEquals(remoteHead.ok && remoteHead.value.stdout.trim(), headCommit);
  } finally {
    await cleanup(tmpDir);
  }
});

// ---------------------------------------------------------------------------
// resolveOnFixBranch — genuine conflict
// ---------------------------------------------------------------------------

Deno.test("resolveOnFixBranch - a genuine conflict is left unresolved, aborted, and nothing is pushed", async () => {
  const tmpDir = await createTempDir();
  try {
    const { remotePath, localPath } = await setupTestRepos(tmpDir);

    await Deno.writeTextFile(`${localPath}/shared.ts`, "base\n");
    await runFixtureGit(["add", "shared.ts"], { cwd: localPath });
    await runFixtureGit(["commit", "-m", "Add shared"], { cwd: localPath });
    await runFixtureGit(["push", "origin", "main"], { cwd: localPath });

    await runFixtureGit(["checkout", "-b", "milestone/x"], { cwd: localPath });
    await Deno.writeTextFile(`${localPath}/shared.ts`, "head version\n");
    await runFixtureGit(["add", "shared.ts"], { cwd: localPath });
    await runFixtureGit(["commit", "-m", "Head change"], { cwd: localPath });
    await runFixtureGit(["push", "origin", "milestone/x"], { cwd: localPath });
    const headCommit = await headSha(localPath, "milestone/x");

    await runFixtureGit(["checkout", "main"], { cwd: localPath });
    await Deno.writeTextFile(`${localPath}/shared.ts`, "main version\n");
    await runFixtureGit(["add", "shared.ts"], { cwd: localPath });
    await runFixtureGit(["commit", "-m", "Main change"], { cwd: localPath });
    await runFixtureGit(["push", "origin", "main"], { cwd: localPath });

    const resolvers = bindConflictTakeoverResolvers({
      checkout: () => Promise.resolve(localPath),
    });

    const pr = makePr({ headSha: headCommit });
    const outcome = await resolvers.resolveOnFixBranch(pr, "milestone-fix/x-2");

    assertEquals(outcome.resolved, false);
    assertStringIncludes(outcome.detail, "conflicted");

    // No merge left in progress.
    const merging = await runFixtureGit(
      ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
      { cwd: localPath },
    );
    assertEquals(merging.ok && merging.value.code !== 0, true, "merge aborted");

    // The fix branch was never pushed.
    const fixOnOrigin = await runFixtureGit(
      [
        "rev-parse",
        "--verify",
        "--quiet",
        "refs/remotes/origin/milestone-fix/x-2",
      ],
      { cwd: localPath },
    );
    assertEquals(fixOnOrigin.ok && fixOnOrigin.value.code !== 0, true);

    // The PR's own head branch on origin is untouched.
    const remoteHead = await runFixtureGit(
      ["rev-parse", "refs/heads/milestone/x"],
      { cwd: remotePath },
    );
    assertEquals(remoteHead.ok && remoteHead.value.stdout.trim(), headCommit);
  } finally {
    await cleanup(tmpDir);
  }
});

// ---------------------------------------------------------------------------
// resolveViaLadder — delegates to the injected updateBranch
// ---------------------------------------------------------------------------

Deno.test("resolveViaLadder - delegates to updateBranch with (head, base, {cwd}, 'conflicting') and maps ok to resolved", async () => {
  const calls: unknown[] = [];
  const resolvers = bindConflictTakeoverResolvers({
    checkout: () => Promise.resolve("/work/widgets"),
    updateBranch: (branchName, baseBranch, options, reason) => {
      calls.push([branchName, baseBranch, options, reason]);
      return Promise.resolve({ ok: true, value: "merged and pushed" });
    },
  });

  const pr = makePr({});
  const outcome = await resolvers.resolveViaLadder(pr);

  assertEquals(outcome, { resolved: true, detail: "merged and pushed" });
  assertEquals(calls, [
    ["milestone/x", "main", { cwd: "/work/widgets" }, "conflicting"],
  ]);
});

Deno.test("resolveViaLadder - maps an err result to resolved:false with the error's message as detail", async () => {
  const resolvers = bindConflictTakeoverResolvers({
    checkout: () => Promise.resolve("/work/widgets"),
    updateBranch: (): Promise<Result<string>> =>
      Promise.resolve({
        ok: false,
        error: new Error("the merge conflicted"),
      }),
  });

  const outcome = await resolvers.resolveViaLadder(makePr({}));
  assertEquals(outcome, { resolved: false, detail: "the merge conflicted" });
});

// ---------------------------------------------------------------------------
// Invalid refs / shas are refused before any git runs
// ---------------------------------------------------------------------------

Deno.test("resolveOnFixBranch - an invalid fix branch name rejects without running git", async () => {
  let gitCalls = 0;
  const resolvers = bindConflictTakeoverResolvers({
    checkout: () => Promise.resolve("/work/widgets"),
    runGit: (): Promise<
      Result<{ code: number; stdout: string; stderr: string }>
    > => {
      gitCalls++;
      return Promise.resolve({
        ok: true,
        value: { code: 0, stdout: "", stderr: "" },
      });
    },
  });

  await assertRejects(
    () => resolvers.resolveOnFixBranch(makePr({}), "-not-a-safe-branch"),
    Error,
  );
  assertEquals(gitCalls, 0, "no git command ran before the ref was validated");
});

Deno.test("resolveOnFixBranch - an invalid head sha rejects without running git", async () => {
  let gitCalls = 0;
  const resolvers = bindConflictTakeoverResolvers({
    checkout: () => Promise.resolve("/work/widgets"),
    runGit: (): Promise<
      Result<{ code: number; stdout: string; stderr: string }>
    > => {
      gitCalls++;
      return Promise.resolve({
        ok: true,
        value: { code: 0, stdout: "", stderr: "" },
      });
    },
  });

  await assertRejects(
    () =>
      resolvers.resolveOnFixBranch(
        makePr({ headSha: "not-a-sha" }),
        "milestone-fix/x-3",
      ),
    Error,
  );
  assertEquals(gitCalls, 0, "no git command ran before the sha was validated");
});

// ---------------------------------------------------------------------------
// A failed fetch must not fall through to a merge against a stale base
// ---------------------------------------------------------------------------

Deno.test("resolveOnFixBranch - a failed base fetch is unresolved and runs no checkout/merge/push", async () => {
  const calls: string[][] = [];
  const resolvers = bindConflictTakeoverResolvers({
    checkout: () => Promise.resolve("/work/widgets"),
    runGit: (
      args: string[],
    ): Promise<Result<{ code: number; stdout: string; stderr: string }>> => {
      calls.push(args);
      if (args[0] === "fetch" && args.length > 0 && calls.length === 2) {
        // The second call is the base fetch — exits non-zero.
        return Promise.resolve({
          ok: true,
          value: { code: 1, stdout: "", stderr: "fatal: could not fetch base" },
        });
      }
      return Promise.resolve({
        ok: true,
        value: { code: 0, stdout: "", stderr: "" },
      });
    },
  });

  const pr = makePr({ headSha: "a".repeat(40) });
  const outcome = await resolvers.resolveOnFixBranch(pr, "milestone-fix/x-4");

  assertEquals(outcome.resolved, false);
  assertStringIncludes(outcome.detail, "could not fetch");
  assertStringIncludes(outcome.detail, "main");
  assertStringIncludes(outcome.detail, "fatal: could not fetch base");

  // Exactly the head fetch and the base fetch ran — nothing past it.
  assertEquals(calls.length, 2, JSON.stringify(calls));
  assertEquals(calls[0]![0], "fetch");
  assertEquals(calls[1]![0], "fetch");
});

Deno.test("a gated takeover resolves a genuine conflict into a fix PR (Issue #3001)", async () => {
  const tmpDir = await createTempDir();
  try {
    const { localPath } = await setupTestRepos(tmpDir);

    await Deno.writeTextFile(`${localPath}/shared.ts`, "base\n");
    await runFixtureGit(["add", "shared.ts"], { cwd: localPath });
    await runFixtureGit(["commit", "-m", "Add shared"], { cwd: localPath });
    await runFixtureGit(["push", "origin", "main"], { cwd: localPath });

    await runFixtureGit(["checkout", "-b", "milestone/x"], { cwd: localPath });
    await Deno.writeTextFile(`${localPath}/shared.ts`, "head version\n");
    await runFixtureGit(["add", "shared.ts"], { cwd: localPath });
    await runFixtureGit(["commit", "-m", "Head change"], { cwd: localPath });
    await runFixtureGit(["push", "origin", "milestone/x"], { cwd: localPath });
    const headCommit = await headSha(localPath, "milestone/x");

    await runFixtureGit(["checkout", "main"], { cwd: localPath });
    await Deno.writeTextFile(`${localPath}/shared.ts`, "main version\n");
    await runFixtureGit(["add", "shared.ts"], { cwd: localPath });
    await runFixtureGit(["commit", "-m", "Main change"], { cwd: localPath });
    await runFixtureGit(["push", "origin", "main"], { cwd: localPath });

    const calls: string[][] = [];
    const gh = (args: string[]): Promise<string> => {
      calls.push(args);
      const key = args.join(" ");
      if (key.includes("/comments?")) return Promise.resolve("[]");
      if (key.includes("/rules/branches/")) {
        return Promise.resolve(JSON.stringify([{ type: "pull_request" }]));
      }
      if (args[0] === "pr" && args[1] === "view") return Promise.resolve("");
      if (args[0] === "label" && args[1] === "list") {
        return Promise.resolve("[]");
      }
      if (args[0] === "pr" && args[1] === "list") return Promise.resolve("[]");
      if (args[0] === "pr" && args[1] === "create") {
        return Promise.resolve("https://github.com/acme/widgets/pull/7\n");
      }
      if (args[0] === "pr" && args[1] === "comment") return Promise.resolve("");
      if (args[0] === "pr" && args[1] === "merge") return Promise.resolve("");
      if (args.includes("GET")) {
        return Promise.resolve('{"users":[],"teams":[]}');
      }
      if (
        args[0] === "api" && (args.includes("POST") || args.includes("DELETE"))
      ) {
        return Promise.resolve("");
      }
      // Default-branch read and compare probes (Issues #3596): the fix branch
      // is 0 behind main, and the head merges main, so it lands as --merge.
      if (args[0] === "api" && args[1] === "repos/acme/widgets") {
        return Promise.resolve("main");
      }
      if (args[0] === "api" && String(args[1]).includes("/compare/")) {
        if (args.includes(".behind_by")) return Promise.resolve("0");
        if (args.includes(".merge_base_commit.sha")) {
          return Promise.resolve("a".repeat(40));
        }
        if (args.includes(".status")) return Promise.resolve("ahead");
      }
      return Promise.resolve("");
    };

    const resolvers = bindConflictTakeoverResolvers({
      checkout: () => Promise.resolve(localPath),
      runGit: runShieldedGit,
      agentFn: async (request) => {
        await Deno.writeTextFile(
          `${request.workDir}/shared.ts`,
          "head version\nmain version\n",
        );
        await runFixtureGit(["add", "shared.ts"], { cwd: request.workDir });
        return { ok: true, value: { terminated: false } };
      },
    });

    const outcome = await runConflictTakeover(
      makePr({ headSha: headCommit, repo: "acme/widgets", number: 42 }),
      {
        gh,
        trustedAuthors: ["vibe-bot"],
        logger: {
          info: () => {},
          warn: () => {},
          error: () => {},
          debug: () => {},
        } as unknown as Logger,
        ...resolvers,
      },
    );

    assertEquals(outcome.kind, "fix-pr-raised");
    const created = calls.filter((args) =>
      args[0] === "pr" && args[1] === "create"
    );
    assertEquals(created.length, 1);
    assertEquals(created[0]![created[0]!.indexOf("--base") + 1], "milestone/x");
    const fixRef = created[0]![created[0]!.indexOf("--head") + 1]!;
    const fixed = await runFixtureGit(
      ["show", `origin/${fixRef}:shared.ts`],
      { cwd: localPath },
    );
    assert(
      fixed.ok && fixed.value.code === 0,
      fixed.ok ? fixed.value.stderr : fixed.error.message,
    );
    assertStringIncludes(fixed.ok ? fixed.value.stdout : "", "head version");
    assertStringIncludes(fixed.ok ? fixed.value.stdout : "", "main version");
    const remoteHead = await runFixtureGit(
      ["rev-parse", "refs/heads/milestone/x"],
      { cwd: `${tmpDir}/remote.git` },
    );
    assertEquals(remoteHead.ok && remoteHead.value.stdout.trim(), headCommit);
  } finally {
    await cleanup(tmpDir);
  }
});

/** Two commits that both change shared.ts, so a merge conflicts. */
async function divergeOnShared(
  localPath: string,
  branch: string,
): Promise<string> {
  await Deno.writeTextFile(`${localPath}/shared.ts`, "base\n");
  await runFixtureGit(["add", "shared.ts"], { cwd: localPath });
  await runFixtureGit(["commit", "-m", "Add shared"], { cwd: localPath });
  await runFixtureGit(["push", "origin", "main"], { cwd: localPath });

  await runFixtureGit(["checkout", "-b", branch], { cwd: localPath });
  await Deno.writeTextFile(`${localPath}/shared.ts`, "head version\n");
  await runFixtureGit(["add", "shared.ts"], { cwd: localPath });
  await runFixtureGit(["commit", "-m", "Head change"], { cwd: localPath });
  await runFixtureGit(["push", "origin", branch], { cwd: localPath });
  const headCommit = await headSha(localPath, branch);

  await runFixtureGit(["checkout", "main"], { cwd: localPath });
  await Deno.writeTextFile(`${localPath}/shared.ts`, "main version\n");
  await runFixtureGit(["add", "shared.ts"], { cwd: localPath });
  await runFixtureGit(["commit", "-m", "Main change"], { cwd: localPath });
  await runFixtureGit(["push", "origin", "main"], { cwd: localPath });
  return headCommit;
}

function resolvingAgent(localContents: string) {
  return async (
    request: { workDir: string },
  ): Promise<Result<{ terminated: boolean }>> => {
    await Deno.writeTextFile(`${request.workDir}/shared.ts`, localContents);
    await runFixtureGit(["add", "shared.ts"], { cwd: request.workDir });
    return { ok: true, value: { terminated: false } };
  };
}

Deno.test("resolveViaLadder - the agent resolves a genuine conflict and the head is pushed (Issue #2965)", async () => {
  const tmpDir = await createTempDir();
  try {
    const { localPath } = await setupTestRepos(tmpDir);
    const headCommit = await divergeOnShared(localPath, "feature/x");
    const resolvers = bindConflictTakeoverResolvers({
      checkout: () => Promise.resolve(localPath),
      runGit: runShieldedGit,
      agentFn: resolvingAgent("head version\nmain version\n"),
    });

    const outcome = await resolvers.resolveViaLadder(
      makePr({
        headRefName: "feature/x",
        headSha: headCommit,
        baseRefName: "main",
      }),
    );

    assertEquals(outcome.resolved, true);
    const shown = await runFixtureGit(
      ["show", "origin/feature/x:shared.ts"],
      { cwd: localPath },
    );
    assert(shown.ok && shown.value.code === 0);
    assertStringIncludes(shown.ok ? shown.value.stdout : "", "head version");
    assertStringIncludes(shown.ok ? shown.value.stdout : "", "main version");
    const remoteHead = await headSha(localPath, "origin/feature/x");
    assert(remoteHead !== headCommit);
  } finally {
    await cleanup(tmpDir);
  }
});

Deno.test("resolveViaLadder - an agent that leaves the conflict unresolved pushes nothing (Issue #2965)", async () => {
  const tmpDir = await createTempDir();
  try {
    const { localPath } = await setupTestRepos(tmpDir);
    const headCommit = await divergeOnShared(localPath, "feature/x");
    let agentCalled = false;
    const resolvers = bindConflictTakeoverResolvers({
      checkout: () => Promise.resolve(localPath),
      agentFn: () => {
        agentCalled = true;
        return Promise.resolve({ ok: true, value: { terminated: false } });
      },
    });

    const outcome = await resolvers.resolveViaLadder(
      makePr({
        headRefName: "feature/x",
        headSha: headCommit,
        baseRefName: "main",
      }),
    );

    assertEquals(outcome.resolved, false);
    assertEquals(outcome.disrupted, undefined);
    assert(agentCalled);
    assertEquals(await headSha(localPath, "origin/feature/x"), headCommit);
    const merging = await runFixtureGit(
      ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
      { cwd: localPath },
    );
    assert(merging.ok && merging.value.code !== 0);
  } finally {
    await cleanup(tmpDir);
  }
});

Deno.test("resolveViaLadder - a non-conflict update error never calls the agent (Issue #2965)", async () => {
  let agentCalled = false;
  const resolvers = bindConflictTakeoverResolvers({
    checkout: () => Promise.resolve("/tmp"),
    updateBranch: () =>
      Promise.resolve({ ok: false, error: new Error("fetch failed") }),
    agentFn: () => {
      agentCalled = true;
      return Promise.resolve({ ok: true, value: { terminated: false } });
    },
  });

  const outcome = await resolvers.resolveViaLadder(
    makePr({ headRefName: "feature/x", headSha: "a".repeat(40) }),
  );

  assertEquals(outcome.resolved, false);
  assertStringIncludes(outcome.detail, "fetch failed");
  assert(!agentCalled);
});

Deno.test("resolveViaLadder - a terminated agent and an unavailable provider are disrupted (Issue #2965)", async () => {
  for (
    const agentFn of [
      () => Promise.resolve({ ok: true as const, value: { terminated: true } }),
      () =>
        Promise.resolve({
          ok: true as const,
          value: { terminated: false, providerUnavailable: "402" },
        }),
    ]
  ) {
    const tmpDir = await createTempDir();
    try {
      const { localPath } = await setupTestRepos(tmpDir);
      const headCommit = await divergeOnShared(localPath, "feature/x");
      const resolvers = bindConflictTakeoverResolvers({
        checkout: () => Promise.resolve(localPath),
        agentFn,
      });
      const outcome = await resolvers.resolveViaLadder(
        makePr({
          headRefName: "feature/x",
          headSha: headCommit,
          baseRefName: "main",
        }),
      );
      assertEquals(outcome.resolved, false);
      assertEquals(outcome.disrupted, true);
      assertEquals(await headSha(localPath, "origin/feature/x"), headCommit);
    } finally {
      await cleanup(tmpDir);
    }
  }
});

for (
  const [name, stop, disrupted] of [
    [
      "a run the host refused for want of disk",
      new HostDiskParkError("ephemeral cargo root over budget", false),
      true,
    ],
    [
      "a run the guest-memory floor stopped",
      new GuestMemoryFloorError("guest memory below the floor"),
      true,
    ],
    ["any other failed run", new Error("spawn failed"), undefined],
  ] as const
) {
  Deno.test(`resolveViaLadder - ${name} is ${disrupted ? "disrupted, not judged" : "a judged failure"} (Issue #6043)`, async () => {
    const tmpDir = await createTempDir();
    try {
      const { localPath } = await setupTestRepos(tmpDir);
      const headCommit = await divergeOnShared(localPath, "feature/x");
      const resolvers = bindConflictTakeoverResolvers({
        checkout: () => Promise.resolve(localPath),
        agentFn: () =>
          Promise.resolve({
            ok: false as const,
            error: new Error(`agent run failed: ${stop.message}`, {
              cause: stop,
            }),
          }),
      });
      const outcome = await resolvers.resolveViaLadder(
        makePr({
          headRefName: "feature/x",
          headSha: headCommit,
          baseRefName: "main",
        }),
      );
      assertEquals(outcome.resolved, false);
      assertEquals(outcome.disrupted, disrupted);
      assertStringIncludes(outcome.detail, stop.message);
      assertEquals(await headSha(localPath, "origin/feature/x"), headCommit);
    } finally {
      await cleanup(tmpDir);
    }
  });
}

Deno.test("resolveOnFixBranch - an agent that cannot resolve pushes nothing (Issue #2965)", async () => {
  const tmpDir = await createTempDir();
  try {
    const { localPath, remotePath } = await setupTestRepos(tmpDir);
    const headCommit = await divergeOnShared(localPath, "milestone/x");
    const resolvers = bindConflictTakeoverResolvers({
      checkout: () => Promise.resolve(localPath),
      agentFn: () =>
        Promise.resolve({ ok: true, value: { terminated: false } }),
    });

    const outcome = await resolvers.resolveOnFixBranch(
      makePr({ headSha: headCommit, headRefName: "milestone/x" }),
      "milestone-fix/x/pr-42-takeover-abc",
    );

    assertEquals(outcome.resolved, false);
    assertEquals(outcome.disrupted, undefined);
    const remoteHead = await runFixtureGit(
      ["rev-parse", "refs/heads/milestone/x"],
      { cwd: remotePath },
    );
    assertEquals(remoteHead.ok && remoteHead.value.stdout.trim(), headCommit);
    const fixRef = await runFixtureGit(
      ["rev-parse", "refs/heads/milestone-fix/x/pr-42-takeover-abc"],
      { cwd: remotePath },
    );
    assert(!fixRef.ok || fixRef.value.code !== 0);
    const merging = await runFixtureGit(
      ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
      { cwd: localPath },
    );
    assert(merging.ok && merging.value.code !== 0);
  } finally {
    await cleanup(tmpDir);
  }
});

Deno.test("resolveViaLadder - a takeover gets one continuation run for the leftover path (Issue #5806)", async () => {
  const tmpDir = await createTempDir();
  try {
    const { localPath } = await setupTestRepos(tmpDir);
    const paths = ["first.ts", "second.ts"];
    const commitBoth = async (contents: string, message: string) => {
      for (const path of paths) {
        await Deno.writeTextFile(`${localPath}/${path}`, contents);
      }
      await runFixtureGit(["add", ...paths], { cwd: localPath });
      await runFixtureGit(["commit", "-m", message], { cwd: localPath });
    };
    await commitBoth("base\n", "Add both");
    await runFixtureGit(["push", "origin", "main"], { cwd: localPath });
    await runFixtureGit(["checkout", "-b", "feature/x"], { cwd: localPath });
    await commitBoth("head version\n", "Head change");
    await runFixtureGit(["push", "origin", "feature/x"], { cwd: localPath });
    const headCommit = await headSha(localPath, "feature/x");
    await runFixtureGit(["checkout", "main"], { cwd: localPath });
    await commitBoth("main version\n", "Main change");
    await runFixtureGit(["push", "origin", "main"], { cwd: localPath });

    const requests: {
      repo: string;
      conflictedFiles: readonly string[];
      continuation?: true;
    }[] = [];
    const resolvers = bindConflictTakeoverResolvers({
      checkout: () => Promise.resolve(localPath),
      runGit: runShieldedGit,
      agentFn: async (request) => {
        requests.push(request);
        // One file per run: the first leftover only.
        const path = request.conflictedFiles[0]!;
        await Deno.writeTextFile(
          `${request.workDir}/${path}`,
          "head version\nmain version\n",
        );
        await runFixtureGit(["add", path], { cwd: request.workDir });
        return { ok: true, value: { terminated: false } };
      },
    });

    const outcome = await resolvers.resolveViaLadder(
      makePr({
        headRefName: "feature/x",
        headSha: headCommit,
        baseRefName: "main",
      }),
    );

    assertEquals(outcome.resolved, true, outcome.detail);
    assertEquals(requests.length, 2);
    assertEquals(requests[1]!.continuation, true);
    assertEquals(requests[1]!.repo, "acme/widgets");
    assertEquals(requests[1]!.conflictedFiles, ["second.ts"]);
    for (const path of paths) {
      const shown = await runFixtureGit(
        ["show", `origin/feature/x:${path}`],
        { cwd: localPath },
      );
      assert(shown.ok && shown.value.code === 0);
      assertEquals(shown.value.stdout, "head version\nmain version\n");
    }
  } finally {
    await cleanup(tmpDir);
  }
});

/** A conflict on `shared.txt` with a second file merged cleanly from main. */
async function divergeWithCleanFile(
  localPath: string,
  branch: string,
): Promise<string> {
  const head = await divergeOnShared(localPath, branch);
  const git = async (...args: string[]) => {
    const out = await runFixtureGit(args, { cwd: localPath });
    assert(out.ok && out.value.code === 0, `git ${args.join(" ")}`);
  };
  await git("checkout", "main");
  await Deno.writeTextFile(`${localPath}/clean.ts`, "const a = 1;\n");
  await git("add", "clean.ts");
  await git("commit", "-m", "add clean.ts");
  await git("push", "origin", "main");
  await git("checkout", branch);
  return head;
}

for (const terminated of [false, true]) {
  for (const route of ["resolveViaLadder", "resolveOnFixBranch"] as const) {
    Deno.test(`${route} - a merged file the agent touched does not hide why the merge failed, terminated=${terminated} (Issue #6111)`, async () => {
      const tmpDir = await createTempDir();
      try {
        const { localPath, remotePath } = await setupTestRepos(tmpDir);
        const headCommit = await divergeWithCleanFile(localPath, "feature/x");
        const resolvers = bindConflictTakeoverResolvers({
          checkout: () => Promise.resolve(localPath),
          agentFn: async () => {
            // Formatting a file the merge staged makes `git merge --abort`
            // refuse; the conflict in shared.txt is left as it was.
            await Deno.writeTextFile(
              `${localPath}/clean.ts`,
              "const a  =  1;\n",
            );
            return { ok: true, value: { terminated } };
          },
        });
        const pr = makePr({
          headRefName: "feature/x",
          headSha: headCommit,
          baseRefName: "main",
        });

        const outcome = route === "resolveViaLadder"
          ? await resolvers.resolveViaLadder(pr)
          : await resolvers.resolveOnFixBranch(pr, "milestone-fix/x/pr-42-a");

        assertEquals(outcome.resolved, false);
        assertEquals(outcome.disrupted, terminated ? true : undefined);
        assert((outcome.detail ?? "") !== "", "the ladder's reason is kept");
        const merging = await runFixtureGit(
          ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
          { cwd: localPath },
        );
        assert(merging.ok && merging.value.code !== 0);
        const status = await runFixtureGit(
          ["status", "--porcelain", "--untracked-files=no"],
          { cwd: localPath },
        );
        assertEquals(status.ok && status.value.stdout, "");
        const remoteHead = await runFixtureGit(
          ["rev-parse", "refs/heads/feature/x"],
          { cwd: remotePath },
        );
        assertEquals(
          remoteHead.ok && remoteHead.value.stdout.trim(),
          headCommit,
        );
      } finally {
        await cleanup(tmpDir);
      }
    });
  }
}
