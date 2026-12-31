/**
 * Setup checks for what the host Rust build needs (Issue #6364): Python 3.11+,
 * rustup or the pinned Rust, and a C linker, on Linux, macOS and Windows. A
 * missing one is installed through the platform's package manager where a
 * clean package exists, and otherwise setup stops and names it.
 *
 * Then setup runs the host installer wrapper once, so the program is
 * installed before the first launch.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  type AllPrerequisitesResult,
  checkAllPrerequisites,
  checkCLinker,
  checkPython,
  checkRust,
  type PathFileSystem,
  type PrerequisiteOptions,
} from "../setup/prerequisites.ts";
import {
  type InstallStep,
  resolveInstallPlan,
} from "../setup/prerequisite_install_plan.ts";
import { offerMissingPrerequisites } from "../setup/prerequisite_installer.ts";
import {
  hostInstallCommand,
  installHostVibecoder,
  windowsPowerShell,
} from "../setup/host_vibecoder_install.ts";
import type { SetupCommandOptions } from "../setup/setup_command_runner.ts";
import type { ContainerRuntimeProbe } from "../lib/container_runtime.ts";
import { envFrom } from "./support/env_lookup.ts";

const REPO_ROOT = new URL("../../../", import.meta.url).pathname;

/** The Rust pin, read the way the probe reads it. */
const RUST_PIN = (JSON.parse(
  await Deno.readTextFile(`${REPO_ROOT}container/tools.json`),
) as { toolchains: { id: string; version: string }[] }).toolchains
  .find((t) => t.id === "rust")!.version;

type Os = "linux" | "darwin" | "windows";

/**
 * A fake host: `tools` is what is on PATH (or a full path, for a tool outside
 * it), `rustc` the version `rustc` reports, `msvc` whether vswhere finds the
 * Visual Studio C++ tools, `rustHost` rustup's default host, and `env` the
 * environment the probe reads.
 */
interface FakeHost {
  tools: Set<string>;
  rustc?: string;
  msvc?: boolean;
  rustHost?: string;
  /** The host `rustc -vV` reports for {@link rustc}. */
  rustcHost?: string;
  env?: Record<string, string>;
}

function runnerFor(host: FakeHost) {
  return (cmd: string[], _options?: SetupCommandOptions) => {
    const tool = cmd[0]!;
    const ok = (stdout = "") =>
      Promise.resolve({ success: true, stdout, stderr: "" });
    const missing = () =>
      Promise.resolve({ success: false, stdout: "", stderr: "not found" });
    if (tool.endsWith("vswhere.exe")) {
      return host.msvc ? ok("C:\\BuildTools\n") : missing();
    }
    if (tool === "rustc" && host.rustc && cmd[1] === "--version") {
      return ok(`rustc ${host.rustc} (abcdef 2026-01-01)\n`);
    }
    if (tool === "rustc" && host.rustc && host.rustcHost && cmd[1] === "-vV") {
      return ok(
        `rustc ${host.rustc} (abcdef 2026-01-01)\nrelease: ${host.rustc}\n` +
          `host: ${host.rustcHost}\n`,
      );
    }
    if (/rustup(\.exe)?$/.test(tool) && cmd[1] === "show") {
      return host.tools.has(tool)
        ? ok(
          `Default host: ${host.rustHost ?? "x86_64-pc-windows-msvc"}\n` +
            "rustup home:  C:\\Users\\op\\.rustup\n",
        )
        : missing();
    }
    if (tool === "docker" && cmd[1] === "image") return ok("[]");
    if (tool === "gh" && cmd[1] === "auth") return ok("Logged in");
    if (tool === "gh" && cmd[1] === "api") return ok("worker");
    return host.tools.has(tool) ? ok(`${tool} 1.0.0`) : missing();
  };
}

const dockerProbe: ContainerRuntimeProbe = (candidate) =>
  Promise.resolve(
    candidate.kind === "docker" || candidate.kind === "apple-container"
      ? { available: true, path: candidate.executable }
      : { available: false, reason: "not found" },
  );

