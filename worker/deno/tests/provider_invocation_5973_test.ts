/** Filesystem and namespace evidence are deliberately tested separately. */
import { fakeClock } from "./support/fake_clock.ts";
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { providerInvocationFixture } from "./support/provider_invocation_fixture.ts";
import { agentProviderIds } from "../lib/agent_provider.ts";
import { buildContainerLaunchPlan } from "../lib/container_launch.ts";
import {
  descriptorFor,
  launchInputs,
} from "./support/container_launch_fixture.ts";
import {
  initialiseCodexHome,
  resolveCodexAuthMode,
} from "../lib/codex_auth_mode.ts";
import {
  initialiseGeminiHome,
  resolveGeminiAuthMode,
} from "../lib/gemini_auth.ts";
import {
  maskedAgentSpawn,
  probeAgentCredentialMask,
} from "../lib/agent_credential_mask.ts";
import {
  PROVIDER_SESSION_MAX_AGE_DAYS,
  sweepProviderInvocationState,
} from "../lib/provider_invocation.ts";
import { resolveOwnUid } from "../lib/private_cache_dir.ts";
import { runClaudeWithTimeout } from "../lib/claude_runner.ts";
import { withAgentStub } from "./support/agent_stub.ts";
import { writeGeminiRunSettings } from "../lib/gemini_settings.ts";

const SESSION = "12345678-1234-4234-8234-123456789abc";

