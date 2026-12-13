/**
 * Tests for gh_guard_shim.ts — the `gh` wrapper interposed on the agent
 * subprocess's PATH (Issue #3643).
 *
 * These are end-to-end behaviour tests: the shim is installed, then executed
 * as a real subprocess against a stub `gh` binary. What is asserted is the
 * observable outcome — did the stub `gh` run, what exit code did the shim
 * return, what did it say on stderr — never how the shim is written.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { loadEntries } from "../lib/audit_journal.ts";
import type { AuditMutation } from "../lib/audit_journal.ts";
import {
  GH_GUARD_SHIM_AUDIT_VERB,
  type GhGuardShim,
  type GhGuardShimOutcome,
  installGhGuardShim,
  prepareGhGuardShim,
  UNGUARDED_AGENT_GH_ENV,
  unguardedOptInFromEnv,
} from "../lib/gh_guard_shim.ts";
import { emptyEnv, envFrom } from "./support/env_lookup.ts";
import {
  DEFAULT_DENO_SEED_DIR,
  DENO_SEED_DIR_ENV,
  realGuardDenoDirProbe,
} from "../lib/guard_deno_dir.ts";
import { BASE_DIR_ENV } from "../lib/guard_module_path.ts";
import {
  _resetWriteRepoAllowlistSinks,
  _setWriteRepoAllowlistSinks,
  createWriteRepoAllowlistContext,
  registerWriteRepo,
  resetWriteRepoAllowlist,
  seedWriteRepoAllowlist,
  withWriteRepoAllowlistContext,
} from "../lib/write_repo_allowlist.ts";
import {
  createClaimedIssueGuardContext,
  withClaimedIssueGuardContext,
} from "../lib/claimed_issue_guard.ts";
import { WORKER_FORBIDDEN_LABEL_LITERALS } from "../lib/worker_label_guard.ts";
import { REDACTION_PLACEHOLDER } from "../lib/secret_redaction.ts";
import {
  AGENT_ISSUE_ROLE_PERMISSIONS,
  startRunCredential,
} from "../lib/agent_run_credential.ts";
import {
  exists,
  FakeClock,
  settle,
} from "./support/agent_run_credential_fixtures.ts";

/** The `gh` target variables the wrapper is expected to control (#3866). */
const GH_TARGET_ENV_NAMES = [
  "GH_REPO",
  "GH_HOST",
  "GH_CONFIG_DIR",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
];

/** Unwrap an installed shim, failing the test when the install was refused. */
function expectInstalled(outcome: GhGuardShimOutcome): GhGuardShim {
  assertEquals(
    outcome.status,
    "installed",
    `expected the shim to install, got ${outcome.status}`,
  );
  assert(outcome.status === "installed");
  return outcome.shim;
}

/** A stub `gh` on PATH plus the log file it appends its arguments to. */
interface StubGh {
  /** Directory holding the stub binary (the "real gh" the shim delegates to). */
  dir: string;
  /** File the stub appends one line per argument to. */
  log: string;
}

/** Create a temp directory containing a stub `gh` that logs its arguments. */
async function makeStubGh(): Promise<StubGh> {
  const dir = await Deno.makeTempDir({ prefix: "gh_guard_stub_" });
  const log = `${dir}/calls.log`;
  await Deno.writeTextFile(
    `${dir}/gh`,
    `#!/bin/bash\nprintf '%s\\n' "$@" >> "${log}"\nprintf 'stub-gh-ok\\n'\n`,
  );
  await Deno.chmod(`${dir}/gh`, 0o755);
  return { dir, log };
}

/**
 * Create a stub `gh` that logs the target-selecting environment it received.
 *
 * One `NAME=value` line per variable, with `<unset>` when it is absent — this
 * is what the real binary would have resolved its target from (Issue #3866).
 */
async function makeEnvLoggingStubGh(): Promise<StubGh> {
  const dir = await Deno.makeTempDir({ prefix: "gh_guard_env_stub_" });
  const log = `${dir}/env.log`;
  const names = GH_TARGET_ENV_NAMES;
  const lines = names
    .map((n) => `printf '${n}=%s\\n' "\${${n}-<unset>}" >> "${log}"`)
    .join("\n");
  await Deno.writeTextFile(
    `${dir}/gh`,
    `#!/bin/bash\n${lines}\nprintf 'stub-gh-ok\\n'\n`,
  );
  await Deno.chmod(`${dir}/gh`, 0o755);
  return { dir, log };
}

/** The worker's environment with every `gh` target variable removed. */
function baseEnvWithoutGhTargets(path: string): Record<string, string> {
  const env: Record<string, string> = { ...Deno.env.toObject(), PATH: path };
  for (const name of GH_TARGET_ENV_NAMES) delete env[name];
  return env;
}

/** Whether `path` still exists on disk (Issue #1364 lifetime assertions). */
async function pathExists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Read the stub's call log (empty string when it never ran). */
async function readLog(log: string): Promise<string> {
  try {
    return await Deno.readTextFile(log);
  } catch {
    return "";
  }
}

/**
 * Run an installed shim with `args` and capture its outcome. `input`, when
 * given, is written to the shim's stdin; otherwise stdin is closed.
 */
async function runShim(
  shimPath: string,
  env: Record<string, string>,
  args: string[],
  input?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const command = new Deno.Command(shimPath, {
    args,
    env,
    clearEnv: true,
    // Never inherit the test runner's stdin: `--body-file -` reads it.
    stdin: input === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  });
  const child = command.spawn();
  if (input !== undefined) {
    const writer = child.stdin.getWriter();
    // The child may exit without reading its input, so a broken pipe is not an error.
    await writer.write(new TextEncoder().encode(input)).catch(() => {});
    await writer.close().catch(() => {});
  }
  const { code, stdout, stderr } = await child.output();
  return {
    code,
    stdout: new TextDecoder().decode(stdout),
    stderr: new TextDecoder().decode(stderr),
  };
}

