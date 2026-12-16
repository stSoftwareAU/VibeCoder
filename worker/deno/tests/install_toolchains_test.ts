/**
 * Tests for container/install-toolchains.sh — installing a *set* of
 * monitored-repository toolchains from manifest-driven fragments
 * (Issue #1594, parent #1574).
 *
 * The fetch-verify-extract toolchains moved out of the Containerfile so the
 * comment-stripped definition stays under Apple container's size cap, so the
 * build now selects them the way it selects coding-agent providers: one
 * fragment per id, the whole set validated before anything is installed.
 * Every test executes the real script against a temporary fragment directory
 * and asserts on its exit code, its stderr, and which fragments actually ran —
 * never on the script's source text.
 *
 * Australian English spelling throughout (behaviour, organisation).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";

const REPO_ROOT = new URL("../../../", import.meta.url).pathname.replace(
  /\/$/,
  "",
);

/** The script the Containerfile runs to install the requested toolchain set. */
const INSTALLER = `${REPO_ROOT}/container/install-toolchains.sh`;

interface InstallerRun {
  code: number;
  stdout: string;
  stderr: string;
  /** Toolchain ids whose fragment actually ran, in the order they ran. */
  installed: string[];
}

/**
 * Written by each stub fragment so the manifest hand-off is observable: the
 * Containerfile passes the manifest path in the environment and every
 * fragment reads its pins from it.
 */
const TOOLCHAIN_MANIFEST_MARKER = "${TOOLCHAIN_MANIFEST:-unset}";

/**
 * The machine name the fragments would see inside the Linux build container.
 *
 * The fragments run `uname -m` and accept only `x86_64` and `aarch64`, the
 * Linux names. A developer Mac on Apple silicon reports `arm64` for the same
 * architecture, so every fragment test aborted there with "Unsupported build
 * architecture: arm64" before reaching the behaviour it asserts — the suite
 * passed on the Linux CI runner and failed on the laptop.
 */
async function containerMachine(): Promise<string> {
  const arch = new Deno.Command("uname", { args: ["-m"], stdout: "piped" });
  const machine = new TextDecoder().decode((await arch.output()).stdout).trim();
  return machine === "arm64" ? "aarch64" : machine;
}

/**
 * The PATH a fragment runs under: the test's `${dir}/bin` stubs first, with a
 * `uname` that reports {@link containerMachine} unless the test wrote its own
 * (the unsupported-architecture test stubs `mips64` deliberately).
 */
async function containerPath(dir: string): Promise<string> {
  await Deno.mkdir(`${dir}/bin`, { recursive: true });
  const stub = `${dir}/bin/uname`;
  try {
    await Deno.stat(stub);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    await Deno.writeTextFile(
      stub,
      `#!/bin/sh
if [ "$1" = "-m" ]; then echo ${await containerMachine()}; else exec /usr/bin/uname "$@"; fi
`,
    );
    await Deno.chmod(stub, 0o755);
  }
  return `${dir}/bin:${Deno.env.get("PATH") ?? ""}`;
}

/**
 * A fragment directory holding a stub fragment per given id, beside a
 * manifest that pins each id the caller asks to be pinned.
 *
 * `pinned` defaults to the fragment ids, so the common case is a directory
 * whose fragments the manifest agrees with; the cases below vary one half at
 * a time.
 */
async function fragmentDir(
  ids: string[],
  options: { failing?: string; pinned?: string[] } = {},
): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "vibe-toolchains-" });
  for (const id of ids) {
    const body = options.failing === id
      ? `echo "[${id}] download failed" >&2\nexit 7\n`
      : `printf '%s\\n' "${id} ${TOOLCHAIN_MANIFEST_MARKER}" ` +
        `>> "\${ORDER_LOG}"\n`;
    await Deno.writeTextFile(
      `${dir}/${id}.sh`,
      `#!/usr/bin/env bash\nset -euo pipefail\n${body}`,
    );
  }
  await Deno.writeTextFile(
    `${dir}/tools.json`,
    JSON.stringify({
      toolchains: (options.pinned ?? ids).map((id) => ({
        id,
        version: "1.0.0",
        fragment: `toolchains/${id}.sh`,
      })),
    }),
  );
  return dir;
}

/** Run the installer for a requested set against a fragment directory. */
async function runInstaller(
  requested: string | undefined,
  dir: string,
  extraEnv: Record<string, string> = {},
): Promise<InstallerRun> {
  const log = `${dir}/installed.log`;
  const result = await new Deno.Command("bash", {
    args: requested === undefined ? [INSTALLER] : [INSTALLER, requested],
    env: {
      TOOLCHAIN_DIR: dir,
      TOOLCHAIN_MANIFEST: `${dir}/tools.json`,
      ORDER_LOG: log,
      ...extraEnv,
    },
    stdout: "piped",
    stderr: "piped",
    stdin: "null",
  }).output();

  // No log means no fragment ran, which is what the error cases assert on.
  // Only that one cause may be read as "nothing ran": any other read failure
  // would otherwise make those assertions pass for the wrong reason.
  let installed: string[] = [];
  try {
    installed = (await Deno.readTextFile(log)).split("\n").filter((l) =>
      l !== ""
    );
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }

  return {
    code: result.code,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
    installed,
  };
}

/** Toolchain ids from the installed log, dropping the manifest marker. */
function idsOf(installed: string[]): string[] {
  return installed.map((line) => line.split(" ")[0]!);
}

// ---------------------------------------------------------------------------
// A set of toolchains, installed in a stable order
// ---------------------------------------------------------------------------