function optionsFor(os: Os, host: FakeHost): PrerequisiteOptions {
  return {
    os,
    repoRoot: REPO_ROOT,
    containerProbe: dockerProbe,
    runCommand: runnerFor(host),
    env: envFrom(host.env ?? {}),
    agentProviders: ["claude"],
  };
}

/**
 * Every setup tool, plus the three build prerequisites, for one system. A
 * Windows host links with the Visual Studio C++ tools, which the MSVC host
 * the rustup install defaults to needs.
 */
function completeHost(os: Os): FakeHost {
  return {
    tools: new Set([
      "git",
      "gh",
      "deno",
      "claude",
      "jq",
      "timeout",
      os === "windows" ? "py" : "python3",
      "rustup",
      ...(os === "windows" ? [] : ["cc"]),
    ]),
    msvc: os === "windows",
  };
}

/** Take a prerequisite away from a fake host. */
function remove(host: FakeHost, tool: string): void {
  for (const name of REMOVE[tool]!) host.tools.delete(name);
  if (tool === "c linker") host.msvc = false;
}

/** What each prerequisite's install puts on PATH. */
const INSTALLS: Record<string, Record<Os, string>> = {
  python: { linux: "python3", darwin: "python3.13", windows: "py" },
  rust: { linux: "rustup", darwin: "rustup", windows: "rustup" },
  "c linker": { linux: "gcc", darwin: "cc", windows: "gcc" },
};

/** What a missing tool is removed as, so the check sees it absent. */
const REMOVE: Record<string, string[]> = {
  python: ["python3", "py"],
  rust: ["rustup"],
  "c linker": ["cc", "gcc"],
};

const PACKAGE_MANAGER: Record<Os, string> = {
  linux: "apt-get",
  darwin: "brew",
  windows: "winget",
};

/**
 * The table: per system and prerequisite, the argv setup runs, or null when
 * setup stops and the hint names what to install.
 */
const TABLE: {
  os: Os;
  tool: string;
  command: string[] | null;
  hint: string;
}[] = [
  {
    os: "linux",
    tool: "python",
    command: ["sudo", "apt-get", "install", "-y", "python3"],
    hint: "apt install python3",
  },
  {
    os: "linux",
    tool: "rust",
    command: ["sudo", "apt-get", "install", "-y", "--no-remove", "rustup"],
    hint: "apt install rustup",
  },
  {
    os: "linux",
    tool: "c linker",
    command: ["sudo", "apt-get", "install", "-y", "gcc"],
    hint: "apt install gcc",
  },
  {
    os: "darwin",
    tool: "python",
    command: ["brew", "install", "python@3.13"],
    hint: "brew install python@3.13",
  },
  { os: "darwin", tool: "rust", command: null, hint: "https://rustup.rs" },
  {
    os: "darwin",
    tool: "c linker",
    command: null,
    hint: "xcode-select --install",
  },
  {
    os: "windows",
    tool: "python",
    command: [
      "winget",
      "install",
      "--exact",
      "--id",
      "Python.Python.3.13",
      "--source",
      "winget",
      "--accept-package-agreements",
      "--accept-source-agreements",
      "--silent",
    ],
    hint: "Python.Python.3.13",
  },
  {
    os: "windows",
    tool: "rust",
    command: [
      "winget",
      "install",
      "--exact",
      "--id",
      "Rustlang.Rustup",
      "--source",
      "winget",
      "--accept-package-agreements",
      "--accept-source-agreements",
      "--silent",
    ],
    hint: "Rustlang.Rustup",
  },
  {
    os: "windows",
    tool: "c linker",
    command: null,
    hint: "Desktop development with C++",
  },
];

