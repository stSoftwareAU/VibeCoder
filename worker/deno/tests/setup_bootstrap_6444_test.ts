/**
 * Setup gets Python, Rust and a C linker, then builds the host program, before
 * any setup step (Issue #6444).
 *
 * Starts the real `setup.sh`, `setup.ps1` and `bootstrap_vibecoder.py` from a
 * temporary checkout. `PATH` holds only a directory of stubs (and the few
 * coreutils the scripts need), so the host's own Python, compilers and package
 * managers are never found. Each stub package manager logs its argv and puts
 * the tool it "installs" on that `PATH`.
 *
 * Windows is the real `setup.ps1` functions in `pwsh` with
 * `$script:VibeIsWindows` set, and a stub `vswhere.exe`.
 *
 * Australian English spelling throughout (behaviour, colour, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { writeExecutableScript } from "../lib/executable_script.ts";
import { resolvePowerShell } from "./support/pwsh.ts";

const REPO_ROOT = new URL("../../../", import.meta.url).pathname;
const PWSH = await resolvePowerShell();
const decoder = new TextDecoder();

/** The Python setup itself would pick from the test runner's own PATH. */
const PYTHON = await (async () => {
  const found = await new Deno.Command("/bin/bash", {
    args: [
      "-c",
      'source "$1" && find_vibecoder_python',
      "bash",
      `${REPO_ROOT}infra/host/find-python.sh`,
    ],
    stdin: "null",
  }).output();
  assertEquals(found.code, 0, "these tests need Python 3.11 or newer on PATH");
  return decoder.decode(found.stdout).trimEnd();
})();

const SETUP_SH = new URL("../../../setup.sh", import.meta.url).pathname;
const SETUP_PS1 = new URL("../../../setup.ps1", import.meta.url).pathname;

/** What the two setup scripts run from their checkout. */
const HOST_FILES = [
  "infra/host/find-python.sh",
  "infra/host/find-python.ps1",
  "infra/host/ensure-vibecoder.sh",
  "infra/host/ensure-vibecoder.ps1",
  "infra/host/ensure_vibecoder.py",
  "infra/host/bootstrap_vibecoder.py",
];

/** The stubs a host can have, by name, as `available/<name>`. */
const STUBS: Record<string, string> = {
  rustup: `#!/bin/bash
case "$1" in
  --version) echo 'rustup 1.0.0' ;;
  default) echo 'stable' ;;
  show) echo "Default host: \${RUSTUP_HOST:-x86_64-pc-windows-msvc}" ;;
  which) echo "$PINNED/$4" ;;
esac
`,
  rustc: `#!/bin/bash
release=\${RUSTC_RELEASE:-1.99.1}
if [[ "$1" == -vV ]]; then
  printf 'rustc %s\\nrelease: %s\\nhost: %s\\n' "$release" "$release" "\${RUSTC_HOST:-x86_64-pc-windows-msvc}"
else
  echo "rustc $release (fixture)"
fi
`,
  cargo: `#!/bin/bash
echo "cargo $*" >> "$CARGO_LOG"
if [[ "$1" == --version ]]; then echo 'cargo 1.99.1 (fixture)'; exit 0; fi
if [[ -n "\${CARGO_FAILS:-}" ]]; then echo 'error: linker unavailable' >&2; exit 1; fi
mkdir -p "$7/release"
printf '#!/bin/bash\\necho "vibecoder 2.0.0"\\n' > "$7/release/vibecoder"
chmod +x "$7/release/vibecoder"
`,
  cc: "#!/bin/bash\nexit 0\n",
  gcc: "#!/bin/bash\nexit 0\n",
  clang: "#!/bin/bash\nexit 0\n",
  sudo: `#!/bin/bash
printf 'sudo ' >> "$INSTALL_LOG"
exec "$@"
`,
  // Records whether the program was there when setup's module started.
  deno: `#!/bin/bash
if [[ -x "$HOME/.vibe-coder/bin/vibecoder" ]]; then echo installed; else echo absent; fi >> "$DENO_LOG"
echo STDOUT-ANSWER
`,
};

