/** Host installation and real run.sh/run.ps1 launch paths. */
import { assertEquals, assertStringIncludes } from "@std/assert";
import { writeExecutableScript } from "../lib/executable_script.ts";
import {
  BASH_LAUNCHER,
  denoInvocationOrder,
  POWERSHELL_LAUNCHER,
  recorded,
  REPO_ROOT,
  runLauncher,
  setupHarness,
} from "./fixtures/launcher_harness.ts";

const decoder = new TextDecoder();
const pwsh = POWERSHELL_LAUNCHER?.command ?? null;

for (
  const launcher of [BASH_LAUNCHER, POWERSHELL_LAUNCHER].filter((l) =>
    l !== null
  )
) {
  Deno.test(`host vibecoder ${launcher.name}: real launcher stops on build failure before running a container`, async () => {
    const harness = await setupHarness({}, { denoStub: true });
    try {
      const installed = `${harness.env.HOME}/.vibe-coder/bin/vibecoder`;
      await writeExecutableScript(
        installed,
        "#!/bin/bash\necho 'vibecoder 999.0.0'\n",
      );
      const before = await Deno.readTextFile(installed);
      await writeExecutableScript(
        `${harness.tmpDir}/bin/cargo`,
        "#!/bin/bash\nif [[ $1 == --version ]]; then echo 'cargo 1.99.1 (fixture)'; else echo 'error: linker unavailable' >&2; exit 1; fi\n",
      );
      await writeExecutableScript(
        `${harness.tmpDir}/bin/rustc`,
        "#!/bin/bash\necho 'rustc 1.99.1 (fixture)'\n",
      );
      const deno = `${harness.tmpDir}/bin/deno`;
      await Deno.rename(deno, `${deno}-original`);
      await writeExecutableScript(
        deno,
        `#!/bin/bash
for arg in "$@"; do
  case "$arg" in
    run-mode) echo run-mode >> "$VIBE_STUB_RECORD/deno-order.log"; echo container; exit 0 ;;
    log-dir) echo log-dir >> "$VIBE_STUB_RECORD/deno-order.log"; echo "$VIBE_STUB_LOG_DIR"; exit 0 ;;
  esac
done
exec "${deno}-original" "$@"
`,
      );
      const out = await runLauncher(harness, launcher);
      assertEquals(out.code, 1, out.stderr);
      assertStringIncludes(out.stderr, "linker unavailable");
      assertEquals(await Deno.readTextFile(installed), before);
      assertEquals(await recorded(harness, "run"), null);
      assertEquals(await denoInvocationOrder(harness), []);
    } finally {
      await harness.cleanup();
    }
  });
}

