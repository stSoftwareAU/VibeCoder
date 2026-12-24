/**
 * Unit tests must pass inside an agent container (Issue #6099).
 *
 * An agent container hands its children an environment that a developer host
 * does not have, and tests that read it by accident fail only there. This file
 * rebuilds that environment and re-runs the affected test files inside it:
 *
 *   - `core.hooksPath` injected through `GIT_CONFIG_COUNT`, with a `pre-push`
 *     hook that refuses, so an unshielded fixture push fails;
 *   - the container image stamp, so a test that reads it takes the
 *     container-only path;
 *   - `WORK_DIR`, with the audit journal switched off;
 *   - a regular file where the agent-state root beside `WORK_DIR` would be, so
 *     a test reaching for live agent state fails deterministically.
 *
 * Australian English spelling throughout (behaviour, organisation).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { resolveAgentStateDir } from "../lib/agent_state_dir.ts";
import { CONTAINER_IMAGE_STAMP_ENV } from "../lib/container_stamp.ts";
import {
  NO_HOST_GIT_CONFIG,
  runFixtureGit,
} from "./support/no_host_git_config.ts";

const HOOK_REFUSAL = "[PRE_PUSH_BLOCKED] agent-container fixture hook";

const TEST_FILES = [
  "tests/clean_back_sync_test.ts",
  "tests/ensure_pr_mergeable_test.ts",
  "tests/execute_claude_phase_rtk_test.ts",
  "tests/dead_session_resume_4147_test.ts",
];

/** Run `fn` with a temp root and the hostile environment overlay built in it. */
async function withAgentContainerContext(
  fn: (root: string, env: Record<string, string>) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "agent_container_6099_" });
  try {
    const hooks = `${root}/hooks`;
    await Deno.mkdir(hooks);
    await Deno.writeTextFile(
      `${hooks}/pre-push`,
      `#!/bin/sh\necho "${HOOK_REFUSAL}" >&2\nexit 1\n`,
      { mode: 0o755 },
    );
    const workDir = `${root}/work`;
    await Deno.writeTextFile(resolveAgentStateDir(workDir), "unusable\n");
    await fn(root, {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.hooksPath",
      GIT_CONFIG_VALUE_0: hooks,
      [CONTAINER_IMAGE_STAMP_ENV]: "claude",
      WORK_DIR: workDir,
      VIBE_AUDIT_DISABLED: "true",
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

async function fixtureGit(args: string[], cwd: string): Promise<void> {
  const result = await runFixtureGit(args, { cwd });
  assert(result.ok, `git ${args.join(" ")} did not run`);
  assertEquals(result.value.code, 0, result.value.stderr);
}

Deno.test({
  name:
    "agent container context - its injected pre-push hook refuses an unshielded push (Issue #6099)",
  ignore: Deno.build.os === "windows",
  async fn() {
    await withAgentContainerContext(async (root, hostileEnv) => {
      const work = `${root}/repo`;
      await fixtureGit(["init", "--bare", "-b", "main", "remote.git"], root);
      await fixtureGit(["init", "-b", "main", "repo"], root);
      await fixtureGit([
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "user.name=Fixture",
        "commit",
        "--allow-empty",
        "-m",
        "fixture",
      ], work);
      await fixtureGit(["remote", "add", "origin", `${root}/remote.git`], work);

      const push = async (env: Record<string, string>) => {
        const output = await new Deno.Command("git", {
          args: ["push", "origin", "main"],
          cwd: work,
          env,
          stdin: "null",
        }).output();
        return {
          code: output.code,
          stderr: new TextDecoder().decode(output.stderr),
        };
      };

      const refused = await push(hostileEnv);
      assert(refused.code !== 0, "the hostile hook must refuse the push");
      assertStringIncludes(refused.stderr, HOOK_REFUSAL);

      const shielded = await push({ ...hostileEnv, ...NO_HOST_GIT_CONFIG });
      assertEquals(shielded.code, 0, shielded.stderr);
    });
  },
});

Deno.test({
  name:
    "agent container context - fixture-push, provider and session-resume tests pass inside it (Issue #6099)",
  ignore: Deno.build.os === "windows",
  async fn() {
    await withAgentContainerContext(async (_root, hostileEnv) => {
      const output = await new Deno.Command(Deno.execPath(), {
        args: [
          "test",
          "--frozen",
          "--lock=deno.lock",
          "--no-check",
          "--allow-read",
          "--allow-env",
          "--allow-run",
          "--allow-write",
          "--allow-sys=hostname",
          ...TEST_FILES,
        ],
        cwd: new URL("../", import.meta.url),
        env: { ...hostileEnv, NO_COLOR: "1" },
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
      const decoder = new TextDecoder();
      const log = `${decoder.decode(output.stdout)}\n${
        decoder.decode(output.stderr)
      }`;

      assertEquals(output.code, 0, log);
      const summary = log.match(/(\d+) passed.*\b0 failed\b/);
      assert(summary, log);
      assert(Number(summary[1]) > 0, log);
    });
  },
});
