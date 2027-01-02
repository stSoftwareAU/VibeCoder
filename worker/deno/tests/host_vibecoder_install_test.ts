/** Host installation and real run.sh/run.ps1 launch paths. */
import { assertEquals, assertStringIncludes } from "@std/assert";
import { writeExecutableScript } from "../lib/executable_script.ts";
import { redactSecrets } from "../lib/secret_redaction.ts";
import {
  BASH_LAUNCHER,
  POWERSHELL_LAUNCHER,
  recorded,
  REPO_ROOT,
  runLauncher,
  setupHarness,
} from "./fixtures/launcher_harness.ts";

import { HOST_METADATA_CASES } from "./fixtures/host_vibecoder_metadata.ts";

const fixtureToken = "ghp_" + "x".repeat(36);
const decoder = new TextDecoder();
const pythonInfo = await new Deno.Command("/bin/bash", {
  args: [
    "-c",
    `while IFS= read -r candidate; do
  if "$candidate" -I -B -c 'import tomllib' </dev/null >/dev/null 2>&1; then
    printf '%s' "$candidate"; exit 0
  fi
done < <(type -aP python3 python3.14 python3.13 python3.12 python3.11)
exit 1`,
  ],
  stdin: "null",
  stdout: "piped",
  stderr: "piped",
}).output();
assertEquals(
  pythonInfo.code,
  0,
  "these tests need Python 3.11 or newer on PATH",
);
const python = decoder.decode(pythonInfo.stdout);
const pwsh = POWERSHELL_LAUNCHER?.command ?? null;

for (
  const launcher of [BASH_LAUNCHER, POWERSHELL_LAUNCHER].filter((l) =>
    l !== null
  )
) {
  for (
    const cause of [
      { name: "a failed build", rust: "1.99.1", says: "linker unavailable" },
      {
        name: "a disk-full build after a credential-like checkout path",
        rust: "1.99.1",
        says: "No space left on device (os error 28)",
      },
      {
        name: "a Rust other than the pin that rustup cannot install",
        rust: "1.98.0",
        says: "rustup could not install Rust 1.99.1",
      },
    ].flatMap((cause) =>
      [false, true].map((supervised) => ({
        ...cause,
        supervised,
      }))
    )
  ) {
    Deno.test(
      `host vibecoder ${launcher.name}: ${cause.name} is reported, preserves the installed executable and stops after the checkout update (Issue #6365)${
        cause.supervised ? " (supervised)" : ""
      }`,
      async () => {
        const harness = await setupHarness({
          VIBE_SUPERVISOR_RECORDS_OUTCOME: cause.supervised ? "1" : "",
        }, { denoStub: true });
        try {
          // An older program that already has log-dir and run-mode: it
          // answers until the update, so the host still reaches the checkout
          // update.
          const installed = `${harness.env.HOME}/.vibe-coder/bin/vibecoder`;
          await writeExecutableScript(
            installed,
            `#!/bin/bash\nif [[ $1 == log-dir ]]; then printf '%s\\n' '${harness.logDir}'; elif [[ $1 == run-mode ]]; then echo container; else echo 'vibecoder 999.0.0'; fi\n`,
          );
          const before = await Deno.readTextFile(installed);
          await writeExecutableScript(
            `${harness.tmpDir}/bin/cargo`,
            `#!/bin/bash\nif [[ $1 == --version ]]; then echo 'cargo ${cause.rust} (fixture)'; else printf '%s\\n' 'Compiling vibecoder (/fixture/secret/checkout)' 'error: ${cause.says}' >&2; exit 1; fi\n`,
          );
          await writeExecutableScript(
            `${harness.tmpDir}/bin/rustc`,
            `#!/bin/bash\necho 'rustc ${cause.rust} (fixture)'\n`,
          );
          const out = await runLauncher(harness, launcher);
          assertEquals(out.code, 1, out.stderr);
          assertStringIncludes(out.stderr, cause.says);
          assertEquals(
            out.stderr.split(cause.says).length - 1,
            2,
            "both the initial install and post-update recheck retain the cause",
          );
          assertStringIncludes(
            out.stderr,
            "could not install the host vibecoder executable before the checkout update",
          );
          assertStringIncludes(
            out.stderr,
            "the host vibecoder executable is not this checkout's version and could not be installed (see above) - refusing to launch",
          );
          assertEquals(await Deno.readTextFile(installed), before);
          assertEquals(
            await recorded(harness, "worker-checkout-update") !== null,
            true,
            "the checkout update that could fix the build still ran",
          );
          assertEquals(
            await recorded(harness, "run"),
            null,
            "the worker container must not start without the checkout's program",
          );
        } finally {
          await harness.cleanup();
        }
      },
    );
  }
}

for (
  const launcher of [BASH_LAUNCHER, POWERSHELL_LAUNCHER].filter((l) =>
    l !== null
  )
) {
  for (
    const program of [
      { name: "no program installed", script: null },
      {
        name: "a program that predates log-dir",
        script:
          "#!/bin/bash\nif [[ $1 == --version ]]; then echo 'vibecoder 0.1.0'; else echo \"vibecoder: unknown subcommand: $1\" >&2; exit 1; fi\n",
      },
    ]
  ) {
    // The first command each launcher asks the program: run.sh resolves
    // its log directory before the run mode, run.ps1 the other way round
    // (Issues #6365, #6367).
    const first = launcher === BASH_LAUNCHER
      ? { command: "log-dir", says: "cannot resolve the log directory" }
      : { command: "run-mode", says: "cannot resolve the run mode" };
    Deno.test(
      `host vibecoder ${launcher.name}: a failed build with ${program.name} stops the launch, naming ${first.command} (Issues #6365, #6367)`,
      async () => {
        const harness = await setupHarness({}, { denoStub: true });
        try {
          const installed = `${harness.env.HOME}/.vibe-coder/bin/vibecoder`;
          if (program.script === null) {
            await Deno.remove(installed);
          } else {
            await writeExecutableScript(installed, program.script);
          }
          await writeExecutableScript(
            `${harness.tmpDir}/bin/cargo`,
            "#!/bin/bash\nif [[ $1 == --version ]]; then echo 'cargo 1.99.1 (fixture)'; else echo 'error: linker unavailable' >&2; exit 1; fi\n",
          );
          await writeExecutableScript(
            `${harness.tmpDir}/bin/rustc`,
            "#!/bin/bash\necho 'rustc 1.99.1 (fixture)'\n",
          );
          const out = await runLauncher(harness, launcher);
          assertEquals(out.code, 1, out.stderr);
          assertStringIncludes(out.stderr, "linker unavailable");
          assertStringIncludes(out.stderr, first.says);
          assertStringIncludes(out.stderr, first.command);
          assertEquals(
            await recorded(harness, "run"),
            null,
            "nothing is reported as a launch",
          );
        } finally {
          await harness.cleanup();
        }
      },
    );
  }
}