/** A package manager: logs its argv, then links in what it installs. */
function packageManager(name: string): string {
  return `#!/bin/bash
if [[ "$1" == --version ]]; then exit 0; fi
echo "${name} $*" >> "$INSTALL_LOG"
echo 'package manager chatter'
case "\${INSTALL_MODE:-}" in
  noop) exit 0 ;;
  fail) exit 7 ;;
esac
case " $* " in
  *" python3 "* | *" python@3.13 "* | *" Python.Python.3.13 "*) ln -s "$REAL_PYTHON" "$TOOLS/python3" ;;
  *" rustup "* | *" Rustlang.Rustup "*) ln -s "$AVAILABLE/rustup" "$TOOLS/rustup" ;;
  *" gcc "*) ln -s "$AVAILABLE/gcc" "$TOOLS/gcc" ;;
esac
`;
}

const MANAGERS = { linux: "apt-get", darwin: "brew", windows: "winget" };

type Os = keyof typeof MANAGERS;
type Tool = "Python" | "Rust" | "C linker";

const SYSTEMS: Os[] = ["linux", "darwin", "windows"];

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

class Host {
  readonly tools: string;
  readonly checkout: string;
  readonly home: string;
  readonly installed: string;
  readonly env: Record<string, string>;

  private constructor(readonly root: string, readonly os: Os) {
    this.tools = `${root}/tools`;
    this.checkout = `${root}/checkout`;
    this.home = `${root}/home`;
    this.installed = `${this.home}/.vibe-coder/bin/vibecoder`;
    this.env = {
      PATH: this.tools,
      HOME: this.home,
      TMPDIR: `${root}/tmp`,
      TOOLS: this.tools,
      AVAILABLE: `${root}/available`,
      PINNED: `${root}/pinned`,
      REAL_PYTHON: PYTHON,
      INSTALL_LOG: `${root}/install.log`,
      CARGO_LOG: `${root}/cargo.log`,
      DENO_LOG: `${root}/deno.log`,
      FAKE_UNAME: os === "darwin" ? "Darwin" : "Linux",
      "ProgramFiles(x86)": `${root}/programs`,
      POWERSHELL_TELEMETRY_OPTOUT: "1",
      POWERSHELL_UPDATECHECK: "Off",
    };
  }

  /** A checkout and a host with every prerequisite, less `missing`. */
  static async make(os: Os, missing: Tool[] = []): Promise<Host> {
    const root = await Deno.makeTempDir({ prefix: "setup-bootstrap-6444-" });
    const host = new Host(root, os);
    for (const dir of ["tools", "available", "pinned", "home", "tmp"]) {
      await Deno.mkdir(`${root}/${dir}`);
    }
    await Deno.mkdir(`${host.checkout}/infra/host`, { recursive: true });
    await Deno.mkdir(`${host.checkout}/container/vibecoder`, {
      recursive: true,
    });
    await Deno.copyFile(SETUP_SH, `${host.checkout}/setup.sh`);
    await Deno.copyFile(SETUP_PS1, `${host.checkout}/setup.ps1`);
    for (const file of HOST_FILES) {
      await Deno.copyFile(`${REPO_ROOT}${file}`, `${host.checkout}/${file}`);
    }
    await Deno.writeTextFile(
      `${host.checkout}/container/vibecoder/Cargo.toml`,
      '[package]\nname = "vibecoder"\nversion = "2.0.0"\n',
    );
    await Deno.writeTextFile(
      `${host.checkout}/container/tools.json`,
      JSON.stringify({ toolchains: [{ id: "rust", version: "1.99.1" }] }),
    );
    for (const [name, script] of Object.entries(STUBS)) {
      await writeExecutableScript(`${root}/available/${name}`, script);
    }
    for (const name of ["rustc", "cargo"]) {
      await Deno.symlink(`${root}/available/${name}`, `${root}/pinned/${name}`);
    }
    await writeExecutableScript(
      `${host.tools}/uname`,
      '#!/bin/bash\necho "$FAKE_UNAME"\n',
    );
    await writeExecutableScript(
      `${host.tools}/${MANAGERS[os]}`,
      packageManager(MANAGERS[os]),
    );
    for (
      const name of ["bash", "dirname", "mkdir", "chmod", "ln", "rm", "cat"]
    ) {
      const found = await new Deno.Command("/bin/sh", {
        args: ["-c", `command -v ${name}`],
        stdin: "null",
      }).output();
      await Deno.symlink(
        decoder.decode(found.stdout).trim(),
        `${host.tools}/${name}`,
      );
    }
    await host.add("sudo", "deno");
    if (!missing.includes("Python")) await host.python();
    if (!missing.includes("Rust")) await host.add("rustup", "rustc", "cargo");
    if (!missing.includes("C linker")) await host.linker();
    return host;
  }

