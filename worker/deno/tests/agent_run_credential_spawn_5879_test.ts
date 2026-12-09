/**
 * The agent's GitHub credential through the real runner entry point (Issue #5879).
 *
 * `runClaudeWithTimeout` is driven with a stub agent (`support/agent_stub.ts`),
 * a claimed issue seeded in its own guard context, and the GitHub App
 * configuration injected through `options.env`, so the process environment is
 * never touched. GitHub is a fake `fetch` that stands in for `globalThis.fetch`
 * for the duration of each run only. The App private key is generated per test
 * process, so no real credential is involved.
 *
 * Australian English spelling throughout (behaviour, authorisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { AGENT_GH_TOKEN_FILE_NAME } from "../lib/agent_run_credential.ts";
import {
  createClaimedIssueGuardContext,
  seedClaimedIssueGuard,
  withClaimedIssueGuardContext,
} from "../lib/claimed_issue_guard.ts";
import { runClaudeWithTimeout } from "../lib/claude_runner.ts";
import type { EnvLookup } from "../lib/env_lookup.ts";
import type { FetchFn } from "../lib/github_app_auth.ts";
import {
  exists,
  json,
  keyFile,
  withStubbedFetch,
  withTempDir,
} from "./support/agent_run_credential_fixtures.ts";
import { withAgentStub } from "./support/agent_stub.ts";
import { fakeClock } from "./support/fake_clock.ts";

const APP_ID = "42";
const INSTALLATION_ID = "7";
const API = "https://api.github.com";
const INSTALLATION_URL = `${API}/app/installations/${INSTALLATION_ID}`;
const TOKENS_URL = `${INSTALLATION_URL}/access_tokens`;
const REVOKE_URL = `${API}/installation/token`;
const RUN_TOKEN = "ghs_test_run";
const HOUR = 60 * 60_000;

/** Written by the stub: what its environment carried, and what the file held. */
const ENV_LOG = "agent-env.log";
/** Written by the stub only if it ran at all. */
const RAN_MARKER = "ran.marker";

/**
 * The installation holds administration as well as the issue-role permissions.
 * The run's token must be capped below that, so administration is the name the
 * test watches for.
 */
const INSTALLATION_PERMISSIONS: Record<string, string> = {
  contents: "write",
  issues: "write",
  pull_requests: "write",
  metadata: "read",
  administration: "write",
};

/**
 * A stub that records its environment, then exits cleanly. It uses bash
 * builtins only, because the child environment is cleared and may carry no PATH.
 */
const RECORD_ENV_STUB = [
  'if [ -f "$VIBE_AGENT_GH_TOKEN_FILE" ]; then held=$(<"$VIBE_AGENT_GH_TOKEN_FILE"); else held=absent; fi',
  `printf 'GH_TOKEN=%s\\nTOKEN_FILE=%s\\nHELD=%s\\n' "$GH_TOKEN" "$VIBE_AGENT_GH_TOKEN_FILE" "$held" > "\${0%/*}/${ENV_LOG}"`,
  `printf '{"type":"result","result":"ok"}\\n'`,
  "exit 0",
].join("\n");

/** A stub that leaves a marker behind, so a run that starts is visible. */
const MARKER_STUB = [
  `touch "\${0%/*}/${RAN_MARKER}"`,
  `printf '{"type":"result","result":"ok"}\\n'`,
  "exit 0",
].join("\n");

interface RecordedRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  body: unknown;
}

/** The App configuration, handed to the runner as an injected lookup. */
function appEnv(keyPath: string): EnvLookup {
  const values = new Map([
    ["GITHUB_APP_ID", APP_ID],
    ["GITHUB_APP_INSTALLATION_ID", INSTALLATION_ID],
    ["GITHUB_APP_PRIVATE_KEY_PATH", keyPath],
  ]);
  return (name) => values.get(name);
}

/** Parse the stub's `KEY=value` log into a map. */
function parseLog(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) out.set(line.slice(0, at), line.slice(at + 1));
  }
  return out;
}

/**
 * A GitHub stand-in. It grants what was asked, reports the repositories as
 * GitHub does, and can answer the token endpoint with a failure status.
 */
class FakeGitHub {
  readonly requests: RecordedRequest[] = [];
  /** Tokens revoked, in revocation order. */
  readonly revoked: string[] = [];
  /** The status the token endpoint answers with; 201 grants the request. */
  tokenStatus = 201;

  readonly fetch: FetchFn = (input, init) => this.#handle(String(input), init);

  async #handle(url: string, init?: RequestInit): Promise<Response> {
    const method = (init?.method ?? "GET").toUpperCase();
    const authorization = new Headers(init?.headers).get("Authorization") ??
      undefined;
    const body: unknown = typeof init?.body === "string"
      ? JSON.parse(init.body)
      : undefined;
    this.requests.push({ method, url, authorization, body });

