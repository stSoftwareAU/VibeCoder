/**
 * A clean merge that restores a value a delivered fix replaced is refused
 * until the repair rung reconciles it (Issue #5691).
 *
 * The base branch delivered a fix that lowered a safety cap from 30_840 to
 * 2_200 (Issue #1). The milestone branch copied the old value into a replay
 * budget in another file, and git merges both changes cleanly. Without the
 * delivered-fix guard the sync pushes a tree that puts the obsolete value back.
 * With it the gate fails on the evidence, the repair rung runs, and only a
 * tree that keeps the delivered behaviour is pushed.
 *
 * Real git repositories throughout, so the guard reads the same history the
 * sync merges.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  NO_HOST_GIT_CONFIG,
  NO_HOST_HOOKS_ARGS,
} from "./support/no_host_git_config.ts";
import { cloneGitFixture, seedGitRemote } from "./support/git_fixture.ts";

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { syncMilestoneBranchWithDefault } from "../lib/git_pull.ts";
import type { MergeGateFn } from "../lib/milestone_merge_gate.ts";
import type { MilestoneConflictAgentRequest } from "../lib/milestone_conflict_ladder.ts";

async function git(
  args: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const out = await new Deno.Command("git", {
    args: [...NO_HOST_HOOKS_ARGS, ...args],
    cwd,
    stdout: "piped",
    stderr: "piped",
    env: NO_HOST_GIT_CONFIG,
  }).output();
  const decode = new TextDecoder();
  return {
    code: out.code,
    stdout: decode.decode(out.stdout),
    stderr: decode.decode(out.stderr),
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
  remote: string;
  clone: string;
  cleanup: () => Promise<void>;
}

const CAP_SEED = "export const SAFETY_CAP = 30_840;\n";
const CAP_DELIVERED = "export const SAFETY_CAP = 2_200;\n";
const REPLAY_COPIED = "export const REPLAY_BUDGET = 30_840;\n";
const REPLAY_RECONCILED = "export const REPLAY_BUDGET = 2_200;\n";
const FEATURE = 'export const FEATURE = "milestone work";\n';

/** The gate passes: the merge is clean and type-checks, so only the guard can refuse. */
const passingGate: MergeGateFn = () =>
  Promise.resolve({
    status: "passed",
    detail: "type check passed",
    output: "",
  });

/**
 * A remote whose default branch delivered the cap fix, and whose milestone
 * branch was cut before it, with the given milestone files.
 */
async function setup(milestoneFiles: Record<string, string>): Promise<Fixture> {
  const root = await Deno.makeTempDir({ prefix: "issue-5691-sync-" });
  const remote = await seedGitRemote(root, "main", [
    {
      branch: "main",
      subject: "Seed",
      files: { "src/caps.ts": CAP_SEED },
    },
    {
      branch: "milestone/5691",
      parent: 1,
      subject: "Milestone work",
      files: milestoneFiles,
    },
    {
      branch: "main",
      parent: 1,
      subject: "Cap the safety limit (Issue #1)",
      files: { "src/caps.ts": CAP_DELIVERED },
    },
  ]);
  const clone = `${root}/clone`;
  await cloneGitFixture(remote, clone, { checkout: "milestone/5691" });
  return {
    root,
    remote,
    clone,
    cleanup: () => Deno.remove(root, { recursive: true }),
  };
}

type Calls = MilestoneConflictAgentRequest[];

Deno.test("syncMilestoneBranchWithDefault - a repair that restores the delivered-fix's obsolete value is refused, and nothing is pushed (Issue #5691)", async () => {
  const fx = await setup({
    "src/replay.ts": REPLAY_COPIED,
    "src/feature.ts": FEATURE,
  });
  try {
    const preMergeSha = (await gitOk(["rev-parse", "HEAD"], fx.clone)).trim();
    const calls: Calls = [];
    const result = await syncMilestoneBranchWithDefault(
      "milestone/5691",
      "main",
      { cwd: fx.clone },
      undefined,
      passingGate,
      undefined,
      async (request) => {
        calls.push(request);
        // The repair reverts the delivered cap instead of the stale copy.
        await Deno.writeTextFile(
          `${request.workDir}/src/caps.ts`,
          CAP_SEED,
        );
        return { ok: true, value: { terminated: false } };
      },
    );
    assert(!result.ok);
    assert(calls.length > 0);
    assertStringIncludes(result.error.message, "delivered-fix guard");
    assertStringIncludes(result.error.message, "src/replay.ts");
    assertEquals(
      (await gitOk(["rev-parse", "milestone/5691"], fx.remote)).trim(),
      preMergeSha,
    );
  } finally {
    await fx.cleanup();
  }
});

Deno.test("syncMilestoneBranchWithDefault - a repair that reconciles the stale copy to the delivered value is pushed (Issue #5691)", async () => {
  const fx = await setup({
    "src/replay.ts": REPLAY_COPIED,
    "src/feature.ts": FEATURE,
  });
  try {
    const calls: Calls = [];
    const result = await syncMilestoneBranchWithDefault(
      "milestone/5691",
      "main",
      { cwd: fx.clone },
      undefined,
      passingGate,
      undefined,
      async (request) => {
        calls.push(request);
        await Deno.writeTextFile(
          `${request.workDir}/src/replay.ts`,
          REPLAY_RECONCILED,
        );
        return { ok: true, value: { terminated: false } };
      },
    );
    assert(result.ok, !result.ok ? result.error.message : "");
    assertEquals(calls.length, 1);
    assertStringIncludes(
      await gitOk(["show", "milestone/5691:src/caps.ts"], fx.remote),
      "2_200",
    );
    assertStringIncludes(
      await gitOk(["show", "milestone/5691:src/replay.ts"], fx.remote),
      "2_200",
    );
    assertStringIncludes(
      await gitOk(["show", "milestone/5691:src/feature.ts"], fx.remote),
      "milestone work",
    );
  } finally {
    await fx.cleanup();
  }
});

Deno.test("syncMilestoneBranchWithDefault - a milestone that overlaps no delivered fix merges without a repair (Issue #5691)", async () => {
  const fx = await setup({ "src/feature.ts": FEATURE });
  try {
    const calls: Calls = [];
    const result = await syncMilestoneBranchWithDefault(
      "milestone/5691",
      "main",
      { cwd: fx.clone },
      undefined,
      passingGate,
      undefined,
      async (request) => {
        calls.push(request);
        return { ok: true, value: { terminated: false } };
      },
    );
    assert(result.ok, !result.ok ? result.error.message : "");
    assertEquals(calls.length, 0);
    assertStringIncludes(
      await gitOk(["show", "milestone/5691:src/caps.ts"], fx.remote),
      "2_200",
    );
    assertStringIncludes(
      await gitOk(["show", "milestone/5691:src/feature.ts"], fx.remote),
      "milestone work",
    );
  } finally {
    await fx.cleanup();
  }
});