  async add(...names: string[]): Promise<void> {
    for (const name of names) {
      await Deno.symlink(
        `${this.root}/available/${name}`,
        `${this.tools}/${name}`,
      );
    }
  }

  async remove(...names: string[]): Promise<void> {
    for (const name of names) await Deno.remove(`${this.tools}/${name}`);
  }

  async python(): Promise<void> {
    await Deno.symlink(PYTHON, `${this.tools}/python3`);
  }

  /** The linker this system's Rust uses. */
  async linker(): Promise<void> {
    if (this.os === "windows") await this.msvc();
    else await this.add("cc");
  }

  async msvc(): Promise<void> {
    const directory = `${this.root}/programs/Microsoft Visual Studio/Installer`;
    await Deno.mkdir(directory, { recursive: true });
    await writeExecutableScript(
      `${directory}/vswhere.exe`,
      `#!/bin/bash
[[ "$*" == "-products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath" ]] || exit 1
echo 'C:\\BuildTools'
`,
    );
  }

  /** Put a program at the checkout's version in place. */
  async program(): Promise<void> {
    await Deno.mkdir(`${this.home}/.vibe-coder/bin`, { recursive: true });
    await writeExecutableScript(
      this.installed,
      "#!/bin/bash\necho 'vibecoder 2.0.0'\n",
    );
  }

  async log(name: "install" | "cargo" | "deno"): Promise<string[]> {
    const text = await Deno.readTextFile(`${this.root}/${name}.log`)
      .catch(() => "");
    return text.split("\n").filter((line) => line !== "");
  }

  async exec(
    command: string,
    args: string[],
    env: Record<string, string> = {},
  ): Promise<Run> {
    const output = await new Deno.Command(command, {
      args,
      cwd: this.home,
      clearEnv: true,
      env: { ...this.env, ...env },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      signal: AbortSignal.timeout(120_000),
    }).output();
    return {
      code: output.code,
      stdout: decoder.decode(output.stdout),
      stderr: decoder.decode(output.stderr),
    };
  }

  sh(args: string[], env: Record<string, string> = {}): Promise<Run> {
    return this.exec(
      "/bin/bash",
      [`${this.checkout}/setup.sh`, ...args],
      env,
    );
  }

  /** Dot-source setup.ps1 as a Windows host, then run `body`. */
  ps1(
    switches: string,
    body: string,
    env: Record<string, string> = {},
  ): Promise<Run> {
    assert(
      PWSH !== null,
      "no PowerShell 7 on this host; install it or set VIBE_PWSH - this case " +
        "must not skip (Issue #6444)",
    );
    const script = `. '${this.checkout}/setup.ps1' ${switches}
$script:VibeIsWindows = $true
${body}`;
    return this.exec(
      PWSH,
      ["-NoProfile", "-NonInteractive", "-Command", script],
      env,
    );
  }

  /** Run setup.ps1 as a script, on the test runner's own platform. */
  ps1File(args: string[]): Promise<Run> {
    assert(PWSH !== null, "no PowerShell 7; install it or set VIBE_PWSH");
    return this.exec(PWSH, [
      "-NoProfile",
      "-NonInteractive",
      "-File",
      `${this.checkout}/setup.ps1`,
      ...args,
    ]);
  }

  /** The bootstrap alone, by this system's own setup script. */
  bootstrap(
    autoInstall = false,
    env: Record<string, string> = {},
  ): Promise<Run> {
    if (this.os === "windows") {
      return this.ps1(
        autoInstall ? "-AutoInstall" : "",
        "if (-not (Invoke-VibeBootstrap)) { exit 1 }",
        env,
      );
    }
    return this.sh(
      ["--bootstrap", ...(autoInstall ? ["--auto-install"] : [])],
      env,
    );
  }

  /** `bootstrap_vibecoder.py` alone, for Windows linker cases. */
  checkWindows(env: Record<string, string> = {}): Promise<Run> {
    return this.exec(PYTHON, [
      "-I",
      "-B",
      `${this.checkout}/infra/host/bootstrap_vibecoder.py`,
      "windows",
      this.checkout,
    ], env);
  }
}

async function withHost(
  os: Os,
  missing: Tool[],
  body: (host: Host) => Promise<void>,
): Promise<void> {
  const host = await Host.make(os, missing);
  try {
    await body(host);
  } finally {
    await Deno.remove(host.root, { recursive: true });
  }
}

