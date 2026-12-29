/**
 * Tests for the agent-side `git` guard shim (Issue #1284).
 *
 * Every test runs the generated wrapper for real against a stub `git` that
 * logs the argv it was handed, so the assertion is on the argv the chokepoint
 * finally spawns — not on a return value and never on the script's source text.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { writeExecutableScript } from "../lib/executable_script.ts";
import {
  defaultGitGuardModulePath,
  renderGitShimScript,
} from "../lib/git_guard_shim.ts";
import {
  type GhGuardShim,
  type GhGuardShimOutcome,
  installGhGuardShim,
} from "../lib/gh_guard_shim.ts";
import {
  NO_HOST_GIT_CONFIG,
  NO_HOST_HOOKS_ARGS,
} from "./support/no_host_git_config.ts";

/** A known-shaped fake GitHub token — never a real credential. */
const FAKE_TOKEN = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";

/** The placeholder `redactSecrets` substitutes. */
const MASK = "***REDACTED***";

/** A stub `git` on PATH plus the log file it appends its arguments to. */
interface StubGit {
  dir: string;
  log: string;
}

/**
 * Create a temp directory containing a stub `git` (and a stub `gh`, which the
 * install requires) that logs one line per argument received.
 */
async function makeStubGit(): Promise<StubGit> {
  const dir = await Deno.makeTempDir({ prefix: "git_guard_stub_" });
  const log = `${dir}/calls.log`;
  for (const name of ["git", "gh"]) {
    await writeExecutableScript(
      `${dir}/${name}`,
      `#!/bin/bash\nprintf '%s\\n' "$@" >> "${log}"\n`,
    );
  }
  return { dir, log };
}

/** Unwrap an installed shim, failing the test when the install was refused. */
function expectInstalled(outcome: GhGuardShimOutcome): GhGuardShim {
  assert(
    outcome.status === "installed",
    `expected the shim to install, got ${outcome.status}`,
  );
  return outcome.shim;
}

/** Install a shim over `stub`, with the run's allowlist active. */
function installOver(stub: StubGit): Promise<GhGuardShimOutcome> {
  return installGhGuardShim({
    baseEnv: { ...Deno.env.toObject(), PATH: stub.dir },
    active: true,
    allowedRepos: ["owner/repo"],
  });
}

/** Run an installed wrapper with `args` and capture its outcome. */
async function runShim(
  shimPath: string,
  env: Record<string, string>,
  args: string[],
  options: { stdin?: string; cwd?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  // Read the script through its interpreter while parallel forks may hold it open.
  const command = new Deno.Command("/bin/bash", {
    args: [shimPath, ...args],
    env,
    clearEnv: true,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    stdin: options.stdin === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  });
  const child = command.spawn();
  if (options.stdin !== undefined) {
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(options.stdin));
    await writer.close();
  }
  const { code, stdout, stderr } = await child.output();
  return {
    code,
    stdout: new TextDecoder().decode(stdout),
    stderr: new TextDecoder().decode(stderr),
  };
}

/**
 * Re-render the installed wrapper against the guard module in THIS checkout.
 *
 * `defaultGitGuardModulePath` prefers the read-only checkout named by
 * `VIBE_BASE_DIR` (Issue #1444), which in the container is the mount rather
 * than the working tree — so without this the test would exercise whatever
 * guard that mount happens to carry instead of the code under test.
 *
 * @param shim - The installed shim to repoint.
 * @param realGitPath - The binary the wrapper must finally exec.
 */
async function pinGuardToThisCheckout(
  shim: GhGuardShim,
  realGitPath: string,
): Promise<void> {
  await writeExecutableScript(
    shim.gitShimPath!,
    renderGitShimScript({
      denoPath: Deno.execPath(),
      guardModulePath: new URL("../lib/git_guard_cli.ts", import.meta.url)
        .pathname,
      realGitPath,
      verdictDir: shim.dir,
      denoDir: shim.denoDir.path,
    }),
  );
}

/** Absolute path of the real `git`, found the way a shell would. */
function resolveRealGit(): string | undefined {
  for (const dir of (Deno.env.get("PATH") ?? "").split(":")) {
    if (!dir) continue;
    const candidate = `${dir}/git`;
    try {
      if (Deno.statSync(candidate).isFile) return candidate;
    } catch {
      // Not on this PATH entry; keep looking.
    }
  }
  return undefined;
}

/** Read the stub's call log (empty string when it never ran). */
function readLog(log: string): Promise<string> {
  return Deno.readTextFile(log).catch(() => "");
}