/** Run setup's probe and offer on a fake host, with --auto-install. */
async function setupOn(
  os: Os,
  host: FakeHost,
  overrides: Partial<PrerequisiteOptions> = {},
): Promise<{
  probe: AllPrerequisitesResult;
  result: AllPrerequisitesResult;
  ran: string[][];
}> {
  const opts = { ...optionsFor(os, host), ...overrides };
  const probe = await checkAllPrerequisites(opts);
  const ran: string[][] = [];
  const result = await offerMissingPrerequisites(probe, {
    platform: os,
    autoInstall: true,
    env: envFrom({}),
    probeOptions: opts,
    resolvePlan: (tool, platform) =>
      resolveInstallPlan(tool, platform, {
        packageManagerAvailable: (name) =>
          Promise.resolve(name === PACKAGE_MANAGER[os]),
      }),
    runStep: (step: InstallStep) => {
      ran.push([...step.command]);
      for (const [tool, perOs] of Object.entries(INSTALLS)) {
        const entry = TABLE.find((r) => r.os === os && r.tool === tool);
        if (
          entry?.command && entry.command.join(" ") === step.command.join(" ")
        ) {
          host.tools.add(perOs[os]);
        }
      }
      return Promise.resolve({ ok: true, code: 0 });
    },
    reporter: { info: () => {}, success: () => {}, error: () => {} },
  });
  return { probe, result, ran };
}

for (const row of TABLE) {
  Deno.test(`setup on ${row.os} with no ${row.tool} ${row.command ? "installs it" : "stops and names it"} (Issue #6364)`, async () => {
    const host = completeHost(row.os);
    remove(host, row.tool);
    const { probe, result, ran } = await setupOn(row.os, host);

    const before = probe.results.find((r) => r.tool === row.tool)!;
    assertEquals(before.ok, false, "the probe names the missing tool");
    assertEquals(probe.ok, false, "a missing build prerequisite is host-fatal");
    assertStringIncludes(before.hint ?? "", row.hint);

    if (row.command) {
      assertEquals(ran, [row.command]);
      assertEquals(result.ok, true, JSON.stringify(result.results));
      assertEquals(result.results.find((r) => r.tool === row.tool)!.ok, true);
    } else {
      assertEquals(ran, [], "nothing runs where there is no clean package");
      assertEquals(result.ok, false);
      const after = result.results.find((r) => r.tool === row.tool)!;
      assertEquals(after.ok, false);
      assertStringIncludes(after.hint ?? "", row.hint);
    }
  });
}

for (const os of ["linux", "darwin", "windows"] as const) {
  Deno.test(`setup on ${os} with all three prerequisites installs nothing, twice (Issue #6364)`, async () => {
    const host = completeHost(os);
    for (let run = 0; run < 2; run += 1) {
      const { result, ran } = await setupOn(os, host);
      assertEquals(ran, []);
      assertEquals(result.ok, true, JSON.stringify(result.results));
    }
  });

  Deno.test(`setup on ${os} with every build prerequisite missing installs or names each one (Issue #6364)`, async () => {
    const host = completeHost(os);
    for (const tool of Object.keys(REMOVE)) remove(host, tool);
    const { result, ran } = await setupOn(os, host);
    const expected = TABLE.filter((r) => r.os === os && r.command);
    assertEquals(ran, expected.map((r) => r.command!));
    for (const row of TABLE.filter((r) => r.os === os)) {
      assertEquals(
        result.results.find((r) => r.tool === row.tool)!.ok,
        row.command !== null,
        row.tool,
      );
    }
  });
}

// ── Each check's own cases ──────────────────────────────────────────────

Deno.test("checkPython - takes a versioned interpreter when python3 is too old (Issue #6364)", async () => {
  const tried: string[] = [];
  const result = await checkPython({
    os: "linux",
    env: envFrom({}),
    runCommand: (cmd) => {
      tried.push(cmd[0]!);
      return Promise.resolve({
        success: cmd[0] === "python3.12" && cmd.includes("import tomllib"),
        stdout: "",
        stderr: "",
      });
    },
  });
  assertEquals(result.ok, true);
  assertStringIncludes(result.message, "python3.12");
});