for (
  const launcher of [BASH_LAUNCHER, POWERSHELL_LAUNCHER].filter((l) =>
    l !== null
  )
) {
  for (const failFirst of [false, true]) {
    Deno.test(
      `host vibecoder ${launcher.name}: ${
        failFirst
          ? "a failed pre-update build still reaches the checkout update that fixes it"
          : "installs before early commands and rebuilds after checkout changes version"
      }`,
      async () => {
        const harness = await setupHarness({}, { denoStub: true });
        try {
          const checkout = `${harness.tmpDir}/checkout`;
          await Deno.mkdir(checkout);
          const f = await makeFixture(checkout);
          await Deno.mkdir(`${checkout}/infra/host`, { recursive: true });
          await Deno.mkdir(`${checkout}/worker/deno/lib`, { recursive: true });
          for (
            const path of [
              launcher.name,
              "infra/host/ensure-vibecoder.sh",
              "infra/host/ensure-vibecoder.ps1",
              "infra/host/ensure_vibecoder.py",
              "infra/host/find-python.sh",
              "infra/host/find-python.ps1",
            ]
          ) {
            await Deno.copyFile(`${REPO_ROOT}/${path}`, `${checkout}/${path}`);
          }
          await writeExecutableScript(
            `${f.tools}/cargo`,
            `#!/bin/bash
set -eu
if [[ "$1" == --version ]]; then echo 'cargo 1.99.1 (fixture)'; exit 0; fi
version=$(awk -F '"' '/^version =/ { print $2 }' "$5")
if [[ "$version" == "$FAIL_VERSION" ]]; then echo 'error: fixture build fails on this host' >&2; exit 1; fi
mkdir -p "$7/release"
printf '#!/bin/bash\\nif [[ "$1" == log-dir ]]; then echo "vibecoder %s" >> "$EARLY_VERSIONS"; echo "$VIBE_STUB_LOG_DIR"; exit 0; fi\\nif [[ "$1" == run-mode ]]; then echo "vibecoder %s" >> "$EARLY_VERSIONS"; echo container; exit 0; fi\\nif [[ "$1" == release-notice ]]; then echo "vibecoder %s" > "$UPDATED_VERSION"; exit 0; fi\\necho "vibecoder %s"\\n' "$version" "$version" "$version" "$version" > "$7/release/vibecoder"
chmod +x "$7/release/vibecoder"
`,
          );
          const installed = `${harness.env.HOME}/.vibe-coder/bin/vibecoder`;
          await writeExecutableScript(
            installed,
            // log-dir and run-mode are the host program's own commands now
            // (Issues #6365, #6367), so each records which version answered
            // it. release-notice (Issue #6369) runs after the checkout update,
            // so the version that answers it is the rebuilt one.
            `#!/bin/bash
if [[ "$1" == log-dir ]]; then echo 'vibecoder 1.0.0' >> "$EARLY_VERSIONS"; echo "$VIBE_STUB_LOG_DIR"; exit 0; fi
if [[ "$1" == run-mode ]]; then echo 'vibecoder 1.0.0' >> "$EARLY_VERSIONS"; echo container; exit 0; fi
if [[ "$1" == release-notice ]]; then echo 'vibecoder 1.0.0' > "$UPDATED_VERSION"; exit 0; fi
echo 'vibecoder 1.0.0'
`,
          );
          await writeExecutableScript(
            `${harness.tmpDir}/bin/deno`,
            `#!/bin/bash
set -eu
for arg in "$@"; do
  case "$arg" in
    worker-checkout-update)
      printf '[package]\\nname = "vibecoder"\\nversion = "3.0.0"\\n' > "$CHECKOUT/container/vibecoder/Cargo.toml"
      exit 0 ;;
    container-launch-plan) echo 'fixture: stop before container plan' >&2; exit 1 ;;
    container-restart-backoff) echo 60; exit 0 ;;
  esac
done
echo "unexpected Deno command: $*" >&2
exit 1
`,
          );
          const result = await new Deno.Command(launcher.command, {
            args: [
              ...launcher.args.slice(0, -1),
              `${checkout}/${launcher.name}`,
            ],
            clearEnv: true,
            env: {
              ...harness.env,
              PATH: `${f.tools}:${harness.env.PATH}`,
              FAILURE: "",
              FAIL_VERSION: failFirst ? "2.0.0" : "",
              CHECKOUT: checkout,
              EARLY_VERSIONS: `${checkout}/early`,
              UPDATED_VERSION: `${checkout}/updated`,
            },
            stdin: "null",
            stdout: "piped",
            stderr: "piped",
          }).output();
          const stderr = decoder.decode(result.stderr);
          assertEquals(result.code, 1, stderr);
          assertStringIncludes(stderr, "fixture: stop before container plan");
          if (failFirst) {
            // Version 2.0.0 does not build here, so the early commands still see
            // the old executable, and the launch goes on to fetch 3.0.0.
            assertStringIncludes(stderr, "fixture build fails on this host");
            assertStringIncludes(
              stderr,
              "could not install the host vibecoder executable before the checkout update",
            );
          }
          const early = failFirst ? "vibecoder 1.0.0" : "vibecoder 2.0.0";
          assertEquals(
            await Deno.readTextFile(`${checkout}/early`),
            `${early}\n${early}\n`,
          );
          assertEquals(
            await Deno.readTextFile(`${checkout}/updated`),
            "vibecoder 3.0.0\n",
          );
        } finally {
          await harness.cleanup();
        }
      },
    );
  }
}

/**
 * Text the bootstrap filter must mask. Every credential case also runs through
 * `redactSecrets`, which the Python helper cannot call.
 */