/** Per system and tool: what runs, or null with what the message names. */
const TABLE: {
  os: Os;
  tool: Tool;
  command: string | null;
  hint: string;
}[] = [
  {
    os: "linux",
    tool: "Python",
    command: "sudo apt-get install -y python3",
    hint: "apt install python3",
  },
  {
    os: "linux",
    tool: "Rust",
    command: "sudo apt-get install -y --no-remove rustup",
    hint: "apt install rustup",
  },
  {
    os: "linux",
    tool: "C linker",
    command: "sudo apt-get install -y gcc",
    hint: "apt install gcc",
  },
  {
    os: "darwin",
    tool: "Python",
    command: "brew install python@3.13",
    hint: "brew install python@3.13",
  },
  { os: "darwin", tool: "Rust", command: null, hint: "https://rustup.rs" },
  {
    os: "darwin",
    tool: "C linker",
    command: null,
    hint: "xcode-select --install",
  },
  {
    os: "windows",
    tool: "Python",
    command: "winget install --exact --id Python.Python.3.13 --source winget " +
      "--accept-package-agreements --accept-source-agreements --silent",
    hint: "Python.Python.3.13",
  },
  {
    os: "windows",
    tool: "Rust",
    command: "winget install --exact --id Rustlang.Rustup --source winget " +
      "--accept-package-agreements --accept-source-agreements --silent",
    hint: "Rustlang.Rustup",
  },
  {
    os: "windows",
    tool: "C linker",
    command: null,
    hint: "Desktop development with C++",
  },
];

/** How each tool's refusal starts. */
const NAMED: Record<Tool, string> = {
  "Python": "Python 3.11 or newer is not installed",
  "Rust": "Rust: Rust 1.99.1 is not installed",
  "C linker": "C linker: ",
};

for (const { os, tool, command, hint } of TABLE) {
  Deno.test(`setup bootstrap ${os}: a missing ${tool} is ${command ? "installed" : "named"} (Issue #6444)`, async () => {
    await withHost(os, [tool], async (host) => {
      const run = await host.bootstrap(true);
      if (command === null) {
        assertEquals(run.code, 1, run.stderr);
        assertStringIncludes(run.stderr, NAMED[tool]);
        assertStringIncludes(run.stderr, hint);
        assertEquals(await host.log("install"), []);
        assertEquals(await host.log("cargo"), []);
        // The same host is accepted once that one thing is there.
        if (tool === "Rust") await host.add("rustup", "rustc", "cargo");
        else await host.linker();
        const fixed = await host.bootstrap(true);
        assertEquals(fixed.code, 0, fixed.stderr);
        return;
      }
      assertEquals(run.code, 0, run.stderr);
      assertEquals(await host.log("install"), [command]);
      assertStringIncludes(
        run.stderr,
        `Host vibecoder executable installed: ${host.installed}`,
      );
      assertEquals((await Deno.stat(host.installed)).isFile, true);
      assertEquals(run.stdout, "", "setup's stdout is the command's answer");
    });
  });
}

Deno.test("setup bootstrap linux: with no package manager the tool is named and nothing runs (Issue #6444)", async () => {
  await withHost("linux", ["Rust"], async (host) => {
    await host.remove("apt-get");
    const run = await host.bootstrap(true);
    assertEquals(run.code, 1, run.stderr);
    assertStringIncludes(run.stderr, NAMED.Rust);
    assertStringIncludes(run.stderr, "apt install rustup");
    assertEquals(await host.log("install"), []);
  });
});

for (const { os, tool } of TABLE.filter((row) => row.command !== null)) {
  Deno.test(`setup bootstrap ${os}: ${tool} is not installed without consent, and why is said (Issue #6444)`, async () => {
    await withHost(os, [tool], async (host) => {
      const cases: [Record<string, string>, string][] = [
        [{}, "stdin is not a terminal"],
        [
          { VIBE_NO_AUTO_INSTALL: "true" },
          "VIBE_NO_AUTO_INSTALL=true is set",
        ],
      ];
      for (const [env, why] of cases) {
        const run = await host.bootstrap(false, env);
        assertEquals(run.code, 1, run.stderr);
        assertStringIncludes(run.stderr, NAMED[tool]);
        assertStringIncludes(
          run.stderr,
          `Auto-install is available for: ${tool} - the offer was withheld because ${why}.`,
        );
        assertStringIncludes(run.stderr, "--auto-install");
        assertEquals(await host.log("install"), []);
      }
      // The flag is consent in advance, whatever the variable says.
      const run = await host.bootstrap(true, {
        VIBE_NO_AUTO_INSTALL: "true",
      });
      assertEquals(run.code, 0, run.stderr);
    });
  });
}