Deno.test("checkPython - on Windows asks the py launcher for Python 3 (Issue #6364)", async () => {
  const result = await checkPython({
    os: "windows",
    env: envFrom({}),
    runCommand: (cmd) =>
      Promise.resolve({
        success: cmd[0] === "py" && cmd[1] === "-3" &&
          cmd.includes("import tomllib"),
        stdout: "",
        stderr: "",
      }),
  });
  assertEquals(result.ok, true);
});

Deno.test("checkRust - a rustc that is the pin passes without rustup (Issue #6364)", async () => {
  const result = await checkRust(
    optionsFor("linux", { tools: new Set(), rustc: RUST_PIN }),
  );
  assertEquals(result.ok, true);
  assertStringIncludes(result.message, RUST_PIN);
});

Deno.test("checkRust - another rustc without rustup fails and names both versions (Issue #6364)", async () => {
  const result = await checkRust(
    optionsFor("linux", { tools: new Set(), rustc: "1.0.0" }),
  );
  assertEquals(result.ok, false);
  assertStringIncludes(result.message, "rustc 1.0.0");
  assertStringIncludes(result.message, `Rust ${RUST_PIN}`);
});

Deno.test("checkRust - an unreadable pin never passes a bare rustc (Issue #6364)", async () => {
  const empty = await Deno.makeTempDir();
  try {
    const result = await checkRust({
      ...optionsFor("linux", { tools: new Set(), rustc: RUST_PIN }),
      repoRoot: empty,
    });
    assertEquals(result.ok, false);
  } finally {
    await Deno.remove(empty, { recursive: true });
  }
});

Deno.test("checkCLinker - on Windows the Visual Studio C++ tools count (Issue #6364)", async () => {
  const result = await checkCLinker(
    optionsFor("windows", { tools: new Set(), msvc: true }),
  );
  assertEquals(result.ok, true);
  const none = await checkCLinker(
    optionsFor("windows", { tools: new Set(["cc"]) }),
  );
  assertEquals(none.ok, false, "Windows rustc does not link with a bare cc");
});

Deno.test("checkCLinker - takes clang when there is no cc or gcc (Issue #6364)", async () => {
  const result = await checkCLinker(
    optionsFor("darwin", { tools: new Set(["clang"]) }),
  );
  assertEquals(result.ok, true);
  assertStringIncludes(result.message, "clang");
});

// ── Where the installer looks, and what it builds with ──────────────────

for (
  const [label, env, rustup] of [
    ["~/.cargo/bin", { HOME: "/home/op" }, "/home/op/.cargo/bin/rustup"],
    [
      "$CARGO_HOME/bin",
      { HOME: "/home/op", CARGO_HOME: "/opt/cargo" },
      "/opt/cargo/bin/rustup",
    ],
  ] as const
) {
  Deno.test(`setup finds a rustup that is only in ${label}, as the installer does, and installs nothing (Issue #6364)`, async () => {
    const host = completeHost("linux");
    host.tools.delete("rustup");
    host.tools.add(rustup);
    host.env = { ...env };
    const { probe, result, ran } = await setupOn("linux", host);
    const rust = probe.results.find((r) => r.tool === "rust")!;
    assertEquals(rust.ok, true, rust.message);
    assertStringIncludes(rust.message, rustup);
    assertEquals(ran, [], "no rustup install on a host that has one");
    assertEquals(result.ok, true, JSON.stringify(result.results));
  });
}

Deno.test("checkRust - on Windows looks in the profile's .cargo\\bin for rustup.exe (Issue #6364)", async () => {
  const result = await checkRust(
    optionsFor("windows", {
      tools: new Set(["C:\\Users\\op\\.cargo\\bin\\rustup.exe"]),
      env: { USERPROFILE: "C:\\Users\\op" },
    }),
  );
  assertEquals(result.ok, true, result.message);
});