const DIAGNOSTIC_CASES = [
  {
    name: "credential label",
    text: "PASSWORD=small-value",
    hidden: "small-value",
    credential: true,
  },
  {
    name: "next-line assignment",
    text: "PASSWORD=\nhunter2xyz9",
    hidden: "hunter2xyz9",
    credential: true,
  },
  {
    name: "next-line flag",
    text: "--token\nhunter2xyz9",
    hidden: "hunter2xyz9",
    credential: true,
  },
  {
    name: "next-line bearer",
    text: "Authorization: Bearer\nhunter2xyz9",
    hidden: "hunter2xyz9",
    credential: true,
  },
  {
    name: "next-line quoted value",
    text: 'PASSWORD="first part\nhunter2xyz9"',
    hidden: "hunter2xyz9",
    credential: true,
  },
  {
    name: "next-line emphasised label",
    text: "**PASSWORD**:\nhunter2xyz9",
    hidden: "hunter2xyz9",
    credential: true,
  },
  {
    name: "path-like assignment",
    text: "config/PASSWORD=\nhunter2xyz9",
    hidden: "hunter2xyz9",
    credential: true,
  },
  {
    name: "three-line quoted value",
    text: 'PASSWORD="first\nsecond\nhunter2xyz9"',
    hidden: "hunter2xyz9",
    credential: true,
  },
  {
    name: "quoted value with a Cargo-message line",
    text: 'PASSWORD="first part\nerror: hunter2xyz9"',
    hidden: "hunter2xyz9",
    credential: true,
  },
  {
    name: "single-quoted value with a Cargo-message line",
    text: "PASSWORD='first part\nwarning: hunter2xyz9'",
    hidden: "hunter2xyz9",
    credential: true,
  },
  {
    name: "quoted value opening on the next line",
    text: 'PASSWORD=\n"first part\nerror: hunter2xyz9"',
    hidden: "hunter2xyz9",
    credential: true,
  },
  {
    name: "quoted value with an escaped quote",
    text: 'PASSWORD="ab\\"cd\nerror: hunter2xyz9"',
    hidden: "hunter2xyz9",
    credential: true,
  },
  {
    name: "quoted value after a later label",
    text: 'TOKEN=abc PASSWORD="first part\nerror: hunter2xyz9"',
    hidden: "hunter2xyz9",
    credential: true,
  },
  {
    name: "compound credential flag in a Cargo command",
    text:
      "process didn't exit successfully: `fetch --registry-token hunter2x --release` (exit status: 1)",
    hidden: "hunter2x",
    credential: true,
  },
  {
    name: "compound secret flag",
    text: "--client-secret hunter2x",
    hidden: "hunter2x",
    credential: true,
  },
  {
    name: "backticked flag",
    text: "`--token hunter2x`",
    hidden: "hunter2x",
    credential: true,
  },
  {
    name: "joined credential flag",
    text: "--authtoken hunter2x",
    hidden: "hunter2x",
    credential: true,
  },
  {
    name: "joined credential flag in a Cargo error",
    text: "error: failed: `fetch --dbpassword hunter2x`",
    hidden: "hunter2x",
    credential: true,
  },
  {
    name: "quoted Basic credential",
    text: '"authorization": "Basic dXNlcjpwYXNzd29yZA"',
    hidden: "dXNlcjpwYXNzd29yZA",
    credential: true,
  },
  {
    name: "angle-bracketed label",
    text: "<PASSWORD>: hunter2x",
    hidden: "hunter2x",
    credential: true,
  },
  {
    name: "single-quoted value with the shell apostrophe idiom",
    text: "PASSWORD='ab'\\''cd\nerror: hunter2xyz9'",
    hidden: "hunter2xyz9",
    credential: true,
  },
  {
    name: "single-quoted value with a doubled apostrophe",
    text: "PASSWORD='ab''cd\nerror: hunter2xyz9'",
    hidden: "hunter2xyz9",
    credential: true,
  },
  {
    name: "backticked label with a colon",
    text: "`password`: hunter2x",
    hidden: "hunter2x",
    credential: true,
  },
  {
    name: "backticked label with an equals sign",
    text: "`password`=hunter2x",
    hidden: "hunter2x",
    credential: true,
  },
  {
    name: "URL credentials",
    text: "ftp://reader:small-value@example.invalid/repo",
    hidden: "small-value",
    credential: true,
  },
  {
    name: "bare token",
    text: fixtureToken,
    hidden: fixtureToken,
    credential: true,
  },
  {
    name: "encoded token",
    text: btoa(fixtureToken),
    hidden: btoa(fixtureToken),
    credential: true,
  },
  {
    name: "short wrapped fragments",
    text: fixtureToken.match(/.{1,10}/g)!.join("\n"),
    hidden: fixtureToken.slice(0, 10),
    credential: true,
  },
  {
    name: "long rejected URL",
    text: "ftp://" + "a".repeat(100_000) + "/!",
    hidden: "a".repeat(100),
    credential: false,
  },
  {
    name: "long non-label",
    text: "t".repeat(100_000) + "!",
    hidden: "t".repeat(100),
    credential: false,
  },
  {
    name: "long repeated label",
    text: "token=".repeat(20_000) + "!",
    hidden: "token=token=",
    credential: false,
  },
  {
    name: "long run of short lines",
    text: "abcd\n".repeat(20_000) + "!",
    hidden: "abcd\nabcd",
    credential: false,
  },
];

for (const diagnostic of DIAGNOSTIC_CASES.filter((c) => c.credential)) {
  Deno.test(`host vibecoder parity: redactSecrets masks ${diagnostic.name}`, () => {
    assertEquals(
      redactSecrets(diagnostic.text).includes(diagnostic.hidden),
      false,
    );
  });
}