for (const { os, tool, hint } of TABLE.filter((row) => row.command === null)) {
  Deno.test(`setup bootstrap ${os}: a missing ${tool} with no plan offers no auto-install (Issue #6444)`, async () => {
    await withHost(os, [tool], async (host) => {
      const run = await host.bootstrap(false);
      assertEquals(run.code, 1, run.stderr);
      assertStringIncludes(run.stderr, NAMED[tool]);
      assertStringIncludes(run.stderr, hint);
      assertEquals(await host.log("install"), []);
      assert(!run.stderr.includes("Auto-install is available"), run.stderr);
    });
  });
}

for (const os of SYSTEMS) {
  Deno.test(`setup bootstrap ${os}: a complete host with a current program runs no cargo and no installer, twice (Issue #6444)`, async () => {
    await withHost(os, [], async (host) => {
      // Positive control: with no program, the cargo stub logs the build.
      const first = await host.bootstrap();
      assertEquals(first.code, 0, first.stderr);
      assert(
        (await host.log("cargo")).some((line) =>
          line.startsWith("cargo build ")
        ),
      );
      await Deno.remove(`${host.root}/cargo.log`);
      for (let run = 0; run < 2; run++) {
        const again = await host.bootstrap();
        assertEquals(again.code, 0, again.stderr);
        assertStringIncludes(again.stderr, "Rust: ok");
        assertStringIncludes(again.stderr, "C linker: ok");
      }
      assertEquals(await host.log("cargo"), []);
      assertEquals(await host.log("install"), []);
      assertEquals(await host.log("deno"), [], "--bootstrap starts no deno");
    });
  });
}

const REPO_COMMANDS = [
  { sh: ["--list-repos"], ps1: "-ListRepos" },
  { sh: ["--add-repo", "org/repo"], ps1: "-AddRepo org/repo" },
  { sh: ["--remove-repo", "org/repo"], ps1: "-RemoveRepo org/repo" },
];

for (const os of SYSTEMS) {
  for (const command of REPO_COMMANDS) {
    Deno.test(`setup ${os} ${command.sh[0]}: the program is built first and stdout is only the answer (Issue #6444)`, async () => {
      await withHost(os, [], async (host) => {
        const run = os === "windows"
          ? await host.ps1(command.ps1, "Invoke-VibeSetupMain")
          : await host.sh(command.sh);
        assertEquals(run.code, 0, run.stderr);
        assertEquals(run.stdout, "STDOUT-ANSWER\n");
        assertEquals(await host.log("deno"), ["installed"]);
      });
    });
  }
}

Deno.test("setup darwin --list-repos: with no C linker it stops, naming it, and deno never starts (Issue #6444)", async () => {
  await withHost("darwin", ["C linker"], async (host) => {
    const run = await host.sh(["--list-repos"]);
    assertEquals(run.code, 1, run.stderr);
    assertStringIncludes(run.stderr, "C linker: no C linker is installed");
    assertEquals(run.stdout, "");
    assertEquals(await host.log("deno"), []);
  });
});

/** Runs argv on a pseudo-terminal, answering each `[y/N]` in turn. */
const PTY_DRIVER = `
import json, os, pty, sys
answers = json.loads(sys.argv[1])
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[2], sys.argv[2:])
seen, sent = b"", 0
while True:
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        break
    if not chunk:
        break
    seen += chunk
    while sent < seen.count(b"[y/N] "):
        # An unexpected extra question gets end-of-file, not a hang.
        os.write(fd, answers[sent].encode() + b"\\n" if sent < len(answers) else b"\\x04")
        sent += 1
status = os.waitpid(pid, 0)[1]
sys.stdout.buffer.write(seen)
sys.exit(os.waitstatus_to_exitcode(status))
`;

function onTerminal(host: Host, answers: string[]): Promise<Run> {
  return host.exec(PYTHON, [
    "-I",
    "-c",
    PTY_DRIVER,
    JSON.stringify(answers),
    "/bin/bash",
    `${host.checkout}/setup.sh`,
    "--bootstrap",
  ]);
}