Deno.test("checkRust - a pinned rustc only in ~/.cargo/bin passes (Issue #6364)", async () => {
  const result = await checkRust({
    ...optionsFor("linux", { tools: new Set(), env: { HOME: "/home/op" } }),
    runCommand: (cmd) =>
      Promise.resolve(
        cmd[0] === "/home/op/.cargo/bin/rustc"
          ? {
            success: true,
            stdout: `rustc ${RUST_PIN} (x 2026-01-01)`,
            stderr: "",
          }
          : { success: false, stdout: "", stderr: "not found" },
      ),
  });
  assertEquals(result.ok, true, result.message);
});

/**
 * A Windows `py` like the Python install manager's: with automatic install
 * left on it installs a runtime and succeeds, and under the legacy
 * launcher's dry run it prints the command and exits 0. With the wrapper's
 * controls in place it finds no Python.
 */
function provisioningPy(calls: SetupCommandOptions[]) {
  return (cmd: string[], options?: SetupCommandOptions) => {
    if (cmd[0] !== "py") {
      return Promise.resolve({ success: false, stdout: "", stderr: "" });
    }
    calls.push(options ?? {});
    const autoInstall =
      options?.env?.PYTHON_MANAGER_AUTOMATIC_INSTALL !== "false";
    const dryRun = !(options?.removeEnv ?? []).includes("PYLAUNCHER_DRYRUN");
    return Promise.resolve({
      success: autoInstall || dryRun,
      stdout: dryRun ? "py -3 -I -B -c import tomllib" : "",
      stderr: "",
    });
  };
}

Deno.test("checkPython - on Windows the probe can neither install Python nor pass on a dry run (Issue #6364)", async () => {
  const calls: SetupCommandOptions[] = [];
  const result = await checkPython({
    os: "windows",
    env: envFrom({}),
    runCommand: provisioningPy(calls),
  });
  assertEquals(result.ok, false, result.message);
  assertEquals(calls.length, 1);
  assertEquals(calls[0]!.env, { PYTHON_MANAGER_AUTOMATIC_INSTALL: "false" });
  assertEquals(
    [...calls[0]!.removeEnv!].sort(),
    [
      "PYLAUNCHER_ALLOW_INSTALL",
      "PYLAUNCHER_ALWAYS_INSTALL",
      "PYLAUNCHER_DRYRUN",
    ],
  );
});

Deno.test("checkCLinker - Windows with the default MSVC rustup and only gcc fails and names the Build Tools (Issue #6364)", async () => {
  const result = await checkCLinker(
    optionsFor("windows", { tools: new Set(["rustup", "gcc"]) }),
  );
  assertEquals(result.ok, false, result.message);
  assertStringIncludes(result.message, "x86_64-pc-windows-msvc");
  assertStringIncludes(result.hint ?? "", "Desktop development with C++");
  // No Rust at all: the rustup setup installs is MSVC too.
  const bare = await checkCLinker(
    optionsFor("windows", { tools: new Set(["gcc"]) }),
  );
  assertEquals(bare.ok, false, bare.message);
});

Deno.test("checkCLinker - Windows with a GNU Rust host takes gcc, not the Visual Studio tools (Issue #6364)", async () => {
  const gnu = await checkCLinker(
    optionsFor("windows", {
      tools: new Set(["rustup", "gcc"]),
      rustHost: "x86_64-pc-windows-gnu",
    }),
  );
  assertEquals(gnu.ok, true, gnu.message);
  assertStringIncludes(gnu.message, "gcc");
  const noGcc = await checkCLinker(
    optionsFor("windows", {
      tools: new Set(["rustup"]),
      rustHost: "x86_64-pc-windows-gnu",
      msvc: true,
    }),
  );
  assertEquals(noGcc.ok, false, "a GNU host does not link with MSVC");
  // Without rustup, the installed rustc's own host decides.
  const fromRustc = await checkCLinker({
    ...optionsFor("windows", { tools: new Set(["gcc"]) }),
    runCommand: (cmd) =>
      Promise.resolve(
        cmd[0] === "rustc" && cmd[1] === "-vV"
          ? {
            success: true,
            stdout: "rustc 1.0.0\nhost: x86_64-pc-windows-gnu\n",
            stderr: "",
          }
          : { success: cmd[0] === "gcc", stdout: "", stderr: "" },
      ),
  });
  assertEquals(fromRustc.ok, true, fromRustc.message);
});