for (const shell of ["bash", "pwsh"]) {
  Deno.test({
    name:
      `host vibecoder ${shell}: redacts tokenised Cargo errors and preserves the installation`,
    ignore: shell === "pwsh" && !pwsh,
    fn: async () => {
      await fixture(async (f) => {
        await f.install("1.0.0");
        const before = await Deno.readTextFile(f.installed);
        const out = await f.run(shell, "secret-build");
        assertEquals(out.code, 1, out.stderr);
        assertStringIncludes(out.stderr, "failed to fetch");
        assertStringIncludes(out.stderr, "Cargo stdout");
        assertStringIncludes(out.stderr, "***REDACTED***");
        assertEquals((out.stdout + out.stderr).includes(fixtureToken), false);
        assertEquals(await Deno.readTextFile(f.installed), before);
      });
    },
  });
  Deno.test({
    name:
      `host vibecoder ${shell}: preserves a disk-full cause after a credential-like checkout path`,
    ignore: shell === "pwsh" && !pwsh,
    fn: async () => {
      await fixture(async (f) => {
        await f.install("1.0.0");
        const before = await Deno.readTextFile(f.installed);
        const out = await f.run(
          shell,
          "diagnostic",
          `Compiling vibecoder (${f.tools}/..)\nerror: No space left on device (os error 28)`,
        );
        assertEquals(out.code, 1, out.stderr);
        assertStringIncludes(
          out.stderr,
          "No space left on device (os error 28)",
        );
        assertEquals(await Deno.readTextFile(f.installed), before);
        assertEquals(await f.version(), "vibecoder 1.0.0");
        assertEquals(await f.stages(), []);
      }, "secret");
    },
  });
  for (
    const { name, line, cause } of [
      {
        name: "a spaced credential-like path",
        line:
          "error: failed to write /home/x/My Secret Files/target/a.rmeta: No space left on device (os error 28)",
        cause:
          "/home/x/My Secret Files/target/a.rmeta: No space left on device (os error 28)",
      },
      {
        name: "a label word in prose",
        line: "error: could not compile basic crate: linker `cc` not found",
        cause: "could not compile basic crate: linker `cc` not found",
      },
    ]
  ) {
    Deno.test({
      name: `host vibecoder ${shell}: preserves a build cause after ${name}`,
      ignore: shell === "pwsh" && !pwsh,
      fn: async () => {
        await fixture(async (f) => {
          await f.install("1.0.0");
          const before = await Deno.readTextFile(f.installed);
          const out = await f.run(shell, "diagnostic", line);
          assertEquals(out.code, 1, out.stderr);
          assertStringIncludes(out.stderr, cause);
          assertEquals(await Deno.readTextFile(f.installed), before);
        });
      },
    });
  }
  Deno.test({
    name:
      `host vibecoder ${shell}: preserves a disk-full cause after a credential-like path on the same line`,
    ignore: shell === "pwsh" && !pwsh,
    fn: async () => {
      await fixture(async (f) => {
        await f.install("1.0.0");
        const before = await Deno.readTextFile(f.installed);
        const out = await f.run(
          shell,
          "diagnostic",
          "error: failed to write /home/x/secret/target/a.rmeta: No space left on device (os error 28)",
        );
        assertEquals(out.code, 1, out.stderr);
        assertStringIncludes(
          out.stderr,
          ": No space left on device (os error 28)",
        );
        assertEquals(await Deno.readTextFile(f.installed), before);
        assertEquals(await f.version(), "vibecoder 1.0.0");
      });
    },
  });
  Deno.test({
    name:
      `host vibecoder ${shell}: returns a Unicode installation path with legacy Python output encoding`,
    ignore: shell === "pwsh" && !pwsh,
    fn: async () => {
      await fixture(async (f) => {
        await f.install("2.0.0");
        await Deno.remove(`${f.tools}/cargo`);
        await Deno.remove(`${f.tools}/rustc`);
        await Deno.remove(`${f.tools}/python3`);
        await writeExecutableScript(
          `${f.tools}/python3`,
          `#!/bin/bash
set -eu
# The wrappers' version probe goes straight to the real interpreter.
if [[ "$3" == -c ]]; then exec "$VIBE_REAL_PYTHON" "$@"; fi
# Preserve the wrappers' isolated-mode arguments and force a Windows-like pipe.
exec "$VIBE_REAL_PYTHON" "$1" "$2" -c 'import runpy, sys; sys.stdout.reconfigure(encoding="cp1252"); sys.stderr.reconfigure(encoding="cp1252"); sys.argv = sys.argv[1:]; runpy.run_path(sys.argv[0], run_name="__main__")' "\${@:3}"
`,
        );
        if (shell === "pwsh") {
          await Deno.writeTextFile(
            `${f.tools}/legacy-output.ps1`,
            `[Console]::OutputEncoding = [Text.Encoding]::GetEncoding(1252)\n& '${
              REPO_ROOT.replaceAll("'", "''")
            }/infra/host/ensure-vibecoder.ps1' @args\nexit $LASTEXITCODE\n`,
          );
        }
        const out = await f.run(shell, "legacy-encoding");
        assertEquals(out.code, 0, out.stderr);
        assertEquals(out.stdout.trim(), f.installed);
        assertEquals(await f.version(), "vibecoder 2.0.0");
      }, "用户");
    },
  });
  for (const diagnostic of DIAGNOSTIC_CASES) {
    Deno.test({
      name:
        `host vibecoder ${shell}: masks ${diagnostic.name} and retains the build failure cause`,
      ignore: shell === "pwsh" && !pwsh,
      fn: async () => {
        await fixture(async (f) => {
          await f.install("1.0.0");
          const before = await Deno.readTextFile(f.installed);
          const out = await f.run(shell, "diagnostic", diagnostic.text);
          assertEquals(out.code, 1, out.stderr);
          assertStringIncludes(out.stderr, "failed to fetch");
          assertStringIncludes(out.stderr, "***REDACTED***");
          assertEquals(
            (out.stdout + out.stderr).includes(diagnostic.hidden),
            false,
          );
          assertEquals(await Deno.readTextFile(f.installed), before);
        });
      },
    });
  }
  for (const metadata of HOST_METADATA_CASES) {
    Deno.test({
      name: `host vibecoder ${shell}: metadata ${metadata.name}`,
      ignore: shell === "pwsh" && !pwsh,
      fn: async () => {
        await fixture(async (f) => {
          await f.install("1.0.0");
          const before = await Deno.readTextFile(f.installed);
          await f.metadata(metadata.text);
          const out = await f.run(shell);
          assertEquals(out.code, metadata.valid ? 0 : 1, out.stderr);
          if (metadata.valid) {
            assertEquals(await f.version(), "vibecoder 2.0.0");
          } else {
            assertStringIncludes(out.stderr, "vibecoder:");
            assertEquals(await Deno.readTextFile(f.installed), before);
          }
        });
      },
    });
  }
  Deno.test({
    name:
      `host vibecoder ${shell}: finds rustup's default toolchain under $HOME/.cargo/bin on a minimal PATH (PR #6321 review)`,
    ignore: shell === "pwsh" && !pwsh,
    fn: async () => {
      await fixture(async (f) => {
        await f.install("1.0.0");
        // cron, launchd and systemd PATHs never include rustup's default
        // location; the fixture's HOME is the fixture root.
        const cargoBin = `${f.tools}/../.cargo/bin`;
        await Deno.mkdir(cargoBin, { recursive: true });
        for (const tool of ["rustc", "cargo"]) {
          await Deno.rename(`${f.tools}/${tool}`, `${cargoBin}/${tool}`);
        }
        // No system directory joins PATH, so host Rust cannot stand in for
        // the fixture toolchain under .cargo/bin.
        const out = await f.run(shell, "no-cargo");
        assertEquals(out.code, 0, out.stderr);
        assertEquals(await f.version(), "vibecoder 2.0.0");
      });
    },
  });
  Deno.test({
    name: `host vibecoder ${shell}: installs without starting Deno`,
    ignore: shell === "pwsh" && !pwsh,
    fn: async () => {
      await fixture(async (f) => {
        await writeExecutableScript(
          `${f.tools}/deno`,
          '#!/bin/bash\nprintf "Deno was started" > "${0%/*}/deno-started"\nexit 91\n',
        );
        const out = await f.run(shell);
        assertEquals(out.code, 0, out.stderr);
        assertEquals(out.stdout.trim(), f.installed);
        assertEquals(await f.version(), "vibecoder 2.0.0");
        assertEquals(
          (await Array.fromAsync(Deno.readDir(f.tools))).some((entry) =>
            entry.name === "deno-started"
          ),
          false,
        );
      });
    },
  });
  Deno.test({
    name:
      `host vibecoder ${shell}: matching version starts with Cargo unavailable`,
    ignore: shell === "pwsh" && !pwsh, // PowerShell is optional on developer hosts.
    fn: async () => {
      await fixture(async (f) => {
        await f.install("2.0.0");
        const before = await Deno.readTextFile(f.installed);
        await Deno.remove(`${f.tools}/cargo`);
        await Deno.remove(`${f.tools}/rustc`);
        const out = await f.run(shell, "no-cargo");
        assertEquals(out.code, 0, out.stderr);
        assertEquals(out.stdout.trim(), f.installed);
        assertEquals(await Deno.readTextFile(f.installed), before);
        assertEquals(await f.rustupCalls(), [], "rustup was started");
      });
    },
  });
  for (const before of ["stable", ""]) {
    Deno.test({
      name:
        `host vibecoder ${shell}: another Rust with rustup present builds with the pinned rustc and leaves ${
          before ? "the default" : "no default"
        } as it was (Issue #6363)`,
      ignore: shell === "pwsh" && !pwsh,
      fn: async () => {
        await fixture(async (f) => {
          await f.install("1.0.0");
          await f.setRustupDefault(before);
          // The 1.98.0 rustc stays first on PATH throughout.
          const out = await f.run(shell, "toolchain");
          assertEquals(out.code, 0, out.stderr);
          assertEquals(out.stdout.trim(), f.installed);
          assertEquals(await f.version(), "vibecoder 2.0.0");
          assertEquals(await f.buildRustc(), "rustc 1.99.1 (fixture)");
          assertEquals(await f.rustupDefault(), before);
          assertEquals(
            (await f.rustupCalls()).filter((call) =>
              call.startsWith("toolchain install")
            ),
            ["toolchain install 1.99.1 --profile minimal --no-self-update"],
          );
          assertEquals(await f.stages(), []);
        });
      },
    });
  }
  Deno.test({
    name:
      `host vibecoder ${shell}: a failed rustup install reports its cause and preserves the installation (Issue #6363)`,
    ignore: shell === "pwsh" && !pwsh,
    fn: async () => {
      await fixture(async (f) => {
        await f.install("1.0.0");
        await f.setRustupDefault("");
        const before = await Deno.readTextFile(f.installed);
        const out = await f.run(shell, "rustup-install");
        assertEquals(out.code, 1, out.stderr);
        assertStringIncludes(out.stderr, "error: could not download");
        assertStringIncludes(
          out.stderr,
          "rustup could not install Rust 1.99.1",
        );
        assertStringIncludes(out.stderr, "(previous executable preserved)");
        assertStringIncludes(out.stderr, "***REDACTED***");
        assertEquals((out.stdout + out.stderr).includes(fixtureToken), false);
        assertEquals(await Deno.readTextFile(f.installed), before);
        assertEquals(await f.stages(), []);
        assertEquals(await f.rustupDefault(), "", "no default is left set");
      });
    },
  });
  Deno.test({
    name:
      `host vibecoder ${shell}: a default rustup cannot report stops before installing anything (Issue #6363)`,
    ignore: shell === "pwsh" && !pwsh,
    fn: async () => {
      await fixture(async (f) => {
        await f.install("1.0.0");
        const before = await Deno.readTextFile(f.installed);
        const out = await f.run(shell, "rustup-default");
        assertEquals(out.code, 1, out.stderr);
        assertStringIncludes(out.stderr, "could not read settings file");
        assertStringIncludes(
          out.stderr,
          "rustup could not report its default toolchain, so Rust 1.99.1 was not installed",
        );
        assertEquals(await f.rustupCalls(), ["default"]);
        assertEquals(await Deno.readTextFile(f.installed), before);
        assertEquals(await f.stages(), []);
        assertEquals(await f.rustupDefault(), "stable");
      });
    },
  });
  Deno.test({
    name:
      `host vibecoder ${shell}: no rustup and no Rust names what to install and preserves the installation (Issue #6363)`,
    ignore: shell === "pwsh" && !pwsh,
    fn: async () => {
      await fixture(async (f) => {
        await f.install("1.0.0");
        const before = await Deno.readTextFile(f.installed);
        for (const tool of ["rustup", "rustc", "cargo"]) {
          await Deno.remove(`${f.tools}/${tool}`);
        }
        const out = await f.run(shell, "no-cargo");
        assertEquals(out.code, 1, out.stderr);
        assertStringIncludes(out.stderr, "install rustup");
        assertStringIncludes(out.stderr, "1.99.1");
        assertStringIncludes(out.stderr, "(previous executable preserved)");
        assertEquals(await Deno.readTextFile(f.installed), before);
      });
    },
  });
  Deno.test({
    name:
      `host vibecoder ${shell}: takes a newer Python behind an older one on PATH`,
    ignore: shell === "pwsh" && !pwsh,
    fn: async () => {
      await fixture(async (f) => {
        await f.install("1.0.0");
        const old = await oldPython(f.tools);
        // No system directory joins PATH, so host Python cannot stand in.
        const out = await f.run(shell, "", "", `${old}:${f.tools}`);
        assertEquals(out.code, 0, out.stderr);
        assertEquals(out.stdout.trim(), f.installed);
        assertEquals(await f.version(), "vibecoder 2.0.0");
      });
    },
  });
  Deno.test({
    name: `host vibecoder ${shell}: refuses when every Python is too old`,
    ignore: shell === "pwsh" && !pwsh,
    fn: async () => {
      await fixture(async (f) => {
        await f.install("1.0.0");
        const before = await Deno.readTextFile(f.installed);
        const old = await oldPython(f.tools);
        const out = await f.run(shell, "", "", old);
        assertEquals(out.code, 1, out.stderr);
        assertStringIncludes(out.stderr, "install Python 3.11 or newer");
        assertEquals(await Deno.readTextFile(f.installed), before);
        assertEquals(await f.stages(), []);
      });
    },
  });
  if (shell === "bash") {
    Deno.test(
      "host vibecoder bash: finds a versioned Python when python3 is too old",
      async () => {
        await fixture(async (f) => {
          await f.install("1.0.0");
          const old = await oldPython(f.tools);
          await Deno.remove(`${f.tools}/python3`);
          await Deno.symlink(python, `${f.tools}/python3.12`);
          const out = await f.run(shell, "", "", `${old}:${f.tools}`);
          assertEquals(out.code, 0, out.stderr);
          assertEquals(await f.version(), "vibecoder 2.0.0");
        });
      },
    );
  }
  // A launcher from the previous release passes Deno's path as well.
  Deno.test({
    name: `host vibecoder ${shell}: ignores a stale third argument`,
    ignore: shell === "pwsh" && !pwsh,
    fn: async () => {
      await fixture(async (f) => {
        await f.install("2.0.0");
        const out = await f.run(shell, "stale-argument");
        assertEquals(out.code, 0, out.stderr);
        assertEquals(out.stdout.trim(), f.installed);
      });
    },
  });
  if (shell === "pwsh") {
    Deno.test({
      name:
        "host vibecoder pwsh: selects Python 3 with the Windows py launcher",
      ignore: !pwsh,
      fn: async () => {
        await fixture(async (f) => {
          await f.install("2.0.0");
          await Deno.remove(`${f.tools}/python3`);
          await writeExecutableScript(
            `${f.tools}/py`,
            `#!/bin/bash
if [[ "$1" != -3 ]]; then echo "Python 3 was not selected" >&2; exit 82; fi
if [[ -n "\${PYLAUNCHER_DRYRUN+x}" ]]; then echo 'would execute Python without running the installer'; exit 0; fi
if [[ "\${PYTHON_MANAGER_AUTOMATIC_INSTALL:-true}" != false ||
      -n "\${PYLAUNCHER_ALLOW_INSTALL+x}" || -n "\${PYLAUNCHER_ALWAYS_INSTALL+x}" ]]; then
  echo 'Python installation requested' >&2; exit 111
fi
shift
exec "$VIBE_REAL_PYTHON" "$@"
`,
          );
          const out = await f.run(shell, "py-launcher");
          assertEquals(out.code, 0, out.stderr);
          assertEquals(out.stdout.trim(), f.installed);
        });
      },
    });
  }
  Deno.test({
    name:
      `host vibecoder ${shell}: missing Python names the prerequisite and preserves the installation`,
    ignore: shell === "pwsh" && !pwsh,
    fn: async () => {
      await fixture(async (f) => {
        await f.install("1.0.0");
        const before = await Deno.readTextFile(f.installed);
        await Deno.rename(`${f.tools}/python3`, `${f.tools}/python3.saved`);
        const out = await f.run(shell, "no-cargo");
        assertEquals(out.code, 1, out.stderr);
        assertStringIncludes(out.stderr, "install Python 3.11 or newer");
        assertEquals(await Deno.readTextFile(f.installed), before);
        assertEquals(await f.stages(), []);
        await Deno.rename(`${f.tools}/python3.saved`, `${f.tools}/python3`);
        const allowed = await f.run(shell, "no-cargo");
        assertEquals(allowed.code, 0, allowed.stderr);
        assertEquals(await f.version(), "vibecoder 2.0.0");
      });
    },
  });
  Deno.test({
    name:
      `host vibecoder ${shell}: missing rustc names the prerequisite and preserves the installation`,
    ignore: shell === "pwsh" && !pwsh,
    fn: async () => {
      await fixture(async (f) => {
        await f.install("1.0.0");
        const before = await Deno.readTextFile(f.installed);
        await Deno.rename(`${f.tools}/rustc`, `${f.tools}/rustc.saved`);
        // Without rustup, the missing tool is named (Issue #6363).
        await Deno.remove(`${f.tools}/rustup`);
        const out = await f.run(shell, "no-cargo");
        assertEquals(out.code, 1, out.stderr);
        assertStringIncludes(out.stderr, "install rustc");
        assertEquals(await Deno.readTextFile(f.installed), before);
        await Deno.rename(`${f.tools}/rustc.saved`, `${f.tools}/rustc`);
        const allowed = await f.run(shell, "no-cargo");
        assertEquals(allowed.code, 0, allowed.stderr);
        assertEquals(await f.version(), "vibecoder 2.0.0");
      });
    },
  });
  Deno.test({
    name:
      `host vibecoder ${shell}: missing Cargo names the prerequisite and preserves the installation`,
    ignore: shell === "pwsh" && !pwsh,
    fn: async () => {
      await fixture(async (f) => {
        await f.install("1.0.0");
        const before = await Deno.readTextFile(f.installed);
        await Deno.rename(`${f.tools}/cargo`, `${f.tools}/cargo.saved`);
        // Without rustup, the missing tool is named (Issue #6363).
        await Deno.remove(`${f.tools}/rustup`);
        const out = await f.run(shell, "no-cargo");
        assertEquals(out.code, 1, out.stderr);
        assertStringIncludes(out.stderr.toLowerCase(), "install cargo");
        assertEquals(await Deno.readTextFile(f.installed), before);
        await Deno.rename(`${f.tools}/cargo.saved`, `${f.tools}/cargo`);
        const allowed = await f.run(shell, "no-cargo");
        assertEquals(allowed.code, 0, allowed.stderr);
        assertEquals(await f.version(), "vibecoder 2.0.0");
      });
    },
  });
  Deno.test({
    name:
      `host vibecoder ${shell}: rebuilds an installed executable that cannot start`,
    ignore: shell === "pwsh" && !pwsh,
    fn: async () => {
      await fixture(async (f) => {
        await Deno.writeFile(
          f.installed,
          new TextEncoder().encode("\x7fELF truncated, not a program"),
        );
        await Deno.chmod(f.installed, 0o755);
        const out = await f.run(shell);
        assertEquals(out.code, 0, out.stderr);
        assertEquals(await f.version(), "vibecoder 2.0.0");
      });
    },
  });
  Deno.test({
    name:
      `host vibecoder ${shell}: ambiguous installed version output rebuilds`,
    ignore: shell === "pwsh" && !pwsh,
    fn: async () => {
      await fixture(async (f) => {
        await writeExecutableScript(
          f.installed,
          "#!/bin/bash\nprintf 'vibecoder 2.0.0\\nextra output\\n'\n",
        );
        const out = await f.run(shell);
        assertEquals(out.code, 0, out.stderr);
        assertEquals(await f.version(), "vibecoder 2.0.0");
      });
    },
  });
  for (const old of [undefined, "1.0.0", "3.0.0"]) {
    Deno.test({
      name: `host vibecoder ${shell}: builds ${
        old ?? "first installation"
      } to requested version in paths with spaces`,
      ignore: shell === "pwsh" && !pwsh,
      fn: async () => {
        await fixture(async (f) => {
          if (old) await f.install(old);
          const out = await f.run(shell);
          assertEquals(out.code, 0, out.stderr);
          assertEquals(out.stdout.trim(), f.installed);
          assertEquals(await f.version(), "vibecoder 2.0.0");
          assertEquals(await f.stages(), []);
        });
      },
    });
  }
  for (
    const failure of [
      "build",
      "validation",
      "unrunnable",
      "installation",
      "toolchain",
    ]
  ) {
    Deno.test({
      name:
        `host vibecoder ${shell}: ${failure} failure preserves existing state and cause`,
      ignore: shell === "pwsh" && !pwsh,
      fn: async () => {
        await fixture(async (f) => {
          if (failure === "installation") {
            await Deno.mkdir(f.installed);
            await Deno.writeTextFile(`${f.installed}/keep`, "operator data");
          } else {
            await f.install("1.0.0");
          }
          const before = failure === "installation"
            ? "operator data"
            : await Deno.readTextFile(f.installed);
          // Without rustup, another Rust stops the build (Issue #6363).
          if (failure === "toolchain") await Deno.remove(`${f.tools}/rustup`);
          const out = await f.run(
            shell,
            failure,
            "",
            failure === "toolchain" ? f.tools : "",
          );
          assertEquals(out.code, 1, out.stderr);
          assertStringIncludes(out.stderr, "(previous executable preserved)");
          assertStringIncludes(
            out.stderr,
            {
              build: "linker unavailable",
              validation: "did not report vibecoder 2.0.0",
              unrunnable: "Exec format error",
              installation: "destination is a directory",
              toolchain: "select Rust 1.99.1",
            }[failure]!,
          );
          assertEquals(
            await Deno.readTextFile(
              failure === "installation" ? `${f.installed}/keep` : f.installed,
            ),
            before,
          );
          assertEquals(await f.stages(), []);
        });
      },
    });
  }
}

