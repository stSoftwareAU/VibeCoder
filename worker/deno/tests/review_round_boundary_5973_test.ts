/** The review round's agent spawns use the private boundary (Issue #5973). */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  type ReviewRoundAttempt,
  runClaudeCli,
  runCodexCli,
} from "../lib/review_round.ts";
import { PROVIDER_ISOLATION_FAILED_MARKER } from "../lib/failure_diagnosis.ts";
import { probeAgentCredentialMask } from "../lib/agent_credential_mask.ts";
import { resolveOwnUid } from "../lib/private_cache_dir.ts";
import { writeExecutableScript } from "../lib/executable_script.ts";
import { providerInvocationFixture } from "./support/provider_invocation_fixture.ts";

const login = (refresh: string) =>
  JSON.stringify({
    auth_mode: "chatgpt",
    tokens: {
      access_token: `access-for-${refresh}`,
      refresh_token: refresh,
      account_id: "round-account",
    },
  });

/** A round container's files and environment, with stub CLIs on its PATH. */
async function roundFixture(stub: string) {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "review-boundary-5973-" }),
  );
  const home = `${dir}/home`;
  const pool = `${home}/.vibe-coder/credentials`;
  const codexHome = `${dir}/state/codex`;
  const round = `${dir}/state/rounds/one`;
  for (const path of [pool, codexHome, round, `${dir}/bin`]) {
    await Deno.mkdir(path, { recursive: true });
  }
  await Deno.writeTextFile(`${pool}/unselected`, "synthetic-unselected");
  await Deno.writeTextFile(`${codexHome}/auth.json`, login("round-first"), {
    mode: 0o600,
  });
  for (const name of ["claude", "codex"]) {
    await writeExecutableScript(`${dir}/bin/${name}`, `#!/bin/sh\n${stub}\n`);
  }
  const processEnv: Record<string, string> = {
    HOME: home,
    WORK_DIR: `${dir}/work`,
    PATH: `${dir}/bin:/usr/bin:/bin`,
    VIBE_IMAGE_AGENT_PROVIDERS: "claude,codex",
    VIBE_REVIEW_CODEX_HOME: codexHome,
    DEEPSEEK_API_KEY: "synthetic-deepseek",
    ROUND: round,
    POOL: pool,
    ROUND_CODEX: codexHome,
  };
  const { DEEPSEEK_API_KEY: _, ...codexEnv } = processEnv;
  return {
    dir,
    round,
    codexHome,
    processEnv,
    claude: (unshareBinary?: string) =>
      runClaudeCli(
        [],
        { CLAUDE_CODE_OAUTH_TOKEN: "synthetic-claude" },
        undefined,
        undefined,
        { processEnv, unshareBinary },
      ),
    deepseek: () =>
      runClaudeCli(
        [],
        {
          ...codexEnv,
          DEEPSEEK_API_KEY: "synthetic-deepseek",
          ANTHROPIC_AUTH_TOKEN: "synthetic-deepseek",
        },
        undefined,
        undefined,
        { processEnv, providerId: "deepseek" },
      ),
    codex: (unshareBinary?: string) =>
      runCodexCli(
        [],
        "the prompt",
        { ...codexEnv, CODEX_HOME: codexHome },
        undefined,
        undefined,
        undefined,
        { processEnv, unshareBinary },
      ),
    cleanup: () => Deno.remove(dir, { recursive: true }),
  };
}

