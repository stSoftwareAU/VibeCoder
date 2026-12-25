/**
 * The `agent` account can fetch from a cargo git mirror the worker owns
 * (Issues #6011, #6043, #6097).
 *
 * git clears `GIT_CONFIG_COUNT` from the `upload-pack` child that serves a
 * `file://` URL, so the mirrors are trusted through a `GIT_CONFIG_GLOBAL` file.
 * `GIT_TEST_ASSUME_DIFFERENT_OWNER` is git's own switch for "another account
 * owns this repository", so the tests need no second account.
 *
 * Australian English spelling used throughout.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { prepareCargoGitMirrors } from "../lib/cargo_git_dependency_mirror.ts";
import type { runWithTimeout } from "../lib/subprocess_timeout.ts";
import { runRepositoryCommand } from "../lib/untrusted_gate_spawn.ts";

const DEP_URL = "https://github.com/stSoftwareAU/Dep";

async function git(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const out = await new Deno.Command("git", {
    args,
    env: {
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.test",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.test",
      ...env,
    },
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    code: out.code,
    stdout: new TextDecoder().decode(out.stdout).trim(),
    stderr: new TextDecoder().decode(out.stderr),
  };
}

async function ok(args: string[]): Promise<string> {
  const run = await git(args);
  assertEquals(run.code, 0, run.stderr);
  return run.stdout;
}

/** A clone whose Cargo.lock pins the one commit of a same-owner dependency. */
async function withLockedClone(
  fn: (
    paths: { tmp: string; clone: string; fetchBase: string; rev: string },
  ) => Promise<void>,
): Promise<void> {
  const tmp = await Deno.makeTempDir({ prefix: "vibe_6011_" });
  try {
    const dep = `${tmp}/remote/stSoftwareAU/Dep`;
    await Deno.mkdir(dep, { recursive: true });
    await ok(["init", "--quiet", dep]);
    await Deno.writeTextFile(`${dep}/lib.txt`, "one\n");
    await ok(["-C", dep, "add", "lib.txt"]);
    await ok([
      "-C",
      dep,
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "-m",
      "one",
    ]);
    const rev = await ok(["-C", dep, "rev-parse", "HEAD"]);
    const clone = `${tmp}/clone`;
    await ok(["init", "--quiet", clone]);
    await ok([
      "-C",
      clone,
      "remote",
      "add",
      "origin",
      "https://github.com/stSoftwareAU/Consumer.git",
    ]);
    await Deno.writeTextFile(
      `${clone}/Cargo.toml`,
      '[package]\nname = "consumer"\nversion = "0.1.0"\n',
    );
    await Deno.writeTextFile(
      `${clone}/Cargo.lock`,
      '[[package]]\nname = "dep"\nversion = "0.1.0"\n' +
        `source = "git+${DEP_URL}?rev=${rev}#${rev}"\n`,
    );
    await fn({ tmp, clone, fetchBase: `file://${tmp}/remote/`, rev });
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
}

/** The command and environment `runRepositoryCommand` spawns for `cargo check`. */
async function spawnedCargo(
  clone: string,
  fetchBase: string,
  account: "agent" | "worker",
): Promise<{ args: string[]; env: Record<string, string> }> {
  let last = { args: [] as string[], env: {} as Record<string, string> };
  const spawn: typeof runWithTimeout = async (_executable, args, options) => {
    last = { args: [...args], env: options.env ?? {} };
    return {
      ok: true,
      value: {
        success: true,
        code: 0,
        stdout: "",
        stderr: "",
        timedOut: false,
      },
    };
  };
  const result = await runRepositoryCommand(
    "cargo",
    ["check"],
    { cwd: clone, timeoutMs: 1000, manifests: ["Cargo.toml"] },
    {
      spawn,
      drop: async (argv) =>
        account === "agent"
          ? ["sudo", "-n", "-u", "agent", "--", ...argv]
          : [...argv],
      source: { PATH: "/usr/bin:/bin" },
      trimRefused: false,
      cargoGitMirrors: (checkout) =>
        prepareCargoGitMirrors(checkout, { fetchBase }),
    },
  );
  assert(result.ok, result.ok ? "" : result.error.message);
  return last;
}

/** The `NAME=value` elements sudo carries, as an environment. */
function carriedPast(args: string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const arg of args.slice(args.indexOf("env") + 1)) {
    const at = arg.indexOf("=");
    if (at === -1) break;
    env[arg.slice(0, at)] = arg.slice(at + 1);
  }
  return env;
}