Deno.test("Issue #5973: supported launch plans retain containment and each selected provider gets private material", async () => {
  const fixture = await providerInvocationFixture();
  try {
    for (const runtime of ["docker", "podman", "apple-container"] as const) {
      const plan = buildContainerLaunchPlan({
        ...launchInputs(`${fixture.dir}/credentials`),
        descriptor: descriptorFor(runtime),
      });
      assert(
        plan.runArgs.includes("--network"),
        "the configured network boundary remains in the plan",
      );
      if (runtime !== "apple-container") {
        assert(plan.runArgs.includes("--read-only"));
        assert(plan.runArgs.includes("no-new-privileges"));
      }
      for (const provider of agentProviderIds()) {
        const run = await fixture.prepare(provider);
        try {
          assert(
            run.invocation.masks.includes(
              `${fixture.parent.HOME}/.vibe-coder/credentials`,
            ),
          );
          assertEquals(
            run.invocation.rootMask.keep,
            run.config.replace(/\/config$/, ""),
          );
          const secrets = Object.values(run.child).filter((value) =>
            value.startsWith("synthetic-selected-")
          );
          assertEquals([...new Set(secrets)], [
            `synthetic-selected-${provider}`,
          ]);
          // Harmless real operation: the selected credential is usable and state is writable.
          await Deno.writeTextFile(`${run.config}/operation.txt`, secrets[0]!);
          assertEquals(
            await Deno.readTextFile(`${run.config}/operation.txt`),
            `synthetic-selected-${provider}`,
          );
        } finally {
          await run.invocation.finish();
        }
        await assertRejects(() => Deno.stat(run.config), Deno.errors.NotFound);
      }
    }
    assertThrows(
      () =>
        buildContainerLaunchPlan({
          ...launchInputs(`${fixture.dir}/credentials`),
          volumes: {
            work: "same",
            approvalState: "approval",
            agentState: "same",
          },
        }),
      Error,
      "volumes must be distinct",
    );
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("Issue #5973: concurrent invocations, provider changes and restart copy only the selected session", async () => {
  const fixture = await providerInvocationFixture();
  try {
    const first = await fixture.prepare("claude", SESSION);
    const second = await fixture.prepare("codex");
    assertNotEquals(first.config, second.config);
    await first.invocation.started();
    await second.invocation.started();
    await Deno.mkdir(`${first.config}/projects`);
    await Deno.writeTextFile(
      `${first.config}/projects/${SESSION}.jsonl`,
      "selected-conversation",
    );
    await Deno.writeTextFile(
      `${first.config}/settings.json`,
      "untrusted-settings",
    );
    await Deno.writeTextFile(
      `${second.config}/other-run.txt`,
      "concurrent-work",
    );
    await first.invocation.finish(SESSION);
    await assertRejects(() => Deno.stat(first.config), Deno.errors.NotFound);
    assertEquals(
      await Deno.readTextFile(`${second.config}/other-run.txt`),
      "concurrent-work",
    );
    const resumed = await fixture.prepare("claude", SESSION);
    assertNotEquals(resumed.config, first.config);
    assertEquals(
      await Deno.readTextFile(`${resumed.config}/projects/${SESSION}.jsonl`),
      "selected-conversation",
    );
    await assertRejects(
      () => Deno.stat(`${resumed.config}/settings.json`),
      Deno.errors.NotFound,
    );
    const switched = await fixture.prepare("deepseek", SESSION);
    await assertRejects(
      () => Deno.stat(`${switched.config}/projects`),
      Deno.errors.NotFound,
    );
    await resumed.invocation.finish();
    await switched.invocation.finish();
    await second.invocation.finish();
    await assertRejects(() => Deno.stat(second.config), Deno.errors.NotFound);
    fixture.parent.CLAUDE_CODE_OAUTH_TOKEN = "synthetic-different-account";
    const changedAccount = await fixture.prepare("claude", SESSION);
    await assertRejects(
      () => Deno.stat(`${changedAccount.config}/projects`),
      Deno.errors.NotFound,
    );
    await changedAccount.invocation.finish();
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("Issue #5973: selected subscription refresh survives cleanup and a concurrent older copy cannot overwrite it", async () => {
  const fixture = await providerInvocationFixture();
  try {
    const seed = `${fixture.dir}/seed`;
    await Deno.mkdir(seed);
    const original = {
      auth_mode: "chatgpt",
      tokens: {
        access_token: "synthetic-access",
        refresh_token: "synthetic-refresh",
        account_id: "selected-account",
      },
    };
    await Deno.writeTextFile(`${seed}/auth.json`, JSON.stringify(original), {
      mode: 0o600,
    });
    fixture.parent.CODEX_HOME = `${fixture.dir}/codex-login`;
    await initialiseCodexHome(seed, fixture.env);
    const first = await fixture.prepare("codex");
    const second = await fixture.prepare("codex");
    assertEquals(
      resolveCodexAuthMode(first.config, () => undefined).mode,
      "chatgpt",
    );
    assertEquals(first.child.OPENAI_API_KEY, undefined);
    await first.invocation.started();
    await second.invocation.started();
    const refreshed = {
      ...original,
      tokens: {
        ...original.tokens,
        access_token: "synthetic-new-access",
        refresh_token: "synthetic-new-refresh",
      },
    };
    await Deno.writeTextFile(
      `${first.config}/auth.json`,
      JSON.stringify(refreshed),
    );
    await first.invocation.finish();
    await Deno.writeTextFile(
      `${second.config}/auth.json`,
      JSON.stringify({
        ...original,
        tokens: { ...original.tokens, access_token: "synthetic-stale-refresh" },
      }),
    );
    await second.invocation.finish();
    assertEquals(
      JSON.parse(
        await Deno.readTextFile(`${fixture.parent.CODEX_HOME}/auth.json`),
      ),
      refreshed,
    );
    await assertRejects(() => Deno.stat(first.config), Deno.errors.NotFound);
    const retry = await fixture.prepare("codex");
    assertEquals(
      JSON.parse(await Deno.readTextFile(`${retry.config}/auth.json`)),
      refreshed,
    );
    await retry.invocation.finish();
    const refused = await fixture.prepare("codex");
    await refused.invocation.started();
    await Deno.writeTextFile(
      `${refused.config}/auth.json`,
      JSON.stringify({
        ...refreshed,
        tokens: { ...refreshed.tokens, account_id: "unselected-account" },
      }),
    );
    await assertRejects(
      () => refused.invocation.finish(),
      Error,
      "refresh changed the selected account",
    );
    assertEquals(
      JSON.parse(
        await Deno.readTextFile(`${fixture.parent.CODEX_HOME}/auth.json`),
      ),
      refreshed,
    );
    await assertRejects(() => Deno.stat(refused.config), Deno.errors.NotFound);
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("Issue #5973: Gemini login and conversation survive a private invocation without an API fallback", async () => {
  const fixture = await providerInvocationFixture();
  try {
    const seed = `${fixture.dir}/seed`;
    await Deno.mkdir(seed);
    await Deno.writeTextFile(
      `${seed}/oauth_creds.json`,
      JSON.stringify({ refresh_token: "synthetic-google-refresh" }),
      { mode: 0o600 },
    );
    fixture.parent.GEMINI_CLI_HOME = `${fixture.dir}/google-login`;
    await initialiseGeminiHome(seed, fixture.env);
    const run = await fixture.prepare("gemini", SESSION);
    assertEquals(resolveGeminiAuthMode(run.config).mode, "login");
    assertEquals(run.child.GEMINI_API_KEY, undefined);
    await run.invocation.started();
    await Deno.mkdir(`${run.config}/.gemini/tmp/repo/chats`, {
      recursive: true,
    });
    await Deno.writeTextFile(
      `${run.config}/.gemini/tmp/repo/chats/session.json`,
      "selected-google-conversation",
    );
    await run.invocation.finish(SESSION);
    const retry = await fixture.prepare("gemini", SESSION);
    assertEquals(
      await Deno.readTextFile(
        `${retry.config}/.gemini/tmp/repo/chats/session.json`,
      ),
      "selected-google-conversation",
    );
    assertEquals(resolveGeminiAuthMode(retry.config).mode, "login");
    await retry.invocation.finish();
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("Issue #6017: Gemini's MCP home sits on the private invocation, for an API key and a login alike", async () => {
  for (const login of [false, true]) {
    const fixture = await providerInvocationFixture();
    try {
      if (login) {
        const seed = `${fixture.dir}/seed`;
        await Deno.mkdir(seed);
        await Deno.writeTextFile(
          `${seed}/oauth_creds.json`,
          JSON.stringify({ refresh_token: "synthetic-google-refresh" }),
          { mode: 0o600 },
        );
        fixture.parent.GEMINI_CLI_HOME = `${fixture.dir}/google-login`;
        await initialiseGeminiHome(seed, fixture.env);
      }
      const mcpConfigPath = `${fixture.dir}/mcp.json`;
      await Deno.writeTextFile(
        mcpConfigPath,
        JSON.stringify({ mcpServers: { graft: { command: "graft" } } }),
      );
      const run = await fixture.prepare("gemini", SESSION);
      const settings = await writeGeminiRunSettings({
        disallowedTools: [],
        env: (name) => name === "TMPDIR" ? fixture.dir : undefined,
        mcpConfigPath,
        childEnv: run.child,
      });
      assert(settings.ok, settings.ok ? "" : settings.error.message);
      const home = `${settings.value.env.GEMINI_CLI_HOME}/.gemini`;
      assertEquals(
        JSON.parse(await Deno.readTextFile(`${home}/settings.json`)).mcpServers,
        { graft: { command: "graft" } },
      );
      if (login) {
        assertEquals(
          await Deno.realPath(`${home}/oauth_creds.json`),
          `${run.config}/.gemini/oauth_creds.json`,
        );
      }
      await run.invocation.started();
      await Deno.mkdir(`${home}/tmp/repo/chats`, { recursive: true });
      await Deno.writeTextFile(
        `${home}/tmp/repo/chats/session.json`,
        "mcp-conversation",
      );
      await run.invocation.finish(SESSION);
      await settings.value.cleanup();

      const retry = await fixture.prepare("gemini", SESSION);
      assertEquals(
        await Deno.readTextFile(
          `${retry.config}/.gemini/tmp/repo/chats/session.json`,
        ),
        "mcp-conversation",
      );
      await retry.invocation.finish();
    } finally {
      await fixture.cleanup();
    }
  }
});

Deno.test("Issue #5973: enclosing and symlinked state paths refuse isolation without deleting the source", async () => {
  const fixture = await providerInvocationFixture();
  try {
    fixture.parent.CODEX_HOME = fixture.dir;
    await assertRejects(
      () => fixture.prepare("claude"),
      Error,
      "hide the checkout",
    );
    if (Deno.build.os !== "windows") {
      const alias = `${fixture.dir}/alias`;
      await Deno.symlink(fixture.dir, alias);
      fixture.parent.CODEX_HOME = `${fixture.dir}/missing/../alias`;
      await assertRejects(
        () => fixture.prepare("claude"),
        Error,
        "hide the checkout",
      );
      delete fixture.parent.CODEX_HOME;
      const run = await fixture.prepare("claude", SESSION);
      await run.invocation.started();
      await Deno.remove(run.config, { recursive: true });
      await Deno.symlink(fixture.parent.WORK_DIR!, run.config);
      await Deno.writeTextFile(
        `${fixture.parent.WORK_DIR}/retain.txt`,
        "retained-work",
      );
      await assertRejects(
        () => run.invocation.finish(),
        Error,
        "state aliases another path",
      );
      assertEquals(
        await Deno.readTextFile(`${fixture.parent.WORK_DIR}/retain.txt`),
        "retained-work",
      );
    }
    delete fixture.parent.CODEX_HOME;
    const allowed = await fixture.prepare("claude");
    await allowed.invocation.finish();
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("Issue #5973: legacy shared state is retained outside the invocation and ambiguous credentials fail closed", async () => {
  const fixture = await providerInvocationFixture();
  try {
    const legacy =
      `${fixture.parent.WORK_DIR}-agent-state/claude-config/projects`;
    await Deno.mkdir(legacy, { recursive: true });
    await Deno.writeTextFile(`${legacy}/unselected.jsonl`, "synthetic-old-run");
    fixture.parent.CODEX_HOME = "relative-home";
    await assertRejects(
      () => fixture.prepare("codex"),
      Error,
      "provider state path is not absolute",
    );
    delete fixture.parent.CODEX_HOME;
    fixture.parent.CODEX_API_KEY = "synthetic-second-codex-account";
    await assertRejects(
      () => fixture.prepare("codex"),
      Error,
      "ambiguous credentials",
    );
    delete fixture.parent.CODEX_API_KEY;
    const run = await fixture.prepare("codex");
    await assertRejects(
      () => Deno.stat(`${run.config}/projects`),
      Deno.errors.NotFound,
    );
    assertEquals(
      await Deno.readTextFile(`${legacy}/unselected.jsonl`),
      "synthetic-old-run",
    );
    await run.invocation.finish();
    assertEquals(
      (await Array.fromAsync(
        Deno.readDir(`${fixture.parent.WORK_DIR}-agent-state`),
      )).map((entry) => entry.name),
      ["claude-config"],
    );
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("Issue #5973: restart recovers only its selected session and refreshed subscription from interrupted private state", async () => {
  const fixture = await providerInvocationFixture();
  try {
    const seed = `${fixture.dir}/seed`;
    await Deno.mkdir(seed);
    const original = {
      auth_mode: "chatgpt",
      tokens: {
        access_token: "synthetic-access",
        refresh_token: "synthetic-refresh",
        account_id: "selected-account",
      },
    };
    await Deno.writeTextFile(`${seed}/auth.json`, JSON.stringify(original), {
      mode: 0o600,
    });
    fixture.parent.CODEX_HOME = `${fixture.dir}/codex-login`;
    await initialiseCodexHome(seed, fixture.env);
    const interrupted = await fixture.prepare("codex", SESSION);
    await interrupted.invocation.started();
    const updated = {
      ...original,
      tokens: {
        ...original.tokens,
        access_token: "synthetic-interrupted-refresh",
      },
    };
    await Deno.writeTextFile(
      `${interrupted.config}/auth.json`,
      JSON.stringify(updated),
    );
    await Deno.mkdir(`${interrupted.config}/sessions`);
    await Deno.writeTextFile(
      `${interrupted.config}/sessions/rollout.jsonl`,
      "retained-conversation",
    );
    const restarted = await fixture.prepare("codex", SESSION);
    assertNotEquals(restarted.config, interrupted.config);
    assertEquals(
      JSON.parse(await Deno.readTextFile(`${restarted.config}/auth.json`)),
      updated,
    );
    assertEquals(
      await Deno.readTextFile(`${restarted.config}/sessions/rollout.jsonl`),
      "retained-conversation",
    );
    // A new invocation does not delete material another invocation may still own.
    assertEquals(
      JSON.parse(await Deno.readTextFile(`${interrupted.config}/auth.json`)),
      updated,
    );
    await restarted.invocation.started();
    await restarted.invocation.finish(SESSION);
    assertEquals(
      await Deno.readTextFile(
        `${fixture.parent.CODEX_HOME}/sessions/rollout.jsonl`,
      ),
      "retained-conversation",
    );
    await interrupted.invocation.finish(SESSION);
  } finally {
    await fixture.cleanup();
  }
});

/** A durable Codex login, and a rewrite of a run's copy as its CLI would. */
async function codexLoginFixture() {
  const fixture = await providerInvocationFixture();
  const seed = `${fixture.dir}/seed`;
  const login = (refresh: string, account = "selected-account") => ({
    auth_mode: "chatgpt",
    tokens: {
      access_token: `access-for-${refresh}`,
      refresh_token: refresh,
      account_id: account,
    },
  });
  await Deno.mkdir(seed);
  await Deno.writeTextFile(
    `${seed}/auth.json`,
    JSON.stringify(login("synthetic-first")),
    { mode: 0o600 },
  );
  fixture.parent.CODEX_HOME = `${fixture.dir}/codex-login`;
  await initialiseCodexHome(seed, fixture.env);
  const read = async (home: string) =>
    JSON.parse(await Deno.readTextFile(`${home}/auth.json`));
  return {
    fixture,
    login,
    read,
    durable: () => read(fixture.parent.CODEX_HOME!),
    refresh: (home: string, refresh: string, account?: string) =>
      Deno.writeTextFile(
        `${home}/auth.json`,
        JSON.stringify(login(refresh, account)),
      ),
    sweep: () => sweepProviderInvocationState(fixture.parent.WORK_DIR!),
  };
}

Deno.test("Issue #5973: the start-up sweep recovers a login refreshed by a killed run that no session names", async () => {
  const { fixture, login, read, durable, refresh, sweep } =
    await codexLoginFixture();
  try {
    const killed = await fixture.prepare("codex");
    await killed.invocation.started();
    await refresh(killed.config, "synthetic-second");
    await sweep();
    assertEquals(await durable(), login("synthetic-second"));
    await assertRejects(() => Deno.stat(killed.config), Deno.errors.NotFound);
    const next = await fixture.prepare("codex");
    assertEquals(await read(next.config), login("synthetic-second"));
    await next.invocation.finish();
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("Issue #5973: a killed run's refresh reaches a run for a different session, before and after the sweep", async () => {
  for (const swept of [false, true]) {
    const { fixture, login, read, durable, refresh, sweep } =
      await codexLoginFixture();
    try {
      const killed = await fixture.prepare("codex", SESSION);
      await killed.invocation.started();
      await refresh(killed.config, "synthetic-second");
      await Deno.mkdir(`${killed.config}/sessions`);
      await Deno.writeTextFile(
        `${killed.config}/sessions/rollout.jsonl`,
        "retained-conversation",
      );
      if (swept) {
        await sweep();
        await assertRejects(
          () => Deno.stat(`${killed.config}/auth.json`),
          Deno.errors.NotFound,
          undefined,
          "a recovered login must not stay beside the resumable session",
        );
      }
      const other = await fixture.prepare(
        "codex",
        "87654321-4321-4321-8321-cba987654321",
      );
      assertEquals(await read(other.config), login("synthetic-second"));
      assertEquals(await durable(), login("synthetic-second"));
      await other.invocation.started();
      await refresh(other.config, "synthetic-third");
      await other.invocation.finish();
      // The older copy must not replace the newer login when it is resumed.
      const resumed = await fixture.prepare("codex", SESSION);
      assertEquals(await read(resumed.config), login("synthetic-third"));
      assertEquals(await durable(), login("synthetic-third"));
      assertEquals(
        await Deno.readTextFile(`${resumed.config}/sessions/rollout.jsonl`),
        "retained-conversation",
      );
      await resumed.invocation.finish();
    } finally {
      await fixture.cleanup();
    }
  }
});

Deno.test("Issue #5973: recovery publishes a live run's refresh without losing its later one", async () => {
  const { fixture, login, durable, refresh } = await codexLoginFixture();
  try {
    const live = await fixture.prepare("codex");
    await live.invocation.started();
    await refresh(live.config, "synthetic-second");
    const other = await fixture.prepare("codex");
    assertEquals(await durable(), login("synthetic-second"));
    await refresh(live.config, "synthetic-third");
    await live.invocation.finish();
    assertEquals(await durable(), login("synthetic-third"));
    await other.invocation.finish();
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("Issue #5973: recovery refuses another account or an aliased login, and keeps a refresh it could not write", async () => {
  const { fixture, login, durable, refresh, sweep } = await codexLoginFixture();
  try {
    const changed = await fixture.prepare("codex");
    await changed.invocation.started();
    await refresh(changed.config, "synthetic-other", "unselected-account");
    await sweep();
    assertEquals(await durable(), login("synthetic-first"));
    await assertRejects(() => Deno.stat(changed.config), Deno.errors.NotFound);

    if (Deno.build.os !== "windows") {
      const aliased = await fixture.prepare("codex");
      await aliased.invocation.started();
      const outside = `${fixture.dir}/outside.json`;
      await Deno.writeTextFile(outside, JSON.stringify(login("synthetic-out")));
      await Deno.remove(`${aliased.config}/auth.json`);
      await Deno.symlink(outside, `${aliased.config}/auth.json`);
      await sweep();
      assertEquals(await durable(), login("synthetic-first"));
      assertEquals(
        JSON.parse(await Deno.readTextFile(outside)),
        login("synthetic-out"),
      );
      await assertRejects(
        () => Deno.stat(aliased.config),
        Deno.errors.NotFound,
      );
    }

    const killed = await fixture.prepare("codex");
    await killed.invocation.started();
    await refresh(killed.config, "synthetic-second");
    if (Deno.build.os !== "windows") {
      // The durable home cannot be written on this start.
      await Deno.chmod(fixture.parent.CODEX_HOME!, 0o500);
      await sweep();
      assertEquals(await durable(), login("synthetic-first"));
      await Deno.stat(killed.config);
      await Deno.chmod(fixture.parent.CODEX_HOME!, 0o700);
    }
    await sweep();
    assertEquals(await durable(), login("synthetic-second"));
    await assertRejects(() => Deno.stat(killed.config), Deno.errors.NotFound);
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("Issue #5973: a failed recovery-index write removes only its temporary invocation and incomplete snapshot", async () => {
  const fixture = await providerInvocationFixture();
  try {
    const run = await fixture.prepare("claude", SESSION);
    const root = run.invocation.rootMask.root;
    await Deno.writeTextFile(`${root}/sessions-v1`, "retained-obstruction");
    await assertRejects(
      () => run.invocation.started(),
      Deno.errors.AlreadyExists,
    );
    await assertRejects(
      () => run.invocation.finish(),
      Deno.errors.AlreadyExists,
    );
    assertEquals(
      (await Array.fromAsync(Deno.readDir(root))).map((entry) => entry.name),
      ["sessions-v1"],
    );
    assertEquals(
      await Deno.readTextFile(`${root}/sessions-v1`),
      "retained-obstruction",
    );
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("Issue #5973: an unselected subscription login alias is hidden at its canonical target", async () => {
  if (Deno.build.os === "windows") return; // Unix credential links are the case under test.
  const fixture = await providerInvocationFixture();
  try {
    const home = `${fixture.dir}/codex-state`;
    const target = `${fixture.dir}/outside-auth.json`;
    const targetText = JSON.stringify({
      auth_mode: "chatgpt",
      tokens: {
        access_token: "synthetic-unselected-access",
        refresh_token: "synthetic-unselected-refresh",
        account_id: "unselected-account",
      },
    });
    await Deno.mkdir(home);
    await Deno.writeTextFile(target, targetText);
    await Deno.symlink(target, `${home}/auth.json`);
    assertEquals(resolveCodexAuthMode(home, () => undefined).mode, "chatgpt");
    fixture.parent.CODEX_HOME = `${fixture.dir}/missing/../codex-state`;
    const run = await fixture.prepare("claude");
    try {
      assert(
        run.invocation.masks.includes(target),
        "the unselected login must also be hidden through its external target",
      );
      assertEquals(run.child.CODEX_HOME, undefined);
    } finally {
      await run.invocation.finish();
    }
    assertEquals(await Deno.readTextFile(target), targetText);
    await Deno.remove(target);
    await assertRejects(
      () => fixture.prepare("claude"),
      Error,
      "cannot canonicalise a dangling path alias",
    );
    await Deno.writeTextFile(target, targetText);
    await Deno.remove(`${home}/auth.json`);
    await Deno.link(target, `${home}/auth.json`);
    await assertRejects(
      () => fixture.prepare("claude"),
      Error,
      "provider login has multiple links",
    );
    assertEquals(await Deno.readTextFile(target), targetText);
    await Deno.remove(`${home}/auth.json`);
    await Deno.writeTextFile(`${home}/auth.json`, targetText);
    const allowed = await fixture.prepare("claude");
    await allowed.invocation.finish();
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("Issue #5973: Gemini can keep its subscription under HOME while only its CLI state is hidden", async () => {
  const fixture = await providerInvocationFixture();
  try {
    fixture.parent.WORK_DIR = `${fixture.parent.HOME}/work`;
    await Deno.mkdir(fixture.parent.WORK_DIR);
    const seed = `${fixture.dir}/seed`;
    await Deno.mkdir(seed);
    await Deno.writeTextFile(
      `${seed}/oauth_creds.json`,
      JSON.stringify({ refresh_token: "synthetic-google-home-refresh" }),
      { mode: 0o600 },
    );
    fixture.parent.GEMINI_CLI_HOME = fixture.parent.HOME!;
    await initialiseGeminiHome(seed, fixture.env);
    const run = await fixture.prepare("gemini");
    try {
      assertEquals(resolveGeminiAuthMode(run.config).mode, "login");
      assert(run.invocation.masks.includes(`${fixture.parent.HOME}/.gemini`));
      assertEquals(run.invocation.masks.includes(fixture.parent.HOME!), false);
    } finally {
      await run.invocation.finish();
    }
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("Issue #5973: a resumed session keeps one snapshot, and the start-up sweep removes only state no index names", async () => {
  const fixture = await providerInvocationFixture();
  try {
    const root = `${fixture.parent.WORK_DIR}-agent-state`;
    const names = async () =>
      (await Array.fromAsync(Deno.readDir(root))).map((entry) => entry.name);
    const snapshots = async () =>
      (await names()).filter((name) => name.startsWith("session-"));
    const saveTurn = async (turn: string) => {
      const run = await fixture.prepare("claude", SESSION);
      await run.invocation.started();
      await Deno.mkdir(`${run.config}/projects`, { recursive: true });
      await Deno.writeTextFile(
        `${run.config}/projects/${SESSION}.jsonl`,
        turn,
        { append: true },
      );
      await Deno.mkdir(`${run.config}/sessions`);
      await Deno.writeTextFile(`${run.config}/sessions/4242.json`, "{}");
      await run.invocation.finish(SESSION);
    };
    await saveTurn("one\n");
    const firstSnapshot = await snapshots();
    assertEquals(firstSnapshot.length, 1);
    await saveTurn("two\n");
    const kept = await snapshots();
    assertEquals(kept.length, 1, "the superseded snapshot must be removed");
    assertNotEquals(kept, firstSnapshot);

    // A run killed before its own cleanup leaves its login material behind.
    const killed = await fixture.prepare("codex");
    await killed.invocation.started();
    await Deno.mkdir(`${root}/claude-config`);
    const now = Date.now();
    await sweepProviderInvocationState(fixture.parent.WORK_DIR!, now);
    assertEquals(
      (await names()).sort(),
      ["claude-config", "sessions-v1", ...kept].sort(),
    );
    const resumed = await fixture.prepare("claude", SESSION);
    assertEquals(
      await Deno.readTextFile(`${resumed.config}/projects/${SESSION}.jsonl`),
      "one\ntwo\n",
    );
    await assertRejects(
      () => Deno.stat(`${resumed.config}/sessions`),
      Deno.errors.NotFound,
      undefined,
      "records keyed by PID must not reach a later run",
    );
    await resumed.invocation.finish();

    const day = 86_400_000;
    await sweepProviderInvocationState(
      fixture.parent.WORK_DIR!,
      now + (PROVIDER_SESSION_MAX_AGE_DAYS + 1) * day,
    );
    assertEquals((await names()).sort(), ["claude-config", "sessions-v1"]);
    assertEquals(
      await Array.fromAsync(Deno.readDir(`${root}/sessions-v1`)),
      [],
    );
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("Issue #5973: private namespaces hide unselected providers, concurrent state and the worker process", async (t) => {
  const fixture = await providerInvocationFixture();
  try {
    const first = await fixture.prepare("claude");
    const second = await fixture.prepare("codex");
    const pool = `${fixture.parent.HOME}/.vibe-coder/credentials`;
    await Deno.mkdir(pool, { recursive: true });
    await Deno.writeTextFile(`${pool}/unselected`, "synthetic-unselected");
    await Deno.writeTextFile(
      `${second.config}/other-run`,
      "synthetic-other-state",
    );
    const probe = await probeAgentCredentialMask(
      first.invocation.masks,
      resolveOwnUid(),
      "unshare",
      [first.invocation.rootMask],
      Deno.pid,
    );
    if (!probe.ok) {
      console.warn(
        `NOT CHECKED: runtime namespace enforcement: ${probe.reason}`,
      );
    }
    await t.step({
      name: "real namespace selected access and bypass refusal",
      ignore: !probe.ok,
      async fn() {
        const spawn = maskedAgentSpawn(
          "/bin/sh",
          [
            "-c",
            'test "$CLAUDE_CODE_OAUTH_TOKEN" = synthetic-selected-claude && test ! -r "$1/unselected" && test ! -r "$2/other-run" && ! head -c 1 "/proc/$3/environ" && ! ls "/proc/$3/root/" && printf harmless-selected-operation',
            "check",
            pool,
            second.config,
            String(Deno.pid),
          ],
          first.invocation.masks,
          "unshare",
          [first.invocation.rootMask],
        );
        const output = await new Deno.Command(spawn.binary, {
          args: spawn.args,
          clearEnv: true,
          env: first.child,
          stdin: "null",
          stdout: "piped",
          stderr: "piped",
        }).output();
        assertEquals(output.code, 0, new TextDecoder().decode(output.stderr));
        assertEquals(
          new TextDecoder().decode(output.stdout),
          "harmless-selected-operation",
        );
        await withAgentStub(
          'test "$CLAUDE_CODE_OAUTH_TOKEN" = synthetic-selected-claude && test -d "$CLAUDE_CONFIG_DIR" && printf \'{"type":"result","result":"harmless-runner-operation"}\\n\'',
          async (stub) => {
            const result = await runClaudeWithTimeout({
              clock: fakeClock(),
              prompt: "harmless operation",
              agentProvider: "claude",
              agentBinaryPath: stub.path,
              parentEnv: fixture.parent,
              env: fixture.env,
              workDir: fixture.parent.WORK_DIR,
              timeoutSeconds: 60,
            });
            assert(result.ok);
            assertEquals(result.value.exitCode, 0);
            assertEquals(result.value.output, "harmless-runner-operation");
          },
        );
        // Issue #6017: the runner isolates Gemini before it writes the MCP home.
        await withAgentStub(
          'cp "$GEMINI_CLI_HOME/.gemini/settings.json" "$(dirname "$0")/settings.json"; printf \'{"type":"message","role":"assistant","content":"ok"}\\n{"type":"result","status":"success"}\\n\'',
          async (stub) => {
            const result = await runClaudeWithTimeout({
              clock: fakeClock(),
              prompt: "harmless operation",
              agentProvider: "gemini",
              agentBinaryPath: stub.path,
              parentEnv: fixture.parent,
              env: fixture.env,
              workDir: fixture.parent.WORK_DIR,
              cwd: fixture.parent.WORK_DIR,
              mcpConfig: true,
              timeoutSeconds: 60,
            });
            assert(result.ok, result.ok ? "" : result.error.message);
            const settings = JSON.parse(
              await Deno.readTextFile(`${stub.dir}/settings.json`),
            );
            assert(Object.keys(settings.mcpServers).length > 0);
          },
        );
      },
    });
    await first.invocation.finish();
    await second.invocation.finish();
  } finally {
    await fixture.cleanup();
  }
});
