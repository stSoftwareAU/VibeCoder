/**
 * setup.sh runs the credential flow of every configured provider — and only
 * those (Issue #730, part of #722).
 *
 * The reported fault: `setup.sh` probed for the `claude` CLI and prompted for
 * `CLAUDE_CODE_OAUTH_TOKEN` on a host whose `.config.json` selected Codex
 * alone, so the operator had to run `VIBE_SKIP_PREREQ_CHECK=true ./setup.sh`
 * and hand-write the configuration.
 *
 * Every test drives the real functions in the real `setup.sh` with scripted
 * stdin and asserts on what they wrote — the credential files, their
 * permissions, and the prompts the operator actually saw.
 *
 * Australian English spelling throughout (behaviour, organisation).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { setupConfigEnv } from "./support/setup_config_env.ts";
import { packageVersion } from "../lib/host_vibecoder_metadata.ts";
import { realVibecoderPath } from "./support/log_dir_program.ts";
import {
  checkCredentialPreflight,
  credentialPreflightMessage,
} from "../lib/credential_preflight.ts";
import {
  CLAUDE_PROVIDER_ID,
  CODEX_PROVIDER_ID,
  DEFAULT_AGENT_PROVIDER_ID,
  resolveAgentProvider,
} from "../lib/agent_provider.ts";

const setupPath = new URL("../../../setup.sh", import.meta.url).pathname;

/** Run one function from the real setup.sh with stdin fed and PATH set. */
async function runSetupFunction(
  tmp: string,
  call: string,
  options: {
    stdin?: string;
    path?: string;
    env?: Record<string, string>;
    configFile?: string;
  } = {},
): Promise<{ code: number; output: string }> {
  const script = `
    set -euo pipefail
    source "${setupPath}"
    ${call}
  `;
  const child = new Deno.Command("bash", {
    args: ["-c", script],
    env: {
      // No `claude` on the default PATH — the Codex host the report described.
      PATH: options.path ?? "/usr/bin:/bin",
      // These stages simulate a HOST run: the image stamp of whatever
      // container the suite happens to run inside must not decide which
      // providers setup believes are installed.
      VIBE_IMAGE_AGENT_PROVIDERS: "",
      HOME: tmp,
      TMPDIR: tmp,
      // Issue #2144: both spellings, so the host's own CONFIG_PATH cannot
      // reach setup.sh and trip its "both set and different" guard.
      ...setupConfigEnv(options.configFile ?? `${tmp}/.config.json`),
      ...options.env,
    },
    stdin: options.stdin === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  if (options.stdin !== undefined) {
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(options.stdin));
    await writer.close();
  }
  const { code, stdout, stderr } = await child.output();
  return {
    code,
    output: new TextDecoder().decode(stdout) +
      new TextDecoder().decode(stderr),
  };
}

/** POSIX permission bits of a path. */
async function modeOf(path: string): Promise<number> {
  const info = await Deno.stat(path);
  return (info.mode ?? 0) & 0o777;
}

/** True when a path exists. */
async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Assert the output carries no Claude credential prompt at all. */
function assertNoClaudePrompt(output: string): void {
  assert(!output.includes("claude setup-token"), output);
  assert(!output.includes("CLAUDE_CODE_OAUTH_TOKEN"), output);
  assert(!output.includes("sk-ant-oat01-"), output);
}

const codexCredentials = resolveAgentProvider(CODEX_PROVIDER_ID).credentials;
const claudeSubdir =
  resolveAgentProvider(CLAUDE_PROVIDER_ID).credentials.subdir;

Deno.test("interactive_credentials_flow - a Codex-only host is asked for the Codex credential, never Claude's", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const { code, output } = await runSetupFunction(
      tmp,
      `interactive_credentials_flow "" ${CODEX_PROVIDER_ID}`,
      { stdin: "sk-openai-pasted\n" },
    );
    assertEquals(code, 0, output);

    const dir = `${tmp}/.vibe-coder/credentials`;
    const file = `${dir}/${codexCredentials.subdir}/${codexCredentials.file}`;
    assertEquals(
      await Deno.readTextFile(file),
      `${codexCredentials.envVars[0]}=sk-openai-pasted\n`,
    );
    if (Deno.build.os !== "windows") {
      assertEquals(await modeOf(dir), 0o700);
      assertEquals(await modeOf(`${dir}/${codexCredentials.subdir}`), 0o700);
      assertEquals(await modeOf(file), 0o600);
    }

    // Nothing Claude-shaped was asked for, offered, or written.
    assertNoClaudePrompt(output);
    assertEquals(await exists(`${dir}/${claudeSubdir}`), false);

    // The pasted secret never reaches the scrollback.
    assert(!output.includes("sk-openai-pasted"), output);

    // Which flows ran is stated, so a misconfigured provider is visible.
    assert(
      output.includes(CODEX_PROVIDER_ID),
      `the flow names the provider it ran for: ${output}`,
    );

    // The worker's own preflight accepts what setup provisioned for Codex.
    const result = await checkCredentialPreflight({
      dir,
      env: (name: string) => name === "GH_TOKEN" ? "gho_env" : undefined,
      providers: [resolveAgentProvider(CODEX_PROVIDER_ID)],
    });
    assertEquals(
      result.failures.filter((f) => f.code === "provider-credentials-missing"),
      [],
      credentialPreflightMessage(result),
    );
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("interactive_credentials_flow - a Codex-only host with claude installed still sees no Claude prompt", async () => {
  // The gate is the configuration, not the accident of what is on PATH: a
  // host that happens to carry the claude CLI must not be pushed through the
  // Claude flow when it runs Codex.
  const tmp = await Deno.makeTempDir();
  try {
    const bin = `${tmp}/bin`;
    await Deno.mkdir(bin, { recursive: true });
    await Deno.writeTextFile(
      `${bin}/claude`,
      "#!/bin/bash\necho 'Your token: sk-ant-oat01-SHOULD_NOT_BE_USED'\n",
    );
    await Deno.chmod(`${bin}/claude`, 0o755);

    const { code, output } = await runSetupFunction(
      tmp,
      `interactive_credentials_flow "" ${CODEX_PROVIDER_ID}`,
      { stdin: "sk-openai-pasted\n", path: `${bin}:/usr/bin:/bin` },
    );
    assertEquals(code, 0, output);
    assertNoClaudePrompt(output);
    assertEquals(
      await exists(`${tmp}/.vibe-coder/credentials/${claudeSubdir}`),
      false,
    );
    assertEquals(
      await Deno.readTextFile(
        `${tmp}/.vibe-coder/credentials/${codexCredentials.subdir}/${codexCredentials.file}`,
      ),
      `${codexCredentials.envVars[0]}=sk-openai-pasted\n`,
    );
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("interactive_credentials_flow - an existing Codex credential is never overwritten", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    // Provision non-interactively first, exactly as an earlier run would.
    const provisioned = await runSetupFunction(
      tmp,
      "provision_vibe_credentials",
      { env: { VIBE_LAUNCHAGENT_OPENAI_API_KEY: "sk-openai-original" } },
    );
    assertEquals(provisioned.code, 0, provisioned.output);
    const file =
      `${tmp}/.vibe-coder/credentials/${codexCredentials.subdir}/${codexCredentials.file}`;
    const before = await Deno.readTextFile(file);

    // Empty stdin: the replace offer falls back to its default (keep).
    const { code, output } = await runSetupFunction(
      tmp,
      `interactive_credentials_flow "" ${CODEX_PROVIDER_ID}`,
      { stdin: "" },
    );
    assertEquals(code, 0, output);
    assertEquals(await Deno.readTextFile(file), before);
    if (Deno.build.os !== "windows") {
      assertEquals(await modeOf(file), 0o600);
    }
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("interactive_credentials_flow - a Claude-only host keeps today's behaviour", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const { code, output } = await runSetupFunction(
      tmp,
      `interactive_credentials_flow "" ${CLAUDE_PROVIDER_ID}`,
      { stdin: "sk-ant-oat01-pasted\n" },
    );
    assertEquals(code, 0, output);

    const dir = `${tmp}/.vibe-coder/credentials`;
    assertEquals(
      await Deno.readTextFile(`${dir}/${claudeSubdir}/provider.env`),
      "CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-pasted\n",
    );
    // The Claude recipe is intact — the operator can still mint the token
    // from the prompt alone.
    assert(output.includes("claude setup-token"), output);
    assert(/subscription/i.test(output), output);
    // And no other vendor is asked for.
    assertEquals(await exists(`${dir}/${codexCredentials.subdir}`), false);
    assert(!output.includes(codexCredentials.envVars[0]!), output);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("interactive_credentials_flow - a two-provider host runs both flows", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const { code, output } = await runSetupFunction(
      tmp,
      `interactive_credentials_flow "" ${CLAUDE_PROVIDER_ID} ${CODEX_PROVIDER_ID}`,
      { stdin: "sk-ant-oat01-pasted\nsk-openai-pasted\n" },
    );
    assertEquals(code, 0, output);

    const dir = `${tmp}/.vibe-coder/credentials`;
    assertEquals(
      await Deno.readTextFile(`${dir}/${claudeSubdir}/provider.env`),
      "CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-pasted\n",
    );
    assertEquals(
      await Deno.readTextFile(
        `${dir}/${codexCredentials.subdir}/${codexCredentials.file}`,
      ),
      `${codexCredentials.envVars[0]}=sk-openai-pasted\n`,
    );
    assert(output.includes(CLAUDE_PROVIDER_ID), output);
    assert(output.includes(CODEX_PROVIDER_ID), output);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("prompt_interactive_credentials - a run with no terminal prompts for nothing", async () => {
  // `./setup.sh < /dev/null` must complete rather than block on a paste.
  const tmp = await Deno.makeTempDir();
  try {
    const { code, output } = await runSetupFunction(
      tmp,
      `prompt_interactive_credentials ${CODEX_PROVIDER_ID}`,
    );
    assertEquals(code, 0, output);
    assertEquals(await exists(`${tmp}/.vibe-coder/credentials`), false);
    assertEquals(output.trim(), "");
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

/** A Python 3.11 or newer on the test runner's full PATH. */
async function python311(): Promise<string> {
  const found = await new Deno.Command("bash", {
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
    stderr: "null",
  }).output();
  assertEquals(found.code, 0, "these tests need Python 3.11 or newer on PATH");
  return new TextDecoder().decode(found.stdout);
}

/**
 * A host whose setup prerequisites all pass: every container runtime the
 * probe may ask for answers, `gh` is logged in, rustup and a C linker are
 * stubbed, Python 3.11+ is linked in from the runner, and the host executable
 * is already at the manifest's version, so setup's installer run builds
 * nothing. `brokenRustup` instead leaves no executable installed, a `rustc`
 * that is not the pin, and a rustup that passes the bootstrap's `--version` but
 * cannot report its default toolchain, so the installer itself fails (Issue
 * #6364).
 */
async function stubSetupHost(
  tmp: string,
  options: { brokenRustup?: boolean } = {},
): Promise<{ bin: string; hostBin: string }> {
  const bin = `${tmp}/bin`;
  await Deno.mkdir(bin, { recursive: true });
  // A container runtime that answers its probe, and a gh that is logged in.
  //
  // Hermetic by construction (Issue #1457): the prerequisite probe asks
  // for the runtime its *platform* prefers — `container system status` on
  // macOS, `docker version` / `podman version` elsewhere — and resolves it
  // on the PATH below, which ends in the host's real `/usr/bin:/bin`. With
  // only `docker` stubbed, a macOS host without Apple container failed the
  // probe (correctly — container mode has no host fallback) and this test
  // failed for a reason unrelated to the credential flow it exercises. So
  // every runtime the launchers know is stubbed here, and the result is
  // the same on a host with a runtime and on one without.
  const runtimeStubs = ["container", "docker", "podman"];
  for (const runtime of runtimeStubs) {
    await Deno.writeTextFile(`${bin}/${runtime}`, "#!/bin/bash\nexit 0\n");
  }
  await Deno.writeTextFile(
    `${bin}/gh`,
    '#!/bin/bash\nif [[ "$1 $2" == "api user" ]]; then echo worker; fi\nexit 0\n',
  );
  // The host build prerequisites (Issue #6364).
  const buildStubs = ["rustup", "cc"];
  for (const tool of buildStubs) {
    await Deno.writeTextFile(`${bin}/${tool}`, "#!/bin/bash\nexit 0\n");
  }
  const hostBin = `${tmp}/.vibe-coder/bin`;
  await Deno.mkdir(hostBin, { recursive: true });
  if (options.brokenRustup) {
    await Deno.writeTextFile(
      `${bin}/rustup`,
      [
        "#!/bin/bash",
        'if [[ "$1" == "--version" ]]; then echo "rustup 1.0.0"; exit 0; fi',
        'echo "error: rustup settings are unreadable" >&2',
        "exit 1",
        "",
      ].join("\n"),
    );
    await Deno.writeTextFile(
      `${bin}/rustc`,
      '#!/bin/bash\necho "rustc 1.0.0 (000000000 2020-01-01)"\n',
    );
    buildStubs.push("rustc");
  } else {
    const version = packageVersion(
      await Deno.readTextFile(
        new URL("../../../container/vibecoder/Cargo.toml", import.meta.url),
      ),
    );
    // The installed program at the checkout's version, so setup takes the
    // installer's fast path. The probe asks it the run mode (Issue #6367):
    // that goes to the real program.
    await Deno.writeTextFile(
      `${hostBin}/vibecoder`,
      `#!/bin/bash\nif [[ "$1" == run-mode ]]; then exec ${realVibecoderPath()} "$@"; fi\nprintf 'vibecoder ${version}\\n'\n`,
    );
    await Deno.chmod(`${hostBin}/vibecoder`, 0o755);
  }
  for (const stub of [...runtimeStubs, ...buildStubs, "gh"]) {
    await Deno.chmod(`${bin}/${stub}`, 0o755);
  }
  for (const real of ["git", "deno"]) {
    const path = real === "deno"
      ? Deno.execPath()
      : (await new Deno.Command("bash", {
        args: ["-c", "command -v git"],
        stdout: "piped",
      }).output().then((o) => new TextDecoder().decode(o.stdout).trim()));
    await Deno.symlink(path, `${bin}/${real}`);
  }
  // Python 3.11+ from the runner's own PATH, linked in, so a host whose
  // /usr/bin Python is older (macOS's 3.9) gets the same result.
  await Deno.symlink(await python311(), `${bin}/python3`);
  return { bin, hostBin };
}

Deno.test("setup.sh - a Codex-only host with no claude CLI reaches the configuration-writing stage", async () => {
  // Report item 1 of Issue #722: the prerequisite probe stopped setup dead on
  // a host with no claude CLI, so `.config.json` was never written and the
  // operator wrote it by hand. This drives the real stages `main()` runs
  // before the configuration is written, against a host that carries no
  // claude at all.
  const tmp = await Deno.makeTempDir();
  try {
    const { bin, hostBin } = await stubSetupHost(tmp);
    const config = `${tmp}/.config.json`;
    await Deno.writeTextFile(
      config,
      JSON.stringify({
        repos: ["owner/repo"],
        allowed_authors: ["operator"],
        agent_provider: CODEX_PROVIDER_ID,
      }),
    );

    // The stages main() runs before the configuration write, in order.
    const { code, output } = await runSetupFunction(
      tmp,
      [
        "bootstrap_host_vibecoder false",
        "run_setup_cli prerequisites",
        "provision_vibe_credentials",
        'providers="$(configured_agent_providers)"',
        "prompt_interactive_credentials $providers",
        "prompt_interactive_config",
        "run_setup_cli config",
      ].join("\n    "),
      {
        configFile: config,
        path: `${bin}:/usr/bin:/bin`,
        // VIBE_SKIP_AUTH_CHECK is deliberately NOT set: it would skip the
        // claude probe outright and hide the very gate under test.
        env: {
          DENO_DIR: Deno.env.get("DENO_DIR") ??
            `${Deno.env.get("HOME")}/.cache/deno`,
          // A worker container exports its own; setup must install here.
          VIBE_STATE_DIR: `${tmp}/.vibe-coder`,
        },
      },
    );
    assertEquals(code, 0, output);

    // The configuration survived a completed run — no VIBE_SKIP_PREREQ_CHECK,
    // no hand-written file.
    const written = JSON.parse(await Deno.readTextFile(config));
    assertEquals(written.agent_provider, CODEX_PROVIDER_ID);
    assertEquals(written.repos, ["owner/repo"]);

    // Setup ran the host installer, which found the version installed.
    assert(
      output.includes(
        `Host vibecoder executable installed: ${hostBin}/vibecoder`,
      ),
      output,
    );

    // And the report says which providers it probed for.
    assert(output.includes(CODEX_PROVIDER_ID), output);
    assertNoClaudePrompt(output);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("setup.sh - a host installer that fails stops setup with the installer's own reason (Issue #6364)", async () => {
  // The bootstrap's checks pass, so the failure is the installer's alone:
  // setup must exit non-zero, show the wrapper's message rather than swallow
  // it, and never report the executable installed.
  const tmp = await Deno.makeTempDir();
  try {
    const { bin, hostBin } = await stubSetupHost(tmp, { brokenRustup: true });
    const config = `${tmp}/.config.json`;
    await Deno.writeTextFile(
      config,
      JSON.stringify({
        repos: ["owner/repo"],
        allowed_authors: ["operator"],
        agent_provider: CODEX_PROVIDER_ID,
      }),
    );
    const { code, output } = await runSetupFunction(
      tmp,
      "bootstrap_host_vibecoder false",
      {
        configFile: config,
        path: `${bin}:/usr/bin:/bin`,
        env: {
          DENO_DIR: Deno.env.get("DENO_DIR") ??
            `${Deno.env.get("HOME")}/.cache/deno`,
          // A worker container exports its own; setup must install here.
          VIBE_STATE_DIR: `${tmp}/.vibe-coder`,
        },
      },
    );
    assert(code !== 0, output);
    assertStringIncludes(output, "Rust: ok");
    assertStringIncludes(output, "C linker: ok");
    assertStringIncludes(
      output,
      "vibecoder: rustup could not report its default toolchain",
    );
    assertStringIncludes(output, "rustup settings are unreadable");
    assertStringIncludes(output, "could not install the host vibecoder");
    assertEquals(output.includes("Host vibecoder executable installed"), false);
    assertEquals(await exists(`${hostBin}/vibecoder`), false);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("setup.sh - a removed run mode stops setup once the host program is installed, with the removal explained (Issue #6367)", async () => {
  // The bootstrap installs the program that resolves the setting. The probe
  // then asks it, and VIBE_RUN_MODE=native — which no .config.json validator
  // sees — still fails setup rather than waiting for the first launch.
  const tmp = await Deno.makeTempDir();
  try {
    const { bin, hostBin } = await stubSetupHost(tmp);
    const config = `${tmp}/.config.json`;
    await Deno.writeTextFile(
      config,
      JSON.stringify({
        repos: ["owner/repo"],
        allowed_authors: ["operator"],
        agent_provider: CODEX_PROVIDER_ID,
      }),
    );
    const { code, output } = await runSetupFunction(
      tmp,
      "bootstrap_host_vibecoder false && run_setup_cli prerequisites",
      {
        configFile: config,
        path: `${bin}:/usr/bin:/bin`,
        env: {
          DENO_DIR: Deno.env.get("DENO_DIR") ??
            `${Deno.env.get("HOME")}/.cache/deno`,
          VIBE_STATE_DIR: `${tmp}/.vibe-coder`,
          VIBE_RUN_MODE: "native",
        },
      },
    );
    assert(code !== 0, output);
    assertStringIncludes(
      output,
      `Host vibecoder executable installed: ${hostBin}/vibecoder`,
    );
    assertStringIncludes(
      output,
      'VIBE_RUN_MODE names the removed run mode "native"',
    );
    assertStringIncludes(output, "Issue #4");
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("provider_credential_flow - a provider with no credential row fails loudly", async () => {
  // The credential table is what makes the loop provider-agnostic; a provider
  // missing from it must stop the flow, not be skipped into a preflight
  // failure at first run.
  const tmp = await Deno.makeTempDir();
  try {
    const { code, output } = await runSetupFunction(
      tmp,
      `provider_credential_flow "$(credential_dir)" aider`,
    );
    assertEquals(code, 1, output);
    assert(output.includes("aider"), output);
    assert(output.includes("vibe_provider_credential_table"), output);
    assertEquals(await exists(`${tmp}/.vibe-coder/credentials/aider`), false);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("configured_agent_providers - an unusable selection stops setup rather than guessing", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const config = `${tmp}/.config.json`;
    await Deno.writeTextFile(config, "{ not json");
    const { code, output } = await runSetupFunction(
      tmp,
      "configured_agent_providers",
      {
        configFile: config,
        path: `${Deno.execPath().replace(/\/[^/]+$/, "")}:/usr/bin:/bin`,
        env: {
          DENO_DIR: Deno.env.get("DENO_DIR") ??
            `${Deno.env.get("HOME")}/.cache/deno`,
        },
      },
    );
    assertEquals(code, 1, output);
    // Never a provider id on stdout: the caller must not read a guess.
    assert(
      !output.split("\n").some((line) => line.trim() === CLAUDE_PROVIDER_ID),
      `no provider id may be printed for a broken configuration: ${output}`,
    );
    assert(output.includes(config), output);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("setup.sh - the default provider mirrors the registered default", async () => {
  // VIBE_DEFAULT_AGENT_PROVIDER is a shell copy of DEFAULT_AGENT_PROVIDER_ID;
  // this fails the gate if the two ever drift.
  const tmp = await Deno.makeTempDir();
  try {
    const { code, output } = await runSetupFunction(
      tmp,
      'printf "%s\\n" "$VIBE_DEFAULT_AGENT_PROVIDER"',
    );
    assertEquals(code, 0, output);
    assertEquals(output.trim(), DEFAULT_AGENT_PROVIDER_ID);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("configured_agent_providers - setup.sh reads the selection from .config.json", async () => {
  // The shell asks the Deno seam rather than parsing JSON itself, so this
  // exercises the real round trip a run makes.
  const tmp = await Deno.makeTempDir();
  try {
    const config = `${tmp}/.config.json`;
    await Deno.writeTextFile(
      config,
      JSON.stringify({
        repos: ["owner/repo"],
        agent_provider: CODEX_PROVIDER_ID,
      }),
    );
    const { code, output } = await runSetupFunction(
      tmp,
      "configured_agent_providers",
      {
        configFile: config,
        path: `${Deno.execPath().replace(/\/[^/]+$/, "")}:/usr/bin:/bin`,
        // The temporary HOME must not send Deno looking for an empty module
        // cache: keep the runner's own.
        env: {
          DENO_DIR: Deno.env.get("DENO_DIR") ??
            `${Deno.env.get("HOME")}/.cache/deno`,
        },
      },
    );
    assertEquals(code, 0, output);
    assertEquals(output.trim(), CODEX_PROVIDER_ID);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});