for (
  const launcher of [BASH_LAUNCHER, POWERSHELL_LAUNCHER].filter((l) =>
    l !== null
  )
) {
  Deno.test(`host vibecoder ${launcher.name}: installs before early commands and rebuilds after checkout changes version`, async () => {
    const harness = await setupHarness({}, { denoStub: true });
    try {
      const checkout = `${harness.tmpDir}/checkout`;
      await Deno.mkdir(checkout);
      const f = await makeFixture(checkout);
      await Deno.mkdir(`${checkout}/infra/host`, { recursive: true });
      for (
        const path of [
          launcher.name,
          "infra/host/ensure-vibecoder.sh",
          "infra/host/ensure-vibecoder.ps1",
        ]
      ) {
        await Deno.copyFile(`${REPO_ROOT}/${path}`, `${checkout}/${path}`);
      }
      await writeExecutableScript(
        `${f.tools}/cargo`,
        `#!/bin/bash
set -eu
if [[ "$1" == --version ]]; then echo 'cargo 1.99.1 (fixture)'; exit 0; fi
echo build >> "$RECORD"
version=$(awk -F '"' '/^version =/ { print $2 }' "$5")
mkdir -p "$7/release"
printf '#!/bin/bash\\necho "vibecoder %s"\\n' "$version" > "$7/release/vibecoder"
chmod +x "$7/release/vibecoder"
`,
      );
      const installed = `${harness.env.HOME}/.vibe-coder/bin/vibecoder`;
      await writeExecutableScript(
        installed,
        "#!/bin/bash\necho 'vibecoder 1.0.0'\n",
      );
      await writeExecutableScript(
        `${harness.tmpDir}/bin/deno`,
        `#!/bin/bash
set -eu
for arg in "$@"; do
  case "$arg" in
    log-dir|run-mode)
      "$INSTALLED" --version >> "$EARLY_VERSIONS"
      if [[ "$arg" == log-dir ]]; then echo "$VIBE_STUB_LOG_DIR"; else echo container; fi
      exit 0 ;;
    worker-checkout-update)
      printf '[package]\\nname = "vibecoder"\\nversion = "3.0.0"\\n' > "$CHECKOUT/container/vibecoder/Cargo.toml"
      exit 0 ;;
    release-notice) "$INSTALLED" --version > "$UPDATED_VERSION"; exit 0 ;;
    container-launch-plan) echo 'fixture: stop before container plan' >&2; exit 1 ;;
    container-restart-backoff) echo 60; exit 0 ;;
  esac
done
echo "unexpected Deno command: $*" >&2
exit 1
`,
      );
      const result = await new Deno.Command(launcher.command, {
        args: [...launcher.args.slice(0, -1), `${checkout}/${launcher.name}`],
        clearEnv: true,
        env: {
          ...harness.env,
          PATH: `${f.tools}:${harness.env.PATH}`,
          FAILURE: "",
          RECORD: `${checkout}/calls`,
          INSTALLED: installed,
          CHECKOUT: checkout,
          EARLY_VERSIONS: `${checkout}/early`,
          UPDATED_VERSION: `${checkout}/updated`,
        },
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(result.code, 1, decoder.decode(result.stderr));
      assertStringIncludes(
        decoder.decode(result.stderr),
        "fixture: stop before container plan",
      );
      assertEquals(
        await Deno.readTextFile(`${checkout}/early`),
        "vibecoder 2.0.0\nvibecoder 2.0.0\n",
      );
      assertEquals(
        await Deno.readTextFile(`${checkout}/updated`),
        "vibecoder 3.0.0\n",
      );
      assertEquals(await f.calls(), "build\nbuild\n");
      assertEquals(await recorded(harness, "run"), null);
    } finally {
      await harness.cleanup();
    }
  });
}

for (const shell of ["bash", "pwsh"]) {
  Deno.test({
    name:
      `host vibecoder ${shell}: matching version starts with Cargo unavailable`,
    ignore: shell === "pwsh" && !pwsh, // PowerShell is optional on developer hosts.
    fn: async () => {
      await fixture(async (f) => {
        await f.install("2.0.0");
        await Deno.remove(`${f.tools}/cargo`);
        await Deno.symlink("/usr/bin/awk", `${f.tools}/awk`);
        const out = await f.run(shell, "no-cargo");
        assertEquals(out.code, 0, out.stderr);
        assertEquals(out.stdout.trim(), f.installed);
        assertEquals(await f.calls(), "");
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
        await Deno.remove(`${f.tools}/cargo`);
        await Deno.symlink("/usr/bin/awk", `${f.tools}/awk`);
        const out = await f.run(shell, "no-cargo");
        assertEquals(out.code, 1, out.stderr);
        assertStringIncludes(out.stderr.toLowerCase(), "install cargo");
        assertEquals(await Deno.readTextFile(f.installed), before);
        await f.install("2.0.0");
        assertEquals((await f.run(shell, "no-cargo")).code, 0);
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
        assertEquals(await f.calls(), "build\n");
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
          assertEquals(await f.calls(), "build\n");
          assertEquals(await f.stages(), []);
        });
      },
    });
  }
  for (const failure of ["build", "validation", "installation", "toolchain"]) {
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
          const out = await f.run(shell, failure);
          assertEquals(out.code, 1, out.stderr);
          assertStringIncludes(
            out.stderr,
            {
              build: "linker unavailable",
              validation: "did not report vibecoder 2.0.0",
              installation: shell === "bash"
                ? "destination is a directory"
                : "already exists",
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

async function fixture(
  body: (f: Awaited<ReturnType<typeof makeFixture>>) => Promise<void>,
) {
  const root = await Deno.makeTempDir({ prefix: "host build " });
  try {
    await body(await makeFixture(root));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

async function makeFixture(root: string) {
  const tools = `${root}/tools`;
  const bin = `${root}/installed bin`;
  const installed = `${bin}/vibecoder`;
  await Deno.mkdir(tools);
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
    '#!/bin/bash\nif [[ "$FAILURE" == toolchain ]]; then echo "rustc 1.98.0 (fixture)"; else echo "rustc 1.99.1 (fixture)"; fi\n',
  );
  await writeExecutableScript(
    `${tools}/cargo`,
    `#!/bin/bash
set -eu
if [[ "$1" == --version ]]; then echo 'cargo 1.99.1 (fixture)'; exit 0; fi
echo build >> "$RECORD"
if [[ "$FAILURE" == build ]]; then echo 'error: linker unavailable' >&2; exit 1; fi
[[ "$1" == build && "$2" == --release && "$3" == --locked && "$4" == --manifest-path && "$6" == --target-dir ]]
mkdir -p "$7/release"
version=2.0.0
if [[ "$FAILURE" == validation ]]; then version=9.0.0; fi
printf '#!/bin/bash\\necho "vibecoder %s"\\n' "$version" > "$7/release/vibecoder"
chmod +x "$7/release/vibecoder"
`,
  );
  const env = {
    PATH: `${tools}:${Deno.env.get("PATH") ?? ""}`,
    RECORD: `${root}/calls`,
    FAILURE: "",
    HOME: root,
    TMPDIR: root,
  };
  return {
    tools,
    installed,
    async install(version: string) {
      await writeExecutableScript(
        installed,
        `#!/bin/bash\necho 'vibecoder ${version}'\n`,
      );
    },
    async run(shell: string, failure = "") {
      const out = await new Deno.Command(
        shell === "bash" ? "/bin/bash" : pwsh!,
        {
          args: shell === "bash"
            ? [`${REPO_ROOT}/infra/host/ensure-vibecoder.sh`, root, bin]
            : [
              "-NoProfile",
              "-NonInteractive",
              "-File",
              `${REPO_ROOT}/infra/host/ensure-vibecoder.ps1`,
              "-Checkout",
              root,
              "-BinDirectory",
              bin,
            ],
          clearEnv: true,
          env: {
            ...env,
            PATH: failure === "no-cargo" ? tools : env.PATH,
            FAILURE: failure,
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
    async calls() {
      try {
        return await Deno.readTextFile(`${root}/calls`);
      } catch (e) {
        if (e instanceof Deno.errors.NotFound) return "";
        throw e;
      }
    },
    async stages() {
      return (await Array.fromAsync(Deno.readDir(bin))).filter((e) =>
        e.name.startsWith(".vibecoder-build.")
      ).map((e) => e.name);
    },
  };
}