/** The message spellings `git` accepts, each carrying the same fake token. */
const MESSAGE_SPELLINGS: ReadonlyArray<{ name: string; args: string[] }> = [
  { name: "-m <text>", args: ["commit", "-m", `chore: ${FAKE_TOKEN}`] },
  { name: "-m<text>", args: ["commit", `-m${FAKE_TOKEN}`] },
  // The cluster is the case an anchored `-m*` fast path would have skipped.
  { name: "-am <text> (cluster)", args: ["commit", "-am", FAKE_TOKEN] },
  { name: "-am<text> (cluster)", args: ["commit", `-am${FAKE_TOKEN}`] },
  { name: "--message <text>", args: ["commit", "--message", FAKE_TOKEN] },
  { name: "--message=<text>", args: ["commit", `--message=${FAKE_TOKEN}`] },
  // `git` expands any unambiguous long-option prefix.
  {
    name: "--mess <text> (abbreviated)",
    args: ["commit", "--mess", FAKE_TOKEN],
  },
  { name: "tag -m <text>", args: ["tag", "-a", "v1", "-m", FAKE_TOKEN] },
];

for (const spelling of MESSAGE_SPELLINGS) {
  Deno.test({
    name:
      `git-guard-shim - a token spelled ${spelling.name} never reaches git (Issue #1284)`,
    permissions: { run: true, read: true, write: true, env: true },
    ignore: Deno.build.os === "windows",
    fn: async () => {
      const stub = await makeStubGit();
      try {
        const shim = expectInstalled(await installOver(stub));
        assertEquals(shim.gitShimPath, `${shim.dir}/git`);
        // `runShim` launches through bash, so check the installed mode here: a
        // PATH lookup skips a wrapper that is not executable.
        const info = await Deno.stat(shim.gitShimPath!);
        assert(
          ((info.mode ?? 0) & 0o111) !== 0,
          "the installed git shim must be executable",
        );

        const result = await runShim(
          shim.gitShimPath!,
          shim.env,
          spelling.args,
        );
        assertEquals(result.code, 0, result.stderr);

        const logged = await readLog(stub.log);
        assertEquals(
          logged.includes(FAKE_TOKEN),
          false,
          `the token must never reach the git binary (${spelling.name})`,
        );
        assertStringIncludes(logged, MASK);
        assertStringIncludes(result.stderr, "GIT_MESSAGE_REDACTED");

        await shim.cleanup();
      } finally {
        await Deno.remove(stub.dir, { recursive: true });
      }
    },
  });
}