const questions = (run: Run) => run.stdout.split("[y/N]").length - 1;

Deno.test("setup.sh on a terminal: one question per missing tool, and yes installs it (Issue #6444)", async () => {
  await withHost("linux", ["Python", "Rust", "C linker"], async (host) => {
    const run = await onTerminal(host, ["y", "YES", "y"]);
    assertEquals(run.code, 0, run.stdout);
    assertEquals(questions(run), 3, run.stdout);
    assertEquals(await host.log("install"), [
      "sudo apt-get install -y python3",
      "sudo apt-get install -y --no-remove rustup",
      "sudo apt-get install -y gcc",
    ]);
  });
});

for (const tool of ["Python", "Rust"] as const) {
  Deno.test(`setup.sh on a terminal: Enter declines ${tool} and nothing is installed (Issue #6444)`, async () => {
    await withHost("linux", [tool], async (host) => {
      const run = await onTerminal(host, [""]);
      assertEquals(run.code, 1, run.stdout);
      assertEquals(questions(run), 1, run.stdout);
      assertStringIncludes(run.stdout, NAMED[tool]);
      assertEquals(await host.log("install"), []);
    });
  });
}

Deno.test("setup.ps1 on a terminal: Python is installed only on yes (Issue #6444)", async () => {
  for (const [answer, code] of [["", 1], ["y", 0]] as const) {
    await withHost("windows", ["Python"], async (host) => {
      const run = await host.ps1(
        "",
        `function Test-VibeInteractive { $true }
function Read-Host { '${answer}' }
if (-not (Invoke-VibeBootstrap)) { exit 1 }`,
      );
      assertEquals(run.code, code, run.stderr);
      assertStringIncludes(
        run.stderr,
        "Install it now with winget install --exact --id Python.Python.3.13",
      );
      assertEquals((await host.log("install")).length, answer === "y" ? 1 : 0);
    });
  }
});

Deno.test("setup bootstrap: the pinned rustc without rustup passes, and another names both versions (Issue #6444)", async () => {
  await withHost("linux", [], async (host) => {
    await host.remove("rustup");
    const pinned = await host.bootstrap();
    assertEquals(pinned.code, 0, pinned.stderr);
    const other = await host.bootstrap(false, { RUSTC_RELEASE: "1.98.0" });
    assertEquals(other.code, 1, other.stderr);
    assertStringIncludes(other.stderr, "Rust: rustc 1.98.0 is not Rust 1.99.1");
  });
});

Deno.test("setup bootstrap: the pinned rustc without rustup or cargo is refused (Issue #6444)", async () => {
  await withHost("linux", [], async (host) => {
    await host.remove("rustup", "cargo");
    const run = await host.bootstrap();
    assertEquals(run.code, 1, run.stderr);
    assertStringIncludes(run.stderr, "cargo is not on PATH");
  });
});

Deno.test("setup bootstrap linux: with all three missing Python stops it, then Rust and the linker are withheld together (Issue #6444)", async () => {
  await withHost("linux", ["Python", "Rust", "C linker"], async (host) => {
    const first = await host.bootstrap();
    assertEquals(first.code, 1, first.stderr);
    assertStringIncludes(first.stderr, NAMED.Python);
    assertStringIncludes(
      first.stderr,
      "Auto-install is available for: Python - ",
    );
    assert(!first.stderr.includes("Rust"), first.stderr);
    assert(!first.stderr.includes("C linker"), first.stderr);
    await host.python();
    const second = await host.bootstrap();
    assertEquals(second.code, 1, second.stderr);
    assertStringIncludes(
      second.stderr,
      "Auto-install is available for: Rust, C linker - ",
    );
    assertEquals(await host.log("install"), []);
  });
});

Deno.test("setup bootstrap: an unreadable Rust pin stops setup (Issue #6444)", async () => {
  await withHost("linux", [], async (host) => {
    await host.remove("rustup");
    await Deno.writeTextFile(`${host.checkout}/container/tools.json`, "{");
    const run = await host.bootstrap();
    assertEquals(run.code, 1, run.stderr);
    assertStringIncludes(run.stderr, "vibecoder: Expecting property name");
  });
});

Deno.test("setup bootstrap: clang alone is a C linker (Issue #6444)", async () => {
  await withHost("linux", ["C linker"], async (host) => {
    await host.add("clang");
    const run = await host.bootstrap();
    assertEquals(run.code, 0, run.stderr);
    assertStringIncludes(run.stderr, "C linker: ok");
  });
});

