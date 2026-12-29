/**
 * Synthetic qualification of the real Codex installer (Issue #6268).
 * A scratch copy of the fragment installs into a temporary directory instead of
 * /usr/local/bin, so no privilege or namespace is needed and CI cannot skip it.
 * Shell fixture archives are neither upstream candidate bytes nor native
 * container qualification.
 */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";

const INSTALLER =
  new URL("../../../container/providers/codex.sh", import.meta.url).pathname;
const VERSION = "0.180.0";

async function run(
  command: string,
  args: string[],
  env?: Record<string, string>,
) {
  const result = await new Deno.Command(command, {
    args,
    clearEnv: true,
    env: { PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin", ...env },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  const decoder = new TextDecoder();
  return {
    code: result.code,
    stdout: decoder.decode(result.stdout),
    stderr: decoder.decode(result.stderr),
  };
}

async function script(path: string, contents: string) {
  await Deno.writeTextFile(
    path,
    `#!/bin/bash\nset -euo pipefail\n${contents}\n`,
  );
  await Deno.chmod(path, 0o755);
}

async function fixture(arch: "amd64" | "arm64", scenario: string) {
  const root = await Deno.makeTempDir({ prefix: "codex-installer-6268-" });
  try {
    const target = `${
      arch === "amd64" ? "x86_64" : "aarch64"
    }-unknown-linux-musl`;
    for (const dir of ["stubs", "installed", "cli", "host", "home", "tmp"]) {
      await Deno.mkdir(`${root}/${dir}`);
    }
    const jq = await run("bash", ["-c", "command -v jq"]);
    assertEquals(jq.code, 0, "installer qualification requires jq");
    await Deno.copyFile(jq.stdout.trim(), `${root}/stubs/jq`);
    await Deno.chmod(`${root}/stubs/jq`, 0o755);
    await script(
      `${root}/cli/codex-${target}`,
      `printf 'codex-cli ${
        scenario === "version-mismatch" ? "0.0.0" : VERSION
      }\\n'`,
    );
    await script(
      `${root}/host/${
        scenario === "missing-companion"
          ? "unrelated"
          : `codex-code-mode-host-${target}`
      }`,
      "exit 0",
    );
    const sums: Record<string, string> = {};
    for (const kind of ["cli", "host"]) {
      const archive = `${root}/${kind}.tar.gz`;
      const tar = await run("tar", [
        "--owner=0",
        "--group=0",
        "-czf",
        archive,
        "-C",
        `${root}/${kind}`,
        ".",
      ]);
      assertEquals(tar.code, 0, tar.stderr);
      const sum = await run("sha256sum", [archive]);
      assertEquals(sum.code, 0, sum.stderr);
      sums[kind] = sum.stdout.split(" ")[0]!;
    }
    await Deno.writeTextFile(
      `${root}/tools.json`,
      JSON.stringify({
        providers: [{
          id: "codex",
          binary: "codex",
          version: VERSION,
          sha256: {
            [arch]: scenario === "checksum-mismatch"
              ? "0".repeat(64)
              : sums.cli,
          },
          codeModeHost: { sha256: { [arch]: sums.host } },
        }],
      }),
    );
    await script(
      `${root}/stubs/uname`,
      `printf '${arch === "amd64" ? "x86_64" : "aarch64"}\\n'`,
    );
    await script(
      `${root}/stubs/curl`,
      `case "\${@: -1}" in
  "https://github.com/openai/codex/releases/download/rust-v${VERSION}/codex-${target}.tar.gz") kind=cli ;;
  "https://github.com/openai/codex/releases/download/rust-v${VERSION}/codex-code-mode-host-${target}.tar.gz") kind=host ;;
  *) echo 'fixture has no such release asset' >&2; exit 22 ;;
esac
if [[ "$SCENARIO" == download-failure ]]; then
  echo 'synthetic download unavailable' >&2
  exit 22
fi
if [[ "$SCENARIO" == companion-download-failure && "$kind" == host ]]; then
  echo 'synthetic companion unavailable' >&2
  exit 22
fi
if [[ "$kind" == host ]]; then
  cp "$FIXTURE_ROOT/host.tar.gz" "$3"
else
  cp "$FIXTURE_ROOT/cli.tar.gz" "$3"
fi`,
    );
    const source = await Deno.readTextFile(INSTALLER);
    const scratch = source.replaceAll("/usr/local/bin", `${root}/installed`);
    assert(scratch !== source, "installer no longer names /usr/local/bin");
    // Any other host path would escape the fixture: refuse to run it.
    assert(
      !scratch.includes("/usr/local"),
      "installer names a /usr/local path this fixture does not redirect",
    );
    await Deno.writeTextFile(`${root}/codex.sh`, scratch);
    return root;
  } catch (error) {
    await Deno.remove(root, { recursive: true });
    throw error;
  }
}

Deno.test({
  name: "Codex installer synthetic candidate qualification (Linux only)",
  // The fragment only ever runs in the Linux image build; CI runs this on Linux.
  ignore: Deno.build.os !== "linux",
  async fn(t) {
    for (const arch of ["amd64", "arm64"] as const) {
      for (
        const scenario of [
          "success",
          "download-failure",
          "companion-download-failure",
          "missing-companion",
          "checksum-mismatch",
          "version-mismatch",
        ]
      ) {
        await t.step({
          name: `${arch}: ${scenario}`,
          async fn() {
            const root = await fixture(arch, scenario);
            try {
              const result = await run("bash", [`${root}/codex.sh`], {
                PATH: `${root}/stubs:/usr/bin:/bin`,
                HOME: `${root}/home`,
                TMPDIR: `${root}/tmp`,
                FIXTURE_ROOT: root,
                SCENARIO: scenario,
                AGENT_PROVIDER_MANIFEST: `${root}/tools.json`,
              });
              const installed = await Array.fromAsync(
                Deno.readDir(`${root}/installed`),
              );
              if (scenario === "success") {
                assertEquals(result.code, 0, result.stderr);
                assertEquals(installed.map((f) => f.name).sort(), [
                  "codex",
                  "codex-code-mode-host",
                ]);
                const version = await run(`${root}/installed/codex`, [
                  "--version",
                ]);
                assertEquals(version.code, 0, version.stderr);
                assertEquals(version.stdout.trim(), `codex-cli ${VERSION}`);
                assertEquals(
                  (await run(`${root}/installed/codex-code-mode-host`, [
                    "--help",
                  ])).code,
                  0,
                );
              } else {
                assert(result.code !== 0, result.stdout);
                assert(
                  !installed.some((f) => f.name === "codex-code-mode-host"),
                );
                if (scenario === "missing-companion") {
                  assertStringIncludes(
                    result.stderr,
                    "Archive does not contain codex-code-mode-host-",
                  );
                } else if (scenario === "companion-download-failure") {
                  assertStringIncludes(
                    result.stderr,
                    "synthetic companion unavailable",
                  );
                } else if (scenario === "download-failure") {
                  assertStringIncludes(
                    result.stderr,
                    "synthetic download unavailable",
                  );
                } else if (scenario === "checksum-mismatch") {
                  assertStringIncludes(result.stderr, "checksum did NOT match");
                } else assertStringIncludes(result.stderr, "expected 0.180.0");
                if (
                  scenario === "download-failure" ||
                  scenario === "checksum-mismatch"
                ) {
                  assertEquals(installed.length, 0);
                } else {
                  assertEquals(installed.map((f) => f.name), ["codex"]);
                }
              }
            } finally {
              await Deno.remove(root, { recursive: true });
            }
          },
        });
      }
    }
  },
});