    if (method === "DELETE" && url === REVOKE_URL) {
      this.revoked.push((authorization ?? "").replace(/^Bearer /, ""));
      return new Response(null, { status: 204 });
    }
    if (method === "GET" && url === INSTALLATION_URL) {
      return json(200, {
        id: Number(INSTALLATION_ID),
        permissions: INSTALLATION_PERMISSIONS,
      });
    }
    if (method === "POST" && url === TOKENS_URL) {
      if (this.tokenStatus !== 201) {
        return json(this.tokenStatus, { message: "Injected failure" });
      }
      const requested = (body ?? {}) as {
        repositories?: string[];
        permissions?: Record<string, string>;
      };
      return json(201, {
        token: RUN_TOKEN,
        expires_at: new Date(Date.now() + HOUR).toISOString(),
        permissions: requested.permissions ?? {},
        repositories: (requested.repositories ?? []).map((name) => ({
          full_name: `owner/${name}`,
        })),
      });
    }
    return json(404, { message: "Not Found" });
  }
}

Deno.test({
  name:
    "a claimed-issue run with a configured App spawns the agent with a single-repository token, and revokes it on exit (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    await withTempDir(async (dir) => {
      const keyPath = await keyFile(dir);
      const gh = new FakeGitHub();

      await withStubbedFetch(
        gh.fetch,
        () =>
          withAgentStub(RECORD_ENV_STUB, (stub) =>
            withClaimedIssueGuardContext(
              createClaimedIssueGuardContext(),
              async () => {
                seedClaimedIssueGuard("owner/target", 12);
                const result = await runClaudeWithTimeout({
                  clock: fakeClock(),
                  prompt: "test",
                  timeoutSeconds: 30,
                  killAfterSeconds: 2,
                  agentBinaryPath: stub.path,
                  env: appEnv(keyPath),
                });
                assert(
                  result.ok,
                  `expected ok, got ${!result.ok && result.error}`,
                );

                // What the agent's own environment carried while it ran.
                const seen = parseLog(
                  await Deno.readTextFile(`${stub.dir}/${ENV_LOG}`),
                );
                assertEquals(seen.get("GH_TOKEN"), RUN_TOKEN);
                assertEquals(seen.get("HELD"), RUN_TOKEN);
                const tokenFile = seen.get("TOKEN_FILE") ?? "";
                assert(
                  tokenFile.endsWith(`/${AGENT_GH_TOKEN_FILE_NAME}`),
                  `the agent must be told its token file, got '${tokenFile}'`,
                );

                // The mint asked for exactly the one repository, capped below admin.
                const mint = gh.requests.find((r) =>
                  r.method === "POST" && r.url === TOKENS_URL
                );
                const mintBody = mint?.body as
                  | {
                    repositories?: string[];
                    permissions?: Record<string, string>;
                  }
                  | undefined;
                assertEquals(mintBody?.repositories, ["target"]);
                assertEquals(mintBody?.permissions?.contents, "write");
                assertEquals(mintBody?.permissions?.administration, undefined);

                // The run's token is revoked once the agent has exited, and its
                // file is gone.
                assertEquals(gh.revoked, [RUN_TOKEN]);
                assertEquals(await exists(tokenFile), false);
              },
            )),
      );
    }, "agent-run-spawn-test-");
  },
});

Deno.test({
  name:
    "a claimed-issue run whose token cannot be minted is refused with AGENT_GH_TOKEN_MINT_FAILED, and the agent never starts (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    await withTempDir(async (dir) => {
      const keyPath = await keyFile(dir);
      const gh = new FakeGitHub();
      gh.tokenStatus = 422;

      await withStubbedFetch(
        gh.fetch,
        () =>
          withAgentStub(MARKER_STUB, (stub) =>
            withClaimedIssueGuardContext(
              createClaimedIssueGuardContext(),
              async () => {
                seedClaimedIssueGuard("owner/target", 12);
                const result = await runClaudeWithTimeout({
                  clock: fakeClock(),
                  prompt: "test",
                  timeoutSeconds: 30,
                  killAfterSeconds: 2,
                  agentBinaryPath: stub.path,
                  env: appEnv(keyPath),
                });

                if (result.ok) {
                  throw new Error(
                    "expected the run to be refused, but it started",
                  );
                }
                assertStringIncludes(
                  result.error.message,
                  "Refused to start the agent",
                );
                assertStringIncludes(
                  result.error.message,
                  "[AGENT_GH_TOKEN_MINT_FAILED]",
                );
                // The refusal happens before the spawn, so the stub never ran.
                assertEquals(await exists(`${stub.dir}/${RAN_MARKER}`), false);
              },
            )),
      );
    }, "agent-run-spawn-test-");
  },
});