for (const where of [".cargo", "cargo-home"]) {
  Deno.test(`setup bootstrap: rustup only in ${where}/bin is found (Issue #6444)`, async () => {
    await withHost("linux", ["Rust"], async (host) => {
      const cargoHome = `${host.home}/${where}`;
      await Deno.mkdir(`${cargoHome}/bin`, { recursive: true });
      await Deno.symlink(
        `${host.root}/available/rustup`,
        `${cargoHome}/bin/rustup`,
      );
      const run = await host.bootstrap(
        false,
        where === ".cargo" ? {} : { CARGO_HOME: cargoHome },
      );
      assertEquals(run.code, 0, run.stderr);
      assertStringIncludes(run.stderr, "Rust: ok");
    });
  });
}

Deno.test("setup bootstrap: an older python3 first on PATH does not hide a newer one behind it (Issue #6444)", async () => {
  await withHost("linux", [], async (host) => {
    const old = `${host.root}/old`;
    await Deno.mkdir(old);
    await writeExecutableScript(`${old}/python3`, "#!/bin/bash\nexit 1\n");
    const run = await host.bootstrap(false, {
      PATH: `${old}:${host.tools}`,
    });
    assertEquals(run.code, 0, run.stderr);
    assertEquals(await host.log("install"), []);
  });
});

const GNU = "x86_64-pc-windows-gnu";
const MSVC = "x86_64-pc-windows-msvc";

const refusesForMsvc = `Rust builds for ${MSVC}, which links with MSVC`;

/** The Windows linker follows the host Rust will build for. */
const LINKER_MATRIX: {
  name: string;
  rust: string[];
  linker: "gcc" | "msvc";
  env?: Record<string, string>;
  /** What the refusal says; accepted when absent. */
  refusal?: string;
}[] = [
  {
    name: "the MSVC default refuses a lone gcc",
    rust: ["rustup"],
    linker: "gcc",
    refusal: refusesForMsvc,
  },
  {
    name: "a GNU default takes gcc",
    rust: ["rustup"],
    linker: "gcc",
    env: { RUSTUP_HOST: GNU },
  },
  {
    name: "a GNU default does not take the MSVC tools",
    rust: ["rustup"],
    linker: "msvc",
    env: { RUSTUP_HOST: GNU },
    refusal: "C linker: no C linker is installed",
  },
  {
    name: "the pinned rustc's GNU host beats an MSVC default",
    rust: ["rustup", "rustc"],
    linker: "gcc",
    env: { RUSTC_HOST: GNU, RUSTUP_HOST: MSVC },
  },
  {
    name: "the pinned rustc's MSVC host beats a GNU default",
    rust: ["rustup", "rustc"],
    linker: "gcc",
    env: { RUSTC_HOST: MSVC, RUSTUP_HOST: GNU },
    refusal: refusesForMsvc,
  },
  {
    name: "another rustc's host gives way to rustup's default",
    rust: ["rustup", "rustc"],
    linker: "gcc",
    env: { RUSTC_RELEASE: "1.98.0", RUSTC_HOST: MSVC, RUSTUP_HOST: GNU },
  },
  {
    name: "a rustc without rustup gives its host",
    rust: ["rustc", "cargo"],
    linker: "gcc",
    env: { RUSTC_HOST: GNU },
  },
  {
    name: "no Rust at all means MSVC",
    rust: [],
    linker: "gcc",
    refusal: refusesForMsvc,
  },
];

for (const row of LINKER_MATRIX) {
  Deno.test(`setup bootstrap Windows linker: ${row.name} (Issue #6444)`, async () => {
    await withHost("windows", ["Rust", "C linker"], async (host) => {
      await host.add(...row.rust);
      if (row.linker === "gcc") await host.add("gcc");
      else await host.msvc();
      const run = await host.checkWindows(row.env);
      if (row.refusal === undefined) {
        assertEquals(run.code, 0, run.stderr);
        assertStringIncludes(run.stderr, "C linker: ok");
      } else {
        assertEquals(run.code, 1, run.stderr);
        assertStringIncludes(run.stderr, row.refusal);
      }
    });
  });
}

const FAILED_INSTALLS = TABLE.filter((row) =>
  row.command !== null &&
  (row.tool === "Python" || (row.os === "linux" && row.tool === "C linker"))
);

