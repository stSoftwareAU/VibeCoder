/**
 * Tests for cargo_git_dependency_mirror.ts (Issue #5994).
 *
 * Real git runs in temporary directories. The "remote" is a local repository
 * reached through a file:// base, so nothing touches the network.
 */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  type CargoGitMirrorDeps,
  lockedGitSources,
  prepareCargoGitMirrors,
} from "../lib/cargo_git_dependency_mirror.ts";
import { runGitArgv } from "../lib/git_timeout.ts";
import { gitSafeDirectoryEnv } from "../lib/quality_gate_phase.ts";

const FIRST_SHA = "91e3c2fc198e96539b5674c4819f0b3e1bd28790";
const OTHER_SHA = "0123456789abcdef0123456789abcdef01234567";

type GitWrapper = NonNullable<CargoGitMirrorDeps["git"]>;

/** A git runner that records each argv and delegates to the real one. */
function countingGit() {
  const calls: string[][] = [];
  const git: GitWrapper = (argv, options) => {
    calls.push([...argv]);
    return runGitArgv(argv, options);
  };
  return {
    git,
    calls,
    fetches: () => calls.filter((argv) => argv.includes("fetch")).length,
  };
}

/** Run a real git command, failing the test when it exits non-zero. */
async function git(
  args: string[],
  options: { cwd?: string; env?: Record<string, string> } = {},
): Promise<string> {
  const out = await new Deno.Command("git", {
    args,
    cwd: options.cwd,
    env: {
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.test",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.test",
      ...options.env,
    },
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!out.success) {
    throw new Error(
      `git ${args.join(" ")} failed: ${new TextDecoder().decode(out.stderr)}`,
    );
  }
  return new TextDecoder().decode(out.stdout).trim();
}

/** Run `fn` in a fresh temporary directory, removed afterwards. */
async function withTmp(fn: (tmp: string) => Promise<void>): Promise<void> {
  const tmp = await Deno.makeTempDir({ prefix: "vibe_5994_" });
  try {
    await fn(tmp);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
}

/** A "remote" repository at `<tmp>/remote/stSoftwareAU/Dep` with two commits. */
async function makeRemote(
  tmp: string,
): Promise<{ first: string; second: string }> {
  const dep = `${tmp}/remote/stSoftwareAU/Dep`;
  await Deno.mkdir(dep, { recursive: true });
  await git(["init", "--quiet", dep]);
  await Deno.writeTextFile(`${dep}/lib.txt`, "one\n");
  await git(["-C", dep, "add", "lib.txt"]);
  await git([
    "-C",
    dep,
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--quiet",
    "-m",
    "one",
  ]);
  const first = await git(["-C", dep, "rev-parse", "HEAD"]);
  await Deno.writeTextFile(`${dep}/lib.txt`, "two\n");
  await git(["-C", dep, "add", "lib.txt"]);
  await git([
    "-C",
    dep,
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--quiet",
    "-m",
    "two",
  ]);
  const second = await git(["-C", dep, "rev-parse", "HEAD"]);
  return { first, second };
}

/** A consumer clone at `<tmp>/clone` whose Cargo.lock pins `rev` of Dep. */
async function makeClone(
  tmp: string,
  rev: string,
  owner = "stSoftwareAU",
): Promise<string> {
  const clone = `${tmp}/clone`;
  await Deno.mkdir(clone, { recursive: true });
  await git(["init", "--quiet", clone]);
  await git([
    "-C",
    clone,
    "remote",
    "add",
    "origin",
    "https://github.com/stSoftwareAU/Consumer.git",
  ]);
  await Deno.writeTextFile(
    `${clone}/Cargo.toml`,
    '[package]\nname = "c"\nversion = "0.1.0"\n',
  );
  await Deno.writeTextFile(
    `${clone}/Cargo.lock`,
    [
      "version = 3",
      "",
      "[[package]]",
      'name = "c"',
      'version = "0.1.0"',
      "",
      "[[package]]",
      'name = "dep"',
      'version = "0.1.0"',
      `source = "git+https://github.com/${owner}/Dep?rev=${rev}#${rev}"`,
      "",
    ].join("\n"),
  );
  return clone;
}

Deno.test("lockedGitSources - parses the real-shaped GRQ line (Issue #5994)", () => {
  const line =
    'source = "git+https://github.com/stSoftwareAU/GRQ-AutoTrader?rev=91e3c2fc198e96539b5674c4819f0b3e1bd28790#91e3c2fc198e96539b5674c4819f0b3e1bd28790"';
  assertEquals(lockedGitSources(line, "stSoftwareAU"), [{
    url: "https://github.com/stSoftwareAU/GRQ-AutoTrader",
    owner: "stSoftwareAU",
    repo: "GRQ-AutoTrader",
    rev: FIRST_SHA,
  }]);
});

Deno.test("lockedGitSources - skips other owners, registries, short revs and '..' (Issue #5994)", () => {
  const lock = [
    `source = "git+https://github.com/other/Dep?rev=${FIRST_SHA}#${FIRST_SHA}"`,
    'source = "registry+https://github.com/rust-lang/crates.io-index"',
    `source = "git+https://github.com/stSoftwareAU/Short?rev=abc#abc"`,
    `source = "git+https://github.com/stSoftwareAU/..#${FIRST_SHA}"`,
    `source = "git+https://gitlab.com/stSoftwareAU/Dep#${FIRST_SHA}"`,
  ].join("\n");
  assertEquals(lockedGitSources(lock, "stSoftwareAU"), []);
});

Deno.test("lockedGitSources - the owner matches case-insensitively and a .git suffix is stripped (Issue #5994)", () => {
  const lock = [
    `source = "git+https://github.com/STSOFTWAREAU/Dep.git?branch=main#${FIRST_SHA}"`,
    `source = "git+https://github.com/stSoftwareAU/Dep.git?rev=${OTHER_SHA}#${OTHER_SHA}"`,
    `source = "git+https://github.com/stSoftwareAU/Dep.git?rev=${OTHER_SHA}#${OTHER_SHA}"`,
  ].join("\n");
  assertEquals(lockedGitSources(lock, "stSoftwareAU"), [
    {
      url: "https://github.com/STSOFTWAREAU/Dep.git",
      owner: "STSOFTWAREAU",
      repo: "Dep",
      rev: FIRST_SHA,
    },
    {
      url: "https://github.com/stSoftwareAU/Dep.git",
      owner: "stSoftwareAU",
      repo: "Dep",
      rev: OTHER_SHA,
    },
  ]);
});

Deno.test("prepareCargoGitMirrors - mirrors the locked revision and the rewrite reaches it (Issue #5994)", async () => {
  await withTmp(async (tmp) => {
    const { first, second } = await makeRemote(tmp);
    const clone = await makeClone(tmp, first);
    const fetchBase = `file://${tmp}/remote/`;
    const counting = countingGit();
    const result = await prepareCargoGitMirrors(clone, {
      fetchBase,
      git: counting.git,
    });
    const mirror = `${clone}/.git/vibe/cargo-git-mirrors/stSoftwareAU/Dep.git`;
    assertEquals(result, {
      entries: [
        [
          `url.file://${mirror}.insteadOf`,
          "https://github.com/stSoftwareAU/Dep",
        ],
      ],
      failures: [],
      trustFile: `${clone}/.git/vibe/cargo-git-mirrors/trusted.gitconfig`,
    });

    // The rewrite applies: a fetch from GitHub is served by the mirror, with
    // no network. The mirror lacks the second commit, so that one is refused.
    const env = gitSafeDirectoryEnv(clone, result.entries);
    const fresh = `${tmp}/fresh.git`;
    await git(["init", "--bare", "--quiet", fresh]);
    await git(
      [
        "-C",
        fresh,
        "fetch",
        "--quiet",
        "https://github.com/stSoftwareAU/Dep",
        `+${first}:refs/commit/${first}`,
      ],
      { env },
    );
    assertEquals(
      await git(["-C", fresh, "rev-parse", `refs/commit/${first}`]),
      first,
    );
    const refused = await new Deno.Command("git", {
      args: [
        "-C",
        fresh,
        "fetch",
        "--quiet",
        "https://github.com/stSoftwareAU/Dep",
        `+${second}:refs/commit/${second}`,
      ],
      env: { ...env },
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert(!refused.success, "the mirror must not serve a commit it lacks");
    assertStringIncludes(
      new TextDecoder().decode(refused.stderr),
      "not our ref",
    );

    // A second call finds the revision in the mirror and does not fetch.
    const again = countingGit();
    const repeat = await prepareCargoGitMirrors(clone, {
      fetchBase,
      git: again.git,
    });
    assertEquals(again.fetches(), 0);
    assertEquals(repeat, result);
  });
});

Deno.test("prepareCargoGitMirrors - a failed fetch is skipped and named in failures (Issue #5994)", async () => {
  await withTmp(async (tmp) => {
    const { first } = await makeRemote(tmp);
    const clone = await makeClone(tmp, first);
    const result = await prepareCargoGitMirrors(clone, {
      fetchBase: `file://${tmp}/missing/`,
    });
    assertEquals(result.entries, []);
    assertEquals(result.failures.length, 1);
    assertStringIncludes(
      result.failures[0] ?? "",
      "does not appear to be a git repository",
    );
    assertStringIncludes(result.failures[0] ?? "", "stSoftwareAU/Dep");
  });
});

Deno.test("prepareCargoGitMirrors - a failure's credentials are redacted (Issue #5994)", async () => {
  await withTmp(async (tmp) => {
    const { first } = await makeRemote(tmp);
    const clone = await makeClone(tmp, first);
    const fake: GitWrapper = async (argv) => {
      if (argv.includes("remote")) {
        return {
          success: true,
          stdout: "https://github.com/stSoftwareAU/Consumer.git",
          stderr: "",
        };
      }
      if (argv.includes("fetch")) {
        return {
          success: false,
          stdout: "",
          stderr: "fatal: https://user:secret@github.com/x\nfatal: nope",
        };
      }
      return { success: argv.includes("init"), stdout: "", stderr: "" };
    };
    const result = await prepareCargoGitMirrors(clone, { git: fake });
    assertEquals(result.entries, []);
    assertEquals(result.failures.length, 1);
    assertStringIncludes(result.failures[0] ?? "", "https://***@github.com/x");
    assert(!(result.failures[0] ?? "").includes("secret"));
  });
});

Deno.test("prepareCargoGitMirrors - no Cargo.lock means no git is run (Issue #5994)", async () => {
  await withTmp(async (tmp) => {
    const clone = `${tmp}/clone`;
    await Deno.mkdir(`${clone}/.git`, { recursive: true });
    await Deno.writeTextFile(
      `${clone}/Cargo.toml`,
      '[package]\nname = "c"\nversion = "0.1.0"\n',
    );
    const counting = countingGit();
    const result = await prepareCargoGitMirrors(clone, {
      git: counting.git,
    });
    assertEquals(result, { entries: [], failures: [] });
    assertEquals(counting.calls.length, 0);
  });
});

Deno.test("prepareCargoGitMirrors - another owner's locked source gets no mirror (Issue #5994)", async () => {
  await withTmp(async (tmp) => {
    const { first } = await makeRemote(tmp);
    const clone = await makeClone(tmp, first, "someone-else");
    const counting = countingGit();
    const result = await prepareCargoGitMirrors(clone, {
      fetchBase: `file://${tmp}/remote/`,
      git: counting.git,
    });
    assertEquals(result, { entries: [], failures: [] });
    assertEquals(counting.fetches(), 0);
    let mirrorsExist = true;
    try {
      await Deno.stat(`${clone}/.git/vibe`);
    } catch {
      mirrorsExist = false;
    }
    assertEquals(mirrorsExist, false);
  });
});

Deno.test("prepareCargoGitMirrors - a plain directory at the mirror path is not read as the checkout's repository (Issue #5994)", async () => {
  await withTmp(async (tmp) => {
    const { first } = await makeRemote(tmp);
    const clone = await makeClone(tmp, first);
    // The checkout's own repository holds the locked commit.
    await git([
      "-C",
      clone,
      "fetch",
      "--quiet",
      "--no-tags",
      `file://${tmp}/remote/stSoftwareAU/Dep`,
      `+${first}:refs/commit/${first}`,
    ]);
    await git(["-C", clone, "cat-file", "-e", `${first}^{commit}`]);
    // A plain, non-repository directory sits at the mirror path.
    const mirror = `${clone}/.git/vibe/cargo-git-mirrors/stSoftwareAU/Dep.git`;
    await Deno.mkdir(mirror, { recursive: true });
    const result = await prepareCargoGitMirrors(clone, {
      fetchBase: `file://${tmp}/remote/`,
    });
    // No entry for the source: the checkout's repository must not answer for
    // the mirror, so the real fetch into the plain directory is attempted and
    // fails, and the failure is named.
    assertEquals(result.entries, []);
    assertEquals(result.failures.length, 1);
    assertStringIncludes(result.failures[0] ?? "", "stSoftwareAU/Dep");
    let mirrorInitialised = true;
    try {
      await Deno.stat(`${mirror}/HEAD`);
    } catch {
      mirrorInitialised = false;
    }
    assertEquals(mirrorInitialised, false);
  });
});
