/**
 * The Gemini per-run settings (Issues #5341 and #6017).
 *
 * Every expected value here is a literal, written out by hand; nothing is
 * computed by calling the implementation. The last group runs the real runner
 * against a stub that records the policy file the CLI would read, and asserts
 * the file's content, its modes, and that it is removed after the run.
 *
 * Australian English spelling throughout (behaviour, organisation, honour).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  buildGeminiToolDenials,
  writeGeminiRunSettings,
} from "../lib/gemini_settings.ts";
import {
  IMAGE_AGENT_PROVIDERS_ENV,
  type ToolDenials,
} from "../lib/agent_provider.ts";
import {
  runClaudeWithTimeout,
  SUMMARISE_DISALLOWED_TOOLS,
} from "../lib/claude_runner.ts";
import { CLOSURE_VERDICT_DISALLOWED_TOOLS } from "../lib/closure_verdict_recovery.ts";
import { envFrom } from "./support/env_lookup.ts";
import { withAgentStub } from "./support/agent_stub.ts";
import { fakeClock } from "./support/fake_clock.ts";

/** The tools a reviewer role denies (the orchestrator's reviewer list). */
const REVIEWER_TOOLS = [
  "Edit",
  "MultiEdit",
  "Write",
  "NotebookEdit",
  "Bash",
  "Task",
  "Agent",
];

/** The exact bytes the policy file holds for the reviewer list. */
const REVIEWER_POLICY = `[[rule]]
toolName = ["replace", "write_file", "run_shell_command", "invoke_agent"]
decision = "deny"
priority = 999
denyMessage = "Denied by the worker for this run."
`;

/** The Gemini success stream the stub replays (Gemini CLI 0.68.0 shape). */
const SUCCESS_STREAM = Deno.readTextFileSync(
  new URL(
    "./fixtures/agent_output/gemini-0.68.0-success.jsonl",
    import.meta.url,
  ),
);

/** Whether a path exists on disk. */
async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

/** The tools the built policy denies outright; fails the test on a refusal. */
function deniedBy(built: ToolDenials): string[] {
  if (!built.ok) throw new Error(built.refusal.message);
  const list = /^toolName = (\[.*\])$/m.exec(built.policy ?? "")?.[1];
  return list === undefined ? [] : JSON.parse(list);
}

Deno.test("the reviewer list maps to the exact deny policy (Issue #5341)", () => {
  assertEquals(buildGeminiToolDenials(REVIEWER_TOOLS), {
    ok: true,
    policy: REVIEWER_POLICY,
  });
});