for (const { os, tool, command } of FAILED_INSTALLS) {
  for (const mode of ["noop", "fail"] as const) {
    Deno.test(`setup bootstrap ${os}: a ${tool} install that ${mode === "noop" ? "leaves it missing" : "fails"} stops setup (Issue #6444)`, async () => {
      await withHost(os, [tool], async (host) => {
        const run = await host.bootstrap(true, { INSTALL_MODE: mode });
        assertEquals(run.code, 1, run.stderr);
        assertStringIncludes(
          run.stderr,
          mode === "noop"
            ? `${tool}: installed, but the check still fails`
            : `\`${command}\` failed with exit code 7`,
        );
        assertStringIncludes(
          run.stderr,
          tool === "C linker"
            ? "C linker: no C linker is installed"
            : NAMED[tool],
        );
        assertEquals(await host.log("install"), [command]);
        assertEquals(await host.log("cargo"), []);
        // The same host is accepted once the install works.
        const fixed = await host.bootstrap(true);
        assertEquals(fixed.code, 0, fixed.stderr);
      });
    });
  }
}

Deno.test("setup.ps1 off Windows with no Python: it points to ./setup.sh and installs nothing (Issue #6444)", async () => {
  await withHost("linux", ["Python"], async (host) => {
    const run = await host.ps1File(["-Bootstrap", "-AutoInstall"]);
    assertEquals(run.code, 1, run.stderr);
    assertStringIncludes(run.stderr, NAMED.Python);
    assertStringIncludes(run.stderr, "Run ./setup.sh on this host");
    assertEquals(await host.log("install"), []);
    assertEquals(await host.log("cargo"), []);
  });
});

Deno.test("setup.ps1 -Bootstrap: builds the program and stops there (Issue #6444)", async () => {
  await withHost("linux", [], async (host) => {
    const run = await host.ps1File(["-Bootstrap"]);
    assertEquals(run.code, 0, run.stderr);
    assertEquals((await Deno.stat(host.installed)).isFile, true);
    assertEquals(await host.log("deno"), []);
  });
});

Deno.test("setup.ps1 -Bootstrap: with no C linker it exits 1, naming it (Issue #6444)", async () => {
  await withHost("linux", ["C linker"], async (host) => {
    const run = await host.ps1File(["-Bootstrap"]);
    assertEquals(run.code, 1, run.stderr);
    assertStringIncludes(run.stderr, "C linker: no C linker is installed");
    assertEquals(await host.log("deno"), []);
  });
});

Deno.test("setup.ps1 -ListRepos: with no C linker it exits 1, naming it, and deno never starts (Issue #6444)", async () => {
  await withHost("linux", ["C linker"], async (host) => {
    const run = await host.ps1File(["-ListRepos"]);
    assertEquals(run.code, 1, run.stderr);
    assertStringIncludes(run.stderr, "C linker: no C linker is installed");
    assertEquals(run.stdout, "");
    assertEquals(await host.log("deno"), []);
    // Positive control: with a linker the same command reaches deno.
    await host.linker();
    const fixed = await host.ps1File(["-ListRepos"]);
    assertEquals(fixed.code, 0, fixed.stderr);
    assertEquals(await host.log("deno"), ["installed"]);
  });
});

for (const os of ["linux", "windows"] as const) {
  Deno.test(`setup bootstrap ${os}: a failed build stops setup with the installer's reason (Issue #6444)`, async () => {
    await withHost(os, [], async (host) => {
      const run = await host.bootstrap(false, { CARGO_FAILS: "1" });
      assertEquals(run.code, 1, run.stderr);
      assertStringIncludes(run.stderr, "linker unavailable");
      assertStringIncludes(
        run.stderr,
        "could not install the host vibecoder executable",
      );
      assert(!run.stderr.includes("Host vibecoder executable installed"));
    });
  });

  Deno.test(`setup bootstrap ${os}: VIBE_SKIP_PREREQ_CHECK=true checks and builds nothing (Issue #6444)`, async () => {
    await withHost(os, ["Python", "Rust", "C linker"], async (host) => {
      const run = await host.bootstrap(true, {
        VIBE_SKIP_PREREQ_CHECK: "true",
      });
      assertEquals(run.code, 0, run.stderr);
      assertEquals(await host.log("install"), []);
      assertEquals(await host.log("cargo"), []);
    });
  });
}