/** A directory whose `python3` behaves like 3.9, which has no `tomllib`. */
async function oldPython(tools: string) {
  const old = `${tools}/../old-python`;
  await Deno.mkdir(old);
  await writeExecutableScript(
    `${old}/python3`,
    `#!/bin/bash
echo "ModuleNotFoundError: No module named 'tomllib'" >&2
exit 1
`,
  );
  return old;
}

async function fixture(
  body: (f: Awaited<ReturnType<typeof makeFixture>>) => Promise<void>,
  directory = "",
) {
  const temporary = await Deno.makeTempDir({ prefix: "host build " });
  const root = directory ? `${temporary}/${directory}` : temporary;
  try {
    await Deno.mkdir(root, { recursive: true });
    await body(await makeFixture(root));
  } finally {
    await Deno.remove(temporary, { recursive: true });
  }
}

async function makeFixture(root: string) {
  const tools = `${root}/tools`;
  const bin = `${root}/installed bin`;
  const installed = `${bin}/vibecoder`;
  await Deno.mkdir(tools);
  await Deno.symlink(python, `${tools}/python3`);
  // Keep the fake builder usable when a test removes system directories from PATH.
  for (const tool of ["mkdir", "chmod"]) {
    const which = await new Deno.Command("/bin/sh", {
      args: ["-c", `command -v ${tool}`],
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(which.code, 0, decoder.decode(which.stderr));
    await Deno.symlink(decoder.decode(which.stdout).trim(), `${tools}/${tool}`);
  }
  await Deno.mkdir(bin);
  await Deno.mkdir(`${root}/container/vibecoder`, { recursive: true });
  await Deno.writeTextFile(
    `${root}/container/vibecoder/Cargo.toml`,
    '[package]\nname = "vibecoder"\nversion = "2.0.0"\n',
  );
  await Deno.writeTextFile(
    `${root}/container/tools.json`,
    JSON.stringify({ toolchains: [{ id: "rust", version: "1.99.1" }] }),
  );
  await writeExecutableScript(
    `${tools}/rustc`,
    '#!/bin/bash\nif [[ "$FAILURE" == toolchain || "$FAILURE" == rustup-install || "$FAILURE" == rustup-default ]]; then echo "rustc 1.98.0 (fixture)"; else echo "rustc 1.99.1 (fixture)"; fi\n',
  );
  await writeExecutableScript(
    `${tools}/cargo`,
    `#!/bin/bash
set -eu
if [[ "$1" == --version ]]; then echo 'cargo 1.99.1 (fixture)'; exit 0; fi
if [[ "$FAILURE" == secret-build ]]; then
  echo "Cargo stdout: $BUILD_CREDENTIAL"
  echo "error: failed to fetch https://x-access-token:$BUILD_CREDENTIAL@github.com/example/private" >&2
  exit 1
fi
if [[ "$FAILURE" == diagnostic ]]; then
  printf 'error: failed to fetch\\n%s\\n' "$BUILD_DIAGNOSTIC" >&2
  exit 1
fi
if [[ "$FAILURE" == build ]]; then echo 'error: linker unavailable' >&2; exit 1; fi
mkdir -p "$7/release"
if [[ "$FAILURE" == unrunnable ]]; then
  printf 'not a program' > "$7/release/vibecoder"
  chmod +x "$7/release/vibecoder"
  exit 0
fi
version=2.0.0
if [[ "$FAILURE" == validation ]]; then version=9.0.0; fi
printf '#!/bin/bash\\necho "vibecoder %s"\\n' "$version" > "$7/release/vibecoder"
chmod +x "$7/release/vibecoder"
`,
  );
  // A rustup that installs the pin into a fixture toolchain and logs every
  // call, so no test reaches a real rustup (Issue #6363). Like the real one,
  // `toolchain install` makes the pin the default when none is configured.
  const pinned = `${root}/pinned toolchain`;
  const rustupLog = `${root}/rustup.log`;
  const rustupDefault = `${root}/rustup-default`;
  const buildRustc = `${root}/build-rustc`;
  await Deno.mkdir(pinned);
  await writeExecutableScript(
    `${pinned}/rustc`,
    '#!/bin/bash\necho "rustc 1.99.1 (fixture)"\n',
  );
  // The pinned Cargo records which rustc the build would compile with.
  await writeExecutableScript(
    `${pinned}/cargo`,
    `#!/bin/bash
set -eu
if [[ "$1" == build ]]; then "\${RUSTC:-rustc}" --version > "$BUILD_RUSTC"; fi
exec "$TOOLS/cargo" "$@"
`,
  );
  await Deno.writeTextFile(rustupDefault, "stable");
  await writeExecutableScript(
    `${tools}/rustup`,
    `#!/bin/bash
set -eu
printf '%s\\n' "$*" >> "$RUSTUP_LOG"
current=$(cat "$RUSTUP_DEFAULT")
case "$1" in
  default)
    if [[ $# -eq 1 ]]; then
      [[ "$FAILURE" != rustup-default ]] || { echo "error: could not read settings file: permission denied" >&2; exit 1; }
      [[ -n "$current" ]] || { echo "error: no default toolchain is configured" >&2; exit 1; }
      echo "$current (default)"; exit 0
    fi
    if [[ "$2" == none ]]; then : > "$RUSTUP_DEFAULT"; else printf '%s' "$2" > "$RUSTUP_DEFAULT"; fi
    exit 0 ;;
  toolchain)
    if [[ "$FAILURE" == rustup-install ]]; then
      echo "error: could not download https://x-access-token:$BUILD_CREDENTIAL@static.example/rust-1.99.1.tar.xz" >&2
      exit 1
    fi
    touch "$PINNED/.installed"
    [[ -n "$current" ]] || printf '%s' "$3" > "$RUSTUP_DEFAULT"
    exit 0 ;;
  which)
    [[ "$2" == --toolchain && "$3" == 1.99.1 && -e "$PINNED/.installed" ]] || { echo "error: toolchain '$3' is not installed" >&2; exit 1; }
    echo "$PINNED/$4"; exit 0 ;;
esac
echo "unexpected rustup call: $*" >&2
exit 1
`,
  );
  const env = {
    PATH: `${tools}:${Deno.env.get("PATH") ?? ""}`,
    FAILURE: "",
    HOME: root,
    TMPDIR: root,
  };
  return {
    tools,
    installed,
    /** Set rustup's default toolchain; empty for none. */
    async setRustupDefault(toolchain: string) {
      await Deno.writeTextFile(rustupDefault, toolchain);
    },
    async rustupDefault() {
      return await Deno.readTextFile(rustupDefault);
    },
    /** The `--version` of the rustc the last build compiled with. */
    async buildRustc() {
      return (await Deno.readTextFile(buildRustc)).trim();
    },
    /** Every rustup call, one per line; empty when rustup never ran. */
    async rustupCalls(): Promise<string[]> {
      try {
        return (await Deno.readTextFile(rustupLog)).split("\n").filter((l) =>
          l !== ""
        );
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) return [];
        throw error;
      }
    },
    async metadata(text: string) {
      await Deno.writeTextFile(`${root}/container/vibecoder/Cargo.toml`, text);
    },
    async install(version: string) {
      await writeExecutableScript(
        installed,
        `#!/bin/bash\necho 'vibecoder ${version}'\n`,
      );
    },
    async run(shell: string, failure = "", diagnostic = "", path = "") {
      const out = await new Deno.Command(
        shell === "bash" ? "/bin/bash" : pwsh!,
        {
          args: shell === "bash"
            ? [
              `${REPO_ROOT}/infra/host/ensure-vibecoder.sh`,
              root,
              bin,
              ...(failure === "stale-argument" ? ["/nonexistent/deno"] : []),
            ]
            : [
              "-NoProfile",
              "-NonInteractive",
              "-File",
              failure === "legacy-encoding"
                ? `${tools}/legacy-output.ps1`
                : `${REPO_ROOT}/infra/host/ensure-vibecoder.ps1`,
              "-Checkout",
              root,
              "-BinDirectory",
              bin,
              ...(failure === "stale-argument"
                ? ["-DenoCommand", "/nonexistent/deno"]
                : []),
            ],
          clearEnv: true,
          env: {
            ...env,
            PATH: path ||
              (["no-cargo", "py-launcher", "legacy-encoding"].includes(
                  failure,
                )
                ? tools
                : env.PATH),
            FAILURE: failure,
            RUSTUP_LOG: rustupLog,
            RUSTUP_DEFAULT: rustupDefault,
            BUILD_RUSTC: buildRustc,
            TOOLS: tools,
            PINNED: pinned,
            BUILD_CREDENTIAL: fixtureToken,
            BUILD_DIAGNOSTIC: diagnostic,
            VIBE_REAL_PYTHON: python,
            ...(failure === "py-launcher"
              ? {
                PYTHON_MANAGER_AUTOMATIC_INSTALL: "true",
                PYLAUNCHER_ALLOW_INSTALL: "1",
                PYLAUNCHER_ALWAYS_INSTALL: "1",
                PYLAUNCHER_DRYRUN: "1",
              }
              : {}),
          },
          stdin: "null",
          stdout: "piped",
          stderr: "piped",
        },
      ).output();
      return {
        code: out.code,
        stdout: decoder.decode(out.stdout),
        stderr: decoder.decode(out.stderr),
      };
    },
    async version() {
      const out = await new Deno.Command(installed, {
        args: ["--version"],
        stdin: "null",
        stdout: "piped",
      }).output();
      assertEquals(out.code, 0);
      return decoder.decode(out.stdout).trim();
    },
    async stages() {
      return (await Array.fromAsync(Deno.readDir(bin))).filter((e) =>
        e.name.startsWith(".vibecoder-build.")
      ).map((e) => e.name);
    },
  };
}