Deno.test("the reviewer policy is passed as the admin policy, not a system settings file, and is removed on cleanup (Issue #6017)", async () => {
  const root = await Deno.makeTempDir({ prefix: "gemini_settings_5341_a_" });
  try {
    const written = await writeGeminiRunSettings({
      disallowedTools: REVIEWER_TOOLS,
      env: envFrom({ TMPDIR: root }),
    });
    assert(written.ok, written.ok ? "" : written.error.message);
    const [flag, path] = written.value.args;
    assertEquals(flag, "--admin-policy");
    // The CLI skips a system settings file that root does not own.
    assertEquals(written.value.env, {});
    assert(path!.startsWith(`${root}/`), `path ${path} is inside ${root}`);
    assertEquals(await Deno.readTextFile(path!), REVIEWER_POLICY);
    await written.value.cleanup();
    await written.value.cleanup();
    assertEquals([...Deno.readDirSync(root)].length, 0);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a policy path the CLI would split on its comma is refused (Issue #6017)", async () => {
  const parent = await Deno.makeTempDir({ prefix: "gemini_settings_6017_" });
  try {
    const root = `${parent}/a,b`;
    await Deno.mkdir(root);
    const written = await writeGeminiRunSettings({
      disallowedTools: ["Bash"],
      env: envFrom({ TMPDIR: root }),
    });
    assert(!written.ok);
    assertStringIncludes(written.error.message, "comma");
    assertEquals([...Deno.readDirSync(root)].length, 0);
  } finally {
    await Deno.remove(parent, { recursive: true });
  }
});

Deno.test("an MCP run's home carries only its servers and links the login and sessions of the real home (Issue #6017)", async () => {
  const root = await Deno.makeTempDir({ prefix: "gemini_settings_6017_" });
  try {
    const real = `${root}/real/.gemini`;
    await Deno.mkdir(real, { recursive: true });
    await Deno.writeTextFile(`${real}/oauth_creds.json`, "fixture-login");
    await Deno.writeTextFile(`${real}/projects.json`, "{}");
    await Deno.writeTextFile(
      `${real}/settings.json`,
      JSON.stringify({
        security: { auth: { selectedType: "oauth-personal" } },
        mcpServers: { stray: { command: "stray" } },
      }),
    );
    const mcpConfigPath = `${root}/mcp.json`;
    await Deno.writeTextFile(
      mcpConfigPath,
      JSON.stringify({ mcpServers: { graft: { command: "graft" } } }),
    );
    const write = () =>
      writeGeminiRunSettings({
        disallowedTools: [],
        env: envFrom({ TMPDIR: root }),
        mcpConfigPath,
        // The selected login home wins over HOME.
        childEnv: { HOME: `${root}/other`, GEMINI_CLI_HOME: `${root}/real` },
      });
    const written = await write();
    assert(written.ok, written.ok ? "" : written.error.message);
    assertEquals(written.value.args, []);
    const home = `${written.value.env.GEMINI_CLI_HOME}/.gemini`;
    assertEquals(JSON.parse(await Deno.readTextFile(`${home}/settings.json`)), {
      security: { auth: { selectedType: "oauth-personal" } },
      mcpServers: { graft: { command: "graft" } },
    });
    assertEquals(
      await Deno.readTextFile(`${home}/oauth_creds.json`),
      "fixture-login",
    );
    // The CLI renames its registry into place, so the run must not link it.
    assertEquals(await exists(`${home}/projects.json`), false);
    await Deno.writeTextFile(`${home}/tmp/session`, "saved");
    await written.value.cleanup();
    assertEquals(await Deno.readTextFile(`${real}/tmp/session`), "saved");
    assertEquals(
      await Deno.readTextFile(`${real}/oauth_creds.json`),
      "fixture-login",
    );

    // Settings the worker cannot read refuse the spawn, leaving nothing behind.
    await Deno.writeTextFile(`${real}/settings.json`, "not json");
    const refused = await write();
    assert(!refused.ok);
    assertStringIncludes(refused.error.message, `${real}/settings.json`);
    assertEquals(
      [...Deno.readDirSync(root)].map((entry) => entry.name).sort(),
      ["mcp.json", "real"],
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("the executor list denies only the sub-agent tool, once (Issue #5341)", () => {
  assertEquals(deniedBy(buildGeminiToolDenials(["Task", "Agent"])), [
    "invoke_agent",
  ]);
});

Deno.test("an unmapped denied tool is refused as missing_tool_support naming it (Issue #5341)", () => {
  // `Bash(git push *)` is not the `:*` prefix form (which a policy file
  // carries, PR #5524 review), so no Gemini setting enforces it.
  const refused = buildGeminiToolDenials(["Edit", "Bash(git push *)"]);
  assert(
    !refused.ok,
    "Bash(git push *) has no Gemini setting, so it is refused",
  );
  assertEquals(refused.refusal.kind, "missing_tool_support");
  assertStringIncludes(refused.refusal.message, "Bash(git push *)");
  // Control: the mapped name alone is admitted.
  assertEquals(deniedBy(buildGeminiToolDenials(["Edit"])), ["replace"]);
});

Deno.test("the default runner denials map to the plan-mode tools (Issue #5341)", () => {
  assertEquals(
    deniedBy(buildGeminiToolDenials(["EnterPlanMode", "ExitPlanMode"])),
    ["enter_plan_mode", "exit_plan_mode"],
  );
});

Deno.test("the existing summarise and closure-verdict callers are enforced, not refused (Issue #5341)", () => {
  assertEquals(
    deniedBy(buildGeminiToolDenials(SUMMARISE_DISALLOWED_TOOLS)),
    [
      "run_shell_command",
      "write_file",
      "replace",
      "invoke_agent",
      "web_fetch",
      "google_web_search",
      "enter_plan_mode",
      "exit_plan_mode",
    ],
  );
  assertEquals(
    deniedBy(buildGeminiToolDenials(CLOSURE_VERDICT_DISALLOWED_TOOLS)),
    [
      "write_file",
      "replace",
      "invoke_agent",
      "web_fetch",
      "google_web_search",
      "enter_plan_mode",
      "exit_plan_mode",
    ],
  );
});

Deno.test("an empty denial list needs no policy (Issue #5341)", () => {
  assertEquals(buildGeminiToolDenials([]), { ok: true });
});

Deno.test({
  name:
    "runClaudeWithTimeout - a Gemini run reads a per-run policy file that denies the reviewer tools, and removes it after (Issue #5341)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const root = await Deno.makeTempDir({
      prefix: "gemini_settings_5341_root_",
    });
    try {
      // The stub records what the CLI would see, then replays a success stream.
      const body = `for settings in "$@"; do :; done
dir="$(dirname "$0")"
printf '%s\\n' "$settings" > "$dir/recorded-path"
cat "$settings" > "$dir/recorded-content"
ls -ld "$settings" > "$dir/recorded-file"
ls -ld "$(dirname "$settings")" > "$dir/recorded-dir"
: > "$dir/ran"
cat <<'AGENT_FIXTURE_EOF'
${SUCCESS_STREAM}AGENT_FIXTURE_EOF
exit 0
`;
      const evidence = await withAgentStub(
        body,
        async (stub) => {
          const result = await runClaudeWithTimeout({
            clock: fakeClock(),
            prompt: "test",
            timeoutSeconds: 30,
            killAfterSeconds: 2,
            agentProvider: "gemini",
            agentBinaryPath: stub.path,
            env: envFrom({
              [IMAGE_AGENT_PROVIDERS_ENV]: "claude,gemini",
              TMPDIR: root,
            }),
            parentEnv: { PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin" },
            disallowedTools: REVIEWER_TOOLS,
          });
          return {
            result,
            path: (await Deno.readTextFile(`${stub.dir}/recorded-path`)).trim(),
            content: await Deno.readTextFile(`${stub.dir}/recorded-content`),
            file: (await Deno.readTextFile(`${stub.dir}/recorded-file`)).trim(),
            dir: (await Deno.readTextFile(`${stub.dir}/recorded-dir`)).trim(),
          };
        },
        { prefix: "gemini_settings_5341_" },
      );
      assert(
        evidence.result.ok,
        evidence.result.ok ? "" : evidence.result.error.message,
      );
      assert(
        evidence.path.startsWith(`${root}/`),
        `the CLI was pointed at ${evidence.path}, outside ${root}`,
      );
      assertEquals(evidence.content, REVIEWER_POLICY);
      assert(
        evidence.file.startsWith("-rw-------"),
        `file mode was ${evidence.file}`,
      );
      assert(
        evidence.dir.startsWith("drwx------"),
        `directory mode was ${evidence.dir}`,
      );
      assertEquals(await exists(evidence.path), false);
      assertEquals([...Deno.readDirSync(root)].length, 0);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "runClaudeWithTimeout - a Gemini run whose settings directory is missing is refused before the agent starts (Issue #5341)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const root = await Deno.makeTempDir({
      prefix: "gemini_settings_5341_missing_",
    });
    const missing = `${root}/missing`;
    try {
      const body = `: > "$(dirname "$0")/ran"\nexit 0\n`;
      const outcome = await withAgentStub(
        body,
        async (stub) => {
          const result = await runClaudeWithTimeout({
            clock: fakeClock(),
            prompt: "test",
            timeoutSeconds: 30,
            killAfterSeconds: 2,
            agentProvider: "gemini",
            agentBinaryPath: stub.path,
            env: envFrom({
              [IMAGE_AGENT_PROVIDERS_ENV]: "claude,gemini",
              TMPDIR: missing,
            }),
            parentEnv: { PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin" },
            disallowedTools: REVIEWER_TOOLS,
          });
          return { result, ran: await exists(`${stub.dir}/ran`) };
        },
        { prefix: "gemini_settings_5341_" },
      );
      assertEquals(outcome.result.ok, false);
      if (outcome.result.ok) return;
      const message = outcome.result.error.message;
      assertStringIncludes(message, "Refused to start the agent");
      assertStringIncludes(message, missing);
      assertStringIncludes(message, "No such file or directory");
      assertEquals(outcome.ran, false, "the agent never started");
      assertEquals([...Deno.readDirSync(root)].length, 0);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "runClaudeWithTimeout - a Gemini run asking for a tool with no Gemini setting is refused before the agent starts (Issue #5341)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const root = await Deno.makeTempDir({
      prefix: "gemini_settings_5341_unmapped_",
    });
    try {
      const body = `: > "$(dirname "$0")/ran"\nexit 0\n`;
      const outcome = await withAgentStub(
        body,
        async (stub) => {
          const result = await runClaudeWithTimeout({
            clock: fakeClock(),
            prompt: "test",
            timeoutSeconds: 30,
            killAfterSeconds: 2,
            agentProvider: "gemini",
            agentBinaryPath: stub.path,
            env: envFrom({
              [IMAGE_AGENT_PROVIDERS_ENV]: "claude,gemini",
              TMPDIR: root,
            }),
            parentEnv: { PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin" },
            disallowedTools: ["Bash(git push *)"],
          });
          return { result, ran: await exists(`${stub.dir}/ran`) };
        },
        { prefix: "gemini_settings_5341_" },
      );
      assertEquals(outcome.result.ok, false);
      if (outcome.result.ok) return;
      assertStringIncludes(
        outcome.result.error.message,
        "Refused to start the agent",
      );
      assertStringIncludes(outcome.result.error.message, "Bash(git push *)");
      assertEquals(outcome.ran, false, "the agent never started");
      assertEquals([...Deno.readDirSync(root)].length, 0);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});