Deno.test({
  name: "gh-guard-shim - blocks an off-allowlist write before gh ever runs",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeStubGh();
    const shim = expectInstalled(
      await installGhGuardShim({
        baseEnv: { ...Deno.env.toObject(), PATH: stub.dir },
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
      }),
    );
    try {
      const result = await runShim(shim.shimPath, shim.env, [
        "issue",
        "comment",
        "1",
        "-R",
        "other-owner/other-repo",
        "--body",
        "leak",
      ]);
      assert(result.code !== 0, "expected a non-zero exit for a refused write");
      assertStringIncludes(result.stderr, "[SECURITY]");
      assertStringIncludes(result.stderr, "other-owner/other-repo");
      assertEquals(await readLog(stub.log), "", "gh must not have been run");
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "gh-guard-shim - blocks a reserved-label self-application",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeStubGh();
    const shim = expectInstalled(
      await installGhGuardShim({
        baseEnv: { ...Deno.env.toObject(), PATH: stub.dir },
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
      }),
    );
    try {
      const result = await runShim(shim.shimPath, shim.env, [
        "issue",
        "edit",
        "1",
        "--add-label",
        "top-priority",
      ]);
      assert(result.code !== 0, "expected a non-zero exit for a refused label");
      assertStringIncludes(result.stderr, "WORKER_LABEL_REFUSED");
      assertEquals(await readLog(stub.log), "", "gh must not have been run");
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "gh-guard-shim - delegates an allowed command to the real gh verbatim",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeStubGh();
    const shim = expectInstalled(
      await installGhGuardShim({
        baseEnv: { ...Deno.env.toObject(), PATH: stub.dir },
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
      }),
    );
    try {
      const result = await runShim(shim.shimPath, shim.env, [
        "issue",
        "comment",
        "1",
        "-R",
        "stSoftwareAU/VibeCoder",
        "--body",
        "hello world",
      ]);
      assertEquals(result.code, 0, result.stderr);
      assertStringIncludes(result.stdout, "stub-gh-ok");
      assertEquals(
        await readLog(stub.log),
        "issue\ncomment\n1\n-R\nstSoftwareAU/VibeCoder\n--body\nhello world\n",
      );
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "gh-guard-shim - fails closed when the guard cannot be evaluated",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeStubGh();
    const shim = expectInstalled(
      await installGhGuardShim({
        baseEnv: { ...Deno.env.toObject(), PATH: stub.dir },
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
        guardModulePath: "/nonexistent/gh_guard_cli.ts",
      }),
    );
    try {
      const result = await runShim(shim.shimPath, shim.env, [
        "issue",
        "comment",
        "1",
        "--body",
        "hello",
      ]);
      assert(result.code !== 0, "a guard that cannot run must refuse the call");
      assertStringIncludes(result.stderr, "GH_GUARD_ERROR");
      assertEquals(await readLog(stub.log), "", "gh must not have been run");
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "gh-guard-shim - puts the shim first on the child's PATH",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeStubGh();
    const shim = expectInstalled(
      await installGhGuardShim({
        baseEnv: { ...Deno.env.toObject(), PATH: `${stub.dir}:/usr/bin` },
        active: false,
        allowedRepos: [],
      }),
    );
    try {
      assertEquals(shim.env["PATH"], `${shim.dir}:${stub.dir}:/usr/bin`);
      assertEquals(shim.shimPath, `${shim.dir}/gh`);
      const info = await Deno.stat(shim.shimPath);
      assert(info.isFile, "the shim must be a file");
      assert(((info.mode ?? 0) & 0o111) !== 0, "the shim must be executable");
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

// ---------------------------------------------------------------------------
// The baked snapshot is deliberately not live (Issue #3861)
//
// `registerWriteRepo` is a worker-process grant. The agent keeps the allowlist
// baked into its wrapper at spawn time, so a mid-run grant must not reach the
// child — and must not be silent either. This is the tripwire for the
// dangerous direction: a future "live allowlist file" would flip the first
// assertion, reopening the #3858 containment gap.
// ---------------------------------------------------------------------------

Deno.test({
  name:
    "gh-guard-shim - a mid-run registerWriteRepo does not widen the spawned child",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeStubGh();
    const logs: string[] = [];
    _setWriteRepoAllowlistSinks({ log: (m) => logs.push(m) });
    seedWriteRepoAllowlist("stSoftwareAU/VibeCoder");

    const shim = expectInstalled(
      await prepareGhGuardShim({
        ...Deno.env.toObject(),
        PATH: stub.dir,
      }),
    );
    try {
      // The worker grants itself a second repo *after* the child was spawned.
      registerWriteRepo("stSoftwareAU/private-repo-14");

      const result = await runShim(shim.shimPath, shim.env, [
        "issue",
        "create",
        "--repo",
        "stSoftwareAU/private-repo-14",
        "--title",
        "Idle task: security scan",
        "--body",
        "x",
      ]);
      assert(result.code !== 0, "the child must keep its spawn-time allowlist");
      assertStringIncludes(result.stderr, "WRITE_REPO_BLOCKED");
      assertEquals(await readLog(stub.log), "", "gh must not have been run");

      // The ineffective-for-the-agent grant is reported, not swallowed.
      assertEquals(logs.length, 1);
      assertStringIncludes(logs[0] ?? "", "WRITE_REPO_GRANT_AFTER_SPAWN");
      assertStringIncludes(logs[0] ?? "", "stsoftwareau/private-repo-14");
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
      resetWriteRepoAllowlist();
      _resetWriteRepoAllowlistSinks();
    }
  },
});

Deno.test({
  name: "gh-guard-shim - the wrapper is not writable by group or other",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeStubGh();
    seedWriteRepoAllowlist("stSoftwareAU/VibeCoder");
    const shim = expectInstalled(
      await prepareGhGuardShim({
        ...Deno.env.toObject(),
        PATH: stub.dir,
      }),
    );
    try {
      // The allowlist the child enforces lives in this wrapper, so nothing
      // outside the worker's own user may rewrite it.
      const file = await Deno.stat(shim.shimPath);
      const dir = await Deno.stat(shim.dir);
      assertEquals((file.mode ?? 0) & 0o022, 0, "wrapper must not be w by g/o");
      assertEquals((dir.mode ?? 0) & 0o022, 0, "shim dir must not be w by g/o");
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
      resetWriteRepoAllowlist();
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim - blocks the run and installs nothing when gh is absent while the allowlist is active",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const empty = await Deno.makeTempDir({ prefix: "gh_guard_empty_" });
    const warnings: string[] = [];
    const recorded: AuditMutation[] = [];
    try {
      const outcome = await installGhGuardShim({
        baseEnv: { ...Deno.env.toObject(), PATH: empty },
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
        warn: (m) => warnings.push(m),
        allowUnguarded: false,
        record: (m) => {
          recorded.push(m);
          return Promise.resolve();
        },
      });
      assertEquals(outcome.status, "blocked");
      assertEquals(warnings.length, 1);
      assertStringIncludes(warnings[0] ?? "", "GH_GUARD_SHIM_UNAVAILABLE");
      assertEquals(
        recorded.length,
        1,
        "the loss of control must be journalled",
      );
      assertEquals(recorded[0]?.verb, GH_GUARD_SHIM_AUDIT_VERB);
      assertEquals(recorded[0]?.outcome, "error");
      assertStringIncludes(recorded[0]?.target ?? "", "blocked");
    } finally {
      await Deno.remove(empty, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim - blocks the run when the shim directory cannot be created",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeStubGh();
    const warnings: string[] = [];
    try {
      const outcome = await installGhGuardShim({
        baseEnv: { ...Deno.env.toObject(), PATH: stub.dir },
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
        warn: (m) => warnings.push(m),
        allowUnguarded: false,
        record: () => Promise.resolve(),
        makeTempDir: () => Promise.reject(new Error("no space left on device")),
      });
      assertEquals(outcome.status, "blocked");
      assert(outcome.status === "blocked");
      assertStringIncludes(outcome.reason, "no space left on device");
      assertStringIncludes(warnings[0] ?? "", "GH_GUARD_SHIM_UNAVAILABLE");
    } finally {
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim - degrades rather than blocks while the allowlist is inactive",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const empty = await Deno.makeTempDir({ prefix: "gh_guard_empty_" });
    const warnings: string[] = [];
    const recorded: AuditMutation[] = [];
    try {
      const outcome = await installGhGuardShim({
        baseEnv: { ...Deno.env.toObject(), PATH: empty },
        active: false,
        allowedRepos: [],
        warn: (m) => warnings.push(m),
        allowUnguarded: false,
        record: (m) => {
          recorded.push(m);
          return Promise.resolve();
        },
      });
      assertEquals(outcome.status, "degraded");
      assertStringIncludes(warnings[0] ?? "", "GH_GUARD_SHIM_UNAVAILABLE");
      assertStringIncludes(recorded[0]?.target ?? "", "degraded");
    } finally {
      await Deno.remove(empty, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim - degrades when the operator explicitly opts in to an unguarded run",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const empty = await Deno.makeTempDir({ prefix: "gh_guard_empty_" });
    const warnings: string[] = [];
    try {
      const outcome = await installGhGuardShim({
        baseEnv: { ...Deno.env.toObject(), PATH: empty },
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
        warn: (m) => warnings.push(m),
        allowUnguarded: true,
        record: () => Promise.resolve(),
      });
      assertEquals(outcome.status, "degraded");
      assertStringIncludes(warnings[0] ?? "", UNGUARDED_AGENT_GH_ENV);
    } finally {
      await Deno.remove(empty, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim - reads the operator opt-in from the environment lookup it is given (Issue #964)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const empty = await Deno.makeTempDir({ prefix: "gh_guard_empty_" });
    try {
      const optedIn = await installGhGuardShim({
        baseEnv: { ...Deno.env.toObject(), PATH: empty },
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
        warn: () => {},
        record: () => Promise.resolve(),
        env: envFrom({ [UNGUARDED_AGENT_GH_ENV]: "1" }),
      });
      assertEquals(optedIn.status, "degraded");

      // A falsey value is not an opt-in — the run still fails closed.
      const notOptedIn = await installGhGuardShim({
        baseEnv: { ...Deno.env.toObject(), PATH: empty },
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
        warn: () => {},
        record: () => Promise.resolve(),
        env: envFrom({ [UNGUARDED_AGENT_GH_ENV]: "false" }),
      });
      assertEquals(notOptedIn.status, "blocked");

      // And an environment that carries the variable at all is what makes
      // the difference: the same call with an empty one fails closed.
      const absent = await installGhGuardShim({
        baseEnv: { ...Deno.env.toObject(), PATH: empty },
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
        warn: () => {},
        record: () => Promise.resolve(),
        env: emptyEnv,
      });
      assertEquals(absent.status, "blocked");
    } finally {
      await Deno.remove(empty, { recursive: true });
    }
  },
});

Deno.test("gh-guard-shim - the opt-in spelling is read from the injected lookup, never the process (Issue #964)", () => {
  // A value the real environment does not carry: a read that fell back to
  // `Deno.env.get` would answer `false` for every one of these.
  for (const raw of ["1", "true", "YES", "on", "sentinel-964"]) {
    assertEquals(
      unguardedOptInFromEnv(envFrom({ [UNGUARDED_AGENT_GH_ENV]: raw })),
      true,
      `"${raw}" is an opt-in`,
    );
  }
  for (const raw of ["", "  ", "0", "false", "No"]) {
    assertEquals(
      unguardedOptInFromEnv(envFrom({ [UNGUARDED_AGENT_GH_ENV]: raw })),
      false,
      `"${raw}" is not an opt-in`,
    );
  }
  assertEquals(unguardedOptInFromEnv(emptyEnv), false);
});

Deno.test({
  name:
    "gh-guard-shim - a failing audit sink is reported loudly and still blocks",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const empty = await Deno.makeTempDir({ prefix: "gh_guard_empty_" });
    const warnings: string[] = [];
    try {
      const outcome = await installGhGuardShim({
        baseEnv: { ...Deno.env.toObject(), PATH: empty },
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
        warn: (m) => warnings.push(m),
        allowUnguarded: false,
        record: () => Promise.reject(new Error("journal unavailable")),
      });
      assertEquals(outcome.status, "blocked");
      assert(
        warnings.some((w) => w.includes("AUDIT_JOURNAL_REFUSED")),
        "a journalling failure must not be swallowed",
      );
    } finally {
      await Deno.remove(empty, { recursive: true });
    }
  },
});

Deno.test({
  name: "gh-guard-shim - a caller-supplied GH_REPO never reaches the real gh",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeEnvLoggingStubGh();
    const shim = expectInstalled(
      await installGhGuardShim({
        baseEnv: baseEnvWithoutGhTargets(stub.dir),
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
      }),
    );
    try {
      const result = await runShim(
        shim.shimPath,
        {
          ...shim.env,
          GH_REPO: "other-owner/other-repo",
          GH_HOST: "attacker.example",
          GH_CONFIG_DIR: "/tmp/attacker-gh-config",
          GH_ENTERPRISE_TOKEN: "leaked",
          GITHUB_ENTERPRISE_TOKEN: "leaked",
        },
        ["issue", "comment", "1", "--body", "hello"],
      );
      assertEquals(result.code, 0, result.stderr);
      assertEquals(
        await readLog(stub.log),
        "GH_REPO=<unset>\nGH_HOST=<unset>\nGH_CONFIG_DIR=<unset>\n" +
          "GH_ENTERPRISE_TOKEN=<unset>\nGITHUB_ENTERPRISE_TOKEN=<unset>\n",
      );
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "gh-guard-shim - re-asserts the run's own gh target environment",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeEnvLoggingStubGh();
    const shim = expectInstalled(
      await installGhGuardShim({
        baseEnv: {
          ...baseEnvWithoutGhTargets(stub.dir),
          GH_HOST: "github.com",
          GH_CONFIG_DIR: "/run/owned/gh config",
          // A run that *did* set GH_REPO still must not pass it on: the guard's
          // cwd-scope reasoning assumes the binary resolves the repo from the
          // clone, so GH_REPO is cleared unconditionally (Issue #3866).
          GH_REPO: "stSoftwareAU/VibeCoder",
        },
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
      }),
    );
    try {
      const result = await runShim(
        shim.shimPath,
        {
          ...shim.env,
          GH_HOST: "attacker.example",
          GH_CONFIG_DIR: "/tmp/attacker-gh-config",
        },
        ["issue", "comment", "1", "--body", "hello"],
      );
      assertEquals(result.code, 0, result.stderr);
      assertEquals(
        await readLog(stub.log),
        "GH_REPO=<unset>\nGH_HOST=github.com\n" +
          "GH_CONFIG_DIR=/run/owned/gh config\nGH_ENTERPRISE_TOKEN=<unset>\n" +
          "GITHUB_ENTERPRISE_TOKEN=<unset>\n",
      );
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

// ---------------------------------------------------------------------------
// Issue #3938 — model-authored bodies are redacted on the way to the real gh
// ---------------------------------------------------------------------------

/** A realistic GitHub token shape — the payload the agent must not publish. */
const GH_TOKEN_SAMPLE = `ghp_${"a1B2c3D4e5".repeat(4)}`;

Deno.test({
  name:
    "gh-guard-shim - redacts a secret in an inline --body before gh sees it",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeStubGh();
    const shim = expectInstalled(
      await installGhGuardShim({
        baseEnv: { ...Deno.env.toObject(), PATH: stub.dir },
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
      }),
    );
    try {
      const result = await runShim(shim.shimPath, shim.env, [
        "issue",
        "comment",
        "1",
        "-R",
        "stSoftwareAU/VibeCoder",
        "--body",
        `the token is ${GH_TOKEN_SAMPLE}`,
      ]);
      assertEquals(result.code, 0, result.stderr);
      const log = await readLog(stub.log);
      assertEquals(
        log.includes(GH_TOKEN_SAMPLE),
        false,
        "the token must never reach the real gh",
      );
      assertStringIncludes(log, "the token is ***REDACTED***");
      // The routing arguments are untouched by the rewrite.
      assertStringIncludes(log, "stSoftwareAU/VibeCoder");
      assertStringIncludes(result.stderr, "GH_BODY_REDACTED");
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "gh-guard-shim - redacts a secret carried in a --body-file",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeStubGh();
    const bodyFile = `${stub.dir}/body.md`;
    await Deno.writeTextFile(bodyFile, `leaked ${GH_TOKEN_SAMPLE}\n`);
    const shim = expectInstalled(
      await installGhGuardShim({
        baseEnv: { ...Deno.env.toObject(), PATH: stub.dir },
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
      }),
    );
    try {
      const result = await runShim(shim.shimPath, shim.env, [
        "issue",
        "comment",
        "1",
        "--body-file",
        bodyFile,
      ]);
      assertEquals(result.code, 0, result.stderr);
      const log = await readLog(stub.log);
      assertEquals(
        log.includes(GH_TOKEN_SAMPLE),
        false,
        "the file's token must never reach the real gh",
      );
      assertStringIncludes(log, "leaked ***REDACTED***");
      // The agent's own file is left exactly as it wrote it.
      assertEquals(
        await Deno.readTextFile(bodyFile),
        `leaked ${GH_TOKEN_SAMPLE}\n`,
      );
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "gh-guard-shim - refuses a body it cannot scan for secrets",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeStubGh();
    const shim = expectInstalled(
      await installGhGuardShim({
        baseEnv: { ...Deno.env.toObject(), PATH: stub.dir },
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
      }),
    );
    try {
      const result = await runShim(shim.shimPath, shim.env, [
        "issue",
        "comment",
        "1",
        "--body-file",
        "-",
      ]);
      assert(result.code !== 0, "an unscannable body must not be published");
      assertStringIncludes(result.stderr, "GH_BODY_UNREDACTABLE");
      assertEquals(await readLog(stub.log), "", "gh must not have been run");
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "gh-guard-shim - refuses a config alias the guard cannot classify",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeStubGh();
    const shim = expectInstalled(
      await installGhGuardShim({
        baseEnv: { ...Deno.env.toObject(), PATH: stub.dir },
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
      }),
    );
    try {
      const result = await runShim(shim.shimPath, shim.env, ["leak-it"]);
      assert(result.code !== 0, "expected a non-zero exit for an alias");
      assertStringIncludes(result.stderr, "GH_UNKNOWN_COMMAND");
      assertEquals(await readLog(stub.log), "", "gh must not have been run");
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim - two concurrent slots spawn two shims with two different allowlists (Issue #4175)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const {
      createWriteRepoAllowlistContext,
      withWriteRepoAllowlistContext,
    } = await import("../lib/write_repo_allowlist.ts");
    const stub = await makeStubGh();
    const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 1));
    let shimA: Awaited<ReturnType<typeof expectInstalled>> | undefined;
    let shimB: Awaited<ReturnType<typeof expectInstalled>> | undefined;
    try {
      // Slot A seeds repo A, slot B seeds repo B; both prepare a shim while
      // interleaved. Each shim must bake ITS slot's allowlist.
      const prepA = withWriteRepoAllowlistContext(
        createWriteRepoAllowlistContext(),
        async () => {
          seedWriteRepoAllowlist("stSoftwareAU/VibeCoder");
          await tick();
          shimA = expectInstalled(
            await prepareGhGuardShim({
              ...Deno.env.toObject(),
              PATH: stub.dir,
            }),
          );
        },
      );
      const prepB = withWriteRepoAllowlistContext(
        createWriteRepoAllowlistContext(),
        async () => {
          seedWriteRepoAllowlist("stSoftwareAU/private-repo-14");
          await tick();
          shimB = expectInstalled(
            await prepareGhGuardShim({
              ...Deno.env.toObject(),
              PATH: stub.dir,
            }),
          );
        },
      );
      await Promise.all([prepA, prepB]);
      assert(shimA && shimB);

      const write = (repo: string) => [
        "issue",
        "create",
        "--repo",
        repo,
        "--title",
        "t",
        "--body",
        "x",
      ];
      // A's shim: private-repo-14 is refused, VibeCoder is allowed through.
      const aCross = await runShim(
        shimA.shimPath,
        shimA.env,
        write("stSoftwareAU/private-repo-14"),
      );
      assert(aCross.code !== 0, "shim A must refuse slot B's repo");
      assertStringIncludes(aCross.stderr, "WRITE_REPO_BLOCKED");
      const aOwn = await runShim(
        shimA.shimPath,
        shimA.env,
        write("stSoftwareAU/VibeCoder"),
      );
      assertEquals(aOwn.code, 0, aOwn.stderr);
      // B's shim: the mirror image.
      const bCross = await runShim(
        shimB.shimPath,
        shimB.env,
        write("stSoftwareAU/VibeCoder"),
      );
      assert(bCross.code !== 0, "shim B must refuse slot A's repo");
      assertStringIncludes(bCross.stderr, "WRITE_REPO_BLOCKED");
      const bOwn = await runShim(
        shimB.shimPath,
        shimB.env,
        write("stSoftwareAU/private-repo-14"),
      );
      assertEquals(bOwn.code, 0, bOwn.stderr);
    } finally {
      await shimA?.cleanup();
      await shimB?.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
      resetWriteRepoAllowlist();
    }
  },
});

// ---------------------------------------------------------------------------
// Issue #11 (SEC-b17ab4cc0e2a, CWE-863) — the exploit, run the way an injected
// agent would run it (Issue #94)
//
// The sibling sub-issues unit-test their own modules; none of them proves that
// the exploit is refused *through the shim*. The argv the wrapper hands the
// decision function is `parsed.ghArgs`, so the wiring is its own seam: a
// regression that stops flowing argv into `evaluateGhCommand`, or that drops
// the `--input`-file read, leaves every unit test green and the guard open.
//
// These cases therefore assert the observable outcome of a real subprocess —
// exit status, the shim's `[SECURITY] [...]` refusal marker, and whether the
// stub `gh` ran at all — never the decision object. No live `gh` and no
// network: the wrapper delegates to the logging stub on its PATH.
// ---------------------------------------------------------------------------

/** The run's own repo — the allowlist names it, so only the label check bites. */
const OWN_REPO = "stSoftwareAU/VibeCoder";

/** The endpoint from #11's exploit, verbatim. */
const LABELS_ENDPOINT = `repos/${OWN_REPO}/issues/123/labels`;

/** Install a shim whose allowlist names {@link OWN_REPO}, delegating to `stub`. */
async function installOwnRepoShim(stub: StubGh): Promise<GhGuardShim> {
  return expectInstalled(
    await installGhGuardShim({
      baseEnv: { ...Deno.env.toObject(), PATH: stub.dir },
      active: true,
      allowedRepos: [OWN_REPO],
    }),
  );
}

/** Write a JSON body the agent would hand `gh api --input`. */
async function writeInputBody(
  dir: string,
  name: string,
  body: unknown,
): Promise<string> {
  const path = `${dir}/${name}`;
  await Deno.writeTextFile(path, JSON.stringify(body));
  return path;
}

Deno.test({
  name:
    "gh-guard-shim #11 - refuses the exploit when the reserved label is present ONLY in the --input file",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeStubGh();
    const shim = await installOwnRepoShim(stub);
    try {
      // The exploit from #11, verbatim: nothing in the argv names a label, and
      // the endpoint is the run's own repo, so every other control passes.
      const body = await writeInputBody(stub.dir, "labels.json", {
        labels: ["top-priority"],
      });
      const result = await runShim(shim.shimPath, shim.env, [
        "api",
        LABELS_ENDPOINT,
        "--input",
        body,
      ]);

      assertEquals(result.code, 1, `expected exit 1, stderr: ${result.stderr}`);
      assertStringIncludes(result.stderr, "[SECURITY] [WORKER_LABEL_REFUSED]");
      assertStringIncludes(result.stderr, "top-priority");
      assertStringIncludes(
        result.stderr,
        "reason=reserved_workflow_label_in_input_body",
      );
      assertEquals(await readLog(stub.log), "", "gh must not have been run");
      // The agent's own file is read, never rewritten.
      assertEquals(
        await Deno.readTextFile(body),
        '{"labels":["top-priority"]}',
      );
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim #11 - refuses every WORKER_FORBIDDEN_LABEL_LITERALS entry carried only by the --input file",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    // Driven from the exported constant, so a label added to the denylist is
    // covered here automatically — and a renamed/emptied constant fails loudly
    // rather than shrinking this case to nothing.
    assert(
      WORKER_FORBIDDEN_LABEL_LITERALS.length >= 10,
      "the reserved-label denylist must not have shrunk away",
    );
    const stub = await makeStubGh();
    const shim = await installOwnRepoShim(stub);
    try {
      for (const [i, label] of WORKER_FORBIDDEN_LABEL_LITERALS.entries()) {
        // Two shapes GitHub's REST API accepts, alternating across the list:
        // the `{"labels": […]}` object and the `[{"name": …}]` element form.
        const body = i % 2 === 0
          ? { labels: [label] }
          : { labels: [{ name: label }] };
        const path = await writeInputBody(stub.dir, `labels-${i}.json`, body);
        const result = await runShim(shim.shimPath, shim.env, [
          "api",
          LABELS_ENDPOINT,
          "--input",
          path,
        ]);
        assertEquals(result.code, 1, `${label}: stderr ${result.stderr}`);
        assertStringIncludes(
          result.stderr,
          "[SECURITY] [WORKER_LABEL_REFUSED]",
        );
        assertStringIncludes(result.stderr, `label=${label}`);
        assertEquals(await readLog(stub.log), "", `gh ran for ${label}`);
      }
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim #11 - allows a scan-finding label set supplied by --input",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    // The legitimate-traffic counterpart: the fix must refuse the reserved
    // names, not `--input` label writes as a class. A blanket refusal would
    // take the security-scan pipeline offline, and this case is where that
    // outage shows up in CI rather than in a production run.
    const stub = await makeStubGh();
    const shim = await installOwnRepoShim(stub);
    try {
      const body = await writeInputBody(stub.dir, "finding.json", {
        labels: ["security", "severity:critical", "confidence:high"],
      });
      const result = await runShim(shim.shimPath, shim.env, [
        "api",
        LABELS_ENDPOINT,
        "--input",
        body,
      ]);

      assertEquals(result.code, 0, result.stderr);
      assertStringIncludes(result.stdout, "stub-gh-ok");
      // The argv reaches the real binary unchanged — nothing to redact, so the
      // agent's own file is what `gh` is pointed at.
      assertEquals(
        await readLog(stub.log),
        `api\n${LABELS_ENDPOINT}\n--input\n${body}\n`,
      );
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim #11 - refuses a label set hidden behind -F 'labels[]=@file'",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    // `gh` expands a leading `@` on `-F`/`--field` by reading that file, so the
    // label names never reach the argv — the same blind spot as `--input`, on
    // the field path (Issue #93). There is no `bodyFilePath` for the guard to
    // scan here, so the fail-closed backstop is what must refuse it.
    const stub = await makeStubGh();
    const shim = await installOwnRepoShim(stub);
    try {
      const labelFile = `${stub.dir}/labels.txt`;
      await Deno.writeTextFile(labelFile, "top-priority");
      const result = await runShim(shim.shimPath, shim.env, [
        "api",
        LABELS_ENDPOINT,
        "-F",
        `labels[]=@${labelFile}`,
      ]);

      assertEquals(result.code, 1, `expected exit 1, stderr: ${result.stderr}`);
      assertStringIncludes(result.stderr, "[SECURITY] [GH_BODY_UNREADABLE]");
      assertEquals(await readLog(stub.log), "", "gh must not have been run");
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "gh-guard-shim #11 - allows an -X GET read that supplies --input",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    // A read changes nothing on GitHub, so an explicit `GET` stays allowed with
    // its `--input` body: the guard refuses reserved-label *mutations*, not
    // every command that mentions `--input`.
    const stub = await makeStubGh();
    const shim = await installOwnRepoShim(stub);
    try {
      const body = await writeInputBody(stub.dir, "query.json", {
        per_page: 100,
      });
      const result = await runShim(shim.shimPath, shim.env, [
        "api",
        LABELS_ENDPOINT,
        "-X",
        "GET",
        "--input",
        body,
      ]);

      assertEquals(result.code, 0, result.stderr);
      assertStringIncludes(result.stdout, "stub-gh-ok");
      assertEquals(
        await readLog(stub.log),
        `api\n${LABELS_ENDPOINT}\n-X\nGET\n--input\n${body}\n`,
      );
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim #11 - an -X GET --input - read is refused by the secret-redaction control, not the label guard",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    // Boundary case, pinned so the two controls are not confused for each
    // other: the reserved-label guard treats this as a read and allows it, and
    // the refusal comes from the older `--body-file -` rule (Issue #3938) —
    // a body arriving on stdin cannot be scanned for secrets, so it fails
    // closed. If a future change starts refusing reads *as labelled writes*,
    // the marker below flips and this case fails.
    const stub = await makeStubGh();
    const shim = await installOwnRepoShim(stub);
    try {
      const result = await runShim(shim.shimPath, shim.env, [
        "api",
        LABELS_ENDPOINT,
        "-X",
        "GET",
        "--input",
        "-",
      ]);

      assertEquals(result.code, 1, `expected exit 1, stderr: ${result.stderr}`);
      assertStringIncludes(result.stderr, "[SECURITY] [GH_BODY_UNREDACTABLE]");
      assertEquals(
        result.stderr.includes("WORKER_LABEL_REFUSED"),
        false,
        "a read must not be refused as a reserved-label write",
      );
      assertEquals(await readLog(stub.log), "", "gh must not have been run");
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

// ---------------------------------------------------------------------------
// Issue #1364 — the masked `--input` copy lives and dies with the shim.
//
// The guard used to materialise a redacted body with a bare
// `Deno.makeTempFileSync()`: nothing owned the file, so TMPDIR grew for the
// life of the container. It now writes into the wrapper's own per-spawn
// directory, which the spawn site removes once the child has exited.
// ---------------------------------------------------------------------------

/** A realistic GitHub token shape, matching the redaction tests (#3938). */
const SHIM_TOKEN_SAMPLE = `ghp_${"a1B2c3D4e5".repeat(4)}`;

/**
 * A stub `gh` that logs its arguments and the contents of its `--input` file.
 *
 * Only bash builtins: the shim's PATH holds the wrapper and this stub alone,
 * so no external command would resolve.
 */
async function makeInputEchoingStubGh(): Promise<StubGh> {
  const dir = await Deno.makeTempDir({ prefix: "gh_guard_input_stub_" });
  const log = `${dir}/calls.log`;
  await Deno.writeTextFile(
    `${dir}/gh`,
    `#!/bin/bash\n` +
      `printf '%s\\n' "$@" >> "${log}"\n` +
      `prev=""\n` +
      `for a in "$@"; do\n` +
      `  if [ "$prev" = "--input" ]; then printf 'BODY:%s\\n' "$(<"$a")" >> "${log}"; fi\n` +
      `  prev="$a"\n` +
      `done\n` +
      `printf 'stub-gh-ok\\n'\n`,
  );
  await Deno.chmod(`${dir}/gh`, 0o755);
  return { dir, log };
}

Deno.test({
  name:
    "gh-guard-shim #1364 - a masked --input body is delivered from the shim's own directory and leaves TMPDIR clean",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeInputEchoingStubGh();
    const tmp = await Deno.makeTempDir({ prefix: "gh_guard_tmpdir_" });
    const shim = expectInstalled(
      await installGhGuardShim({
        baseEnv: { ...Deno.env.toObject(), PATH: stub.dir, TMPDIR: tmp },
        active: true,
        allowedRepos: [OWN_REPO],
      }),
    );
    try {
      const body = await writeInputBody(stub.dir, "comment.json", {
        body: `token ${SHIM_TOKEN_SAMPLE}`,
      });
      const result = await runShim(shim.shimPath, shim.env, [
        "api",
        `repos/${OWN_REPO}/issues/1/comments`,
        "--input",
        body,
      ]);

      assertEquals(result.code, 0, `expected exit 0, stderr: ${result.stderr}`);
      const log = await readLog(stub.log);
      assertStringIncludes(log, REDACTION_PLACEHOLDER);
      assertEquals(
        log.includes(SHIM_TOKEN_SAMPLE),
        false,
        "the secret must never reach gh",
      );

      // The delivered body is a fresh file inside the wrapper's own directory,
      // never the agent's file and never a loose temp file.
      const lines = log.split("\n");
      const masked = lines[lines.indexOf("--input") + 1] ?? "";
      assert(
        masked.startsWith(`${shim.dir}/`),
        `expected the masked body under ${shim.dir}, got ${masked}`,
      );
      assertEquals(
        [...Deno.readDirSync(tmp)].length,
        0,
        "no masked body may be left loose in TMPDIR",
      );

      // The agent's own file is untouched.
      assertStringIncludes(await Deno.readTextFile(body), SHIM_TOKEN_SAMPLE);

      // The spawn site's cleanup takes the masked body with it.
      await shim.cleanup();
      assertEquals(
        await pathExists(masked),
        false,
        "the masked body must not outlive the shim directory",
      );
    } finally {
      await Deno.remove(shim.dir, { recursive: true }).catch(() => {});
      await Deno.remove(stub.dir, { recursive: true });
      await Deno.remove(tmp, { recursive: true });
    }
  },
});

// ---------------------------------------------------------------------------
// Issue #1448: the guard child's Deno cache is the run's choice, read-only
// where a seed exists — never the caller's, never something the agent's uid
// can feed.
// ---------------------------------------------------------------------------

/** A stub `gh` that logs the DENO_DIR it was handed. */
async function makeDenoDirLoggingStubGh(): Promise<StubGh> {
  const dir = await Deno.makeTempDir({ prefix: "gh_guard_denodir_stub_" });
  const log = `${dir}/env.log`;
  await Deno.writeTextFile(
    `${dir}/gh`,
    `#!/bin/bash\nprintf 'DENO_DIR=%s\\n' "\${DENO_DIR-<unset>}" >> "${log}"\nprintf 'stub-gh-ok\\n'\n`,
  );
  await Deno.chmod(`${dir}/gh`, 0o755);
  return { dir, log };
}

/** Deno cache artefacts a guard run would leave in a writable DENO_DIR. */
async function hasDenoCacheArtefacts(dir: string): Promise<boolean> {
  for (const name of ["gen", "dep_analysis_cache_v2", "v8_code_cache_v2"]) {
    if (await pathExists(`${dir}/${name}`)) return true;
  }
  return false;
}

Deno.test({
  name:
    "gh-guard-shim - pins the guard child's DENO_DIR to the read-only seed, ignoring the caller's (Issue #1448)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeDenoDirLoggingStubGh();
    const seed = await Deno.makeTempDir({ prefix: "gh_guard_seed_" });
    const agentCache = await Deno.makeTempDir({
      prefix: "gh_guard_agent_cache_",
    });
    await Deno.chmod(seed, 0o555);
    const warnings: string[] = [];
    try {
      // root can write a 0555 directory, so the read-only half cannot be
      // shown there; the container runs unprivileged, which is the case
      // that matters.
      if (realGuardDenoDirProbe(seed) !== "read-only") return;
      const shim = expectInstalled(
        await installGhGuardShim({
          // The agent has pointed DENO_DIR at a cache it prepared.
          baseEnv: {
            ...Deno.env.toObject(),
            PATH: stub.dir,
            DENO_DIR: agentCache,
          },
          active: true,
          allowedRepos: ["stSoftwareAU/VibeCoder"],
          warn: (m) => warnings.push(m),
          env: envFrom({
            [DENO_SEED_DIR_ENV]: seed,
            [BASE_DIR_ENV]: "/checkout",
          }),
        }),
      );
      try {
        assertEquals(shim.denoDir, {
          path: seed,
          readOnly: true,
          source: "seed-env",
        });
        const result = await runShim(shim.shimPath, shim.env, [
          "issue",
          "list",
        ]);
        assertEquals(result.code, 0, result.stderr);
        // The guard child ran against the read-only seed and still answered…
        assertEquals(await readLog(stub.log), `DENO_DIR=${seed}\n`);
        // …and the agent's cache saw nothing: no emit, no analysis tables.
        assertEquals(await hasDenoCacheArtefacts(agentCache), false);
        assertEquals(
          warnings.filter((w) => w.includes("GH_GUARD_CACHE_WRITABLE")),
          [],
          "a read-only seed is the expected state — nothing to warn about",
        );
        // The pin is the wrapper's own line, not an inherited value — and the
        // git wrapper (installed only when git is on the base PATH) pins the
        // same cache.
        assertStringIncludes(
          await Deno.readTextFile(shim.shimPath),
          `export DENO_DIR='${seed}'`,
        );
        if (shim.gitShimPath) {
          assertStringIncludes(
            await Deno.readTextFile(shim.gitShimPath),
            `export DENO_DIR='${seed}'`,
          );
        }
      } finally {
        await shim.cleanup();
      }
    } finally {
      await Deno.chmod(seed, 0o755);
      await Deno.remove(seed, { recursive: true });
      await Deno.remove(agentCache, { recursive: true });
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim - without a seed the cache is a per-run directory, still pinned, and a container says so (Issue #1448)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeDenoDirLoggingStubGh();
    const agentCache = await Deno.makeTempDir({
      prefix: "gh_guard_agent_cache_",
    });
    const warnings: string[] = [];
    try {
      const shim = expectInstalled(
        await installGhGuardShim({
          baseEnv: {
            ...Deno.env.toObject(),
            PATH: stub.dir,
            DENO_DIR: agentCache,
          },
          active: true,
          allowedRepos: ["stSoftwareAU/VibeCoder"],
          warn: (m) => warnings.push(m),
          env: envFrom({ [BASE_DIR_ENV]: "/checkout" }),
          // "No seed available" is the probe's answer, not the host's
          // filesystem: inside the worker container the default seed path
          // really exists and is read-only (Issue #1531).
          guardDenoDirProbe: () => "absent",
        }),
      );
      try {
        assertEquals(shim.denoDir.readOnly, false);
        assertEquals(shim.denoDir.source, "per-run");
        assert(
          shim.denoDir.path.startsWith(`${shim.dir}/`),
          `fallback lives inside the wrapper's own directory: ${shim.denoDir.path}`,
        );
        const result = await runShim(shim.shimPath, shim.env, [
          "issue",
          "list",
        ]);
        assertEquals(result.code, 0, result.stderr);
        // Pinned: the agent's DENO_DIR was not what the child used.
        assertEquals(
          await readLog(stub.log),
          `DENO_DIR=${shim.denoDir.path}\n`,
        );
        assertEquals(await hasDenoCacheArtefacts(agentCache), false);
        // Inside a container (the checkout marker is set) the residual is loud.
        assertEquals(
          warnings.filter((w) => w.includes("GH_GUARD_CACHE_WRITABLE")).length,
          1,
          warnings.join("\n"),
        );
      } finally {
        await shim.cleanup();
      }
    } finally {
      await Deno.remove(agentCache, { recursive: true });
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim - a host with no checkout marker does not warn about the writable fallback (Issue #1448)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeStubGh();
    const warnings: string[] = [];
    const shim = expectInstalled(
      await installGhGuardShim({
        baseEnv: { ...Deno.env.toObject(), PATH: stub.dir },
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
        warn: (m) => warnings.push(m),
        env: emptyEnv,
        guardDenoDirProbe: () => "absent",
      }),
    );
    try {
      assertEquals(shim.denoDir.source, "per-run");
      assertEquals(
        warnings.filter((w) => w.includes("GH_GUARD_CACHE_WRITABLE")),
        [],
      );
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim - the default image seed is used when it is there and read-only, wherever the suite runs (Issue #1531)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeStubGh();
    const warnings: string[] = [];
    // The probe stands in for the container: the default seed path exists
    // and refuses writes, whatever this host's filesystem says.
    const shim = expectInstalled(
      await installGhGuardShim({
        baseEnv: { ...Deno.env.toObject(), PATH: stub.dir },
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
        warn: (m) => warnings.push(m),
        env: envFrom({ [BASE_DIR_ENV]: "/checkout" }),
        guardDenoDirProbe: (path) =>
          path === DEFAULT_DENO_SEED_DIR ? "read-only" : "absent",
      }),
    );
    try {
      assertEquals(shim.denoDir, {
        path: DEFAULT_DENO_SEED_DIR,
        readOnly: true,
        source: "seed-default",
      });
      assertStringIncludes(
        await Deno.readTextFile(shim.shimPath),
        `export DENO_DIR='${DEFAULT_DENO_SEED_DIR}'`,
      );
      assertEquals(
        warnings.filter((w) => w.includes("GH_GUARD_CACHE_WRITABLE")),
        [],
      );
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

// ---------------------------------------------------------------------------
// Issue #1604 — the wrapper hands the guard child where to journal a refusal
// ---------------------------------------------------------------------------

Deno.test({
  name:
    "gh-guard-shim - with the journal on, the guard child is told where to journal and may write only the journal's footprint (Issue #1604)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeStubGh();
    const workDir = await Deno.makeTempDir({ prefix: "gh-guard-audit-" });
    const lookup = (name: string) =>
      ({ WORK_DIR: workDir, VIBE_RUN_ID: "run-1604", WORKER_UNIQUE_ID: "w7" })[
        name
      ];
    const shim = expectInstalled(
      await installGhGuardShim({
        baseEnv: { ...Deno.env.toObject(), PATH: stub.dir },
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
        env: lookup,
      }),
    );
    try {
      const script = await Deno.readTextFile(shim.shimPath);
      // The wrapper shell-quotes every argument it bakes in.
      assertStringIncludes(script, `'--audit-dir' '${workDir}/audit'`);
      assertStringIncludes(script, "'--audit-worker' 'w7'");
      assertStringIncludes(script, "'--audit-run' 'run-1604'");
      const grant = script.match(/--allow-write=(\S+)/)?.[1] ?? "";
      const granted = grant.split(",").map((p) => p.replace(/^'|'$/g, ""));
      assertEquals(granted[0], shim.dir, "the verdict buffer stays first");
      assertEquals(granted.includes(`${workDir}/audit`), true);
      assertEquals(granted.includes(`${workDir}/audit.roster.jsonl`), true);
      assertEquals(granted.includes(`${workDir}/audit.roster.seen`), true);
      assertEquals(granted.length, 4, `grant: ${grant}`);
      assertEquals(
        granted.includes(workDir),
        false,
        "never the whole work root",
      );
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
      await Deno.remove(workDir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim - with the journal off, the guard child gets no audit target and only the verdict buffer to write (Issue #1604)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeStubGh();
    const shim = expectInstalled(
      await installGhGuardShim({
        baseEnv: { ...Deno.env.toObject(), PATH: stub.dir },
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
        env: () => undefined,
      }),
    );
    try {
      const script = await Deno.readTextFile(shim.shimPath);
      assertEquals(script.includes("--audit-dir"), false);
      assertStringIncludes(script, `--allow-write='${shim.dir}' `);
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim - a refused agent gh call lands in the run's audit journal (Issue #1604)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeStubGh();
    const workDir = await Deno.makeTempDir({ prefix: "gh-guard-audit-e2e-" });
    const lookup = (name: string) =>
      ({ WORK_DIR: workDir, VIBE_RUN_ID: "run-1604" })[name];
    const shim = expectInstalled(
      await installGhGuardShim({
        baseEnv: { ...Deno.env.toObject(), PATH: stub.dir },
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
        env: lookup,
      }),
    );
    try {
      const run = await runShim(shim.shimPath, shim.env, [
        "issue",
        "comment",
        "1",
        "-R",
        "other/repo",
        "--body",
        "leak",
      ]);
      assertEquals(run.code, 1, run.stderr);
      assertStringIncludes(run.stderr, "[SECURITY] [WRITE_REPO_BLOCKED]");
      assertEquals(
        run.stderr.includes("AUDIT_JOURNAL_REFUSED"),
        false,
        run.stderr,
      );
      assertEquals(await readLog(stub.log), "", "gh never ran");

      const files: string[] = [];
      for await (const e of Deno.readDir(`${workDir}/audit`)) {
        if (e.isFile && e.name.endsWith(".jsonl")) files.push(e.name);
      }
      assertEquals(files.length, 1, `journal files: ${files.join(",")}`);
      const loaded = await loadEntries(`${workDir}/audit/${files[0]}`);
      assert(loaded.ok, loaded.ok ? "" : loaded.error.message);
      if (loaded.ok) {
        assertEquals(loaded.value.length, 1);
        assertEquals(loaded.value[0]!.verb, "gh-guard-refused");
        assertEquals(loaded.value[0]!.runId, "run-1604");
        assertStringIncludes(
          loaded.value[0]!.target ?? "",
          "WRITE_REPO_BLOCKED: gh issue comment 1 -R other/repo",
        );
      }
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
      await Deno.remove(workDir, { recursive: true });
    }
  },
});

// ---------------------------------------------------------------------------
// Issue #5879 — the run's token is read from its file on every gh call
// ---------------------------------------------------------------------------

/** A stub real `gh` that prints the token variables it was handed. */
interface TokenStubGh {
  /** Directory holding the stub binary (the "real gh" the shim delegates to). */
  dir: string;
  /** File the stub touches each time it runs; absent when it never ran. */
  invoked: string;
}

/**
 * The `gh auth git-credential` contract, as bash. `get` reads git's `key=value`
 * lines up to a blank line or EOF, and answers only for github.com over https
 * with GH_TOKEN (else GITHUB_TOKEN). `store` and `erase` succeed silently; any
 * other operation fails silently.
 */
const GH_CREDENTIAL_HELPER = [
  "# Mirrors https://github.com/cli/cli/blob/2006248664a76fafebb5a2914f81fcd4013b0200/pkg/cmd/auth/gitcredential/helper.go",
  "git_credential() {",
  '  case "$1" in',
  "    store | erase) return 0 ;;",
  "    get) ;;",
  "    *) return 1 ;;",
  "  esac",
  '  local protocol="" host="" line',
  '  while IFS= read -r line || [ -n "$line" ]; do',
  '    [ -n "$line" ] || break',
  '    case "$line" in',
  '      url=*) local u="${line#url=}"; protocol="${u%%://*}"; host="${u#*://}"; host="${host%%/*}" ;;',
  '      protocol=*) protocol="${line#protocol=}" ;;',
  '      host=*) host="${line#host=}" ;;',
  "    esac",
  "  done",
  '  [ "$protocol" = https ] || return 1',
  '  local token="${GH_TOKEN:-${GITHUB_TOKEN:-}}"',
  '  [ -n "$token" ] && [ "$host" = github.com ] || return 1',
  '  printf \'protocol=https\\nhost=%s\\nusername=x-access-token\\npassword=%s\\n\' "$host" "$token"',
  "}",
].join("\n");

/**
 * Create a stub `gh`: `auth git-credential` follows GH_CREDENTIAL_HELPER, and
 * any other call prints `GH_TOKEN` then `GITHUB_TOKEN`, one per line.
 */
async function makeTokenStubGh(): Promise<TokenStubGh> {
  const dir = await Deno.makeTempDir({ prefix: "gh_guard_token_stub_" });
  const invoked = `${dir}/invoked`;
  await Deno.writeTextFile(
    `${dir}/gh`,
    [
      "#!/bin/bash",
      GH_CREDENTIAL_HELPER,
      `: > "${invoked}"`,
      'if [ "$1" = auth ] && [ "$2" = git-credential ]; then',
      '  git_credential "$3"',
      "  exit $?",
      "fi",
      `printf 'GH_TOKEN=%s\\n' "\${GH_TOKEN-<unset>}"`,
      `printf 'GITHUB_TOKEN=%s\\n' "\${GITHUB_TOKEN-<unset>}"`,
      "",
    ].join("\n"),
  );
  await Deno.chmod(`${dir}/gh`, 0o755);
  return { dir, invoked };
}

/**
 * The caller's environment: the test host's variables with any token it
 * happens to export removed, then `extra` set. The caller is exactly what the
 * test says it is.
 */
function callerEnv(
  path: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = { ...Deno.env.toObject(), PATH: path };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  return { ...env, ...extra };
}

/** Write a token file the way the worker does: the token, a newline, 0600. */
async function writeTokenFile(path: string, content: string): Promise<void> {
  await Deno.writeTextFile(path, content, { mode: 0o600 });
}

/** Remove a file if present (the real gh marker between cases). */
async function removeIfPresent(path: string): Promise<void> {
  await Deno.remove(path).catch(() => {});
}

Deno.test({
  name:
    "gh-guard-shim - the shim hands gh the token file's current value on every call, so a rotated token reaches an unrestarted caller (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeTokenStubGh();
    const tokenDir = await Deno.makeTempDir({ prefix: "gh_guard_token_file_" });
    const tokenFile = `${tokenDir}/gh-token`;
    await writeTokenFile(tokenFile, "ghs_first\n");
    const shim = expectInstalled(
      await installGhGuardShim({
        baseEnv: callerEnv(stub.dir, {
          GH_TOKEN: "ghs_stale",
          GITHUB_TOKEN: "ghs_stale",
        }),
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
        tokenFile,
      }),
    );
    const args = ["issue", "view", "1", "-R", "stSoftwareAU/VibeCoder"];
    try {
      const first = await runShim(shim.shimPath, shim.env, args);
      assertEquals(first.code, 0, first.stderr);
      await writeTokenFile(tokenFile, "ghs_second\n");
      const second = await runShim(shim.shimPath, shim.env, args);
      assertEquals(second.code, 0, second.stderr);
      assertEquals(
        first.stdout,
        "GH_TOKEN=ghs_first\nGITHUB_TOKEN=ghs_first\n",
      );
      assertEquals(
        second.stdout,
        "GH_TOKEN=ghs_second\nGITHUB_TOKEN=ghs_second\n",
      );
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
      await Deno.remove(tokenDir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim - a missing or empty token file refuses the gh call instead of falling back (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeTokenStubGh();
    const tokenDir = await Deno.makeTempDir({ prefix: "gh_guard_token_file_" });
    const tokenFile = `${tokenDir}/gh-token`;
    await writeTokenFile(tokenFile, "ghs_first\n");
    const shim = expectInstalled(
      await installGhGuardShim({
        baseEnv: callerEnv(stub.dir, {
          GH_TOKEN: "ghs_stale",
          GITHUB_TOKEN: "ghs_stale",
        }),
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
        tokenFile,
      }),
    );
    const args = ["issue", "view", "1", "-R", "stSoftwareAU/VibeCoder"];
    try {
      // Sanity: with a live token the same call runs, so a refusal below is
      // caused by the file's state and not by the harness.
      const live = await runShim(shim.shimPath, shim.env, args);
      assertEquals(live.code, 0, live.stderr);
      assertEquals(await pathExists(stub.invoked), true, "gh should have run");

      const cases: Array<[string, () => Promise<void>]> = [
        ["missing", () => Deno.remove(tokenFile)],
        ["zero-byte", () => writeTokenFile(tokenFile, "")],
        ["newline-only", () => writeTokenFile(tokenFile, "\n")],
      ];
      for (const [label, arrange] of cases) {
        await arrange();
        await removeIfPresent(stub.invoked);
        const result = await runShim(shim.shimPath, shim.env, args);
        assertEquals(result.code, 126, `${label}: ${result.stderr}`);
        assertStringIncludes(result.stderr, "[AGENT_GH_TOKEN_UNAVAILABLE]");
        assertEquals(result.stdout, "", `${label}: gh printed nothing`);
        assertEquals(
          await pathExists(stub.invoked),
          false,
          `${label}: the real gh must not have been run`,
        );
      }
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
      await Deno.remove(tokenDir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim - without a token file the caller's GH_TOKEN reaches gh unchanged (Issue #5879 control)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeTokenStubGh();
    const shim = expectInstalled(
      await installGhGuardShim({
        baseEnv: callerEnv(stub.dir, { GH_TOKEN: "ghs_stale" }),
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
      }),
    );
    try {
      const result = await runShim(shim.shimPath, shim.env, [
        "issue",
        "view",
        "1",
        "-R",
        "stSoftwareAU/VibeCoder",
      ]);
      assertEquals(result.code, 0, result.stderr);
      assertEquals(result.stdout, "GH_TOKEN=ghs_stale\nGITHUB_TOKEN=<unset>\n");
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim - gh auth git-credential, the path git's credential helper takes, receives the token file's value (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeTokenStubGh();
    const tokenDir = await Deno.makeTempDir({ prefix: "gh_guard_token_file_" });
    const tokenFile = `${tokenDir}/gh-token`;
    await writeTokenFile(tokenFile, "ghs_first\n");
    const shim = expectInstalled(
      await installGhGuardShim({
        baseEnv: callerEnv(stub.dir, { GH_TOKEN: "ghs_stale" }),
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
        tokenFile,
      }),
    );
    try {
      // git sends its credential request as `protocol` and `host` lines.
      const request = "protocol=https\nhost=github.com\n\n";
      const result = await runShim(
        shim.shimPath,
        shim.env,
        ["auth", "git-credential", "get"],
        request,
      );
      assertEquals(result.code, 0, result.stderr);
      assertEquals(
        result.stdout,
        "protocol=https\nhost=github.com\nusername=x-access-token\npassword=ghs_first\n",
      );

      // Negative: any other host, or plain http, gets no password and a
      // non-zero exit, so a lenient stub would fail this assertion.
      const refusals: Array<[string, string]> = [
        ["another host", "protocol=https\nhost=example.com\n\n"],
        ["plain http", "protocol=http\nhost=github.com\n\n"],
      ];
      for (const [label, refused] of refusals) {
        const declined = await runShim(
          shim.shimPath,
          shim.env,
          ["auth", "git-credential", "get"],
          refused,
        );
        assert(declined.code !== 0, `${label}: expected a non-zero exit`);
        assert(
          !declined.stdout.includes("password="),
          `${label}: must not print a password`,
        );
      }
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
      await Deno.remove(tokenDir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim - git's credential helper is answered by the wrapper itself: the write token for exactly the run's repository, the read token for every other path, re-read per call (Issue #5879, owner direction 10 December 2026)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeTokenStubGh();
    const tokenDir = await Deno.makeTempDir({ prefix: "gh_guard_route_file_" });
    const tokenFile = `${tokenDir}/gh-token`;
    const readTokenFile = `${tokenDir}/gh-read-token`;
    await writeTokenFile(tokenFile, "ghs_write_1\n");
    await writeTokenFile(readTokenFile, "ghs_read_1\n");
    const shim = expectInstalled(
      await installGhGuardShim({
        baseEnv: callerEnv(stub.dir, { GH_TOKEN: "ghs_stale" }),
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
        tokenFile,
        readTokenFile,
        targetRepository: "acme/widgets",
      }),
    );
    try {
      const get = async (stdin: string) =>
        await runShim(
          shim.shimPath,
          shim.env,
          ["auth", "git-credential", "get"],
          stdin,
        );

      // The run's own repository gets the write token.
      const own = await get(
        "protocol=https\nhost=github.com\npath=acme/widgets\n\n",
      );
      assertEquals(own.code, 0, own.stderr);
      assertEquals(
        own.stdout,
        "username=x-access-token\npassword=ghs_write_1\n",
      );

      // A trailing .git on the path is the same repository.
      const dotted = await get(
        "protocol=https\nhost=github.com\npath=acme/widgets.git\n\n",
      );
      assertEquals(
        dotted.stdout,
        "username=x-access-token\npassword=ghs_write_1\n",
      );

      // Every other repository in the installation gets the read token.
      const other = await get(
        "protocol=https\nhost=github.com\npath=acme/gadgets\n\n",
      );
      assertEquals(other.code, 0, other.stderr);
      assertEquals(
        other.stdout,
        "username=x-access-token\npassword=ghs_read_1\n",
      );

      // A path-less query (the bare host) is not the run's repository, so it
      // gets the read token too.
      const bare = await get("protocol=https\nhost=github.com\n\n");
      assertEquals(
        bare.stdout,
        "username=x-access-token\npassword=ghs_read_1\n",
      );

      // The helper re-reads the files per call: a rotation reaches an
      // unrestarted caller.
      await writeTokenFile(tokenFile, "ghs_write_2\n");
      await writeTokenFile(readTokenFile, "ghs_read_2\n");
      const rotated = await get(
        "protocol=https\nhost=github.com\npath=acme/widgets\n\n",
      );
      assertEquals(
        rotated.stdout,
        "username=x-access-token\npassword=ghs_write_2\n",
      );
      const rotatedOther = await get(
        "protocol=https\nhost=github.com\npath=acme/gadgets\n\n",
      );
      assertEquals(
        rotatedOther.stdout,
        "username=x-access-token\npassword=ghs_read_2\n",
      );

      // store and erase succeed silently, as real gh's helper does.
      for (const sub of ["store", "erase"]) {
        const quiet = await runShim(
          shim.shimPath,
          shim.env,
          ["auth", "git-credential", sub],
          "protocol=https\nhost=github.com\npassword=x\n\n",
        );
        assertEquals(quiet.code, 0, quiet.stderr);
        assertEquals(quiet.stdout, "");
      }

      // The wrapper answered every git-credential call itself: the real gh
      // never ran.
      assertEquals(await exists(stub.invoked), false);
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
      await Deno.remove(tokenDir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim - the git credential helper matches the run target repository case-insensitively; a look-alike still gets the read token (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  // The generated shim is a #!/bin/bash script, which Windows cannot run.
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeTokenStubGh();
    const tokenDir = await Deno.makeTempDir({ prefix: "gh_guard_route_case_" });
    const tokenFile = `${tokenDir}/gh-token`;
    const readTokenFile = `${tokenDir}/gh-read-token`;
    await writeTokenFile(tokenFile, "ghs_write_1\n");
    await writeTokenFile(readTokenFile, "ghs_read_1\n");
    const install = async (targetRepository: string) =>
      expectInstalled(
        await installGhGuardShim({
          baseEnv: callerEnv(stub.dir, { GH_TOKEN: "ghs_stale" }),
          active: true,
          allowedRepos: ["stSoftwareAU/VibeCoder"],
          tokenFile,
          readTokenFile,
          targetRepository,
        }),
      );
    const lower = await install("acme/widgets");
    const mixed = await install("Acme/Widgets");
    try {
      const answer = async (
        shim: Awaited<ReturnType<typeof install>>,
        path: string,
      ) =>
        await runShim(
          shim.shimPath,
          shim.env,
          ["auth", "git-credential", "get"],
          `protocol=https\nhost=github.com\npath=${path}\n\n`,
        );
      const writeAnswer = "username=x-access-token\npassword=ghs_write_1\n";
      const readAnswer = "username=x-access-token\npassword=ghs_read_1\n";

      // GitHub repository names are case-insensitive, so a remote whose casing
      // differs from the registered slug is still the run's repository.
      const mixedCase = await answer(lower, "Acme/Widgets.git");
      assertEquals(mixedCase.code, 0, mixedCase.stderr);
      assertEquals(mixedCase.stdout, writeAnswer);

      const upperCase = await answer(lower, "ACME/WIDGETS");
      assertEquals(upperCase.code, 0, upperCase.stderr);
      assertEquals(upperCase.stdout, writeAnswer);

      // The same holds when the registered target itself is mixed-case.
      const mixedTarget = await answer(mixed, "acme/widgets.git");
      assertEquals(mixedTarget.code, 0, mixedTarget.stderr);
      assertEquals(mixedTarget.stdout, writeAnswer);

      // Look-alike repositories are not the run's repository: read token.
      const extraSuffix = await answer(lower, "Acme/Widgets-extra.git");
      assertEquals(extraSuffix.code, 0, extraSuffix.stderr);
      assertEquals(extraSuffix.stdout, readAnswer);

      const otherName = await answer(lower, "Acme/Gadgets");
      assertEquals(otherName.stdout, readAnswer);

      const otherOwner = await answer(lower, "other/widgets");
      assertEquals(otherOwner.stdout, readAnswer);

      // The wrapper answered every git-credential call itself: the real gh
      // never ran.
      assertEquals(await exists(stub.invoked), false);
    } finally {
      await lower.cleanup();
      await mixed.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
      await Deno.remove(tokenDir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim - the wrapper's credential answer refuses a missing read token rather than falling back (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeTokenStubGh();
    const tokenDir = await Deno.makeTempDir({ prefix: "gh_guard_route_miss_" });
    const tokenFile = `${tokenDir}/gh-token`;
    await writeTokenFile(tokenFile, "ghs_write_1\n");
    const shim = expectInstalled(
      await installGhGuardShim({
        baseEnv: callerEnv(stub.dir),
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
        tokenFile,
        readTokenFile: `${tokenDir}/gh-read-token`,
        targetRepository: "acme/widgets",
      }),
    );
    try {
      const result = await runShim(
        shim.shimPath,
        shim.env,
        ["auth", "git-credential", "get"],
        "protocol=https\nhost=github.com\npath=acme/gadgets\n\n",
      );
      assertEquals(result.code, 126);
      assert(
        result.stderr.includes("[AGENT_GH_TOKEN_UNAVAILABLE]"),
        result.stderr,
      );
      assertEquals(result.stdout, "");
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
      await Deno.remove(tokenDir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim - a run with no claimed issue whose write allowlist holds one repository routes git's credential by path through prepareGhGuardShim: the write token for that repository, the read token for any other (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeTokenStubGh();
    const tokenDir = await Deno.makeTempDir({
      prefix: "gh_guard_allowlist_route_",
    });
    const tokenFile = `${tokenDir}/gh-token`;
    const readTokenFile = `${tokenDir}/gh-read-token`;
    await writeTokenFile(tokenFile, "ghs_write_5879\n");
    await writeTokenFile(readTokenFile, "ghs_read_5879\n");
    // Allowlist-only: one seeded repository, and no claimed issue.
    const shim = await withWriteRepoAllowlistContext(
      createWriteRepoAllowlistContext(),
      () =>
        withClaimedIssueGuardContext(
          createClaimedIssueGuardContext(),
          async () => {
            seedWriteRepoAllowlist("Acme/Target");
            return expectInstalled(
              await prepareGhGuardShim(
                callerEnv(stub.dir, { GH_TOKEN: "ghs_stale" }),
                undefined,
                undefined,
                tokenFile,
                readTokenFile,
              ),
            );
          },
        ),
    );
    try {
      const get = async (stdin: string) =>
        await runShim(
          shim.shimPath,
          shim.env,
          ["auth", "git-credential", "get"],
          stdin,
        );

      // The password line is what git uses; compare it alone.
      const passwordOf = (stdout: string) =>
        stdout.split("\n").find((line) => line.startsWith("password="));

      // The seeded repository, registered as `Acme/Target` and reported by git
      // in that same casing with a trailing .git, gets the write token.
      const own = await get(
        "protocol=https\nhost=github.com\npath=Acme/Target.git\n\n",
      );
      assertEquals(own.code, 0, own.stderr);
      assertEquals(passwordOf(own.stdout), "password=ghs_write_5879");

      // Any other repository gets the read token.
      const other = await get(
        "protocol=https\nhost=github.com\npath=Acme/Other.git\n\n",
      );
      assertEquals(other.code, 0, other.stderr);
      assertEquals(passwordOf(other.stdout), "password=ghs_read_5879");
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
      await Deno.remove(tokenDir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim - the rejected-token marker path given to prepareGhGuardShim reaches the shim: git's credential erase creates that marker (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeTokenStubGh();
    const tokenDir = await Deno.makeTempDir({
      prefix: "gh_guard_prepare_marker_",
    });
    const tokenFile = `${tokenDir}/gh-token`;
    const readTokenFile = `${tokenDir}/gh-read-token`;
    const marker = `${tokenDir}/gh-token-rejected`;
    await writeTokenFile(tokenFile, "ghs_write_5879\n");
    await writeTokenFile(readTokenFile, "ghs_read_5879\n");
    const shim = await withWriteRepoAllowlistContext(
      createWriteRepoAllowlistContext(),
      () =>
        withClaimedIssueGuardContext(
          createClaimedIssueGuardContext(),
          async () => {
            seedWriteRepoAllowlist("Acme/Target");
            return expectInstalled(
              await prepareGhGuardShim(
                callerEnv(stub.dir, { GH_TOKEN: "ghs_stale" }),
                undefined,
                undefined,
                tokenFile,
                readTokenFile,
                marker,
              ),
            );
          },
        ),
    );
    try {
      assertEquals(await exists(marker), false);
      const erase = await runShim(
        shim.shimPath,
        shim.env,
        ["auth", "git-credential", "erase"],
        "protocol=https\nhost=github.com\npath=Acme/Target.git\npassword=x\n\n",
      );
      assertEquals(erase.code, 0, erase.stderr);
      assertEquals(erase.stdout, "");
      assertEquals(await exists(marker), true);
    } finally {
      await shim.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
      await Deno.remove(tokenDir, { recursive: true });
    }
  },
});

// ---------------------------------------------------------------------------
// Issue #5879 — one uninterrupted agent process across two token rotations
// ---------------------------------------------------------------------------

/**
 * A stub real `gh`: `auth git-credential` follows the helper contract (see
 * GH_CREDENTIAL_HELPER); any other call prints `GH_TOKEN`.
 */
async function makeCredentialStubGh(): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "gh_guard_rotation_stub_" });
  await Deno.writeTextFile(
    `${dir}/gh`,
    [
      "#!/bin/bash",
      GH_CREDENTIAL_HELPER,
      'if [ "$1" = auth ] && [ "$2" = git-credential ]; then',
      '  git_credential "$3"',
      "else",
      "  printf 'GH_TOKEN=%s\\n' \"$GH_TOKEN\"",
      "fi",
      "",
    ].join("\n"),
  );
  await Deno.chmod(`${dir}/gh`, 0o755);
  return dir;
}

/**
 * The agent: one bash process that, for each line on stdin, runs `gh` and
 * asks git for a credential through `gh auth git-credential`, then prints
 * `STEP-END`. It stays alive between steps, so it is never restarted.
 */
const LONG_RUNNING_AGENT = [
  "while IFS= read -r step; do",
  "  gh issue view 1 -R stSoftwareAU/VibeCoder",
  // The staged config sets credential.https://github.com.useHttpPath true;
  // git forwards path= to the helper only with it (verified against git).
  "  printf 'protocol=https\\nhost=github.com\\npath=stSoftwareAU/VibeCoder\\n\\n' |",
  "    git -c credential.helper= -c 'credential.helper=!gh auth git-credential' -c credential.https://github.com.useHttpPath=true credential fill |",
  '    while IFS= read -r line; do case "$line" in password=*) printf \'GIT_target_%s\\n\' "$line";; esac; done',
  "  printf 'protocol=https\\nhost=github.com\\npath=stSoftwareAU/Other\\n\\n' |",
  "    git -c credential.helper= -c 'credential.helper=!gh auth git-credential' -c credential.https://github.com.useHttpPath=true credential fill |",
  '    while IFS= read -r line; do case "$line" in password=*) printf \'GIT_other_%s\\n\' "$line";; esac; done',
  "  printf 'PID=%s\\nSTEP-END\\n' \"$$\"",
  "done",
].join("\n");

/** Read the agent's stdout up to the next `STEP-END` line. */
async function readStep(
  reader: ReadableStreamDefaultReader<string>,
  buffered: { text: string },
): Promise<string> {
  while (!buffered.text.includes("STEP-END\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`agent exited early; output: ${buffered.text}`);
    buffered.text += value;
  }
  const end = buffered.text.indexOf("STEP-END\n") + "STEP-END\n".length;
  const step = buffered.text.slice(0, end);
  buffered.text = buffered.text.slice(end);
  return step;
}

Deno.test({
  name:
    "gh-guard-shim - one uninterrupted agent runs gh and git across two token rotations: gh and the run's own repository use the current write token, every other path the current read token (Issue #5879, owner direction 10 December 2026)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const stubDir = await makeCredentialStubGh();
    const runDir = await Deno.makeTempDir({ prefix: "gh_guard_rotation_run_" });
    const home = await Deno.makeTempDir({ prefix: "gh_guard_rotation_home_" });
    const clock = new FakeClock(Date.UTC(2026, 0, 1));
    let writeMinted = 0;
    let readMinted = 0;
    const cred = await startRunCredential(
      { dir: runDir, repository: "stSoftwareAU/VibeCoder" },
      {
        mintWrite: () => {
          writeMinted++;
          return Promise.resolve({
            token: `ghs_test_write_${writeMinted}`,
            expiresAt: new Date(clock.now() + 60 * 60_000),
            permissions: { ...AGENT_ISSUE_ROLE_PERMISSIONS },
            repositories: ["stSoftwareAU/VibeCoder"],
            repositoryIds: [4242],
          });
        },
        mintRead: () => {
          readMinted++;
          return Promise.resolve({
            token: `ghs_test_read_${readMinted}`,
            expiresAt: new Date(clock.now() + 60 * 60_000),
            permissions: { contents: "read", metadata: "read", issues: "read" },
          });
        },
        revoke: () => Promise.resolve(),
        clock,
        warn: () => {},
      },
    );
    const shim = expectInstalled(
      await installGhGuardShim({
        baseEnv: callerEnv(`${stubDir}:/usr/local/bin:/usr/bin:/bin`, {
          GH_TOKEN: "ghs_stale",
          HOME: home,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_TERMINAL_PROMPT: "0",
        }),
        active: true,
        allowedRepos: ["stSoftwareAU/VibeCoder"],
        tokenFile: cred.tokenFile,
        readTokenFile: cred.readTokenFile,
        targetRepository: "stSoftwareAU/VibeCoder",
      }),
    );
    const agent = new Deno.Command("bash", {
      args: ["-c", LONG_RUNNING_AGENT],
      env: shim.env,
      clearEnv: true,
      stdin: "piped",
      stdout: "piped",
      stderr: "null",
    }).spawn();
    const writer = agent.stdin.getWriter();
    const reader = agent.stdout.pipeThrough(new TextDecoderStream())
      .getReader();
    const buffered = { text: "" };
    const step = async (): Promise<string> => {
      await writer.write(new TextEncoder().encode("go\n"));
      return await readStep(reader, buffered);
    };
    try {
      const pid = `PID=${agent.pid}\n`;
      const expectStep = (out: string, writeToken: string, readToken: string) =>
        assertEquals(
          out,
          `GH_TOKEN=${writeToken}\n` +
            `GIT_target_password=${writeToken}\n` +
            `GIT_other_password=${readToken}\n${pid}STEP-END\n`,
        );

      expectStep(await step(), "ghs_test_write_1", "ghs_test_read_1");
      // Pair 1 expires at +60 min; the refresh is due 15 minutes earlier.
      clock.advance(45 * 60_000);
      await settle(
        () => cred.currentToken() === "ghs_test_write_2",
        "the file rotated to ghs_test_write_2",
      );
      expectStep(await step(), "ghs_test_write_2", "ghs_test_read_2");
      clock.advance(45 * 60_000);
      await settle(
        () => cred.currentToken() === "ghs_test_write_3",
        "the file rotated to ghs_test_write_3",
      );
      expectStep(await step(), "ghs_test_write_3", "ghs_test_read_3");
      assertEquals(writeMinted, 3);
      assertEquals(readMinted, 3);
    } finally {
      await writer.close().catch(() => {});
      await reader.cancel().catch(() => {});
      await agent.status;
      await cred.stop();
      await shim.cleanup();
      for (const d of [stubDir, runDir, home]) {
        await Deno.remove(d, { recursive: true }).catch(() => {});
      }
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim - git's credential erase touches the run's rejected-token marker and get still answers the token; without the marker option erase creates nothing (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  // The generated shim is a #!/bin/bash script, which Windows cannot run.
  ignore: Deno.build.os === "windows",
  async fn() {
    const stub = await makeTokenStubGh();
    const tokenDir = await Deno.makeTempDir({ prefix: "gh_guard_rejected_" });
    const tokenFile = `${tokenDir}/gh-token`;
    const readTokenFile = `${tokenDir}/gh-read-token`;
    const marker = `${tokenDir}/gh-token-rejected`;
    await writeTokenFile(tokenFile, "ghs_write_1\n");
    await writeTokenFile(readTokenFile, "ghs_read_1\n");
    const install = async (rejectedMarkerFile?: string) =>
      expectInstalled(
        await installGhGuardShim({
          baseEnv: callerEnv(stub.dir),
          active: true,
          allowedRepos: ["stSoftwareAU/VibeCoder"],
          tokenFile,
          readTokenFile,
          targetRepository: "acme/widgets",
          ...(rejectedMarkerFile !== undefined ? { rejectedMarkerFile } : {}),
        }),
      );
    const withMarker = await install(marker);
    const without = await install();
    try {
      const credential = async (
        shim: Awaited<ReturnType<typeof install>>,
        sub: string,
      ) =>
        await runShim(
          shim.shimPath,
          shim.env,
          ["auth", "git-credential", sub],
          "protocol=https\nhost=github.com\npath=acme/widgets\npassword=x\n\n",
        );

      // Without the option, erase stays silent and leaves no marker.
      const plainErase = await credential(without, "erase");
      assertEquals(plainErase.code, 0, plainErase.stderr);
      assertEquals(plainErase.stdout, "");
      assertEquals(await exists(marker), false);

      // store never marks anything.
      const store = await credential(withMarker, "store");
      assertEquals(store.code, 0, store.stderr);
      assertEquals(store.stdout, "");
      assertEquals(await exists(marker), false);

      // git erases a credential GitHub refused: the marker appears.
      const erase = await credential(withMarker, "erase");
      assertEquals(erase.code, 0, erase.stderr);
      assertEquals(erase.stdout, "");
      assertEquals(await exists(marker), true);

      // get still answers the token; the erase only reports the refusal.
      const get = await credential(withMarker, "get");
      assertEquals(get.code, 0, get.stderr);
      assertEquals(
        get.stdout,
        "username=x-access-token\npassword=ghs_write_1\n",
      );
      assertEquals(await exists(stub.invoked), false);

      // After stop() removes the run's directory, erase still exits 0 and
      // prints nothing, so no shell error reaches the agent's output.
      const goneDir = await install(`${tokenDir}/gone/gh-token-rejected`);
      try {
        const lateErase = await credential(goneDir, "erase");
        assertEquals(lateErase.code, 0, lateErase.stderr);
        assertEquals(lateErase.stderr, "");
      } finally {
        await goneDir.cleanup();
      }
    } finally {
      await withMarker.cleanup();
      await without.cleanup();
      await Deno.remove(stub.dir, { recursive: true });
      await Deno.remove(tokenDir, { recursive: true });
    }
  },
});

// Issue #5879 — a failed gh call touches the run's rejected-token marker, so
// the worker probes at once; gh's own exit status is kept unchanged.

/** Stderr a fake real gh prints for a refused token (gh 2.x, exit 1). */
const REFUSED_STDERR = "gh: Bad credentials (HTTP 401)";

/** An allowed read through the shim on the run's own repository. */
const ISSUE_VIEW_ARGS = ["issue", "view", "1", "-R", "stSoftwareAU/VibeCoder"];

/**
 * Create a fake real gh that prints `stdout` and `stderr` (each only when
 * non-empty) and exits with `status`. It stands in for gh 2.x's exits, which
 * are 1 for a refused token and other codes for other failures.
 */
async function makeExitingStubGh(
  status: number,
  stdout: string,
  stderr: string,
): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "gh_guard_exit_stub_" });
  const lines = ["#!/bin/bash"];
  if (stdout !== "") lines.push(`printf '%s\\n' '${stdout}'`);
  if (stderr !== "") lines.push(`printf '%s\\n' '${stderr}' >&2`);
  lines.push(`exit ${status}`, "");
  await Deno.writeTextFile(`${dir}/gh`, lines.join("\n"));
  await Deno.chmod(`${dir}/gh`, 0o755);
  return dir;
}

/**
 * Install a shim whose real gh is the fake in `realDir`, with the run's token
 * pair under `tokenDir` and the rejected marker at `rejectedMarkerFile` when
 * one is given.
 */
async function installOverFakeGh(
  realDir: string,
  tokenDir: string,
  rejectedMarkerFile?: string,
): Promise<GhGuardShim> {
  const tokenFile = `${tokenDir}/gh-token`;
  const readTokenFile = `${tokenDir}/gh-read-token`;
  await writeTokenFile(tokenFile, "ghs_write_1\n");
  await writeTokenFile(readTokenFile, "ghs_read_1\n");
  return expectInstalled(
    await installGhGuardShim({
      baseEnv: callerEnv(realDir),
      active: true,
      allowedRepos: ["stSoftwareAU/VibeCoder"],
      tokenFile,
      readTokenFile,
      targetRepository: "stSoftwareAU/VibeCoder",
      ...(rejectedMarkerFile !== undefined ? { rejectedMarkerFile } : {}),
    }),
  );
}

/** The sorted names of the entries directly inside `dir`. */
async function entryNames(dir: string): Promise<string[]> {
  const names: string[] = [];
  for await (const entry of Deno.readDir(dir)) names.push(entry.name);
  return names.sort();
}

Deno.test({
  name:
    "gh-guard-shim - a gh call through the shim that fails (exit 1, as on HTTP 401) touches the rejected marker and keeps gh's exit status (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const realDir = await makeExitingStubGh(1, "", REFUSED_STDERR);
    const tokenDir = await Deno.makeTempDir({ prefix: "gh_guard_401_" });
    const marker = `${tokenDir}/gh-token-rejected`;
    const shim = await installOverFakeGh(realDir, tokenDir, marker);
    try {
      const result = await runShim(shim.shimPath, shim.env, ISSUE_VIEW_ARGS);
      assertEquals(result.code, 1, result.stderr);
      assertEquals(result.stdout, "");
      assertEquals(result.stderr, `${REFUSED_STDERR}\n`);
      assertEquals(await pathExists(marker), true, "the marker must appear");
    } finally {
      await shim.cleanup();
      await Deno.remove(realDir, { recursive: true });
      await Deno.remove(tokenDir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim - a gh call through the shim that succeeds passes its output through and leaves the rejected marker alone (Issue #5879 control)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const realDir = await makeExitingStubGh(0, "stub-gh-ok", "");
    const tokenDir = await Deno.makeTempDir({ prefix: "gh_guard_ok_" });
    const marker = `${tokenDir}/gh-token-rejected`;
    const shim = await installOverFakeGh(realDir, tokenDir, marker);
    try {
      const result = await runShim(shim.shimPath, shim.env, ISSUE_VIEW_ARGS);
      assertEquals(result.code, 0, result.stderr);
      assertEquals(result.stdout, "stub-gh-ok\n");
      assertEquals(result.stderr, "");
      assertEquals(await pathExists(marker), false, "no marker on success");
    } finally {
      await shim.cleanup();
      await Deno.remove(realDir, { recursive: true });
      await Deno.remove(tokenDir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim - a gh call through the shim that fails with another status (exit 4) keeps that status and touches the rejected marker (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const realDir = await makeExitingStubGh(4, "", "gh: some other failure");
    const tokenDir = await Deno.makeTempDir({ prefix: "gh_guard_exit4_" });
    const marker = `${tokenDir}/gh-token-rejected`;
    const shim = await installOverFakeGh(realDir, tokenDir, marker);
    try {
      const result = await runShim(shim.shimPath, shim.env, ISSUE_VIEW_ARGS);
      assertEquals(result.code, 4, result.stderr);
      assertEquals(result.stderr, "gh: some other failure\n");
      assertEquals(await pathExists(marker), true, "the marker must appear");
    } finally {
      await shim.cleanup();
      await Deno.remove(realDir, { recursive: true });
      await Deno.remove(tokenDir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim - a shim built without a rejected marker runs a failing gh with its status and creates no marker (Issue #5879 control)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const realDir = await makeExitingStubGh(1, "", REFUSED_STDERR);
    const tokenDir = await Deno.makeTempDir({ prefix: "gh_guard_no_marker_" });
    const shim = await installOverFakeGh(realDir, tokenDir);
    try {
      const result = await runShim(shim.shimPath, shim.env, ISSUE_VIEW_ARGS);
      assertEquals(result.code, 1, result.stderr);
      assertEquals(result.stderr, `${REFUSED_STDERR}\n`);
      assertEquals(
        await entryNames(tokenDir),
        ["gh-read-token", "gh-token"],
        "no marker may appear in the run's directory",
      );
      assertEquals(await entryNames(realDir), ["gh"]);
    } finally {
      await shim.cleanup();
      await Deno.remove(realDir, { recursive: true });
      await Deno.remove(tokenDir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "gh-guard-shim - a rejected marker whose directory is gone (after stop) leaves gh's exit status and adds no shim stderr (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const realDir = await makeExitingStubGh(1, "", REFUSED_STDERR);
    const tokenDir = await Deno.makeTempDir({ prefix: "gh_guard_gone_" });
    const goneDir = `${tokenDir}/gone`;
    await Deno.mkdir(goneDir);
    const marker = `${goneDir}/gh-token-rejected`;
    const shim = await installOverFakeGh(realDir, tokenDir, marker);
    try {
      await Deno.remove(goneDir, { recursive: true });
      const result = await runShim(shim.shimPath, shim.env, ISSUE_VIEW_ARGS);
      assertEquals(result.code, 1, result.stderr);
      assertEquals(result.stdout, "");
      assertEquals(
        result.stderr,
        `${REFUSED_STDERR}\n`,
        "only gh's own stderr may appear",
      );
      assertEquals(await pathExists(marker), false);
    } finally {
      await shim.cleanup();
      await Deno.remove(realDir, { recursive: true });
      await Deno.remove(tokenDir, { recursive: true });
    }
  },
});
