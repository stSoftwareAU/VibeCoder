/**
 * Tests for the Gemini coding-agent provider (Issue #4107, parent #4102).
 *
 * Gemini is the third provider registered through the seam
 * (`worker/deno/lib/agent_provider.ts`) and, in Quorum mode, the judge rather
 * than a planner — so these tests hold the line the judging role depends on:
 * the invocation asks for machine-readable output, no other vendor's
 * credential reaches the Gemini child, and a Gemini authentication failure is
 * classified as a provider-auth failure by the shared preflight.
 *
 * Every test calls the real functions with real data.
 *
 * Australian English spelling throughout (behaviour, organisation).
 */

import {
  assert,
  assertEquals,
  assertMatch,
  assertNotEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import {
  agentProviderIds,
  CLAUDE_PROVIDER_ID,
  CODEX_PROVIDER_ID,
  DEEPSEEK_PROVIDER_ID,
  GEMINI_PROVIDER_ID,
  PROVIDER_FRAGMENT_DIR,
  resolveAgentProvider,
  resolveAgentProviderId,
} from "../lib/agent_provider.ts";
import {
  classifyCredentialFailure,
  type CredentialFailure,
} from "../lib/credential_preflight.ts";
import { CLAUDE_ENV_DENYLIST } from "../lib/claude_env.ts";
import { CODEX_ENV_DENYLIST } from "../lib/codex_env.ts";
import { DEEPSEEK_ENV_DENYLIST } from "../lib/deepseek_env.ts";
import { parseContainerManifest } from "../lib/container_manifest.ts";
import { CONTAINER_IMAGE_INPUTS } from "../lib/container_image_hash.ts";
import { buildCodexMcpConfigArgs } from "../lib/codex_executor.ts";
import { envFrom } from "./support/env_lookup.ts";

const repoRoot = new URL("../../../", import.meta.url).pathname;

/** The Gemini descriptor under test. */
const gemini = resolveAgentProvider(GEMINI_PROVIDER_ID);

// ---------------------------------------------------------------------------
// The descriptor: all four facets populated
// ---------------------------------------------------------------------------

Deno.test("gemini provider - the descriptor populates binary, credentials, environment and invocation", () => {
  assertEquals(gemini.id, "gemini");
  assertEquals(gemini.binary, "gemini");
  assert(gemini.displayName.length > 0, "the descriptor names the provider");

  assertEquals(gemini.credentials.subdir, "gemini");
  assertEquals(gemini.credentials.file, "provider.env");
  assert(
    gemini.credentials.envVars.includes("GEMINI_API_KEY"),
    "the descriptor names the Gemini credential variable",
  );
  assert(
    gemini.credentials.envVars.includes("GOOGLE_API_KEY"),
    "the descriptor names the Google credential variable",
  );
  assert(
    gemini.credentials.provisionEnvVar.startsWith("VIBE_LAUNCHAGENT_"),
    "the descriptor names the setup.sh provisioning variable",
  );

  assert(gemini.environment.secretAllowlist.includes("GEMINI_API_KEY"));
  assert(gemini.environment.denylist.length > 0);
  assertEquals(gemini.install.fragment, `${PROVIDER_FRAGMENT_DIR}/gemini.sh`);
  assert(gemini.buildInvocation({ prompt: "x" }).length > 0);
});

Deno.test("gemini provider - it is selectable by id, alongside Claude and Codex", () => {
  assert(agentProviderIds().includes(GEMINI_PROVIDER_ID));
  assertEquals(
    resolveAgentProviderId({
      configured: GEMINI_PROVIDER_ID,
      env: () => undefined,
    }),
    GEMINI_PROVIDER_ID,
  );
});

// ---------------------------------------------------------------------------
// The invocation: one non-interactive prompt, machine-readable output
// ---------------------------------------------------------------------------

Deno.test("gemini provider - the invocation is a non-interactive single-prompt run with structured output", () => {
  const args = gemini.buildInvocation({
    prompt: "PROMPT",
    model: "gemini-3-pro",
  });

  assertEquals(args, [
    "--output-format",
    "stream-json",
    "--approval-mode",
    "yolo",
    "--skip-trust",
    "--model",
    "gemini-3-pro",
    "--allowed-mcp-server-names",
    allowedNamesOf(args),
    "--prompt",
    "PROMPT",
  ]);
});

Deno.test("gemini provider - the judge's verdict is machine-readable, not scraped prose", () => {
  const args = gemini.buildInvocation({ prompt: "Pick the better plan" });
  const format = args[args.indexOf("--output-format") + 1] ?? "";

  assert(
    ["json", "stream-json"].includes(format),
    `the invocation must request a structured output mode, got "${format}"`,
  );
  // The prompt is the last argument, so the verdict text never has to be
  // recovered from an interactive terminal rendering.
  assertEquals(args.at(-2), "--prompt");
  assertEquals(args.at(-1), "Pick the better plan");
});

Deno.test("gemini provider - with no model the CLI keeps its configured default", () => {
  const args = gemini.buildInvocation({ prompt: "hello" });

  assertEquals(args, [
    "--output-format",
    "stream-json",
    "--approval-mode",
    "yolo",
    "--skip-trust",
    "--allowed-mcp-server-names",
    allowedNamesOf(args),
    "--prompt",
    "hello",
  ]);
});

Deno.test("gemini provider - a reasoning effort is not mapped to a flag the CLI does not have", () => {
  const withEffort = gemini.buildInvocation({
    prompt: "hello",
    effort: "high",
  });
  const withoutEffort = gemini.buildInvocation({ prompt: "hello" });

  // The Gemini CLI exposes no reasoning-effort option; inventing one would
  // fail the run outright, so the argument list is unchanged.
  // Only the no-MCP name differs: it is random for every run.
  const fixedName = (args: string[]) =>
    args.map((arg) => arg === allowedNamesOf(args) ? "no-mcp" : arg);
  assertEquals(fixedName(withEffort), fixedName(withoutEffort));
});

Deno.test("gemini provider - the system prompt reaches Gemini, which has no --system-prompt flag", () => {
  const guidance = "You run unattended inside a sandboxed container.";
  const args = gemini.buildInvocation({
    prompt: "Judge these two plans",
    systemPrompt: guidance,
  });

  // The sandboxed-environment guidance (Issue #4070) must reach this provider
  // too, so it is composed into the single prompt rather than dropped.
  const prompt = args.at(-1)!;
  assertStringIncludes(prompt, guidance);
  assertStringIncludes(prompt, "Judge these two plans");
  assertEquals(
    args.includes("--system-prompt"),
    false,
    "Gemini has no --system-prompt flag; passing one would fail the run",
  );
});

Deno.test("gemini provider - a disallowed-tools list is carried into the prompt, not dropped", () => {
  const args = gemini.buildInvocation({
    prompt: "Judge these two plans",
    disallowedTools: ["EnterPlanMode", "ExitPlanMode"],
  });

  const prompt = args.at(-1)!;
  assertStringIncludes(prompt, "EnterPlanMode");
  assertStringIncludes(prompt, "ExitPlanMode");
});

const SESSION_UUID = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";

Deno.test("gemini provider - promptViaStdin keeps the prompt off argv and stdinBody carries the whole composed prompt (PR #5524 review)", () => {
  const prompt = "x".repeat(200_000);
  const systemPrompt = "You run unattended inside a sandboxed container.";
  const request = {
    prompt,
    systemPrompt,
    disallowedTools: ["Bash(git push:*)"],
  };
  const viaStdin = gemini.buildInvocation({ ...request, promptViaStdin: true });
  assertEquals(viaStdin.includes("--prompt"), false);
  assertEquals(viaStdin.some((a) => a.includes("x".repeat(100))), false);
  assert(
    viaStdin.every((a) => a.length < 131_072),
    "no argv element may reach MAX_ARG_STRLEN",
  );
  const body = gemini.stdinBody!(request);
  assertStringIncludes(body, systemPrompt);
  assertStringIncludes(body, "Bash(git push:*)");
  assertStringIncludes(body, prompt);
  // A caller that does not ask for stdin still gets the prompt in argv.
  const viaArgv = gemini.buildInvocation(request);
  assertEquals(viaArgv.at(-2), "--prompt");
  assertEquals(viaArgv.at(-1), body);
});

Deno.test("gemini provider - the first phase starts a session under the worker-generated id", () => {
  const args = gemini.buildInvocation({
    prompt: "phase one",
    sessionResumeState: { sessionId: SESSION_UUID, phaseCount: 0 },
  });
  assertEquals(args[args.indexOf("--session-id") + 1], SESSION_UUID);
  assertEquals(args.includes("--resume"), false);
  assertEquals(args.slice(-2), ["--prompt", "phase one"]);
});

Deno.test("gemini provider - a later phase resumes the session Gemini reported", () => {
  const args = gemini.buildInvocation({
    prompt: "phase three",
    sessionResumeState: {
      sessionId: SESSION_UUID,
      phaseCount: 2,
      providerId: "gemini",
    },
  });
  assertEquals(args[args.indexOf("--resume") + 1], SESSION_UUID);
  assertEquals(args.includes("--session-id"), false);
  assertEquals(args.slice(-2), ["--prompt", "phase three"]);
});

Deno.test("gemini provider - a later phase recorded by another provider starts a session", () => {
  const claude = gemini.buildInvocation({
    prompt: "p",
    sessionResumeState: {
      sessionId: SESSION_UUID,
      phaseCount: 2,
      providerId: "claude",
    },
  });
  assertEquals(claude.includes("--resume"), false);
  assertEquals(claude[claude.indexOf("--session-id") + 1], SESSION_UUID);

  const codex = gemini.buildInvocation({
    prompt: "p",
    sessionResumeState: {
      sessionId: "thread-abc",
      phaseCount: 2,
      providerId: "codex",
    },
  });
  assertEquals(codex.includes("--resume"), false);
  const codexId = codex[codex.indexOf("--session-id") + 1];
  assertMatch(
    codexId!,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assertNotEquals(codexId, "thread-abc");

  const legacy = gemini.buildInvocation({
    prompt: "p",
    sessionResumeState: { sessionId: SESSION_UUID, phaseCount: 3 },
  });
  assertEquals(legacy.includes("--resume"), false);
  assertEquals(legacy[legacy.indexOf("--session-id") + 1], SESSION_UUID);
});

Deno.test("gemini provider - every state carries exactly one session flag and never resumes latest", () => {
  for (const phaseCount of [0, 1, 5]) {
    for (
      const providerId of [
        undefined,
        "claude",
        "codex",
        "deepseek",
        "gemini",
      ]
    ) {
      for (const sessionId of [SESSION_UUID, "thread-abc"]) {
        const args = gemini.buildInvocation({
          prompt: "p",
          sessionResumeState: { sessionId, phaseCount, providerId },
        });
        const label = `${phaseCount}/${providerId}/${sessionId}`;
        const resumes = args.includes("--resume");
        const starts = args.includes("--session-id");
        assertEquals(resumes !== starts, true, label);
        if (resumes) {
          assertNotEquals(args[args.indexOf("--resume") + 1], "latest", label);
        }
        assertEquals(
          resumes,
          phaseCount > 0 && providerId === "gemini",
          label,
        );
      }
    }
  }
});

Deno.test("gemini provider - a sessionless Quorum judge call carries neither session flag", () => {
  const args = gemini.buildInvocation({ prompt: "Judge these two plans" });
  assertEquals(args.includes("--session-id"), false);
  assertEquals(args.includes("--resume"), false);
});

// ---------------------------------------------------------------------------
// The run's MCP servers reach Gemini through its settings file (Issue #5343)
// ---------------------------------------------------------------------------

/** A browser run's config: the Playwright server with command, args and env. */
const BROWSER_CONFIG = JSON.stringify({
  mcpServers: {
    playwright: {
      command: "node",
      args: ["/opt/pw/cli.js", "--headless"],
      env: { PLAYWRIGHT_BROWSERS_PATH: "/opt/browsers" },
    },
  },
});

/** Writes `json` to `mcp-config.json` under `root` and returns the path. */
async function mcpConfigIn(root: string, json: string): Promise<string> {
  const path = `${root}/mcp-config.json`;
  await Deno.writeTextFile(path, json);
  return path;
}

/** The value that follows `--allowed-mcp-server-names` in an argv. */
function allowedNamesOf(args: string[]): string {
  const at = args.indexOf("--allowed-mcp-server-names");
  assert(at >= 0, `no --allowed-mcp-server-names in ${args.join(" ")}`);
  return args[at + 1]!;
}

/**
 * Writes the run's settings file under `root`, reads back what the CLI would
 * read, and removes the file again.
 */
async function settingsFileFor(
  root: string,
  mcpConfigPath?: string,
): Promise<Record<string, unknown>> {
  const prepare = gemini.prepareRunSettings;
  assert(prepare, "the Gemini descriptor writes a per-run settings file");
  const prepared = await prepare({
    disallowedTools: [],
    env: envFrom({ TMPDIR: root }),
    ...(mcpConfigPath ? { mcpConfigPath } : {}),
  });
  assert(prepared.ok, prepared.ok ? "" : prepared.error.message);
  try {
    const home = prepared.value.env.GEMINI_CLI_HOME;
    if (home === undefined) return {};
    return JSON.parse(
      await Deno.readTextFile(`${home}/.gemini/settings.json`),
    );
  } finally {
    await prepared.value.cleanup();
  }
}

Deno.test("gemini MCP servers (Issue #5343) - a browser run names playwright in argv and writes its server to the settings file", async () => {
  const root = await Deno.makeTempDir({ prefix: "gemini_mcp_5343_browser_" });
  try {
    const mcpConfigPath = await mcpConfigIn(root, BROWSER_CONFIG);
    const args = gemini.buildInvocation({ prompt: "P", mcpConfigPath });
    assertEquals(allowedNamesOf(args), "playwright");

    assertEquals(await settingsFileFor(root, mcpConfigPath), {
      mcpServers: {
        playwright: {
          command: "node",
          args: ["/opt/pw/cli.js", "--headless"],
          env: { PLAYWRIGHT_BROWSERS_PATH: "/opt/browsers" },
        },
      },
    });

    // The same JSON, as Codex receives it, carries the same command and args.
    assertEquals(buildCodexMcpConfigArgs(BROWSER_CONFIG), [
      "-c",
      'mcp_servers.playwright.command="node"',
      "-c",
      'mcp_servers.playwright.args=["/opt/pw/cli.js", "--headless"]',
      "-c",
      'mcp_servers.playwright.env={ PLAYWRIGHT_BROWSERS_PATH = "/opt/browsers" }',
    ]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("gemini MCP servers (Issue #5343) - a graft-only run loads only graft and drops alwaysLoad", async () => {
  const root = await Deno.makeTempDir({ prefix: "gemini_mcp_5343_graft_" });
  try {
    const mcpConfigPath = await mcpConfigIn(
      root,
      JSON.stringify({
        mcpServers: {
          graft: {
            command: "graft",
            args: ["serve", "--mcp"],
            env: { GRAFT_ROOT: "/w/repo" },
            alwaysLoad: true,
          },
        },
      }),
    );
    const args = gemini.buildInvocation({ prompt: "P", mcpConfigPath });
    assertEquals(allowedNamesOf(args), "graft");
    assertEquals(await settingsFileFor(root, mcpConfigPath), {
      mcpServers: {
        graft: {
          command: "graft",
          args: ["serve", "--mcp"],
          env: { GRAFT_ROOT: "/w/repo" },
        },
      },
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("gemini MCP servers (Issue #5343) - a run with no servers allows none and its settings file has no mcpServers key", async () => {
  const root = await Deno.makeTempDir({ prefix: "gemini_mcp_5343_none_" });
  try {
    const args = gemini.buildInvocation({ prompt: "P" });
    // The CLI refuses an empty name, and any fixed name could be configured by
    // the repository, so the one allowed name is unguessable (Issue #6017).
    const allowed = allowedNamesOf(args);
    assertMatch(allowed, /^no-mcp-[0-9a-f-]{36}$/);
    assert(allowed !== allowedNamesOf(gemini.buildInvocation({ prompt: "P" })));
    assertEquals(await settingsFileFor(root), {});
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("gemini MCP servers (Issue #5343) - an unsafe server name is skipped in both the settings file and argv", async () => {
  const root = await Deno.makeTempDir({ prefix: "gemini_mcp_5343_unsafe_" });
  try {
    const mcpConfigPath = await mcpConfigIn(
      root,
      JSON.stringify({
        mcpServers: {
          "bad name": { command: "bad" },
          ok: { command: "ok-cmd" },
        },
      }),
    );
    const args = gemini.buildInvocation({ prompt: "P", mcpConfigPath });
    assertEquals(allowedNamesOf(args), "ok");
    assertEquals(await settingsFileFor(root, mcpConfigPath), {
      mcpServers: { ok: { command: "ok-cmd" } },
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("gemini MCP servers (Issue #5343) - an unreadable MCP config refuses the spawn, naming the path", async () => {
  const root = await Deno.makeTempDir({ prefix: "gemini_mcp_5343_missing_" });
  try {
    const missing = `${root}/absent.json`;
    const prepare = gemini.prepareRunSettings;
    assert(prepare, "the Gemini descriptor writes a per-run settings file");
    const prepared = await prepare({
      disallowedTools: [],
      env: envFrom({ TMPDIR: root }),
      mcpConfigPath: missing,
    });
    assertEquals(prepared.ok, false);
    if (prepared.ok) return;
    assertStringIncludes(prepared.error.message, missing);
    assertStringIncludes(prepared.error.message, "No such file or directory");

    assertThrows(
      () => gemini.buildInvocation({ prompt: "P", mcpConfigPath: missing }),
      Error,
      missing,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("gemini MCP servers (Issue #5343) - a config with no usable server refuses the spawn, naming the path", async () => {
  const root = await Deno.makeTempDir({ prefix: "gemini_mcp_5343_empty_" });
  try {
    // A server with no command cannot be started by Gemini, so nothing is usable.
    const mcpConfigPath = await mcpConfigIn(
      root,
      JSON.stringify({ mcpServers: { graft: { alwaysLoad: true } } }),
    );
    const prepare = gemini.prepareRunSettings;
    assert(prepare, "the Gemini descriptor writes a per-run settings file");
    const prepared = await prepare({
      disallowedTools: [],
      env: envFrom({ TMPDIR: root }),
      mcpConfigPath,
    });
    assertEquals(prepared.ok, false);
    if (prepared.ok) return;
    assertStringIncludes(prepared.error.message, mcpConfigPath);
    assertStringIncludes(prepared.error.message, "no usable mcpServers entry");

    assertThrows(
      () => gemini.buildInvocation({ prompt: "P", mcpConfigPath }),
      Error,
      mcpConfigPath,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("gemini MCP servers (Issue #5343) - the argv and the settings file share one reader, so they refuse with the same error", async () => {
  const root = await Deno.makeTempDir({ prefix: "gemini_mcp_5343_shared_" });
  try {
    const mcpConfigPath = await mcpConfigIn(root, "not json");
    const prepare = gemini.prepareRunSettings;
    assert(prepare, "the Gemini descriptor writes a per-run settings file");
    const prepared = await prepare({
      disallowedTools: [],
      env: envFrom({ TMPDIR: root }),
      mcpConfigPath,
    });
    assertEquals(prepared.ok, false);
    if (prepared.ok) return;
    const thrown = assertThrows(
      () => gemini.buildInvocation({ prompt: "P", mcpConfigPath }),
      Error,
    );
    assertEquals(thrown.message, prepared.error.message);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// Cross-vendor credentials never cross (the denylist enforces it)
// ---------------------------------------------------------------------------

Deno.test("gemini provider - the Gemini child environment carries no Anthropic or OpenAI credential", () => {
  const env = gemini.buildChildEnv({
    PATH: "/usr/bin",
    GEMINI_API_KEY: "sk-gemini",
    GOOGLE_API_KEY: "sk-google",
    GH_TOKEN: "gho_test",
    ANTHROPIC_API_KEY: "sk-ant",
    ANTHROPIC_AUTH_TOKEN: "sk-ant-auth",
    CLAUDE_CODE_OAUTH_TOKEN: "oauth",
    OPENAI_API_KEY: "sk-openai",
    CODEX_API_KEY: "sk-codex",
    GITHUB_APP_PRIVATE_KEY_PATH: "/keys/app.pem",
    SOME_SECRET: "nope",
  });

  assertEquals(env.PATH, "/usr/bin");
  assertEquals(env.GEMINI_API_KEY, "sk-gemini");
  assertEquals(env.GOOGLE_API_KEY, "sk-google");
  assertEquals(env.GH_TOKEN, "gho_test");

  assertEquals(env.ANTHROPIC_API_KEY, undefined);
  assertEquals(env.ANTHROPIC_AUTH_TOKEN, undefined);
  assertEquals(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assertEquals(env.OPENAI_API_KEY, undefined);
  assertEquals(env.CODEX_API_KEY, undefined);
  assertEquals(env.GITHUB_APP_PRIVATE_KEY_PATH, undefined);
  assertEquals(env.SOME_SECRET, undefined);
});

Deno.test("gemini provider - the denylist names the other vendors' credentials rather than relying on shape", () => {
  for (
    const name of [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "OPENAI_API_KEY",
      "CODEX_API_KEY",
    ]
  ) {
    assert(
      gemini.environment.denylist.includes(name),
      `${name} must be denied by name, not by convention`,
    );
  }
});

Deno.test("gemini provider - and neither the Claude nor the Codex child gets a Google credential", () => {
  const parent = {
    PATH: "/usr/bin",
    ANTHROPIC_API_KEY: "sk-ant",
    OPENAI_API_KEY: "sk-openai",
    GEMINI_API_KEY: "sk-gemini",
    GOOGLE_API_KEY: "sk-google",
  };

  for (const id of [CLAUDE_PROVIDER_ID, CODEX_PROVIDER_ID]) {
    const provider = resolveAgentProvider(id);
    const env = provider.buildChildEnv(parent);
    assertEquals(env.GEMINI_API_KEY, undefined, `${id} child`);
    assertEquals(env.GOOGLE_API_KEY, undefined, `${id} child`);
    for (const name of ["GEMINI_API_KEY", "GOOGLE_API_KEY"]) {
      assert(
        provider.environment.denylist.includes(name),
        `${name} must be denied by name from the ${id} child`,
      );
    }
  }
});

Deno.test("gemini provider - the Gemini login home is denied by name to the Claude, Codex and DeepSeek children", () => {
  for (
    const list of [
      CLAUDE_ENV_DENYLIST,
      CODEX_ENV_DENYLIST,
      DEEPSEEK_ENV_DENYLIST,
    ]
  ) {
    assert(list.includes("GEMINI_CLI_HOME"));
  }
  const parents: Record<string, string>[] = [
    { PATH: "/usr/bin", GEMINI_CLI_HOME: "/state/gemini" },
    {
      PATH: "/usr/bin",
      GEMINI_CLI_HOME: "/state/gemini",
      CODEX_HOME: "/state/codex",
    },
  ];
  for (
    const id of [CLAUDE_PROVIDER_ID, CODEX_PROVIDER_ID, DEEPSEEK_PROVIDER_ID]
  ) {
    for (const parent of parents) {
      const env = resolveAgentProvider(id).buildChildEnv(parent);
      assertEquals(env.GEMINI_CLI_HOME, undefined, `${id} child`);
      assertEquals(env.PATH, "/usr/bin", `${id} child keeps PATH`);
    }
  }
});

// ---------------------------------------------------------------------------
// Authentication failures are classified and actionable
// ---------------------------------------------------------------------------

Deno.test("gemini provider - Gemini authentication failures are recognised", () => {
  assertEquals(gemini.isAuthError("Error: 401 Unauthorized"), true);
  assertEquals(
    gemini.isAuthError("API key not valid. Please pass a valid API key."),
    true,
  );
  assertEquals(
    gemini.isAuthError("Please set GEMINI_API_KEY to authenticate"),
    true,
  );
  assertEquals(gemini.isAuthError("error: cargo build failed"), false);
});

Deno.test("gemini provider - the auth message names the credential to set", () => {
  const message = gemini.authActionableMessage();
  assertStringIncludes(message, "GEMINI_API_KEY");
  assertStringIncludes(message, "Gemini");
});

Deno.test("gemini provider - a missing Gemini credential is classified as a provider-auth failure", () => {
  const failure: CredentialFailure = {
    code: "provider-credentials-missing",
    path: "/creds/gemini/provider.env",
    message:
      "Coding-agent provider authentication required: /creds/gemini/provider.env " +
      "holds no Gemini CLI credential and none of GEMINI_API_KEY/GOOGLE_API_KEY is set.",
  };

  assertEquals(classifyCredentialFailure(failure, gemini), "provider-auth");
});

// ---------------------------------------------------------------------------
// The install fragment and its pin
// ---------------------------------------------------------------------------

Deno.test("gemini provider - the fragment is pinned in container/tools.json", async () => {
  const manifest = parseContainerManifest(
    await Deno.readTextFile(`${repoRoot}container/tools.json`),
  );
  const pin = manifest.providers.find((p) => p.id === GEMINI_PROVIDER_ID);

  assert(pin, "container/tools.json pins the gemini provider");
  assertEquals(pin.binary, gemini.binary);
  assertEquals(pin.fragment, gemini.install.fragment);
  assert(
    /^\d+\.\d+\.\d+$/.test(pin.version),
    `the pin is an exact version, got "${pin.version}"`,
  );
  // The Gemini CLI ships as a pure-JavaScript bundle, so one checksum covers
  // every architecture — but it is pinned, and it is a real SHA-256.
  const digests = Object.values(pin.sha256);
  assert(digests.length > 0, "the pin carries at least one checksum");
  for (const digest of digests) {
    assert(/^[0-9a-f]{64}$/.test(digest), `not a SHA-256: ${digest}`);
  }
});

Deno.test("gemini provider - the fragment is an enumerated container-image input", () => {
  assert(
    CONTAINER_IMAGE_INPUTS.includes(`container/${gemini.install.fragment}`),
    "the fragment must change the image tag when it changes (Issue #4062)",
  );
});

Deno.test("gemini provider - the fragment verifies its download and reads its pins from the manifest", async () => {
  const fragment = await Deno.readTextFile(
    `${repoRoot}container/${gemini.install.fragment}`,
  );

  assertStringIncludes(fragment, "sha256sum -c");
  assertStringIncludes(fragment, "jq -er");
  assertEquals(
    /curl[^\n]*\|\s*(ba)?sh/.test(fragment),
    false,
    "nothing is piped into a shell",
  );
  assertEquals(
    /\$\{?version\}?/.test(fragment),
    true,
    "the download URL is built from the manifest's pinned version",
  );
  assertEquals(
    /https:[^\n"']*latest/.test(fragment),
    false,
    "no floating 'latest' URL is resolved",
  );
});

Deno.test("gemini provider - the fragment aborts when the manifest is missing", async () => {
  const result = await new Deno.Command("bash", {
    args: [`${repoRoot}container/${gemini.install.fragment}`],
    env: { AGENT_PROVIDER_MANIFEST: "/nonexistent/tools.json" },
    stdout: "piped",
    stderr: "piped",
    stdin: "null",
  }).output();

  assert(result.code !== 0, "a missing manifest must abort the build");
  assertStringIncludes(new TextDecoder().decode(result.stderr), "Manifest");
});

Deno.test("gemini provider - the fragment aborts when the provider is not pinned", async () => {
  const dir = await Deno.makeTempDir({ prefix: "vibe-gemini-pin-" });
  try {
    const manifest = `${dir}/tools.json`;
    await Deno.writeTextFile(
      manifest,
      JSON.stringify({ providers: [{ id: "claude", version: "1.0.0" }] }),
    );

    const result = await new Deno.Command("bash", {
      args: [`${repoRoot}container/${gemini.install.fragment}`],
      env: { AGENT_PROVIDER_MANIFEST: manifest },
      stdout: "piped",
      stderr: "piped",
      stdin: "null",
    }).output();

    assert(result.code !== 0, "an unpinned provider must abort the build");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("gemini provider - the fragment aborts when the pin carries no checksum", async () => {
  const dir = await Deno.makeTempDir({ prefix: "vibe-gemini-sha-" });
  try {
    const manifest = `${dir}/tools.json`;
    await Deno.writeTextFile(
      manifest,
      JSON.stringify({
        providers: [{
          id: "gemini",
          binary: "gemini",
          fragment: "providers/gemini.sh",
          version: "0.0.1",
        }],
      }),
    );

    const result = await new Deno.Command("bash", {
      args: [`${repoRoot}container/${gemini.install.fragment}`],
      env: { AGENT_PROVIDER_MANIFEST: manifest },
      stdout: "piped",
      stderr: "piped",
      stdin: "null",
    }).output();

    // Nothing is downloaded before the checksum is known, so an unverifiable
    // pin stops the build rather than installing unverified bytes.
    assert(result.code !== 0, "a pin with no checksum must abort the build");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