Deno.test("Issue #5973: a review agent is not started in the container when its boundary cannot be proved", async () => {
  if (Deno.build.os === "windows") return; // POSIX stub CLIs.
  const fixture = await roundFixture('touch "$ROUND/started"');
  try {
    const attempts: ReviewRoundAttempt[] = [
      await fixture.claude("/usr/bin/false"),
      await fixture.codex("/usr/bin/false"),
    ];
    for (const attempt of attempts) {
      assertEquals(attempt.code, 127);
      assertStringIncludes(attempt.output, PROVIDER_ISOLATION_FAILED_MARKER);
      // Neither moves the round on to a further unprotected provider.
      assert(!attempt.usageLimited && !attempt.unavailable);
    }
    assertEquals(await Array.fromAsync(Deno.readDir(fixture.round)), []);
    assertEquals(
      await Deno.readTextFile(`${fixture.codexHome}/auth.json`),
      login("round-first"),
    );
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("Issue #5973: a worker agent's masks cover the review rounds' Codex login on the shared log directory", async () => {
  const fixture = await providerInvocationFixture();
  try {
    const home = `${fixture.parent.HOME}/logs/review-fleet-prs/codex`;
    for (const provider of ["claude", "codex"]) {
      const run = await fixture.prepare(provider);
      assert(run.invocation.masks.includes(home));
      assert(run.invocation.masks.includes(`${home}-agent-state`));
      await run.invocation.finish();
    }
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("Issue #5973: a missing Codex CLI is still unavailable, not refused, in the container", async () => {
  if (Deno.build.os === "windows") return; // POSIX stub CLIs.
  const fixture = await roundFixture("exit 0");
  try {
    await Deno.remove(`${fixture.dir}/bin/codex`);
    // Only the stub directory: the machine's own codex must not be found.
    fixture.processEnv.PATH = `${fixture.dir}/bin`;
    const attempt = await runCodexCli(
      [],
      "",
      { PATH: fixture.processEnv.PATH, CODEX_HOME: fixture.codexHome },
      undefined,
      undefined,
      undefined,
      { processEnv: fixture.processEnv },
    );
    assertEquals(attempt.code, 127);
    assertEquals(attempt.unavailable, true);
    assertEquals(attempt.usageLimited, false);
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("Issue #5973: review agents run in the private boundary with only their selected login", async (t) => {
  const probe = Deno.build.os === "linux"
    ? await probeAgentCredentialMask([], resolveOwnUid(), "unshare", [])
    : { ok: false as const, reason: "Linux namespaces are required" };
  if (!probe.ok) {
    console.warn(`NOT CHECKED: review-round namespace: ${probe.reason}`);
  }
  const hidden = 'test ! -r "$POOL/unselected" && ' +
    'test ! -r "$ROUND_CODEX/auth.json" && touch "$ROUND/$1"';
  await t.step({
    name: "Claude and DeepSeek cannot read the pool or the Codex login",
    ignore: !probe.ok,
    async fn() {
      const fixture = await roundFixture(
        `set -- "\${DEEPSEEK_API_KEY:-none}-\${CLAUDE_CODE_OAUTH_TOKEN:-none}"; test -w "$CLAUDE_CONFIG_DIR" && ${hidden}`,
      );
      try {
        assertEquals((await fixture.claude()).code, 0);
        assertEquals((await fixture.deepseek()).code, 0);
        assertEquals(
          (await Array.fromAsync(Deno.readDir(fixture.round))).map((e) =>
            e.name
          ).sort(),
          ["none-synthetic-claude", "synthetic-deepseek-none"],
        );
      } finally {
        await fixture.cleanup();
      }
    },
  });
  await t.step({
    name: "Codex keeps its refresh in the round's home, also after a kill",
    ignore: !probe.ok,
    async fn() {
      const fixture = await roundFixture(
        `${hidden} && cat > "$ROUND/stdin" && cat "$CODEX_HOME/auth.json" > "$ROUND/seen" && printf %s '${
          login("round-second")
        }' > "$CODEX_HOME/auth.json"`,
      );
      try {
        const durable = `${fixture.codexHome}/auth.json`;
        assertEquals((await fixture.codex()).code, 0);
        assertEquals(
          await Deno.readTextFile(`${fixture.round}/stdin`),
          "the prompt",
        );
        assertEquals(await Deno.readTextFile(durable), login("round-second"));

        // The next container is killed with its driver, before any cleanup.
        await Deno.writeTextFile(
          `${fixture.dir}/bin/codex`,
          `#!/bin/sh\nprintf %s '${
            login("round-third")
          }' > "$CODEX_HOME/auth.json"; touch "$ROUND/refreshed"; exec sleep 60\n`,
        );
        const driver = new Deno.Command(Deno.execPath(), {
          args: [
            "eval",
            `import { runCodexCli } from ${
              JSON.stringify(
                new URL("../lib/review_round.ts", import.meta.url).href,
              )
            }; await runCodexCli([], "", JSON.parse(Deno.args[0]));`,
            JSON.stringify({
              ...fixture.processEnv,
              CODEX_HOME: fixture.codexHome,
            }),
          ],
          cwd: new URL("..", import.meta.url).pathname,
          env: fixture.processEnv,
          stdin: "null",
          stdout: "null",
          stderr: "null",
        }).spawn();
        while (
          !await Deno.stat(`${fixture.round}/refreshed`).catch(() => null)
        ) await new Promise((resolve) => setTimeout(resolve, 50));
        driver.kill("SIGKILL");
        await driver.status;
        assertEquals(await Deno.readTextFile(durable), login("round-second"));

        await Deno.writeTextFile(
          `${fixture.dir}/bin/codex`,
          '#!/bin/sh\ncat "$CODEX_HOME/auth.json" > "$ROUND/seen"\n',
        );
        assertEquals((await fixture.codex()).code, 0);
        assertEquals(await Deno.readTextFile(durable), login("round-third"));
        assertEquals(
          await Deno.readTextFile(`${fixture.round}/seen`),
          login("round-third"),
        );
      } finally {
        await fixture.cleanup();
      }
    },
  });
});