Deno.test("an account that does not own the cargo git mirror can fetch from it (Issues #6011, #6043, #6097)", async () => {
  await withLockedClone(async ({ tmp, clone, fetchBase, rev }) => {
    const { args } = await spawnedCargo(clone, fetchBase, "agent");
    const home = `${tmp}/home`;
    await Deno.mkdir(home);
    // cargo's own database, which the account owns: trusted here because the
    // switch below makes git treat every repository as another account's.
    const db = `${tmp}/db.git`;
    const controlDb = `${tmp}/control.git`;
    for (const dir of [db, controlDb]) {
      await ok(["init", "--bare", "--quiet", dir]);
    }
    await Deno.writeTextFile(
      `${home}/.gitconfig`,
      `[safe]\n\tdirectory = ${db}\n\tdirectory = ${controlDb}\n`,
    );
    const env: Record<string, string> = {
      ...carriedPast(args),
      HOME: home,
      // A CI runner's /etc/gitconfig may trust every directory.
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TEST_ASSUME_DIFFERENT_OWNER: "1",
    };
    const fetchInto = (dir: string) => [
      "-C",
      dir,
      "fetch",
      "--quiet",
      DEP_URL,
      `+${rev}:refs/commit/${rev}`,
    ];

    const fetched = await git(fetchInto(db), env);
    assertEquals(fetched.code, 0, fetched.stderr);
    assertEquals(await ok(["-C", db, "rev-parse", `refs/commit/${rev}`]), rev);

    // git reads the trust from the file the command carries, for this mirror.
    const mirror = `${clone}/.git/vibe/cargo-git-mirrors/stSoftwareAU/Dep.git`;
    const trusted = await git(
      ["config", "--global", "--includes", "--get-all", "safe.directory"],
      env,
    );
    assertEquals(trusted.stdout.split("\n").includes(mirror), true);

    // The control: trust passed as a GIT_CONFIG_COUNT entry changes nothing.
    // git 2.47 refuses the mirror with it and without it. git 2.56 no longer
    // checks who owns a repository it fetches from, so there both succeed.
    const ownConfig = { ...env, GIT_CONFIG_GLOBAL: `${home}/.gitconfig` };
    const count = Number(env.GIT_CONFIG_COUNT);
    const without = await git(fetchInto(controlDb), ownConfig);
    const withEntry = await git(fetchInto(controlDb), {
      ...ownConfig,
      GIT_CONFIG_COUNT: String(count + 1),
      [`GIT_CONFIG_KEY_${count}`]: "safe.directory",
      [`GIT_CONFIG_VALUE_${count}`]: mirror,
    });
    assertEquals(withEntry.code, without.code);
    if (without.code !== 0) {
      assertStringIncludes(without.stderr, "dubious ownership");
      assertStringIncludes(withEntry.stderr, "dubious ownership");
    }
  });
});

Deno.test("a cargo command that stays on the worker account keeps the worker's git config (Issue #6011)", async () => {
  await withLockedClone(async ({ clone, fetchBase }) => {
    const { env } = await spawnedCargo(clone, fetchBase, "worker");
    assertEquals(env.GIT_CONFIG_GLOBAL, undefined);
    assertEquals(env.CARGO_NET_GIT_FETCH_WITH_CLI, "true");
  });
});

Deno.test("no trust file is written when no mirror is used (Issue #6011)", async () => {
  await withLockedClone(async ({ tmp, clone }) => {
    const result = await prepareCargoGitMirrors(clone, {
      fetchBase: `file://${tmp}/absent/`,
    });
    assertEquals(result.entries, []);
    assertEquals(result.failures.length, 1);
    assertEquals(result.trustFile, undefined);
  });
});