Deno.test({
  name: "git-guard-shim - a token in a -F message file never reaches git",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const stub = await makeStubGit();
    try {
      const shim = expectInstalled(await installOver(stub));
      const messageFile = `${stub.dir}/message.txt`;
      const original = `chore: from a file\n\n${FAKE_TOKEN}\n`;
      await Deno.writeTextFile(messageFile, original);

      const result = await runShim(shim.gitShimPath!, shim.env, [
        "commit",
        "-F",
        messageFile,
      ]);
      assertEquals(result.code, 0, result.stderr);

      const logged = await readLog(stub.log);
      assertEquals(logged.includes(FAKE_TOKEN), false);
      assertStringIncludes(logged, MASK);
      // The agent's own file is never rewritten.
      assertEquals(await Deno.readTextFile(messageFile), original);

      await shim.cleanup();
    } finally {
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "git-guard-shim - passes an ordinary git command through untouched",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const stub = await makeStubGit();
    try {
      const shim = expectInstalled(await installOver(stub));

      const result = await runShim(shim.gitShimPath!, shim.env, [
        "push",
        "origin",
        "HEAD",
      ]);
      assertEquals(result.code, 0, result.stderr);
      assertEquals(await readLog(stub.log), "push\norigin\nHEAD\n");

      await shim.cleanup();
    } finally {
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "git-guard-shim - a routing argument the guard sees is still byte-for-byte",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const stub = await makeStubGit();
    try {
      const shim = expectInstalled(await installOver(stub));

      // `--format` reaches the guard (it contains an "m") and must come back
      // exactly as it went in.
      const result = await runShim(shim.gitShimPath!, shim.env, [
        "log",
        "-1",
        "--format=%H",
      ]);
      assertEquals(result.code, 0, result.stderr);
      assertEquals(await readLog(stub.log), "log\n-1\n--format=%H\n");

      await shim.cleanup();
    } finally {
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "git-guard-shim - refuses the call when the guard cannot be evaluated",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const stub = await makeStubGit();
    try {
      const shim = expectInstalled(await installOver(stub));
      // Re-render the wrapper against a guard module that does not exist:
      // `deno run` then exits non-zero and writes no marker, which must
      // refuse rather than pass the command through. Written by a child, so a
      // parallel test's fork cannot hold it busy (Issue #6143).
      await writeExecutableScript(
        shim.gitShimPath!,
        renderGitShimScript({
          denoPath: Deno.execPath(),
          guardModulePath: `${stub.dir}/absent_guard.ts`,
          realGitPath: `${stub.dir}/git`,
          verdictDir: shim.dir,
          denoDir: shim.denoDir.path,
        }),
      );

      const result = await runShim(shim.gitShimPath!, shim.env, [
        "commit",
        "-m",
        "anything",
      ]);
      assert(result.code !== 0, "a broken guard must refuse the git call");
      assertStringIncludes(result.stderr, "GIT_GUARD_ERROR");
      assertEquals(
        await readLog(stub.log),
        "",
        "the real git must never run when the guard could not be evaluated",
      );

      await shim.cleanup();
    } finally {
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "git-guard-shim - no git on PATH means no git wrapper (there is nothing to guard)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "git_guard_ghonly_" });
    try {
      await writeExecutableScript(`${dir}/gh`, "#!/bin/bash\nexit 0\n");

      const shim = expectInstalled(
        await installGhGuardShim({
          baseEnv: { ...Deno.env.toObject(), ...NO_HOST_GIT_CONFIG, PATH: dir },
          active: true,
          allowedRepos: ["owner/repo"],
        }),
      );
      assertEquals(shim.gitShimPath, undefined);
      // The child searches the same directories, so it has no git either.
      assertEquals(shim.env["PATH"], `${shim.dir}:${dir}`);

      await shim.cleanup();
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "git-guard-shim - the exec'd git sees the caller's DENO_DIR, not the guard child's pinned one (Issue #6330)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "git_guard_denodir_" });
    try {
      const log = `${dir}/calls.log`;
      for (const name of ["git", "gh"]) {
        await writeExecutableScript(
          `${dir}/${name}`,
          `#!/bin/bash\nprintf 'DENO_DIR=%s\\n' "\${DENO_DIR-<unset>}" >> "${log}"\n`,
        );
      }
      const shim = expectInstalled(
        await installGhGuardShim({
          baseEnv: { ...Deno.env.toObject(), PATH: dir },
          active: true,
          allowedRepos: ["owner/repo"],
        }),
      );
      await pinGuardToThisCheckout(shim, `${dir}/git`);
      // The run's own cache, as the pre-push gate a `git push` starts needs it.
      const callerDenoDir = `${dir}/run-deno-dir`;
      const env = { ...shim.env, DENO_DIR: callerDenoDir };

      // Fast path (no message) and the guarded path (a message to redact).
      for (const args of [["status"], ["commit", "-m", "chore: tidy"]]) {
        await Deno.writeTextFile(log, "");
        const result = await runShim(shim.gitShimPath!, env, args);
        assertEquals(result.code, 0, result.stderr);
        assertEquals(await readLog(log), `DENO_DIR=${callerDenoDir}\n`);
      }

      // A caller with no DENO_DIR hands git none either.
      const { DENO_DIR: _dropped, ...withoutDenoDir } = env;
      await Deno.writeTextFile(log, "");
      const result = await runShim(shim.gitShimPath!, withoutDenoDir, [
        "commit",
        "-m",
        "chore: tidy",
      ]);
      assertEquals(result.code, 0, result.stderr);
      assertEquals(await readLog(log), "DENO_DIR=<unset>\n");

      await shim.cleanup();
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "git-guard-shim - a token in a message piped on stdin never reaches git (Issue #1953)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const stub = await makeStubGit();
    try {
      const shim = expectInstalled(await installOver(stub));
      await pinGuardToThisCheckout(shim, `${stub.dir}/git`);

      const result = await runShim(
        shim.gitShimPath!,
        shim.env,
        ["commit", "-F", "-"],
        { stdin: `chore: piped\n\n${FAKE_TOKEN}\n` },
      );
      assertEquals(result.code, 0, result.stderr);

      const logged = await readLog(stub.log);
      assertEquals(logged.includes(FAKE_TOKEN), false);
      assertStringIncludes(logged, MASK);
      // The message moved into argv, so git has nothing left to read.
      assertStringIncludes(logged, "-m");
      assertEquals(logged.includes("-F"), false);
      assertStringIncludes(result.stderr, "GIT_MESSAGE_REDACTED");

      await shim.cleanup();
    } finally {
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "git-guard-shim - a clean message piped on stdin reaches git byte-for-byte",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const stub = await makeStubGit();
    try {
      const shim = expectInstalled(await installOver(stub));
      await pinGuardToThisCheckout(shim, `${stub.dir}/git`);

      const result = await runShim(
        shim.gitShimPath!,
        shim.env,
        ["commit", "-F", "-"],
        { stdin: "subject line\n\nbody paragraph\n" },
      );
      assertEquals(result.code, 0, result.stderr);
      assertEquals(
        await readLog(stub.log),
        "commit\n-m\nsubject line\n\nbody paragraph\n\n",
      );
      assertEquals(
        result.stderr,
        "",
        "nothing was masked, so no redaction is announced",
      );

      await shim.cleanup();
    } finally {
      await Deno.remove(stub.dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "git-guard-shim - `git commit -F -` commits the piped message for real (Issue #1953)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const realGit = resolveRealGit();
    assert(realGit !== undefined, "these tests need a real git on PATH");

    // A PATH holding the real git plus the stub gh the install requires.
    const dir = await Deno.makeTempDir({ prefix: "git_guard_real_" });
    const repo = await Deno.makeTempDir({ prefix: "git_guard_repo_" });
    try {
      await writeExecutableScript(
        `${dir}/git`,
        `#!/bin/bash\nexec ${realGit} "$@"\n`,
      );
      await writeExecutableScript(`${dir}/gh`, "#!/bin/bash\nexit 0\n");

      const git = async (...args: string[]) => {
        const out = await new Deno.Command(realGit, {
          args: [...NO_HOST_HOOKS_ARGS, ...args],
          cwd: repo,
          env: NO_HOST_GIT_CONFIG,
        })
          .output();
        assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
      };
      await git("init", "--quiet", "--initial-branch", "main");
      await git("config", "user.email", "vibe@example.com");
      await git("config", "user.name", "Vibe Coder");
      // Never inherit the host's signing or hook configuration: the commit
      // runs with stdin closed, so a signer prompt would wedge it.
      await git("config", "commit.gpgsign", "false");
      await git("config", "core.hooksPath", "/dev/null");
      await Deno.writeTextFile(`${repo}/file.txt`, "content\n");
      await git("add", "file.txt");

      const shim = expectInstalled(
        await installGhGuardShim({
          baseEnv: { ...Deno.env.toObject(), ...NO_HOST_GIT_CONFIG, PATH: dir },
          active: true,
          allowedRepos: ["owner/repo"],
        }),
      );
      await pinGuardToThisCheckout(shim, `${dir}/git`);
      const message =
        `subject from a heredoc\n\nbody line with ${FAKE_TOKEN}\n`;
      const result = await runShim(
        shim.gitShimPath!,
        shim.env,
        ["commit", "-F", "-"],
        { stdin: message, cwd: repo },
      );
      assertEquals(result.code, 0, result.stderr);

      const logged = await new Deno.Command(realGit, {
        args: [...NO_HOST_HOOKS_ARGS, "log", "-1", "--format=%B"],
        cwd: repo,
        env: NO_HOST_GIT_CONFIG,
      }).output();
      const committed = new TextDecoder().decode(logged.stdout);
      assertStringIncludes(committed, "subject from a heredoc");
      assertStringIncludes(committed, `body line with ${MASK}`);
      assertEquals(
        committed.includes(FAKE_TOKEN),
        false,
        "the token must never reach history",
      );

      await shim.cleanup();
    } finally {
      await Deno.remove(dir, { recursive: true });
      await Deno.remove(repo, { recursive: true });
    }
  },
});

// ---------------------------------------------------------------------------
// `git commit-tree` — the message stdin carries with no flag naming it
// (Issue #1969)
// ---------------------------------------------------------------------------

/** A real `git` on a private PATH, and a repository with one staged file. */
interface RealGitRepo {
  /** The PATH directory holding the real git and the stub gh the install needs. */
  dir: string;
  /** The repository the guarded commands run in. */
  repo: string;
}

/** Run the real `git` in `repo`, failing the test on a non-zero exit. */
async function realGitIn(
  realGit: string,
  repo: string,
  args: string[],
): Promise<string> {
  const out = await new Deno.Command(realGit, {
    args: [...NO_HOST_HOOKS_ARGS, ...args],
    cwd: repo,
    env: NO_HOST_GIT_CONFIG,
  }).output();
  assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
  return new TextDecoder().decode(out.stdout);
}

/**
 * Build a private PATH holding the real `git` plus a repository with one file
 * staged, so `git write-tree` has a tree for `commit-tree` to commit.
 */
async function makeRealGitRepo(realGit: string): Promise<RealGitRepo> {
  const dir = await Deno.makeTempDir({ prefix: "git_guard_tree_path_" });
  const repo = await Deno.makeTempDir({ prefix: "git_guard_tree_repo_" });
  await writeExecutableScript(
    `${dir}/git`,
    `#!/bin/bash\nexec ${realGit} "$@"\n`,
  );
  await writeExecutableScript(`${dir}/gh`, "#!/bin/bash\nexit 0\n");
  await realGitIn(realGit, repo, [
    "init",
    "--quiet",
    "--initial-branch",
    "main",
  ]);
  await realGitIn(realGit, repo, ["config", "user.email", "vibe@example.com"]);
  await realGitIn(realGit, repo, ["config", "user.name", "Vibe Coder"]);
  // Never inherit the host's signing or hook configuration.
  await realGitIn(realGit, repo, ["config", "commit.gpgsign", "false"]);
  await realGitIn(realGit, repo, ["config", "core.hooksPath", "/dev/null"]);
  await Deno.writeTextFile(`${repo}/file.txt`, "content\n");
  await realGitIn(realGit, repo, ["add", "file.txt"]);
  return { dir, repo };
}

/** Object types currently in `repo`'s object store, one per line. */
function objectTypes(realGit: string, repo: string): Promise<string> {
  return realGitIn(realGit, repo, [
    "cat-file",
    "--batch-all-objects",
    "--batch-check=%(objecttype)",
  ]);
}

Deno.test({
  name:
    "git-guard-shim - `git commit-tree <tree>` writes no commit object for an unscanned stdin message (Issue #1969)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const realGit = resolveRealGit();
    assert(realGit !== undefined, "these tests need a real git on PATH");
    const { dir, repo } = await makeRealGitRepo(realGit);
    try {
      const shim = expectInstalled(
        await installGhGuardShim({
          baseEnv: { ...Deno.env.toObject(), ...NO_HOST_GIT_CONFIG, PATH: dir },
          active: true,
          allowedRepos: ["owner/repo"],
        }),
      );
      await pinGuardToThisCheckout(shim, `${dir}/git`);
      const tree = (await realGitIn(realGit, repo, ["write-tree"])).trim();

      // No -m and no -F: git takes the message straight off stdin, so the
      // whole argv is `commit-tree <tree>` and nothing names the message.
      const result = await runShim(shim.gitShimPath!, shim.env, [
        "commit-tree",
        tree,
      ], { stdin: `subject\n\nbody with ${FAKE_TOKEN}\n`, cwd: repo });

      assert(result.code !== 0, "an unscannable message must refuse");
      assertStringIncludes(result.stderr, "GIT_MESSAGE_UNREDACTABLE");
      assertEquals(
        result.stdout.trim(),
        "",
        "a refused commit-tree prints no commit id",
      );
      assertEquals(
        (await objectTypes(realGit, repo)).includes("commit"),
        false,
        "no commit object may reach the store",
      );

      await shim.cleanup();
    } finally {
      await Deno.remove(dir, { recursive: true });
      await Deno.remove(repo, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "git-guard-shim - `git commit-tree -m` still commits, with the secret masked (Issue #1969)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const realGit = resolveRealGit();
    assert(realGit !== undefined, "these tests need a real git on PATH");
    const { dir, repo } = await makeRealGitRepo(realGit);
    try {
      const shim = expectInstalled(
        await installGhGuardShim({
          baseEnv: { ...Deno.env.toObject(), ...NO_HOST_GIT_CONFIG, PATH: dir },
          active: true,
          allowedRepos: ["owner/repo"],
        }),
      );
      await pinGuardToThisCheckout(shim, `${dir}/git`);
      const tree = (await realGitIn(realGit, repo, ["write-tree"])).trim();

      const result = await runShim(shim.gitShimPath!, shim.env, [
        "commit-tree",
        tree,
        "-m",
        `subject with ${FAKE_TOKEN}`,
      ], { cwd: repo });
      assertEquals(result.code, 0, result.stderr);

      const commit = result.stdout.trim();
      const committed = await realGitIn(realGit, repo, [
        "log",
        "-1",
        "--format=%B",
        commit,
      ]);
      assertStringIncludes(committed, `subject with ${MASK}`);
      assertEquals(
        committed.includes(FAKE_TOKEN),
        false,
        "the token must never reach the object store",
      );

      await shim.cleanup();
    } finally {
      await Deno.remove(dir, { recursive: true });
      await Deno.remove(repo, { recursive: true });
    }
  },
});

Deno.test("git guard shim - resolves its guard module inside the worker lib", () => {
  assertStringIncludes(defaultGitGuardModulePath(), "/lib/git_guard_cli.ts");
});