Deno.test("install-toolchains - installs every requested toolchain in the requested order", async () => {
  const dir = await fragmentDir(["shellcheck", "actionlint", "cargo-deny"]);
  try {
    const run = await runInstaller("shellcheck,actionlint,cargo-deny", dir);
    assertEquals(run.code, 0, run.stderr);
    assertEquals(idsOf(run.installed), [
      "shellcheck",
      "actionlint",
      "cargo-deny",
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("install-toolchains - a single-toolchain set installs only that toolchain", async () => {
  const dir = await fragmentDir(["shellcheck", "rust"]);
  try {
    const run = await runInstaller("rust", dir);
    assertEquals(run.code, 0, run.stderr);
    assertEquals(idsOf(run.installed), ["rust"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("install-toolchains - surrounding whitespace in the set is tolerated", async () => {
  const dir = await fragmentDir(["shellcheck", "rust"]);
  try {
    const run = await runInstaller(" shellcheck , rust ", dir);
    assertEquals(run.code, 0, run.stderr);
    assertEquals(idsOf(run.installed), ["shellcheck", "rust"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("install-toolchains - each fragment receives the manifest path", async () => {
  const dir = await fragmentDir(["shellcheck"]);
  try {
    const run = await runInstaller("shellcheck", dir);
    assertEquals(run.code, 0, run.stderr);
    assertEquals(run.installed, [`shellcheck ${dir}/tools.json`]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// Every malformed set fails loud, naming the fragments that do exist
// ---------------------------------------------------------------------------

Deno.test("install-toolchains - an unknown id aborts naming the available fragments", async () => {
  const dir = await fragmentDir(["shellcheck", "rust"]);
  try {
    const run = await runInstaller("shellcheck,actionlint", dir);
    assert(run.code !== 0, "an unknown toolchain id must abort the build");
    assertStringIncludes(run.stderr, "actionlint");
    assertStringIncludes(run.stderr, "Supported toolchains");
    assertStringIncludes(run.stderr, "shellcheck");
    assertStringIncludes(run.stderr, "rust");
    assertEquals(
      run.installed,
      [],
      "the whole set is rejected before anything is installed",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("install-toolchains - an id the manifest does not pin aborts", async () => {
  // The fragment exists, but nothing pins its version: installing it would
  // put an unpinned toolchain in the image.
  const dir = await fragmentDir(["shellcheck", "rust"], {
    pinned: ["shellcheck"],
  });
  try {
    const run = await runInstaller("shellcheck,rust", dir);
    assert(run.code !== 0, "an unpinned toolchain id must abort the build");
    assertStringIncludes(run.stderr, "rust");
    assertEquals(run.installed, []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("install-toolchains - an unreadable manifest is reported as such, not as an unpinned id", async () => {
  // Invalid JSON reaching the per-id query would be reported as "not pinned
  // with a fragment", sending the reader to container/tools.json's toolchains
  // list rather than to the file that is actually broken.
  const dir = await fragmentDir(["rust"]);
  try {
    await Deno.writeTextFile(`${dir}/tools.json`, "{ this is not json");
    const run = await runInstaller("rust", dir);
    assert(run.code !== 0, "an unreadable manifest must abort the build");
    assertStringIncludes(run.stderr, "not readable JSON");
    assertEquals(run.installed, []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("install-toolchains - a missing manifest aborts rather than installing unpinned", async () => {
  const dir = await fragmentDir(["shellcheck"]);
  try {
    const run = await runInstaller("shellcheck", dir, {
      TOOLCHAIN_MANIFEST: `${dir}/absent.json`,
    });
    assert(run.code !== 0, "an absent manifest must abort the build");
    assertStringIncludes(run.stderr, "absent.json");
    assertEquals(run.installed, []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("install-toolchains - a duplicate id aborts rather than installing twice", async () => {
  const dir = await fragmentDir(["shellcheck", "rust"]);
  try {
    const run = await runInstaller("shellcheck,rust,shellcheck", dir);
    assert(run.code !== 0, "a duplicate toolchain id must abort the build");
    assertStringIncludes(run.stderr, "shellcheck");
    assertStringIncludes(run.stderr.toLowerCase(), "duplicate");
    assertEquals(run.installed, []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("install-toolchains - an empty set aborts rather than installing nothing silently", async () => {
  const dir = await fragmentDir(["shellcheck", "rust"]);
  try {
    for (const empty of ["", "   ", ",", "shellcheck,,rust"]) {
      const run = await runInstaller(empty, dir);
      assert(
        run.code !== 0,
        `an empty entry in ${JSON.stringify(empty)} must abort the build`,
      );
      assertEquals(run.installed, []);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("install-toolchains - a missing argument aborts", async () => {
  const dir = await fragmentDir(["shellcheck"]);
  try {
    const run = await runInstaller(undefined, dir);
    assert(run.code !== 0, "no toolchain set at all must abort the build");
    assertStringIncludes(run.stderr.toLowerCase(), "toolchain");
    assertEquals(run.installed, []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("install-toolchains - a malformed id is rejected before any fragment path is built", async () => {
  const dir = await fragmentDir(["shellcheck"]);
  try {
    for (const bad of ["Rust", "cargo deny", "../rust", "rust.sh"]) {
      const run = await runInstaller(bad, dir);
      assert(run.code !== 0, `${bad} must be rejected as a toolchain id`);
      assertStringIncludes(run.stderr, "lower-case");
      assertEquals(run.installed, []);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("install-toolchains - a fragment that fails aborts, naming the toolchain", async () => {
  const dir = await fragmentDir(["shellcheck", "rust"], { failing: "rust" });
  try {
    const run = await runInstaller("shellcheck,rust", dir);
    assert(run.code !== 0, "a failing fragment must abort the build");
    assertStringIncludes(run.stderr, "rust");
    assertEquals(
      idsOf(run.installed),
      ["shellcheck"],
      "the fragments before the failure still ran",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container/toolchains/rust.sh - a missing component pin aborts before downloading", async () => {
  // rust.sh is the one fragment needing several checksums (rustc/cargo,
  // rustfmt and clippy are separate packages). Resolving a pin in *argument*
  // position would not trip `set -e`: jq's literal "null" would reach the
  // installer and only surface later as an unformatted-checksum error naming
  // no pin. Drop the checksum this architecture needs and the fragment must
  // stop at the lookup instead.
  const machine = await containerMachine();
  const key = machine === "aarch64" ? "clippy_arm64" : "clippy_amd64";

  const dir = await Deno.makeTempDir();
  try {
    const manifest = JSON.parse(
      await Deno.readTextFile(`${REPO_ROOT}/container/tools.json`),
    );
    const rust = manifest.toolchains.find((t: { id: string }) =>
      t.id === "rust"
    );
    assert(rust !== undefined, "container/tools.json must pin rust");
    assert(key in rust.sha256, `rust must pin ${key} before it is removed`);
    delete rust.sha256[key];
    await Deno.writeTextFile(
      `${dir}/tools.json`,
      JSON.stringify(manifest, null, 2),
    );

    // A curl that records being called, so "did it download?" is observable
    // rather than assumed. It exits 0, so only the fragment's own guard can
    // stop the run.
    await Deno.mkdir(`${dir}/bin`);
    await Deno.writeTextFile(
      `${dir}/bin/curl`,
      `#!/bin/sh\necho called >> "${dir}/curl.log"\nexit 0\n`,
    );
    await Deno.chmod(`${dir}/bin/curl`, 0o755);

    const result = await new Deno.Command("bash", {
      args: [`${REPO_ROOT}/container/toolchains/rust.sh`],
      env: {
        PATH: await containerPath(dir),
        TOOLCHAIN_MANIFEST: `${dir}/tools.json`,
        CURL_RETRY: "",
      },
      stdout: "piped",
      stderr: "piped",
      stdin: "null",
    }).output();

    assertEquals(result.code, 1, "an unpinned component must fail the build");
    assertStringIncludes(
      new TextDecoder().decode(result.stderr),
      `pins no sha256 for "${key}"`,
    );

    let downloaded = true;
    try {
      await Deno.stat(`${dir}/curl.log`);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      downloaded = false;
    }
    assert(
      !downloaded,
      "the fragment downloaded before resolving its pins — a missing pin must " +
        "stop it at the lookup, naming the key",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/**
 * Run a fragment against a manifest the caller has doctored, with a `curl`
 * stub that records being called (Issue #1595).
 *
 * "Did it download?" is then observable rather than assumed: the stub exits
 * 0, so only the fragment's own guard can stop the run.
 */
async function runFragmentWithBrokenManifest(
  fragment: string,
  doctor: (manifest: {
    toolchains: Array<Record<string, unknown>>;
    tools: Array<Record<string, unknown>>;
  }) => void,
): Promise<{ code: number; stderr: string; downloaded: boolean }> {
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    const manifest = JSON.parse(
      await Deno.readTextFile(`${REPO_ROOT}/container/tools.json`),
    );
    doctor(manifest);
    await Deno.writeTextFile(
      `${dir}/tools.json`,
      JSON.stringify(manifest, null, 2),
    );

    await Deno.mkdir(`${dir}/bin`);
    await Deno.writeTextFile(
      `${dir}/bin/curl`,
      `#!/bin/sh\necho called >> "${dir}/curl.log"\nexit 0\n`,
    );
    await Deno.chmod(`${dir}/bin/curl`, 0o755);

    const result = await new Deno.Command("bash", {
      args: [`${REPO_ROOT}/container/toolchains/${fragment}`],
      env: {
        PATH: await containerPath(dir),
        TOOLCHAIN_MANIFEST: `${dir}/tools.json`,
        CURL_RETRY: "",
        PIP_RETRY: "",
      },
      stdout: "piped",
      stderr: "piped",
      stdin: "null",
    }).output();

    let downloaded = true;
    try {
      await Deno.stat(`${dir}/curl.log`);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      downloaded = false;
    }

    return {
      code: result.code,
      stderr: new TextDecoder().decode(result.stderr),
      downloaded,
    };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("container/toolchains/bats-core.sh - a missing pin aborts before downloading", async () => {
  // The runner ships as one architecture-independent source tarball, so the
  // fragment resolves a single `noarch` digest. Drop it and the fragment must
  // stop at the lookup rather than fetching bytes it cannot verify.
  const run = await runFragmentWithBrokenManifest(
    "bats-core.sh",
    (manifest) => {
      const bats = manifest.toolchains.find((t) => t.id === "bats-core");
      assert(bats !== undefined, "container/tools.json must pin bats-core");
      delete (bats.sha256 as Record<string, string>).noarch;
    },
  );

  assert(run.code !== 0, "an unpinned checksum must fail the build");
  assert(
    !run.downloaded,
    "the fragment downloaded before resolving its pin — a missing digest " +
      "must stop it at the lookup",
  );
});

Deno.test("container/toolchains/bats-core.sh - a missing manifest aborts, naming the path", async () => {
  const result = await new Deno.Command("bash", {
    args: [`${REPO_ROOT}/container/toolchains/bats-core.sh`],
    env: { TOOLCHAIN_MANIFEST: "/nonexistent/tools.json", CURL_RETRY: "" },
    stdout: "piped",
    stderr: "piped",
    stdin: "null",
  }).output();

  assertEquals(result.code, 1);
  assertStringIncludes(
    new TextDecoder().decode(result.stderr),
    "/nonexistent/tools.json",
  );
});

/** The manifest digest key for the architecture the tests run on. */
async function currentDigestKey(): Promise<"amd64" | "arm64"> {
  return (await containerMachine()) === "aarch64" ? "arm64" : "amd64";
}

Deno.test("container/toolchains/pyyaml.sh - a missing pin aborts before downloading", async () => {
  // PyYAML ships a compiled extension, so the wheel — and its digest — are
  // per-architecture (Issue #1628). Drop the one this architecture needs and
  // the fragment must stop at the lookup rather than fetching bytes no
  // committed digest can verify.
  const key = await currentDigestKey();
  const run = await runFragmentWithBrokenManifest("pyyaml.sh", (manifest) => {
    const pyyaml = manifest.toolchains.find((t) => t.id === "pyyaml");
    assert(pyyaml !== undefined, "container/tools.json must pin pyyaml");
    const sha256 = pyyaml.sha256 as Record<string, string>;
    assert(key in sha256, `pyyaml must pin ${key} before it is removed`);
    delete sha256[key];
  });

  assert(run.code !== 0, "an unpinned checksum must fail the build");
  assert(
    !run.downloaded,
    "the fragment downloaded before resolving its pin — a missing digest " +
      "must stop it at the lookup",
  );
});

Deno.test("container/toolchains/pyyaml.sh - an unpinned pip installer aborts before downloading", async () => {
  // The wheel needs two pins: its own, and the pip that installs it. Remove
  // pip and the fragment must stop before fetching either wheel rather than
  // reaching for an unpinned installer.
  const run = await runFragmentWithBrokenManifest("pyyaml.sh", (manifest) => {
    const index = manifest.tools.findIndex((t) => t.name === "pip");
    assert(index >= 0, "container/tools.json must pin pip");
    manifest.tools.splice(index, 1);
  });

  assert(run.code !== 0, "an unpinned pip must fail the build");
  assert(
    !run.downloaded,
    "the fragment downloaded before resolving the pip pin — an unpinned " +
      "installer must stop it at the lookup",
  );
});

Deno.test("container/toolchains/pyyaml.sh - a module name python could not import aborts", async () => {
  // The module names reach a `python3 -c` interpolation, so a manifest that
  // named anything but an importable module must stop the fragment rather
  // than handing the interpreter whatever it says.
  const run = await runFragmentWithBrokenManifest("pyyaml.sh", (manifest) => {
    const pyyaml = manifest.toolchains.find((t) => t.id === "pyyaml");
    assert(pyyaml !== undefined, "container/tools.json must pin pyyaml");
    pyyaml.modules = ["yaml; import os"];
    pyyaml.versionModule = "yaml; import os";
  });

  assert(run.code !== 0, "a module name python3 cannot import must fail");
  assertStringIncludes(run.stderr, "is not a module name python3 can import");
  assert(
    !run.downloaded,
    "the fragment downloaded before validating the module names",
  );
});

Deno.test("container/toolchains/pyyaml.sh - a manifest naming no module aborts before downloading", async () => {
  // The module list drives both the install verification and the version
  // check, so an empty one would leave the fragment verifying nothing and
  // reporting success. It must stop, naming the manifest.
  const run = await runFragmentWithBrokenManifest("pyyaml.sh", (manifest) => {
    const pyyaml = manifest.toolchains.find((t) => t.id === "pyyaml");
    assert(pyyaml !== undefined, "container/tools.json must pin pyyaml");
    pyyaml.modules = [];
  });

  assert(run.code !== 0, "a toolchain that installs nothing must fail loud");
  assertStringIncludes(run.stderr, "names no module for this toolchain");
  assert(
    !run.downloaded,
    "the fragment downloaded before resolving what it installs",
  );
});

Deno.test("container/toolchains/pyyaml.sh - a tampered download aborts before installing", async () => {
  // The digest is what makes fetching by pinned URL safe: bytes that do not
  // match must never reach pip. The stub curl writes files no manifest digest
  // can match, so the fragment has to stop at the first `sha256sum -c -` and
  // install nothing into the interpreter's site directory.
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    await Deno.mkdir(`${dir}/bin`);
    // curl -fsSL <retry> -o <path> <url>: write tampered bytes to the -o path.
    await Deno.writeTextFile(
      `${dir}/bin/curl`,
      `#!/bin/sh\nwhile [ $# -gt 0 ]; do\n` +
        `  if [ "$1" = "-o" ]; then printf 'tampered\\n' > "$2"; fi\n` +
        `  shift\ndone\nexit 0\n`,
    );
    await Deno.chmod(`${dir}/bin/curl`, 0o755);
    // A python3 that records its arguments. The fragment asks the interpreter
    // for its own tag and site directory before downloading, so the assertion
    // is not "python3 was never run" but "nothing was installed".
    await Deno.writeTextFile(
      `${dir}/bin/python3`,
      `#!/bin/sh\necho "$@" >> "${dir}/python.log"\nexit 0\n`,
    );
    await Deno.chmod(`${dir}/bin/python3`, 0o755);

    const result = await new Deno.Command("bash", {
      args: [`${REPO_ROOT}/container/toolchains/pyyaml.sh`],
      env: {
        PATH: await containerPath(dir),
        TOOLCHAIN_MANIFEST: `${REPO_ROOT}/container/tools.json`,
        CURL_RETRY: "",
        PIP_RETRY: "",
      },
      stdout: "piped",
      stderr: "piped",
      stdin: "null",
    }).output();

    assert(result.code !== 0, "a checksum mismatch must fail the build");
    assertStringIncludes(
      new TextDecoder().decode(result.stderr),
      "did NOT match",
    );

    let invocations = "";
    try {
      invocations = await Deno.readTextFile(`${dir}/python.log`);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    assert(
      !invocations.includes("install"),
      "the fragment installed from bytes that failed verification: " +
        invocations,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container/toolchains/codespell.sh - an unpinned pip installer aborts before downloading", async () => {
  // codespell is a wheel, so the fragment needs two pins: its own, and the
  // pip that installs it — which lives in the manifest's tools[], beside
  // semgrep's. Remove pip and the fragment must stop before fetching either
  // wheel rather than reaching for an unpinned installer.
  const run = await runFragmentWithBrokenManifest(
    "codespell.sh",
    (manifest) => {
      const index = manifest.tools.findIndex((t) => t.name === "pip");
      assert(index >= 0, "container/tools.json must pin pip");
      manifest.tools.splice(index, 1);
    },
  );

  assert(run.code !== 0, "an unpinned pip must fail the build");
  assert(
    !run.downloaded,
    "the fragment downloaded before resolving the pip pin — an unpinned " +
      "installer must stop it at the lookup",
  );
});

Deno.test("container/toolchains/codespell.sh - a tampered download aborts before installing", async () => {
  // The whole point of fetching by pinned URL is that the digest is what
  // makes it safe: bytes that do not match must never reach pip. The stub
  // curl writes files no manifest digest can match, so the fragment has to
  // stop at the first `sha256sum -c -` and build no virtualenv.
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    await Deno.mkdir(`${dir}/bin`);
    // curl -fsSL <retry> -o <path> <url>: write tampered bytes to the -o path.
    await Deno.writeTextFile(
      `${dir}/bin/curl`,
      `#!/bin/sh\nwhile [ $# -gt 0 ]; do\n` +
        `  if [ "$1" = "-o" ]; then printf 'tampered\\n' > "$2"; fi\n` +
        `  shift\ndone\nexit 0\n`,
    );
    await Deno.chmod(`${dir}/bin/curl`, 0o755);
    // A python3 that records being called: nothing may be installed from
    // bytes that failed verification.
    await Deno.writeTextFile(
      `${dir}/bin/python3`,
      `#!/bin/sh\necho called >> "${dir}/python.log"\nexit 0\n`,
    );
    await Deno.chmod(`${dir}/bin/python3`, 0o755);

    const result = await new Deno.Command("bash", {
      args: [`${REPO_ROOT}/container/toolchains/codespell.sh`],
      env: {
        PATH: await containerPath(dir),
        TOOLCHAIN_MANIFEST: `${REPO_ROOT}/container/tools.json`,
        CURL_RETRY: "",
        PIP_RETRY: "",
      },
      stdout: "piped",
      stderr: "piped",
      stdin: "null",
    }).output();

    assert(result.code !== 0, "a checksum mismatch must fail the build");
    assertStringIncludes(
      new TextDecoder().decode(result.stderr),
      "did NOT match",
    );

    let installed = true;
    try {
      await Deno.stat(`${dir}/python.log`);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      installed = false;
    }
    assert(
      !installed,
      "the fragment built the virtualenv from bytes that failed verification",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container/toolchains/codegraph.sh - a missing pin aborts before downloading", async () => {
  // CodeGraph ships one tarball per architecture, so the fragment resolves a
  // per-architecture digest. Drop both and it must stop at the lookup rather
  // than fetching a 60 MB bundle it cannot verify.
  const run = await runFragmentWithBrokenManifest(
    "codegraph.sh",
    (manifest) => {
      const codegraph = manifest.toolchains.find((t) => t.id === "codegraph");
      assert(
        codegraph !== undefined,
        "container/tools.json must pin codegraph",
      );
      codegraph.sha256 = {};
    },
  );

  assert(run.code !== 0, "an unpinned checksum must fail the build");
  assert(
    !run.downloaded,
    "the fragment downloaded before resolving its pin — a missing digest " +
      "must stop it at the lookup",
  );
});

Deno.test("container/toolchains/codegraph.sh - an unsupported architecture aborts, naming it", async () => {
  // The asset name is derived from the build architecture, so an
  // architecture the release does not publish must fail loud rather than
  // guessing a URL — the manifest pins no digest for it either.
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    await Deno.mkdir(`${dir}/bin`);
    await Deno.writeTextFile(
      `${dir}/bin/uname`,
      `#!/bin/sh\necho mips64\n`,
    );
    await Deno.chmod(`${dir}/bin/uname`, 0o755);
    await Deno.writeTextFile(
      `${dir}/bin/curl`,
      `#!/bin/sh\necho called >> "${dir}/curl.log"\nexit 0\n`,
    );
    await Deno.chmod(`${dir}/bin/curl`, 0o755);

    const result = await new Deno.Command("bash", {
      args: [`${REPO_ROOT}/container/toolchains/codegraph.sh`],
      env: {
        PATH: await containerPath(dir),
        TOOLCHAIN_MANIFEST: `${REPO_ROOT}/container/tools.json`,
        CURL_RETRY: "",
      },
      stdout: "piped",
      stderr: "piped",
      stdin: "null",
    }).output();

    assert(
      result.code !== 0,
      "an unsupported architecture must fail the build",
    );
    assertStringIncludes(
      new TextDecoder().decode(result.stderr),
      "Unsupported build architecture: mips64",
    );

    let downloaded = true;
    try {
      await Deno.stat(`${dir}/curl.log`);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      downloaded = false;
    }
    assert(
      !downloaded,
      "the fragment fetched an asset for an architecture " +
        "the manifest pins no digest for",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container/toolchains/codegraph.sh - a tampered download aborts before extracting", async () => {
  // The digest is what makes fetching by pinned URL safe. The stub curl
  // writes bytes no manifest digest can match, so the fragment must stop at
  // `sha256sum -c -` and never unpack them into /opt.
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    await Deno.mkdir(`${dir}/bin`);
    // curl -fsSL <retry> -o <path> <url>: write tampered bytes to the -o path.
    await Deno.writeTextFile(
      `${dir}/bin/curl`,
      `#!/bin/sh\nwhile [ $# -gt 0 ]; do\n` +
        `  if [ "$1" = "-o" ]; then printf 'tampered\\n' > "$2"; fi\n` +
        `  shift\ndone\nexit 0\n`,
    );
    await Deno.chmod(`${dir}/bin/curl`, 0o755);
    // A tar that records being called: the assertion is "nothing was
    // unpacked", not "the archive was absent".
    await Deno.writeTextFile(
      `${dir}/bin/tar`,
      `#!/bin/sh\necho "$@" >> "${dir}/tar.log"\nexit 0\n`,
    );
    await Deno.chmod(`${dir}/bin/tar`, 0o755);

    const result = await new Deno.Command("bash", {
      args: [`${REPO_ROOT}/container/toolchains/codegraph.sh`],
      env: {
        PATH: await containerPath(dir),
        TOOLCHAIN_MANIFEST: `${REPO_ROOT}/container/tools.json`,
        CURL_RETRY: "",
      },
      stdout: "piped",
      stderr: "piped",
      stdin: "null",
    }).output();

    assert(result.code !== 0, "a checksum mismatch must fail the build");
    assertStringIncludes(
      new TextDecoder().decode(result.stderr),
      "did NOT match",
    );

    let extracted = true;
    try {
      await Deno.stat(`${dir}/tar.log`);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      extracted = false;
    }
    assert(
      !extracted,
      "the fragment unpacked bytes that failed verification",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container/toolchains/rtk.sh - a missing pin aborts before downloading", async () => {
  // RTK ships one tarball per architecture, so the fragment resolves a
  // per-architecture digest. Drop both and it must stop at the lookup rather
  // than fetching bytes it cannot verify.
  const run = await runFragmentWithBrokenManifest(
    "rtk.sh",
    (manifest) => {
      const rtk = manifest.toolchains.find((t) => t.id === "rtk");
      assert(rtk !== undefined, "container/tools.json must pin rtk");
      rtk.sha256 = {};
    },
  );

  assert(run.code !== 0, "an unpinned checksum must fail the build");
  assertStringIncludes(run.stderr, "the sha256 pin for");
  assert(
    !run.downloaded,
    "the fragment downloaded before resolving its pin — a missing digest " +
      "must stop it at the lookup",
  );
});

Deno.test("container/toolchains/rtk.sh - a missing version pin aborts, naming it", async () => {
  // The version resolves before the architecture does, so its own absence has
  // to be reported by name rather than by a bare jq exit code.
  const run = await runFragmentWithBrokenManifest("rtk.sh", (manifest) => {
    const rtk = manifest.toolchains.find((t) => t.id === "rtk");
    assert(rtk !== undefined, "container/tools.json must pin rtk");
    delete rtk.version;
  });

  assert(run.code !== 0, "an unpinned version must fail the build");
  assertStringIncludes(run.stderr, "the version pin is missing from");
  assert(
    !run.downloaded,
    "the fragment downloaded before resolving its version",
  );
});

Deno.test("container/toolchains/rtk.sh - an unsupported architecture aborts, naming it", async () => {
  // Each architecture names a different release triple (musl on x86_64, gnu
  // on aarch64), so an architecture the release does not publish must fail
  // loud rather than guessing a URL the manifest pins no digest for.
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    await Deno.mkdir(`${dir}/bin`);
    await Deno.writeTextFile(`${dir}/bin/uname`, `#!/bin/sh\necho mips64\n`);
    await Deno.chmod(`${dir}/bin/uname`, 0o755);
    await Deno.writeTextFile(
      `${dir}/bin/curl`,
      `#!/bin/sh\necho called >> "${dir}/curl.log"\nexit 0\n`,
    );
    await Deno.chmod(`${dir}/bin/curl`, 0o755);

    const result = await new Deno.Command("bash", {
      args: [`${REPO_ROOT}/container/toolchains/rtk.sh`],
      env: {
        PATH: await containerPath(dir),
        TOOLCHAIN_MANIFEST: `${REPO_ROOT}/container/tools.json`,
        CURL_RETRY: "",
      },
      stdout: "piped",
      stderr: "piped",
      stdin: "null",
    }).output();

    assert(
      result.code !== 0,
      "an unsupported architecture must fail the build",
    );
    assertStringIncludes(
      new TextDecoder().decode(result.stderr),
      "Unsupported build architecture: mips64",
    );

    let downloaded = true;
    try {
      await Deno.stat(`${dir}/curl.log`);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      downloaded = false;
    }
    assert(
      !downloaded,
      "the fragment fetched an asset for an architecture " +
        "the manifest pins no digest for",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container/toolchains/rtk.sh - a tampered download aborts before extracting", async () => {
  // The digest is what makes fetching by pinned URL safe. The stub curl
  // writes bytes no manifest digest can match, so the fragment must stop at
  // `sha256sum -c -` and never unpack them onto the PATH.
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    await Deno.mkdir(`${dir}/bin`);
    await Deno.writeTextFile(
      `${dir}/bin/curl`,
      `#!/bin/sh\nout=""\nwhile [ $# -gt 0 ]; do\n` +
        `  case "$1" in -o) shift; out="$1" ;; esac\n  shift\ndone\n` +
        `printf 'tampered\\n' > "\${out}"\n`,
    );
    await Deno.chmod(`${dir}/bin/curl`, 0o755);
    // A stub tar, so a failure reads "the fragment unpacked what it should not
    // have unpacked", not "the archive was absent".
    await Deno.writeTextFile(
      `${dir}/bin/tar`,
      `#!/bin/sh\necho "$@" >> "${dir}/tar.log"\nexit 0\n`,
    );
    await Deno.chmod(`${dir}/bin/tar`, 0o755);

    const result = await new Deno.Command("bash", {
      args: [`${REPO_ROOT}/container/toolchains/rtk.sh`],
      env: {
        PATH: await containerPath(dir),
        TOOLCHAIN_MANIFEST: `${REPO_ROOT}/container/tools.json`,
        CURL_RETRY: "",
      },
      stdout: "piped",
      stderr: "piped",
      stdin: "null",
    }).output();

    assert(result.code !== 0, "a checksum mismatch must fail the build");
    assertStringIncludes(
      new TextDecoder().decode(result.stderr),
      "did NOT match",
    );

    let extracted = true;
    try {
      await Deno.stat(`${dir}/tar.log`);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      extracted = false;
    }
    assert(!extracted, "the fragment unpacked bytes that failed verification");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container/toolchains/rtk.sh - an archive without rtk at its top level aborts", async () => {
  // The RTK-specific risk: the release carries a bare binary rather than
  // codegraph's bundle, so a layout that changes upstream must abort rather
  // than install whatever else the archive happened to hold. Verified bytes
  // are stubbed past so the check under test is the layout one.
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    await Deno.mkdir(`${dir}/bin`);
    await Deno.writeTextFile(
      `${dir}/bin/curl`,
      `#!/bin/sh\nout=""\nwhile [ $# -gt 0 ]; do\n` +
        `  case "$1" in -o) shift; out="$1" ;; esac\n  shift\ndone\n` +
        `printf 'archive\\n' > "\${out}"\n`,
    );
    await Deno.writeTextFile(`${dir}/bin/sha256sum`, `#!/bin/sh\nexit 0\n`);
    // An archive whose top level is a directory rather than the bare binary.
    await Deno.writeTextFile(
      `${dir}/bin/tar`,
      `#!/bin/sh\ndest=""\nwhile [ $# -gt 0 ]; do\n` +
        `  case "$1" in -C) shift; dest="$1" ;; esac\n  shift\ndone\n` +
        `mkdir -p "\${dest}/rtk-bundle"\n`,
    );
    await Deno.writeTextFile(
      `${dir}/bin/install`,
      `#!/bin/sh\necho called >> "${dir}/install.log"\nexit 0\n`,
    );
    for (const stub of ["curl", "sha256sum", "tar", "install"]) {
      await Deno.chmod(`${dir}/bin/${stub}`, 0o755);
    }

    const result = await new Deno.Command("bash", {
      args: [`${REPO_ROOT}/container/toolchains/rtk.sh`],
      env: {
        PATH: await containerPath(dir),
        TOOLCHAIN_MANIFEST: `${REPO_ROOT}/container/tools.json`,
        CURL_RETRY: "",
      },
      stdout: "piped",
      stderr: "piped",
      stdin: "null",
    }).output();

    assert(result.code !== 0, "an unexpected layout must fail the build");
    assertStringIncludes(
      new TextDecoder().decode(result.stderr),
      "Archive does not carry rtk at its top level",
    );

    let installed = true;
    try {
      await Deno.stat(`${dir}/install.log`);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      installed = false;
    }
    assert(!installed, "the fragment installed from an unexpected layout");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/**
 * Floci's fragment never downloads: the Containerfile's own
 * `COPY --from=floci` stage places the binary at `FLOCI_SOURCE` before the
 * fragment runs (Issue #3367), so these tests assert on whether `install` ran
 * rather than on a stubbed `curl`.
 */
async function installWasCalled(dir: string): Promise<boolean> {
  try {
    await Deno.stat(`${dir}/install.log`);
    return true;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    return false;
  }
}

/** Stub `install` on the PATH that only logs its invocation and exits 0. */
async function stubInstall(dir: string): Promise<void> {
  await Deno.mkdir(`${dir}/bin`, { recursive: true });
  await Deno.writeTextFile(
    `${dir}/bin/install`,
    `#!/bin/sh\necho "$@" >> "${dir}/install.log"\nexit 0\n`,
  );
  await Deno.chmod(`${dir}/bin/install`, 0o755);
}

Deno.test("container/toolchains/floci.sh - a missing sha256 pin aborts before installing", async () => {
  // The checksum verifies the binary the Containerfile's own COPY stage
  // placed at FLOCI_SOURCE; drop this architecture's pin and the fragment
  // must stop at the lookup rather than installing unverified bytes.
  const key = await currentDigestKey();
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    const manifest = JSON.parse(
      await Deno.readTextFile(`${REPO_ROOT}/container/tools.json`),
    );
    const floci = manifest.toolchains.find(
      (t: Record<string, unknown>) => t.id === "floci",
    );
    assert(floci !== undefined, "container/tools.json must pin floci");
    const sha256 = floci.sha256 as Record<string, string>;
    assert(key in sha256, `floci must pin ${key} before it is removed`);
    delete sha256[key];
    await Deno.writeTextFile(
      `${dir}/tools.json`,
      JSON.stringify(manifest, null, 2),
    );

    await stubInstall(dir);

    const result = await new Deno.Command("bash", {
      args: [`${REPO_ROOT}/container/toolchains/floci.sh`],
      env: {
        PATH: await containerPath(dir),
        TOOLCHAIN_MANIFEST: `${dir}/tools.json`,
        FLOCI_SOURCE: `${dir}/floci-application`,
      },
      stdout: "piped",
      stderr: "piped",
      stdin: "null",
    }).output();

    assert(result.code !== 0, "an unpinned checksum must fail the build");
    assertStringIncludes(
      new TextDecoder().decode(result.stderr),
      "the sha256 pin for",
    );
    assert(
      !(await installWasCalled(dir)),
      "the fragment installed before resolving its pin — a missing digest " +
        "must stop it at the lookup",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container/toolchains/floci.sh - a missing version pin aborts, naming it", async () => {
  // The version resolves before the architecture does, so its own absence
  // has to be reported by name rather than by a bare jq exit code.
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    const manifest = JSON.parse(
      await Deno.readTextFile(`${REPO_ROOT}/container/tools.json`),
    );
    const floci = manifest.toolchains.find(
      (t: Record<string, unknown>) => t.id === "floci",
    );
    assert(floci !== undefined, "container/tools.json must pin floci");
    delete floci.version;
    await Deno.writeTextFile(
      `${dir}/tools.json`,
      JSON.stringify(manifest, null, 2),
    );

    await stubInstall(dir);

    const result = await new Deno.Command("bash", {
      args: [`${REPO_ROOT}/container/toolchains/floci.sh`],
      env: {
        PATH: await containerPath(dir),
        TOOLCHAIN_MANIFEST: `${dir}/tools.json`,
        FLOCI_SOURCE: `${dir}/floci-application`,
      },
      stdout: "piped",
      stderr: "piped",
      stdin: "null",
    }).output();

    assert(result.code !== 0, "an unpinned version must fail the build");
    assertStringIncludes(
      new TextDecoder().decode(result.stderr),
      "the version pin is missing from",
    );
    assert(
      !(await installWasCalled(dir)),
      "the fragment installed before resolving its version",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container/toolchains/floci.sh - an unsupported architecture aborts, naming it", async () => {
  // Only x86_64 and aarch64 resolve a manifest key, so an architecture the
  // manifest pins no digest for must fail loud rather than looking one up.
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    await Deno.mkdir(`${dir}/bin`, { recursive: true });
    await Deno.writeTextFile(`${dir}/bin/uname`, `#!/bin/sh\necho riscv64\n`);
    await Deno.chmod(`${dir}/bin/uname`, 0o755);
    await stubInstall(dir);

    const result = await new Deno.Command("bash", {
      args: [`${REPO_ROOT}/container/toolchains/floci.sh`],
      env: {
        PATH: await containerPath(dir),
        TOOLCHAIN_MANIFEST: `${REPO_ROOT}/container/tools.json`,
        FLOCI_SOURCE: `${dir}/floci-application`,
      },
      stdout: "piped",
      stderr: "piped",
      stdin: "null",
    }).output();

    assert(
      result.code !== 0,
      "an unsupported architecture must fail the build",
    );
    assertStringIncludes(
      new TextDecoder().decode(result.stderr),
      "Unsupported build architecture: riscv64",
    );
    assert(
      !(await installWasCalled(dir)),
      "the fragment installed for an architecture the manifest pins no " +
        "digest for",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container/toolchains/floci.sh - a tampered source binary aborts before installing", async () => {
  // The digest is what makes trusting the Containerfile's own COPY stage
  // safe. Point FLOCI_SOURCE at bytes no pinned digest matches and the
  // fragment must stop at `sha256sum -c -`, never reaching `install`.
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    const source = `${dir}/floci-application`;
    await Deno.writeTextFile(source, "tampered\n");
    await stubInstall(dir);

    const result = await new Deno.Command("bash", {
      args: [`${REPO_ROOT}/container/toolchains/floci.sh`],
      env: {
        PATH: await containerPath(dir),
        TOOLCHAIN_MANIFEST: `${REPO_ROOT}/container/tools.json`,
        FLOCI_SOURCE: source,
      },
      stdout: "piped",
      stderr: "piped",
      stdin: "null",
    }).output();

    assert(result.code !== 0, "a checksum mismatch must fail the build");
    assertStringIncludes(
      new TextDecoder().decode(result.stderr),
      "did NOT match",
    );
    assert(
      !(await installWasCalled(dir)),
      "the fragment installed bytes that failed verification",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container/toolchains/floci.sh - a missing source binary aborts before installing", async () => {
  // FLOCI_SOURCE is where the Containerfile's `COPY --from=floci` stage is
  // meant to have placed the binary before this fragment runs; its absence
  // must stop the build rather than the fragment reaching for a checksum of
  // nothing.
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    const source = `${dir}/floci-application`;
    await stubInstall(dir);

    const result = await new Deno.Command("bash", {
      args: [`${REPO_ROOT}/container/toolchains/floci.sh`],
      env: {
        PATH: await containerPath(dir),
        TOOLCHAIN_MANIFEST: `${REPO_ROOT}/container/tools.json`,
        FLOCI_SOURCE: source,
      },
      stdout: "piped",
      stderr: "piped",
      stdin: "null",
    }).output();

    assert(result.code !== 0, "a missing source binary must fail the build");
    assertStringIncludes(
      new TextDecoder().decode(result.stderr),
      `${source} is missing`,
    );
    assert(
      !(await installWasCalled(dir)),
      "the fragment installed without a source binary to verify",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/**
 * Shared setup for the smoke-check tests below: a stub `floci-application`
 * whose digest is pinned into a per-test copy of the manifest, and a stub
 * `curl` on the PATH answering the HTTP code the caller asks for. Neither
 * `install` nor the fragment's other behaviour is stubbed — these tests run
 * the real fragment end to end, installing under `${dir}/prefix` via
 * FLOCI_PREFIX so the build-time smoke check actually starts the stub
 * application and probes it.
 */
async function setUpFlociSmokeCheck(
  dir: string,
  httpCode: { body: string; exitCode: number },
): Promise<{ source: string; manifest: string; version: string }> {
  const source = `${dir}/floci-application`;
  await Deno.writeTextFile(
    source,
    `#!/bin/sh\necho "$@" >> "${dir}/app.log"\nexit 0\n`,
  );
  await Deno.chmod(source, 0o755);

  const digest = await crypto.subtle.digest(
    "SHA-256",
    await Deno.readFile(source),
  );
  const hex = Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

  const key = await currentDigestKey();
  const manifest = JSON.parse(
    await Deno.readTextFile(`${REPO_ROOT}/container/tools.json`),
  );
  const floci = manifest.toolchains.find(
    (t: Record<string, unknown>) => t.id === "floci",
  );
  assert(floci !== undefined, "container/tools.json must pin floci");
  (floci.sha256 as Record<string, string>)[key] = hex;
  const manifestPath = `${dir}/tools.json`;
  await Deno.writeTextFile(manifestPath, JSON.stringify(manifest, null, 2));

  await Deno.mkdir(`${dir}/bin`, { recursive: true });
  // Real curl's --retry-connrefused only succeeds once the backgrounded
  // server has actually started, which naturally gives the OS time to
  // schedule it. This fake answers instantly, so without a wait here a
  // loaded runner can kill the backgrounded `floci-application` before it
  // is ever scheduled to run: app.log is then never written, and the
  // test's Deno.readTextFile fails with NotFound (Issue #3367). Poll for
  // the stub app's own log instead, so the fake only answers once the
  // backgrounded process has actually run.
  await Deno.writeTextFile(
    `${dir}/bin/curl`,
    `#!/bin/sh\nfor _ in $(seq 1 100); do\n  [ -f "${dir}/app.log" ] && break\n  sleep 0.05\ndone\nprintf '${httpCode.body}'\nexit ${httpCode.exitCode}\n`,
  );
  await Deno.chmod(`${dir}/bin/curl`, 0o755);

  return { source, manifest: manifestPath, version: floci.version as string };
}

Deno.test("container/toolchains/floci.sh - a smoke check that gets no HTTP answer fails the build", async () => {
  // A stub curl mirrors real curl's `-w '%{http_code}'` contract: on a
  // connection failure it prints 000 and exits 7, exactly as curl itself
  // does when every retry is refused.
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    const { source, manifest } = await setUpFlociSmokeCheck(dir, {
      body: "000",
      exitCode: 7,
    });

    const result = await new Deno.Command("bash", {
      args: [`${REPO_ROOT}/container/toolchains/floci.sh`],
      env: {
        PATH: await containerPath(dir),
        TOOLCHAIN_MANIFEST: manifest,
        FLOCI_SOURCE: source,
        FLOCI_PREFIX: `${dir}/prefix`,
      },
      stdout: "piped",
      stderr: "piped",
      stdin: "null",
    }).output();

    assert(
      result.code !== 0,
      "a binary that never answers must fail the build",
    );
    assertStringIncludes(
      new TextDecoder().decode(result.stderr),
      "did not answer on http://127.0.0.1:4566/",
    );
    assertStringIncludes(
      new TextDecoder().decode(result.stdout),
      "answered HTTP 000",
    );
    assert(
      await Deno.stat(source).then(() => true).catch(() => false),
      "the source is only removed on success, so a failed smoke check must " +
        "leave it in place",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container/toolchains/floci.sh - installs the wrapper and passes the smoke check on an HTTP answer", async () => {
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    const { source, manifest, version } = await setUpFlociSmokeCheck(dir, {
      body: "200",
      exitCode: 0,
    });

    const result = await new Deno.Command("bash", {
      args: [`${REPO_ROOT}/container/toolchains/floci.sh`],
      env: {
        PATH: await containerPath(dir),
        TOOLCHAIN_MANIFEST: manifest,
        FLOCI_SOURCE: source,
        FLOCI_PREFIX: `${dir}/prefix`,
      },
      stdout: "piped",
      stderr: "piped",
      stdin: "null",
    }).output();

    assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
    const stdout = new TextDecoder().decode(result.stdout);
    assertStringIncludes(stdout, "answered HTTP 200");
    assertStringIncludes(stdout, `Installed floci ${version}`);

    const wrapperVersion = await new Deno.Command(`${dir}/prefix/bin/floci`, {
      args: ["--version"],
      stdout: "piped",
      stderr: "piped",
      stdin: "null",
    }).output();
    assertEquals(
      new TextDecoder().decode(wrapperVersion.stdout).trim(),
      `floci ${version}`,
    );

    assertStringIncludes(
      await Deno.readTextFile(`${dir}/app.log`),
      "-Dquarkus.http.host=127.0.0.1",
    );

    assert(
      !(await Deno.stat(source).then(() => true).catch(() => false)),
      "a successful smoke check must remove FLOCI_SOURCE",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// container/toolchains/tokeneconomizer.sh (Issue #4955, parent #4953)
// ---------------------------------------------------------------------------
//
// The real fragment runs against a fixture archive with the pinned commit's
// top-level directory and the layout it relies on (plugin/, tokeneconomizer/,
// experiments/, tests/, docs/, scripts/ and a pyproject.toml), served by a stub
// curl. Only the checksum case uses the committed manifest, so the real pin is
// the one that refuses the fixture bytes; the others copy the entry and set
// the checksum to the fixture's own.

const TE_FRAGMENT = `${REPO_ROOT}/container/toolchains/tokeneconomizer.sh`;
const TE_MANIFEST = `${REPO_ROOT}/container/tools.json`;

/** The committed manifest, parsed. Entries stay loosely typed, as the manifest is. */
async function readCommittedManifest(): Promise<{
  toolchains: Array<Record<string, unknown>>;
}> {
  return JSON.parse(await Deno.readTextFile(TE_MANIFEST));
}

/** The pins the committed `tokeneconomizer` entry records. */
interface TokenEconomizerPin {
  version: string;
  commit: string;
  sha256: string;
}

async function committedTokenEconomizer(): Promise<TokenEconomizerPin> {
  const entry = (await readCommittedManifest()).toolchains.find((t) =>
    t.id === "tokeneconomizer"
  );
  assert(entry !== undefined, "container/tools.json must pin tokeneconomizer");
  const sha256 = entry.sha256 as Record<string, string>;
  return {
    version: entry.version as string,
    commit: entry.commit as string,
    sha256: sha256.noarch!,
  };
}

/** Whether a path exists, without following a final symlink; other errors are raised. */
async function pathExists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    return false;
  }
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** The interpreter the test process would run, resolved before any stub is put on the PATH. */
async function realPython(): Promise<string> {
  const found = await new Deno.Command("sh", {
    args: ["-c", "command -v python3"],
    stdout: "piped",
    stderr: "piped",
    stdin: "null",
  }).output();
  const path = new TextDecoder().decode(found.stdout).trim();
  assert(
    found.code === 0 && path !== "",
    "python3 must be on PATH for the fragment's own checks",
  );
  return path;
}

interface TeFixture {
  archive: string;
  sha256: string;
}

/**
 * A stand-in for the pinned source archive: the real top-level directory and
 * the layout the fragment relies on, with the bytes each case chooses.
 * `escapeLink` adds a symlink to that absolute path, for the containment case.
 * `relativeLink` adds a relative symlink at `at`, a path under the archive's
 * top level, pointing at `target` as written.
 */
async function buildTeFixture(
  dir: string,
  options: {
    version: string;
    requiresPython?: string;
    escapeLink?: string;
    relativeLink?: { at: string; target: string };
  },
): Promise<TeFixture> {
  const pin = await committedTokenEconomizer();
  const root = `${dir}/fixture`;
  const top = `${root}/TokenEconomizer-${pin.commit}`;
  for (
    const sub of [
      "plugin/scripts",
      "plugin/lib",
      "tokeneconomizer",
      "experiments",
      "tests",
      "docs",
      "scripts",
    ]
  ) {
    await Deno.mkdir(`${top}/${sub}`, { recursive: true });
  }
  await Deno.writeTextFile(
    `${top}/plugin/scripts/te`,
    `#!/bin/sh\necho "te $*"\n`,
  );
  await Deno.chmod(`${top}/plugin/scripts/te`, 0o755);
  // The plugin's own symlink is relative, so it stays valid once both trees
  // sit side by side under the install prefix.
  await Deno.symlink(
    "../../tokeneconomizer",
    `${top}/plugin/lib/tokeneconomizer`,
  );
  await Deno.writeTextFile(
    `${top}/tokeneconomizer/__init__.py`,
    `__version__ = "${options.version}"\n`,
  );
  await Deno.writeTextFile(`${top}/experiments/run.py`, "\n");
  await Deno.writeTextFile(`${top}/docs/README.md`, "docs\n");
  const requires = options.requiresPython ?? ">=3.10";
  await Deno.writeTextFile(
    `${top}/pyproject.toml`,
    `[project]\nname = "tokeneconomizer"\nversion = "${options.version}"\n` +
      `requires-python = "${requires}"\n`,
  );
  if (options.escapeLink !== undefined) {
    await Deno.symlink(options.escapeLink, `${top}/plugin/lib/escape`);
  }
  if (options.relativeLink !== undefined) {
    await Deno.symlink(
      options.relativeLink.target,
      `${top}/${options.relativeLink.at}`,
    );
  }

  const archive = `${dir}/tokeneconomizer.tar.gz`;
  const tar = await new Deno.Command("tar", {
    args: ["-czf", archive, "-C", root, `TokenEconomizer-${pin.commit}`],
    stdout: "piped",
    stderr: "piped",
    stdin: "null",
  }).output();
  assertEquals(tar.code, 0, new TextDecoder().decode(tar.stderr));
  return { archive, sha256: await sha256Hex(await Deno.readFile(archive)) };
}

/** A `curl` on the PATH that copies the fixture to the path given with `-o`. */
async function stubCurl(dir: string, archive: string): Promise<void> {
  await Deno.mkdir(`${dir}/bin`, { recursive: true });
  await Deno.writeTextFile(
    `${dir}/bin/curl`,
    `#!/bin/sh\nout=""\nwhile [ $# -gt 0 ]; do\n` +
      `  case "$1" in -o) shift; out="$1" ;; esac\n  shift\ndone\n` +
      `cp "${archive}" "\${out}"\n`,
  );
  await Deno.chmod(`${dir}/bin/curl`, 0o755);
}

/**
 * A `python3` on the PATH that reports `reported` for the fragment's version
 * probe and otherwise runs the real interpreter, so the smoke check still
 * imports the package for real.
 */
async function stubPython(dir: string, reported: string): Promise<void> {
  const real = await realPython();
  await Deno.mkdir(`${dir}/bin`, { recursive: true });
  await Deno.writeTextFile(
    `${dir}/bin/python3`,
    `#!/bin/sh\ncase "$*" in\n` +
      `  *version_info*) echo "${reported}" ;;\n` +
      `  *) exec "${real}" "$@" ;;\nesac\n`,
  );
  await Deno.chmod(`${dir}/bin/python3`, 0o755);
}

/** The committed manifest with the tokeneconomizer checksum replaced, so a fixture can verify. */
async function manifestWithChecksum(
  dir: string,
  sha256: string,
): Promise<string> {
  const manifest = await readCommittedManifest();
  const entry = manifest.toolchains.find((t) => t.id === "tokeneconomizer");
  assert(entry !== undefined, "container/tools.json must pin tokeneconomizer");
  entry.sha256 = { noarch: sha256 };
  const path = `${dir}/tools.json`;
  await Deno.writeTextFile(path, JSON.stringify(manifest));
  return path;
}

interface TeRun {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Run the real fragment against a manifest. Its install and bin directories
 * sit under `${dir}/prefix`, so "nothing installed" is one lstat.
 */
async function runTokeneconomizer(
  dir: string,
  manifest: string,
): Promise<TeRun> {
  const result = await new Deno.Command("bash", {
    args: [TE_FRAGMENT],
    env: {
      PATH: await containerPath(dir),
      TOOLCHAIN_MANIFEST: manifest,
      CURL_RETRY: "",
      TOKENECONOMIZER_INSTALL_DIR: `${dir}/prefix/opt/tokeneconomizer`,
      TOKENECONOMIZER_BIN_DIR: `${dir}/prefix/bin`,
    },
    stdout: "piped",
    stderr: "piped",
    stdin: "null",
  }).output();
  return {
    code: result.code,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

Deno.test("container/toolchains/tokeneconomizer.sh - a verified archive installs plugin/ and tokeneconomizer/ only, and the wrapper reports the pin", async () => {
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    const pin = await committedTokenEconomizer();
    const fixture = await buildTeFixture(dir, { version: pin.version });
    await stubCurl(dir, fixture.archive);
    const manifest = await manifestWithChecksum(dir, fixture.sha256);

    const run = await runTokeneconomizer(dir, manifest);
    assertEquals(run.code, 0, run.stderr);

    const prefix = `${dir}/prefix/opt/tokeneconomizer`;
    assert(await pathExists(`${prefix}/plugin`), "plugin/ must be installed");
    assert(
      await pathExists(`${prefix}/tokeneconomizer`),
      "tokeneconomizer/ must be installed",
    );
    for (
      const left of [
        "experiments",
        "tests",
        "docs",
        "scripts",
        "pyproject.toml",
      ]
    ) {
      assert(
        !(await pathExists(`${prefix}/${left}`)),
        `${left} must not be installed`,
      );
    }
    assertEquals(
      await Deno.readLink(`${prefix}/plugin/lib/tokeneconomizer`),
      "../../tokeneconomizer",
    );
    assertStringIncludes(run.stdout, `imports from ${prefix}/plugin/lib`);

    const wrapper = `${dir}/prefix/bin/tokeneconomizer`;
    const version = await new Deno.Command(wrapper, {
      args: ["--version"],
      stdout: "piped",
      stderr: "piped",
      stdin: "null",
    }).output();
    assertEquals(
      new TextDecoder().decode(version.stdout).trim(),
      `tokeneconomizer ${pin.version} (commit ${pin.commit})`,
    );

    // Anything but --version execs the plugin's own command line unchanged.
    const passthrough = await new Deno.Command(wrapper, {
      args: ["status"],
      stdout: "piped",
      stderr: "piped",
      stdin: "null",
    }).output();
    assertEquals(
      new TextDecoder().decode(passthrough.stdout).trim(),
      "te status",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container/toolchains/tokeneconomizer.sh - a checksum mismatch aborts before anything is installed", async () => {
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    const pin = await committedTokenEconomizer();
    const fixture = await buildTeFixture(dir, { version: pin.version });
    assert(
      fixture.sha256 !== pin.sha256,
      "the fixture must not match the committed checksum, or this case proves nothing",
    );
    await stubCurl(dir, fixture.archive);

    // The committed manifest, so the real pin is the one that refuses the bytes.
    const run = await runTokeneconomizer(dir, TE_MANIFEST);
    assert(run.code !== 0, "a checksum mismatch must fail the build");
    assertStringIncludes(run.stderr, "Archive checksum mismatch");
    assert(
      !(await pathExists(`${dir}/prefix`)),
      "nothing may be installed after a checksum mismatch",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container/toolchains/tokeneconomizer.sh - a python3 below requires-python aborts, naming the floor", async () => {
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    const pin = await committedTokenEconomizer();
    const fixture = await buildTeFixture(dir, {
      version: pin.version,
      requiresPython: ">=3.10",
    });
    await stubCurl(dir, fixture.archive);
    await stubPython(dir, "3.9");
    const manifest = await manifestWithChecksum(dir, fixture.sha256);

    const run = await runTokeneconomizer(dir, manifest);
    assert(run.code !== 0, "a python3 below the floor must fail the build");
    assertStringIncludes(run.stderr, "python3 is 3.9");
    assertStringIncludes(run.stderr, "requires-python >=3.10");
    assert(
      !(await pathExists(`${dir}/prefix`)),
      "nothing may be installed for an unsupported python3",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container/toolchains/tokeneconomizer.sh - a python3 at the requires-python floor installs the same fixture", async () => {
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    const pin = await committedTokenEconomizer();
    const fixture = await buildTeFixture(dir, {
      version: pin.version,
      requiresPython: ">=3.10",
    });
    await stubCurl(dir, fixture.archive);
    // The floor itself is sufficient: 3.10 is the boundary, not 3.11.
    await stubPython(dir, "3.10");
    const manifest = await manifestWithChecksum(dir, fixture.sha256);

    const run = await runTokeneconomizer(dir, manifest);
    assertEquals(run.code, 0, run.stderr);
    assertStringIncludes(
      run.stdout,
      "python3 3.10 meets requires-python >=3.10",
    );
    assert(
      await pathExists(`${dir}/prefix/opt/tokeneconomizer/plugin`),
      "a sufficient python3 must install plugin/",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container/toolchains/tokeneconomizer.sh - a source version other than the manifest's aborts", async () => {
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    const pin = await committedTokenEconomizer();
    const fixture = await buildTeFixture(dir, { version: "9.9.9" });
    await stubCurl(dir, fixture.archive);
    const manifest = await manifestWithChecksum(dir, fixture.sha256);

    const run = await runTokeneconomizer(dir, manifest);
    assert(run.code !== 0, "a version the manifest does not pin must fail");
    assertStringIncludes(run.stderr, `declares version "9.9.9"`);
    assertStringIncludes(run.stderr, `pins ${pin.version}`);
    assert(
      !(await pathExists(`${dir}/prefix`)),
      "nothing may be installed for a version the manifest does not pin",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container/toolchains/tokeneconomizer.sh - a symlink that resolves outside the install directory aborts", async () => {
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    const pin = await committedTokenEconomizer();
    // A real directory outside the install prefix, which the escaping link names.
    const outside = `${dir}/outside`;
    await Deno.mkdir(outside);
    const fixture = await buildTeFixture(dir, {
      version: pin.version,
      escapeLink: outside,
    });
    await stubCurl(dir, fixture.archive);
    const manifest = await manifestWithChecksum(dir, fixture.sha256);

    const run = await runTokeneconomizer(dir, manifest);
    assert(run.code !== 0, "a symlink escaping the prefix must fail the build");
    assertStringIncludes(run.stderr, "resolves to");
    assertStringIncludes(run.stderr, "outside");
    const prefix = `${dir}/prefix/opt/tokeneconomizer`;
    assert(
      !(await pathExists(`${prefix}/plugin`)) &&
        !(await pathExists(`${prefix}/tokeneconomizer`)),
      "the trees installed before the escape was found must be removed",
    );
    assert(
      !(await pathExists(`${dir}/prefix/bin/tokeneconomizer`)),
      "no wrapper may be installed for an escaping archive",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/**
 * Asserts that the fragment refused a relative symlink `plugin/<name>` leaving
 * the install directory: it aborted naming that symlink, and nothing it
 * installed or wrapped survived.
 */
async function assertRelativeEscapeRefused(
  dir: string,
  run: TeRun,
  name: string,
): Promise<void> {
  const prefix = `${dir}/prefix/opt/tokeneconomizer`;
  assert(
    run.code !== 0,
    `a relative symlink plugin/${name} leaving the install directory must fail the build`,
  );
  assertStringIncludes(
    run.stderr,
    `symlink ${prefix}/plugin/${name} resolves to`,
  );
  assertStringIncludes(run.stderr, "outside");
  assert(
    !(await pathExists(`${prefix}/plugin`)) &&
      !(await pathExists(`${prefix}/tokeneconomizer`)),
    "the trees installed before the escape was found must be removed",
  );
  assert(
    !(await pathExists(`${dir}/prefix/bin/tokeneconomizer`)),
    "no wrapper may be installed for an escaping archive",
  );
}

Deno.test("container/toolchains/tokeneconomizer.sh - a relative symlink climbing out of the install directory aborts, naming it", async () => {
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    const pin = await committedTokenEconomizer();
    // plugin/ sits one level inside the install directory, so ../../ lands in
    // the directory beside it: a real target outside the install prefix.
    await Deno.mkdir(`${dir}/prefix/opt/outside`, { recursive: true });
    const fixture = await buildTeFixture(dir, {
      version: pin.version,
      relativeLink: { at: "plugin/escape", target: "../../outside" },
    });
    await stubCurl(dir, fixture.archive);
    const manifest = await manifestWithChecksum(dir, fixture.sha256);

    const run = await runTokeneconomizer(dir, manifest);
    await assertRelativeEscapeRefused(dir, run, "escape");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container/toolchains/tokeneconomizer.sh - a relative symlink through a missing component that climbs out aborts, naming it", async () => {
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    const pin = await committedTokenEconomizer();
    // `missing` does not exist, so the guard must resolve its `..` without
    // touching the disk. From plugin/ the three `..` climb out of the install
    // directory, landing in prefix/opt/outside.
    await Deno.mkdir(`${dir}/prefix/opt/outside`, { recursive: true });
    const fixture = await buildTeFixture(dir, {
      version: pin.version,
      relativeLink: {
        at: "plugin/escape",
        target: "missing/../../../outside",
      },
    });
    await stubCurl(dir, fixture.archive);
    const manifest = await manifestWithChecksum(dir, fixture.sha256);

    const run = await runTokeneconomizer(dir, manifest);
    await assertRelativeEscapeRefused(dir, run, "escape");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container/toolchains/tokeneconomizer.sh - a relative symlink that stays inside the install directory is accepted", async () => {
  // The positive control for the two escape cases above: the same placement
  // and depth, with a target that climbs but stays under the install directory.
  // The real plugin/lib/tokeneconomizer link is in this fixture too.
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    const pin = await committedTokenEconomizer();
    const fixture = await buildTeFixture(dir, {
      version: pin.version,
      relativeLink: { at: "plugin/alias", target: "../tokeneconomizer" },
    });
    await stubCurl(dir, fixture.archive);
    const manifest = await manifestWithChecksum(dir, fixture.sha256);

    const run = await runTokeneconomizer(dir, manifest);
    assertEquals(run.code, 0, run.stderr);
    assert(
      !run.stderr.includes("resolves to"),
      "an in-prefix relative symlink must not be reported as an escape",
    );
    const prefix = `${dir}/prefix/opt/tokeneconomizer`;
    assertEquals(
      await Deno.readLink(`${prefix}/plugin/alias`),
      "../tokeneconomizer",
    );
    assertEquals(
      await Deno.readLink(`${prefix}/plugin/lib/tokeneconomizer`),
      "../../tokeneconomizer",
    );
    assert(
      await pathExists(`${prefix}/plugin`),
      "plugin/ must be installed when every symlink stays inside",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// uv — the Python toolchain the Deno migration's scripts run on (phase 0)
// ---------------------------------------------------------------------------

const UV_FRAGMENT = `${REPO_ROOT}/container/toolchains/uv.sh`;

/** The committed `uv` entry, loosely typed as the manifest is. */
async function committedUv(): Promise<Record<string, unknown>> {
  const entry = (await readCommittedManifest()).toolchains.find((t) =>
    t.id === "uv"
  );
  assert(entry !== undefined, "container/tools.json must pin uv");
  return entry;
}

/**
 * A wheel shaped like uv's release wheel: `uv` and `uvx` under
 * `uv-<version>.data/scripts/`. Each script answers any argument with
 * `reported`, standing in for `uv --version` without running a real uv.
 * Built with the real interpreter's zipfile, so no `zip` binary is assumed.
 */
async function buildUvWheel(
  dir: string,
  options: { version: string; reported: string; scripts?: string[] },
): Promise<{ wheel: string; sha256: string }> {
  const wheel = `${dir}/uv.whl`;
  const members: string[] = [`uv/__init__.py`, ""];
  for (const name of options.scripts ?? ["uv", "uvx"]) {
    members.push(
      `uv-${options.version}.data/scripts/${name}`,
      `#!/bin/sh\necho "${options.reported}"\n`,
    );
  }
  const built = await new Deno.Command(await realPython(), {
    args: [
      "-I",
      "-c",
      "import sys, zipfile\n" +
      "with zipfile.ZipFile(sys.argv[1], 'w') as z:\n" +
      "    for name, body in zip(sys.argv[2::2], sys.argv[3::2]):\n" +
      "        z.writestr(name, body)\n",
      wheel,
      ...members,
    ],
    stdout: "piped",
    stderr: "piped",
    stdin: "null",
  }).output();
  assertEquals(built.code, 0, new TextDecoder().decode(built.stderr));
  return { wheel, sha256: await sha256Hex(await Deno.readFile(wheel)) };
}

/** The committed manifest with both uv digests replaced, so a fixture can verify. */
async function manifestWithUvChecksum(
  dir: string,
  sha256: string,
): Promise<string> {
  const manifest = await readCommittedManifest();
  const entry = manifest.toolchains.find((t) => t.id === "uv");
  assert(entry !== undefined, "container/tools.json must pin uv");
  entry.sha256 = { amd64: sha256, arm64: sha256 };
  const path = `${dir}/tools.json`;
  await Deno.writeTextFile(path, JSON.stringify(manifest));
  return path;
}

/** Run the real uv fragment; its bin directory is `${dir}/prefix/bin`. */
async function runUv(dir: string, manifest: string): Promise<TeRun> {
  const result = await new Deno.Command("bash", {
    args: [UV_FRAGMENT],
    env: {
      PATH: await containerPath(dir),
      TOOLCHAIN_MANIFEST: manifest,
      CURL_RETRY: "",
      UV_TOOLCHAIN_BIN_DIR: `${dir}/prefix/bin`,
    },
    stdout: "piped",
    stderr: "piped",
    stdin: "null",
  }).output();
  return {
    code: result.code,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

Deno.test("container/tools.json - pins uv as a fragment that puts uv and uvx on the PATH, one digest per architecture", async () => {
  // The release wheel carries a native binary, so each architecture has its
  // own digest; uvx is a second command on the PATH beside uv.
  const uv = await committedUv();
  assertEquals(uv.fragment, "toolchains/uv.sh");
  assertEquals(uv.commands, ["uv", "uvx"]);
  assertEquals(uv.versionCommand, "uv");
  const sha256 = uv.sha256 as Record<string, string>;
  assertEquals(Object.keys(sha256).sort(), ["amd64", "arm64"]);
  for (const [arch, digest] of Object.entries(sha256)) {
    assert(
      /^[0-9a-f]{64}$/.test(digest),
      `the uv ${arch} digest is not a sha256: ${digest}`,
    );
  }
});

Deno.test("container/toolchains/uv.sh - a missing pin aborts before downloading", async () => {
  const run = await runFragmentWithBrokenManifest("uv.sh", (manifest) => {
    const uv = manifest.toolchains.find((t) => t.id === "uv");
    assert(uv !== undefined, "container/tools.json must pin uv");
    uv.sha256 = {};
  });

  assert(run.code !== 0, "an unpinned checksum must fail the build");
  assertStringIncludes(run.stderr, "the sha256 pin for");
  assert(
    !run.downloaded,
    "the fragment downloaded before resolving its pin — a missing digest " +
      "must stop it at the lookup",
  );
});

Deno.test("container/toolchains/uv.sh - an unsupported architecture aborts before downloading, naming it", async () => {
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    await Deno.mkdir(`${dir}/bin`);
    await Deno.writeTextFile(`${dir}/bin/uname`, `#!/bin/sh\necho mips64\n`);
    await Deno.chmod(`${dir}/bin/uname`, 0o755);
    await Deno.writeTextFile(
      `${dir}/bin/curl`,
      `#!/bin/sh\necho called >> "${dir}/curl.log"\nexit 0\n`,
    );
    await Deno.chmod(`${dir}/bin/curl`, 0o755);

    const run = await runUv(dir, `${REPO_ROOT}/container/tools.json`);

    assert(run.code !== 0, "an unsupported architecture must fail the build");
    assertStringIncludes(run.stderr, "Unsupported build architecture: mips64");
    assert(
      !(await pathExists(`${dir}/curl.log`)),
      "the fragment fetched a wheel for an architecture the manifest pins " +
        "no digest for",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container/toolchains/uv.sh - a tampered download aborts before unpacking", async () => {
  // The committed digests cannot match these bytes, so the fragment must stop
  // at `sha256sum -c -` and never unpack or install them.
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    const tampered = `${dir}/tampered.whl`;
    await Deno.writeTextFile(tampered, "tampered\n");
    await stubCurl(dir, tampered);
    await Deno.writeTextFile(
      `${dir}/bin/unzip`,
      `#!/bin/sh\necho "$@" >> "${dir}/unzip.log"\nexit 0\n`,
    );
    await Deno.chmod(`${dir}/bin/unzip`, 0o755);

    const run = await runUv(dir, `${REPO_ROOT}/container/tools.json`);

    assert(run.code !== 0, "a checksum mismatch must fail the build");
    assertStringIncludes(run.stderr, "did NOT match");
    assert(
      !(await pathExists(`${dir}/unzip.log`)),
      "the fragment unpacked bytes that failed verification",
    );
    assert(
      !(await pathExists(`${dir}/prefix/bin/uv`)),
      "the fragment installed bytes that failed verification",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container/toolchains/uv.sh - a verified wheel without uv's scripts aborts before installing", async () => {
  // A wheel layout that changed upstream must fail loud rather than leave the
  // image without uv, or with uv but no uvx.
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    const version = (await committedUv()).version as string;
    const fixture = await buildUvWheel(dir, {
      version,
      reported: `uv ${version}`,
      scripts: ["uv"],
    });
    await stubCurl(dir, fixture.wheel);
    const manifest = await manifestWithUvChecksum(dir, fixture.sha256);

    const run = await runUv(dir, manifest);

    assert(run.code !== 0, "a wheel without uvx must fail the build");
    assertStringIncludes(
      run.stderr,
      `Wheel does not carry uv-${version}.data/scripts/uv and uvx`,
    );
    assert(
      !(await pathExists(`${dir}/prefix/bin/uv`)),
      "the fragment installed uv from an incomplete wheel",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container/toolchains/uv.sh - a verified wheel installs uv and uvx, and the probe reports the pin", async () => {
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    const version = (await committedUv()).version as string;
    const fixture = await buildUvWheel(dir, {
      version,
      reported: `uv ${version} (fixture 2026-01-01)`,
    });
    await stubCurl(dir, fixture.wheel);
    const manifest = await manifestWithUvChecksum(dir, fixture.sha256);

    const run = await runUv(dir, manifest);

    assertEquals(run.code, 0, run.stderr);
    for (const command of ["uv", "uvx"]) {
      const info = await Deno.stat(`${dir}/prefix/bin/${command}`);
      assertEquals(
        (info.mode ?? 0) & 0o777,
        0o755,
        `${command} must be installed executable by every account`,
      );
    }
    assertStringIncludes(run.stdout, `[uv] Installed uv ${version}`);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("container/toolchains/uv.sh - a binary that reports another version aborts", async () => {
  const dir = await Deno.makeTempDir({ prefix: "vibe-fragment-" });
  try {
    const version = (await committedUv()).version as string;
    const fixture = await buildUvWheel(dir, {
      version,
      reported: "uv 0.0.1",
    });
    await stubCurl(dir, fixture.wheel);
    const manifest = await manifestWithUvChecksum(dir, fixture.sha256);

    const run = await runUv(dir, manifest);

    assert(run.code !== 0, "a drifted binary must fail the build");
    assertStringIncludes(run.stderr, `expected ${version}`);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