/** An executable script at `path`: exits 0 only when `ok`. */
async function fakeInterpreter(path: string, ok: boolean): Promise<void> {
  await Deno.writeTextFile(path, `#!/bin/sh\nexit ${ok ? 0 : 1}\n`);
  await Deno.chmod(path, 0o755);
}

for (const os of ["linux", "windows"] as const) {
  const name = os === "windows" ? "python.exe" : "python3";
  Deno.test({
    name:
      `checkPython - on ${os} a newer ${name} later on PATH is found behind an older one (Issue #6364)`,
    ignore: Deno.build.os === "windows",
    async fn() {
      const root = await Deno.makeTempDir();
      try {
        const older = `${root}/old`;
        const newer = `${root}/new`;
        await Deno.mkdir(older);
        await Deno.mkdir(newer);
        await fakeInterpreter(`${older}/${name}`, false);
        await fakeInterpreter(`${newer}/${name}`, true);
        const result = await checkPython({
          os,
          env: envFrom({
            PATH: [older, newer].join(os === "windows" ? ";" : ":"),
          }),
        });
        assertEquals(result.ok, true, result.message);
        assertStringIncludes(result.message, newer);
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    },
  });
}

/**
 * The file lookups on a Windows host whose `aliases` are Microsoft Store app
 * execution aliases: `Deno.stat` rejects them with os error 1920
 * (denoland/deno#18598) while `lstat` reports a file. Nothing else exists.
 */
function storeAliases(aliases: string[]): PathFileSystem {
  const refuse = (path: string) =>
    Promise.reject(
      aliases.includes(path)
        ? new Error(
          `The file cannot be accessed by the system. (os error 1920): stat '${path}'`,
        )
        : new Deno.errors.NotFound(path),
    );
  return {
    stat: refuse,
    lstat: (path) =>
      aliases.includes(path)
        ? Promise.resolve({ isFile: true, isSymlink: false })
        : Promise.reject(new Deno.errors.NotFound(path)),
  };
}

const WINDOWS_APPS = "C:\\Users\\op\\AppData\\Local\\Microsoft\\WindowsApps";

Deno.test("setup on Windows takes a Store Python whose py.exe is an app execution alias, and installs nothing (Issue #6364)", async () => {
  const host = completeHost("windows");
  host.tools.delete("py");
  host.env = { PATH: `C:\\Windows\\System32;${WINDOWS_APPS}` };
  const alias = `${WINDOWS_APPS}\\py.exe`;
  const { probe, result, ran } = await setupOn("windows", host, {
    pathFs: storeAliases([alias]),
    runCommand: (cmd, options) =>
      cmd[0] === alias
        ? Promise.resolve({
          success: cmd[1] === "-3" && cmd.includes("import tomllib"),
          stdout: "",
          stderr: "",
        })
        : runnerFor(host)(cmd, options),
  });
  const python = probe.results.find((r) => r.tool === "python")!;
  assertEquals(python.ok, true, python.message);
  assertStringIncludes(python.message, alias);
  assertEquals(ran, []);
  assertEquals(result.ok, true, JSON.stringify(result.results));
});

Deno.test({
  name:
    "setup on Windows takes pyenv-win's python.bat, the only Python on PATH, and installs nothing (Issue #6364)",
  ignore: Deno.build.os === "windows",
  async fn() {
    const root = await Deno.makeTempDir();
    try {
      const shims = `${root}/shims`;
      await Deno.mkdir(shims);
      await fakeInterpreter(`${shims}/python.bat`, true);
      const host = completeHost("windows");
      host.tools.delete("py");
      host.env = { PATH: shims, PATHEXT: ".COM;.EXE;.BAT;.CMD" };
      const shim = `${shims}/python.bat`;
      const { probe, result, ran } = await setupOn("windows", host, {
        runCommand: (cmd, options) =>
          cmd[0] === shim
            ? Promise.resolve({ success: true, stdout: "", stderr: "" })
            : runnerFor(host)(cmd, options),
      });
      const python = probe.results.find((r) => r.tool === "python")!;
      assertEquals(python.ok, true, python.message);
      assertStringIncludes(python.message, shim);
      assertEquals(ran, []);
      assertEquals(result.ok, true, JSON.stringify(result.results));
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test("setup with an old python3 first on PATH and a new one behind it installs nothing (Issue #6364)", async () => {
  const host = completeHost("linux");
  host.tools.delete("python3");
  const { result, ran } = await setupOn("linux", host, {
    findOnPath: (name) =>
      Promise.resolve(
        name === "python3" ? ["/usr/bin/python3", "/opt/py/bin/python3"] : [],
      ),
    runCommand: (cmd, options) =>
      cmd[0] === "/opt/py/bin/python3"
        ? Promise.resolve({ success: true, stdout: "", stderr: "" })
        : cmd[0] === "/usr/bin/python3"
        ? Promise.resolve({ success: false, stdout: "", stderr: "" })
        : runnerFor(host)(cmd, options),
  });
  assertEquals(ran, []);
  assertEquals(result.ok, true, JSON.stringify(result.results));
});

Deno.test("checkCLinker - Windows follows a pinned rustc's own host before rustup's default (Issue #6364)", async () => {
  // The installer builds with a rustc that already is the pin: here a GNU
  // build, under rustup's MSVC default host.
  const pinnedGnu = await checkCLinker(
    optionsFor("windows", {
      tools: new Set(["rustup", "gcc"]),
      rustc: RUST_PIN,
      rustcHost: "x86_64-pc-windows-gnu",
      rustHost: "x86_64-pc-windows-msvc",
    }),
  );
  assertEquals(pinnedGnu.ok, true, pinnedGnu.message);
  // A rustc that is not the pin is replaced by rustup's default host.
  const otherRustc = await checkCLinker(
    optionsFor("windows", {
      tools: new Set(["rustup", "gcc"]),
      rustc: "1.0.0",
      rustcHost: "x86_64-pc-windows-gnu",
      rustHost: "x86_64-pc-windows-msvc",
    }),
  );
  assertEquals(otherRustc.ok, false, otherRustc.message);
  assertStringIncludes(otherRustc.message, "x86_64-pc-windows-msvc");
  // And the reverse: a pinned MSVC rustc under a GNU default needs MSVC.
  const pinnedMsvc = await checkCLinker(
    optionsFor("windows", {
      tools: new Set(["rustup", "gcc"]),
      rustc: RUST_PIN,
      rustcHost: "x86_64-pc-windows-msvc",
      rustHost: "x86_64-pc-windows-gnu",
    }),
  );
  assertEquals(pinnedMsvc.ok, false, pinnedMsvc.message);
});

// ── The installer run after the probe ───────────────────────────────────

/** A checkout whose wrapper records its arguments and prints a path. */
async function fakeCheckout(exitCode = 0): Promise<string> {
  const root = await Deno.makeTempDir();
  await Deno.mkdir(`${root}/infra/host`, { recursive: true });
  await Deno.writeTextFile(
    `${root}/infra/host/ensure-vibecoder.sh`,
    [
      "#!/usr/bin/env bash",
      'printf "%s\\n" "$@" >>"${0%/*}/calls"',
      `if [[ ${exitCode} -ne 0 ]]; then echo "vibecoder: install a C linker" >&2; exit ${exitCode}; fi`,
      'mkdir -p "$2"; : >"$2/vibecoder"; printf "%s\\n" "$2/vibecoder"',
      "",
    ].join("\n"),
  );
  return root;
}

Deno.test("installHostVibecoder - runs the wrapper into the state dir and returns its path (Issue #6364)", async () => {
  const root = await fakeCheckout();
  try {
    const env = envFrom({ VIBE_STATE_DIR: `${root}/state` });
    for (let run = 0; run < 2; run += 1) {
      const result = await installHostVibecoder(root, { os: "linux", env });
      assertEquals(result, { ok: true, path: `${root}/state/bin/vibecoder` });
    }
    assertEquals(
      await Deno.readTextFile(`${root}/infra/host/calls`),
      `${root}\n${root}/state/bin\n`.repeat(2),
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("installHostVibecoder - a failed wrapper stops setup (Issue #6364)", async () => {
  const root = await fakeCheckout(1);
  try {
    const result = await installHostVibecoder(root, {
      os: "linux",
      env: envFrom({ VIBE_STATE_DIR: `${root}/state` }),
    });
    assert(!result.ok);
    assertStringIncludes(result.message, "could not install");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("hostInstallCommand - Windows runs the PowerShell wrapper into the profile's state dir (Issue #6364)", () => {
  assertEquals(
    hostInstallCommand(
      "C:\\vibe",
      "windows",
      envFrom({ USERPROFILE: "C:\\Users\\op" }),
    ),
    [
      "powershell",
      "-NoProfile",
      "-NonInteractive",
      "-File",
      "C:\\vibe\\infra\\host\\ensure-vibecoder.ps1",
      "-Checkout",
      "C:\\vibe",
      "-BinDirectory",
      "C:\\Users\\op\\.vibe-coder\\bin",
    ],
  );
  assertEquals(
    hostInstallCommand("/srv/vibe", "darwin", envFrom({ HOME: "/Users/op" })),
    [
      "bash",
      "/srv/vibe/infra/host/ensure-vibecoder.sh",
      "/srv/vibe",
      "/Users/op/.vibe-coder/bin",
    ],
  );
});

Deno.test("installHostVibecoder - Windows runs the wrapper under pwsh when it is on PATH, as run.ps1 does (Issue #6364)", async () => {
  const withPwsh = await Deno.makeTempDir();
  const without = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${withPwsh}/pwsh.exe`, "");
    for (
      const [path, expected] of [
        [`${without};${withPwsh}`, "pwsh"],
        [without, "powershell"],
      ] as const
    ) {
      const env = envFrom({ USERPROFILE: "C:\\Users\\op", PATH: path });
      assertEquals(await windowsPowerShell(env), expected);
      const started: string[] = [];
      const result = await installHostVibecoder("C:\\vibe", {
        os: "windows",
        env,
        runner: (command) => {
          started.push(command[0]!);
          return Promise.resolve({
            success: true,
            stdout: "C:\\Users\\op\\.vibe-coder\\bin\\vibecoder.exe\n",
          });
        },
      });
      assert(result.ok);
      assertEquals(started, [expected]);
    }
  } finally {
    await Deno.remove(withPwsh, { recursive: true });
    await Deno.remove(without, { recursive: true });
  }
});

Deno.test("installHostVibecoder - a Store pwsh.exe that is an app execution alias still runs the wrapper under pwsh (Issue #6364)", async () => {
  const env = envFrom({
    USERPROFILE: "C:\\Users\\op",
    PATH: `C:\\Windows\\System32;${WINDOWS_APPS}`,
  });
  const pathFs = storeAliases([`${WINDOWS_APPS}\\pwsh.exe`]);
  assertEquals(await windowsPowerShell(env, pathFs), "pwsh");
  const started: string[] = [];
  const result = await installHostVibecoder("C:\\vibe", {
    os: "windows",
    env,
    pathFs,
    runner: (command) => {
      started.push(command[0]!);
      return Promise.resolve({
        success: true,
        stdout: "C:\\Users\\op\\.vibe-coder\\bin\\vibecoder.exe\n",
      });
    },
  });
  assert(result.ok);
  assertEquals(started, ["pwsh"]);
  // No alias, no pwsh: Windows PowerShell.
  assertEquals(await windowsPowerShell(env, storeAliases([])), "powershell");
});
