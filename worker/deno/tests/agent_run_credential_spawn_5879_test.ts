/**
 * The agent's GitHub credential through the real runner entry point (Issue #5879).
 *
 * `runClaudeWithTimeout` is driven with a stub agent (`support/agent_stub.ts`),
 * the run's repository state seeded in its own context (a claimed issue's guard
 * context, or only the write allowlist for an idle-task scan's single target
 * repository), and the GitHub App configuration injected through
 * `options.env`, so the process environment is never touched. GitHub is a fake
 * `fetch` that stands in for `globalThis.fetch` for the duration of each run
 * only. The App private key is generated per test process, so no real
 * credential is involved.
 *
 * Australian English spelling throughout (behaviour, authorisation, etc.).
 */

import {
  assert,
  assertEquals,
  assertMatch,
  assertStringIncludes,
} from "@std/assert";
import {
  AGENT_GH_TOKEN_FILE_NAME,
  AGENT_GH_TOKEN_REJECTED_FILE_NAME,
} from "../lib/agent_run_credential.ts";
// Namespace import: the base branch's agent_run_credential.ts lacks the 5879 credential-root exports (Issue #5879).
import * as agentRunCredential from "../lib/agent_run_credential.ts";
import {
  createClaimedIssueGuardContext,
  seedClaimedIssueGuard,
  withClaimedIssueGuardContext,
} from "../lib/claimed_issue_guard.ts";
import { detectFailureCategory } from "../lib/failure_diagnosis.ts";
import {
  checkClaudeHealth,
  checkFableAvailable,
  type RunClaudeOptions,
  runClaudeWithTimeout,
  summariseLargeContent,
} from "../lib/claude_runner.ts";
import { defaultCompactionRunner } from "../lib/stream_compaction.ts";
import { runIdleTaskClaude } from "../lib/idle_task_claude_budget.ts";
import type { EnvLookup } from "../lib/env_lookup.ts";
import { probeAgentCredentialMask } from "../lib/agent_credential_mask.ts";
import { resolveOwnUid } from "../lib/private_cache_dir.ts";
import {
  createWriteRepoAllowlistContext,
  seedWriteRepoAllowlist,
  withWriteRepoAllowlistContext,
} from "../lib/write_repo_allowlist.ts";
import { writeExecutableScript } from "../lib/executable_script.ts";
import { SSH_REFUSED_COMMAND } from "../lib/service_account_env.ts";
import {
  APP_ID,
  exists,
  FakeGitHub,
  INSTALLATION_ID,
  keyFile,
  OWNER,
  TOKENS_URL,
  withStubbedFetch,
  withTempDir,
} from "./support/agent_run_credential_fixtures.ts";
import { ScopedGitHub } from "./support/agent_read_scope_fixtures.ts";
import { capturingLogger } from "./support/claude_runner_harness.ts";
import { withAgentStub } from "./support/agent_stub.ts";
import { fakeClock } from "./support/fake_clock.ts";
import { userNamespacesAvailable } from "./support/user_namespaces.ts";

/** The repository the run works on; the fake GitHub reports it under `OWNER`. */
const RUN_REPOSITORY = `${OWNER}/target`;

/** Written by the stub: what its environment carried, and what the file held. */
const ENV_LOG = "agent-env.log";
/** Written by the stub only if it ran at all. */
const RAN_MARKER = "ran.marker";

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

/** The App configuration, handed to the runner as an injected lookup. */
function appEnv(keyPath: string): EnvLookup {
  const values = new Map([
    ["GITHUB_APP_ID", APP_ID],
    ["GITHUB_APP_INSTALLATION_ID", INSTALLATION_ID],
    ["GITHUB_APP_PRIVATE_KEY_PATH", keyPath],
  ]);
  return (name) => values.get(name);
}

/** The same configuration on a `github_app_required` host (Issue #6566). */
function managedEnv(keyPath: string): EnvLookup {
  const base = appEnv(keyPath);
  return (name) => name === "GITHUB_APP_REQUIRED" ? "true" : base(name);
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

Deno.test({
  name:
    "a claimed-issue run with a configured App spawns the agent with the write/read token pair, and revokes both on exit (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    await withTempDir(async (dir) => {
      const keyPath = await keyFile(dir);
      const gh = new FakeGitHub(() => Date.now());

      await withStubbedFetch(
        gh.fetch,
        () =>
          withAgentStub(RECORD_ENV_STUB, (stub) =>
            withClaimedIssueGuardContext(
              createClaimedIssueGuardContext(),
              async () => {
                seedClaimedIssueGuard(RUN_REPOSITORY, 12);
                const result = await runClaudeWithTimeout({
                  clock: fakeClock(),
                  prompt: "test",
                  timeoutSeconds: 30,
                  killAfterSeconds: 2,
                  agentBinaryPath: stub.path,
                  env: appEnv(keyPath),
                  agentCredentialRoot: `${dir}/creds`,
                });
                assert(
                  result.ok,
                  `expected ok, got ${!result.ok && result.error}`,
                );

                // What the agent's own environment carried while it ran.
                const seen = parseLog(
                  await Deno.readTextFile(`${stub.dir}/${ENV_LOG}`),
                );
                // The pair was minted — write first, then read — and the
                // agent was handed the write token.
                assertEquals(gh.minted.length, 2);
                const [runToken] = gh.minted;
                assertEquals(seen.get("GH_TOKEN"), runToken);
                assertEquals(seen.get("HELD"), runToken);
                const tokenFile = seen.get("TOKEN_FILE") ?? "";
                assert(
                  tokenFile.endsWith(`/${AGENT_GH_TOKEN_FILE_NAME}`),
                  `the agent must be told its token file, got '${tokenFile}'`,
                );

                // The write mint asked for exactly the one repository, capped
                // below admin; the read mint asked for no repository list.
                const mints = gh.requests.filter((r) =>
                  r.method === "POST" && r.url === TOKENS_URL
                );
                assertEquals(mints.length, 2);
                const writeBody = mints[0]?.body as
                  | {
                    repositories?: string[];
                    permissions?: Record<string, string>;
                  }
                  | undefined;
                assertEquals(writeBody?.repositories, ["target"]);
                assertEquals(writeBody?.permissions?.contents, "write");
                assertEquals(writeBody?.permissions?.administration, undefined);
                const readBody = mints[1]?.body as
                  | {
                    repositories?: string[];
                    permissions?: Record<string, string>;
                  }
                  | undefined;
                assertEquals(readBody?.repositories, undefined);
                assertEquals(readBody?.permissions?.contents, "read");
                assertEquals(readBody?.permissions?.pull_requests, undefined);

                // The run's tokens are revoked once the agent has exited, and
                // its file is gone.
                assertEquals(gh.revoked, gh.minted);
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
      const gh = new FakeGitHub(() => Date.now());
      // Every token request fails, including the retries a refresh makes.
      gh.failingPosts = { status: 422, remaining: Number.POSITIVE_INFINITY };

      await withStubbedFetch(
        gh.fetch,
        () =>
          withAgentStub(MARKER_STUB, (stub) =>
            withClaimedIssueGuardContext(
              createClaimedIssueGuardContext(),
              async () => {
                seedClaimedIssueGuard(RUN_REPOSITORY, 12);
                const result = await runClaudeWithTimeout({
                  clock: fakeClock(),
                  prompt: "test",
                  timeoutSeconds: 30,
                  killAfterSeconds: 2,
                  agentBinaryPath: stub.path,
                  env: appEnv(keyPath),
                  agentCredentialRoot: `${dir}/creds`,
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
                // The real message opens with the worker-written marker, so the
                // quoted GitHub text cannot steer the category.
                assertEquals(
                  detectFailureCategory(result.error.message),
                  "internal_error",
                );
                // The refusal happens before the spawn, so the stub never ran.
                assertEquals(await exists(`${stub.dir}/${RAN_MARKER}`), false);
              },
            )),
      );
    }, "agent-run-spawn-test-");
  },
});

Deno.test({
  name:
    "a run with no claimed issue whose write allowlist holds exactly one repository (an idle-task scan) spawns the agent with the same write/read token pair for that repository (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    await withTempDir(async (dir) => {
      const keyPath = await keyFile(dir);
      const gh = new FakeGitHub(() => Date.now());

      await withStubbedFetch(
        gh.fetch,
        () =>
          withAgentStub(
            RECORD_ENV_STUB,
            (stub) =>
              withWriteRepoAllowlistContext(
                createWriteRepoAllowlistContext(),
                () =>
                  withClaimedIssueGuardContext(
                    createClaimedIssueGuardContext(),
                    async () => {
                      // An idle-task scan seeds its allowlist with the one
                      // scanned repository, registered in mixed case, and
                      // claims no issue.
                      seedWriteRepoAllowlist(`${OWNER}/Target`);
                      const result = await runClaudeWithTimeout({
                        clock: fakeClock(),
                        prompt: "test",
                        timeoutSeconds: 30,
                        killAfterSeconds: 2,
                        agentBinaryPath: stub.path,
                        env: appEnv(keyPath),
                        agentCredentialRoot: `${dir}/creds`,
                      });
                      assert(
                        result.ok,
                        `expected ok, got ${!result.ok && result.error}`,
                      );

                      // What the agent's own environment carried while it ran.
                      const seen = parseLog(
                        await Deno.readTextFile(`${stub.dir}/${ENV_LOG}`),
                      );
                      // The pair was minted — write first, then read — and the
                      // agent was handed the write token.
                      assertEquals(gh.minted.length, 2);
                      const [runToken] = gh.minted;
                      assertEquals(seen.get("GH_TOKEN"), runToken);
                      assertEquals(seen.get("HELD"), runToken);
                      const tokenFile = seen.get("TOKEN_FILE") ?? "";
                      assert(
                        tokenFile.endsWith(`/${AGENT_GH_TOKEN_FILE_NAME}`),
                        `the agent must be told its token file, got '${tokenFile}'`,
                      );

                      // The write mint asked for exactly the one repository; the
                      // read mint asked for no repository list.
                      const mints = gh.requests.filter((r) =>
                        r.method === "POST" && r.url === TOKENS_URL
                      );
                      assertEquals(mints.length, 2);
                      const writeBody = mints[0]?.body as
                        | { repositories?: string[] }
                        | undefined;
                      // The write mint names the repository as the operator
                      // registered it, not as the lower-cased allowlist key.
                      assertEquals(writeBody?.repositories, ["Target"]);
                      const readBody = mints[1]?.body as
                        | {
                          repositories?: string[];
                          permissions?: Record<string, string>;
                        }
                        | undefined;
                      assertEquals(readBody?.repositories, undefined);
                      assertEquals(readBody?.permissions?.contents, "read");

                      // Both tokens are revoked once the agent has exited, and
                      // the token file is gone.
                      assertEquals(gh.revoked, gh.minted);
                      assertEquals(await exists(tokenFile), false);
                    },
                  ),
              ),
          ),
      );
    }, "agent-run-spawn-test-");
  },
});

Deno.test({
  name:
    "a run with no claimed issue whose write allowlist holds two repositories has no single target and mints no per-run pair (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    await withTempDir(async (dir) => {
      const keyPath = await keyFile(dir);
      const gh = new FakeGitHub(() => Date.now());

      await withStubbedFetch(
        gh.fetch,
        () =>
          withAgentStub(
            RECORD_ENV_STUB,
            (stub) =>
              withWriteRepoAllowlistContext(
                createWriteRepoAllowlistContext(),
                () =>
                  withClaimedIssueGuardContext(
                    createClaimedIssueGuardContext(),
                    async () => {
                      // Two repositories is no single target, so the caller
                      // keeps its existing path.
                      seedWriteRepoAllowlist(RUN_REPOSITORY, `${OWNER}/other`);
                      const result = await runClaudeWithTimeout({
                        clock: fakeClock(),
                        prompt: "test",
                        timeoutSeconds: 30,
                        killAfterSeconds: 2,
                        agentBinaryPath: stub.path,
                        env: appEnv(keyPath),
                        agentCredentialRoot: `${dir}/creds`,
                      });
                      assert(
                        result.ok,
                        `expected ok, got ${!result.ok && result.error}`,
                      );

                      // No per-run token was minted: no mint request at all, and
                      // the agent was not handed a token file.
                      assertEquals(gh.minted.length, 0);
                      const mints = gh.requests.filter((r) =>
                        r.method === "POST" && r.url === TOKENS_URL
                      );
                      assertEquals(mints.length, 0);
                      const seen = parseLog(
                        await Deno.readTextFile(`${stub.dir}/${ENV_LOG}`),
                      );
                      assertEquals(seen.get("HELD"), "absent");
                      assertEquals(gh.revoked.length, 0);
                    },
                  ),
              ),
          ),
      );
    }, "agent-run-spawn-test-");
  },
});

Deno.test({
  name:
    "a single-repository run with no claimed issue whose token cannot be minted is refused with AGENT_GH_TOKEN_MINT_FAILED, and the agent never starts (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    await withTempDir(async (dir) => {
      const keyPath = await keyFile(dir);
      const gh = new FakeGitHub(() => Date.now());
      // Every token request fails, including the retries a refresh makes.
      gh.failingPosts = { status: 422, remaining: Number.POSITIVE_INFINITY };

      await withStubbedFetch(
        gh.fetch,
        () =>
          withAgentStub(MARKER_STUB, (stub) =>
            withWriteRepoAllowlistContext(
              createWriteRepoAllowlistContext(),
              () =>
                withClaimedIssueGuardContext(
                  createClaimedIssueGuardContext(),
                  async () => {
                    seedWriteRepoAllowlist(RUN_REPOSITORY);
                    const result = await runClaudeWithTimeout({
                      clock: fakeClock(),
                      prompt: "test",
                      timeoutSeconds: 30,
                      killAfterSeconds: 2,
                      agentBinaryPath: stub.path,
                      env: appEnv(keyPath),
                      agentCredentialRoot: `${dir}/creds`,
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
                    assertEquals(
                      detectFailureCategory(result.error.message),
                      "internal_error",
                    );
                    // The refusal happens before the spawn, so the stub never ran.
                    assertEquals(
                      await exists(`${stub.dir}/${RAN_MARKER}`),
                      false,
                    );
                  },
                ),
            )),
      );
    }, "agent-run-spawn-test-");
  },
});

/** The write mint's body, as the fake GitHub recorded it. */
type MintBody = {
  repositories?: string[];
  permissions?: Record<string, string>;
};

/** Run a claimed-issue stub agent in `phase`; return the first (write) mint body. */
async function writeMintBodyForPhase(
  dir: string,
  phase: string,
): Promise<MintBody | undefined> {
  const keyPath = await keyFile(dir);
  const gh = new FakeGitHub(() => Date.now());
  let body: MintBody | undefined;
  await withStubbedFetch(
    gh.fetch,
    () =>
      withAgentStub(MARKER_STUB, (stub) =>
        withClaimedIssueGuardContext(
          createClaimedIssueGuardContext(),
          async () => {
            seedClaimedIssueGuard(RUN_REPOSITORY, 12);
            const result = await runClaudeWithTimeout({
              clock: fakeClock(),
              prompt: "test",
              timeoutSeconds: 30,
              killAfterSeconds: 2,
              agentBinaryPath: stub.path,
              env: appEnv(keyPath),
              agentCredentialRoot: `${dir}/creds`,
              phase,
            });
            assert(
              result.ok,
              `expected ok for ${phase}, got ${!result.ok && result.error}`,
            );
            body = gh.requests.find((r) =>
              r.method === "POST" && r.url === TOKENS_URL
            )?.body as MintBody | undefined;
          },
        )),
  );
  return body;
}

/**
 * Run a stub agent through the idle-task entry point `runIdleTaskClaude` in
 * `phase`, in the idle-task context: only the write allowlist seeded with the
 * one target repository, inside an empty claimed-issue guard context. Returns
 * the first (write) mint body.
 */
async function idleTaskWriteMintBodyForPhase(
  dir: string,
  phase: string,
): Promise<MintBody | undefined> {
  const keyPath = await keyFile(dir);
  const gh = new FakeGitHub(() => Date.now());
  let body: MintBody | undefined;
  await withStubbedFetch(
    gh.fetch,
    () =>
      withAgentStub(MARKER_STUB, (stub) =>
        withWriteRepoAllowlistContext(
          createWriteRepoAllowlistContext(),
          () =>
            withClaimedIssueGuardContext(
              createClaimedIssueGuardContext(),
              async () => {
                seedWriteRepoAllowlist(RUN_REPOSITORY);
                const result = await runIdleTaskClaude({
                  clock: fakeClock(),
                  prompt: "test",
                  timeoutSeconds: 30,
                  killAfterSeconds: 2,
                  agentBinaryPath: stub.path,
                  env: appEnv(keyPath),
                  agentCredentialRoot: `${dir}/creds`,
                  phase,
                });
                assert(
                  result.ok,
                  `expected ok for ${phase}, got ${!result.ok && result.error}`,
                );
                body = gh.requests.find((r) =>
                  r.method === "POST" && r.url === TOKENS_URL
                )?.body as MintBody | undefined;
              },
            ),
        )),
  );
  return body;
}

Deno.test({
  name:
    "the write mint follows the run's role: a question run gets no workflows or push permission, an execute run keeps workflows: write (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  // The agent stub is a bash script, which cannot run on Windows.
  ignore: Deno.build.os === "windows",
  async fn() {
    await withTempDir(async (dir) => {
      const question = await writeMintBodyForPhase(dir, "question");
      assertEquals(question?.repositories, ["target"]);
      assertEquals(question?.permissions, {
        contents: "read",
        pull_requests: "read",
        issues: "write",
        metadata: "read",
        actions: "read",
        checks: "read",
        statuses: "read",
      });

      const execute = await writeMintBodyForPhase(dir, "execute");
      assertEquals(execute?.repositories, ["target"]);
      assertEquals(execute?.permissions?.workflows, "write");
      assertEquals(execute?.permissions?.contents, "write");
      assertEquals(execute?.permissions, {
        contents: "write",
        pull_requests: "write",
        issues: "write",
        workflows: "write",
        metadata: "read",
        actions: "read",
        checks: "read",
        statuses: "read",
      });
    }, "agent-run-spawn-test-");
  },
});

Deno.test({
  name:
    "a no-push runner phase (security_scan, clarification, summarise, health, duplicated_knowledge) gets the discussion ceiling: no workflows or push permission (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  // The agent stub is a bash script, which cannot run on Windows.
  ignore: Deno.build.os === "windows",
  async fn() {
    await withTempDir(async (dir) => {
      for (
        const phase of [
          "security_scan",
          "clarification",
          "summarise",
          "health",
          "duplicated_knowledge",
        ]
      ) {
        const body = await writeMintBodyForPhase(dir, phase);
        assertEquals(body?.repositories, ["target"], `phase ${phase}`);
        assertEquals(
          body?.permissions,
          {
            contents: "read",
            pull_requests: "read",
            issues: "write",
            metadata: "read",
            actions: "read",
            checks: "read",
            statuses: "read",
          },
          `phase ${phase}: requested permissions`,
        );
      }

      // Control: the same temp dir still mints the issue ceiling for execute.
      const execute = await writeMintBodyForPhase(dir, "execute");
      assertEquals(execute?.repositories, ["target"]);
      assertEquals(execute?.permissions?.workflows, "write");
      assertEquals(execute?.permissions?.contents, "write");
    }, "agent-run-spawn-test-");
  },
});

Deno.test({
  name:
    "an idle-task scan run gets the discussion ceiling through runIdleTaskClaude: no workflows or push permission (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  // The agent stub is a bash script, which cannot run on Windows.
  ignore: Deno.build.os === "windows",
  async fn() {
    await withTempDir(async (dir) => {
      const scanPhases = [
        "best_practices",
        "dead_code",
        "deprecated_api",
        "doc_coverage",
        "documentation_audit",
        "format_drift",
        "orphan_deps",
        "private_repo_reference_audit",
        "retro",
        "test_audit",
        "github_actions_audit",
        "supply_chain_readiness",
      ];
      for (const phase of scanPhases) {
        const body = await idleTaskWriteMintBodyForPhase(dir, phase);
        assertEquals(body?.repositories, ["target"], `phase ${phase}`);
        assertEquals(
          body?.permissions,
          {
            contents: "read",
            pull_requests: "read",
            issues: "write",
            metadata: "read",
            actions: "read",
            checks: "read",
            statuses: "read",
          },
          `phase ${phase}: requested permissions`,
        );
      }

      // Control: the same path still mints the issue ceiling for execute.
      const execute = await idleTaskWriteMintBodyForPhase(dir, "execute");
      assertEquals(execute?.repositories, ["target"]);
      assertEquals(execute?.permissions?.workflows, "write");
      assertEquals(execute?.permissions?.contents, "write");
    }, "agent-run-spawn-test-");
  },
});

/** Written by the stub: whether its credential `erase` left the marker. */
const MARKER_LOG = "rejected-marker.log";

/**
 * A stub that tells git's credential helper — the `gh` on its PATH, the guard
 * shim — that GitHub refused the run's credential, then records whether the
 * "token rejected" marker now sits beside its token file. It records while it
 * runs, because the credential directory goes when the run ends.
 */
const ERASE_STUB = [
  `printf 'protocol=https\\nhost=github.com\\npath=${RUN_REPOSITORY}\\n\\n' | gh auth git-credential erase`,
  `if [ -e "\${VIBE_AGENT_GH_TOKEN_FILE%/*}/${AGENT_GH_TOKEN_REJECTED_FILE_NAME}" ]; then seen=yes; else seen=no; fi`,
  `printf '%s' "$seen" > "\${0%/*}/${MARKER_LOG}"`,
  `printf '{"type":"result","result":"ok"}\\n'`,
  "exit 0",
].join("\n");

Deno.test({
  name:
    "a claimed-issue run hands the guard shim its rejected-token marker: the agent's credential erase leaves the marker beside its token file (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  // The agent stub is a bash script, which cannot run on Windows.
  ignore: Deno.build.os === "windows",
  async fn() {
    await withTempDir(async (dir) => {
      const keyPath = await keyFile(dir);
      const gh = new FakeGitHub(() => Date.now());

      await withStubbedFetch(
        gh.fetch,
        () =>
          withAgentStub(ERASE_STUB, (stub) =>
            withClaimedIssueGuardContext(
              createClaimedIssueGuardContext(),
              async () => {
                seedClaimedIssueGuard(RUN_REPOSITORY, 12);
                const result = await runClaudeWithTimeout({
                  clock: fakeClock(),
                  prompt: "test",
                  timeoutSeconds: 30,
                  killAfterSeconds: 2,
                  agentBinaryPath: stub.path,
                  env: appEnv(keyPath),
                  agentCredentialRoot: `${dir}/creds`,
                });
                assert(
                  result.ok,
                  `expected ok, got ${!result.ok && result.error}`,
                );
                assertEquals(
                  await Deno.readTextFile(`${stub.dir}/${MARKER_LOG}`),
                  "yes",
                );
              },
            )),
      );
    }, "agent-run-spawn-test-");
  },
});

/** Written by the stub: whether the App key it was pointed at read as empty. */
const KEY_LOG = "key-mask.log";

/**
 * A stub that records whether the App key at `keyPath` reads as empty. The key
 * path is baked in, so the stub reads the same file the run was given.
 */
function keyMaskStub(keyPath: string): string {
  return [
    `KEY="${keyPath}"`,
    `if [ -s "$KEY" ]; then echo KEY=readable; else echo KEY=masked; fi > "\${0%/*}/${KEY_LOG}"`,
    `printf '{"type":"result","result":"ok"}\\n'`,
    "exit 0",
  ].join("\n");
}

Deno.test({
  name:
    "on Linux, a provisioned run launches the agent with the App key masked, so the agent reads it empty (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  // The mask is a Linux mount namespace; the agent stub is a bash script.
  ignore: Deno.build.os !== "linux",
  async fn() {
    // Needs unprivileged user namespaces: `unshare --user --mount` must be allowed.
    if (!await userNamespacesAvailable()) return;
    const ownUid = resolveOwnUid();
    assertEquals(await probeAgentCredentialMask([], ownUid), { ok: true });

    await withTempDir(async (dir) => {
      const keyPath = await keyFile(dir);
      const keyBefore = await Deno.readTextFile(keyPath);
      assert(keyBefore.length > 0, "the test App key must have contents");
      const credentialRoot = `${dir}/creds`;
      const gh = new FakeGitHub(() => Date.now());

      await withStubbedFetch(
        gh.fetch,
        () =>
          withAgentStub(
            keyMaskStub(keyPath),
            (stub) =>
              withClaimedIssueGuardContext(
                createClaimedIssueGuardContext(),
                async () => {
                  seedClaimedIssueGuard(RUN_REPOSITORY, 12);
                  const result = await runClaudeWithTimeout({
                    clock: fakeClock(),
                    prompt: "test",
                    timeoutSeconds: 30,
                    killAfterSeconds: 2,
                    agentBinaryPath: stub.path,
                    agentCredentialRoot: credentialRoot,
                    env: appEnv(keyPath),
                  });
                  assert(
                    result.ok,
                    `expected ok, got ${!result.ok && result.error}`,
                  );
                  // The agent could not read the App key: the mask hid it.
                  assertEquals(
                    (await Deno.readTextFile(`${stub.dir}/${KEY_LOG}`)).trim(),
                    "KEY=masked",
                  );
                },
              ),
          ),
      );

      // Positive control: the mask is per agent namespace, so the worker's own
      // copy of the key is untouched and still readable.
      assertEquals(await Deno.readTextFile(keyPath), keyBefore);
    }, "agent-run-spawn-test-");
  },
});

/** Written by the stub: one `NAME=readable|masked` line per credential path. */
const BROAD_LOG = "broad-mask.log";

/**
 * A shell line that reports whether `path` (a `/proc/<pid>/environ`) can be
 * read. It attempts the read with the `read` builtin: procfs reports
 * `st_size=0` for that file even when its contents are readable, so a
 * `[ -s ]` size test would say "masked" for an open file. The redirect fails
 * when the open is denied, and nothing read is printed or logged.
 */
function environReadLine(name: string, path: string, log: string): string {
  return `if { IFS= read -r -d '' _environ_entry < "${path}"; } 2>/dev/null; then echo ${name}=readable; else echo ${name}=masked; fi >> ${log}`;
}

Deno.test({
  name:
    "the environ read check reports readable for an unmasked process with a synthetic environment, and masked for a path that cannot be opened (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os !== "linux",
  async fn() {
    // Control for the PROC_ENVIRON case below: with no mask the check must
    // see the contents, or its "masked" answer proves nothing.
    //
    // spawn() returns once the child has swapped in its new address space,
    // but before the kernel has laid out its environment: until then
    // /proc/<pid>/environ reads as empty, which the check reports as
    // "masked" (Issue #6275). So the control is a shell that says "ready"
    // once it runs, which is after its exec has finished, and then waits on
    // stdin until the test closes it.
    const child = new Deno.Command("bash", {
      args: ["-c", "echo ready; read -r _"],
      env: { SYNTH_ENVIRON_5879: "synthetic-not-a-secret" },
      stdin: "piped",
      stdout: "piped",
      stderr: "null",
    }).spawn();
    const childOut = child.stdout.getReader();
    try {
      const first = await childOut.read();
      assertEquals(
        new TextDecoder().decode(first.value).trim(),
        "ready",
        "the control process never reported that it was running",
      );
      const run = async (path: string): Promise<string> => {
        const out = await new Deno.Command("bash", {
          args: ["-c", environReadLine("E", path, "/dev/stdout")],
          stdin: "null",
          stdout: "piped",
          stderr: "piped",
        }).output();
        return new TextDecoder().decode(out.stdout).trim();
      };
      assertEquals(await run(`/proc/${child.pid}/environ`), "E=readable");
      assertEquals(await run(`/proc/${child.pid}/nonexistent`), "E=masked");
    } finally {
      child.kill("SIGKILL");
      await child.stdin.close().catch(() => {});
      await childOut.cancel();
      await child.status;
    }
  },
});

Deno.test({
  name:
    "on Linux, a provisioned run launches the agent unable to read the broad gh credential at its source, its staged copy or ~/.config/gh, or the App key through the worker's /proc entry (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  // The mask is a Linux mount namespace; the agent stub is a bash script.
  ignore: Deno.build.os !== "linux",
  async fn() {
    if (!await userNamespacesAvailable()) return;
    const ownUid = resolveOwnUid();
    assertEquals(await probeAgentCredentialMask([], ownUid), { ok: true });

    await withTempDir(async (dir) => {
      const keyPath = await keyFile(dir);
      const home = `${dir}/home`;
      // Synthetic copies of the worker's broad gh credential, at the three
      // places a host run keeps one: the credential directory the staged
      // config is copied from, the staged GH_CONFIG_DIR, and ~/.config/gh.
      const sourceHosts = `${home}/.vibe-coder/credentials/gh/hosts.yml`;
      const stagedHosts = `${dir}/state/gh-config/hosts.yml`;
      const configHosts = `${home}/.config/gh/hosts.yml`;
      for (const path of [sourceHosts, stagedHosts, configHosts]) {
        await Deno.mkdir(path.slice(0, path.lastIndexOf("/")), {
          recursive: true,
        });
        await Deno.writeTextFile(path, "oauth_token: synthetic-broad-5879\n", {
          mode: 0o600,
        });
      }
      const env = new Map([
        ["GITHUB_APP_ID", APP_ID],
        ["GITHUB_APP_INSTALLATION_ID", INSTALLATION_ID],
        ["GITHUB_APP_PRIVATE_KEY_PATH", keyPath],
        ["HOME", home],
        ["GH_CONFIG_DIR", `${dir}/state/gh-config`],
      ]);
      const checks: [string, string][] = [
        ["SOURCE", sourceHosts],
        ["STAGED", stagedHosts],
        ["CONFIG", configHosts],
        ["KEY", keyPath],
        // The worker's own mount namespace, reached through /proc.
        ["PROC_ROOT_KEY", `/proc/${Deno.pid}/root${keyPath}`],
      ];
      // The worker's own environment is guarded by the namespace, not a mask,
      // and procfs reports its size as 0: it needs an actual read attempt.
      const environName = "PROC_ENVIRON";
      const stubScript = [
        ...checks.map(([name, path]) =>
          `if [ -s "${path}" ] && cat "${path}" >/dev/null 2>&1; then echo ${name}=readable; else echo ${name}=masked; fi >> "\${0%/*}/${BROAD_LOG}"`
        ),
        environReadLine(
          environName,
          `/proc/${Deno.pid}/environ`,
          `"\${0%/*}/${BROAD_LOG}"`,
        ),
        `printf '{"type":"result","result":"ok"}\\n'`,
        "exit 0",
      ].join("\n");
      const gh = new FakeGitHub(() => Date.now());

      await withStubbedFetch(
        gh.fetch,
        () =>
          withAgentStub(
            stubScript,
            (stub) =>
              withClaimedIssueGuardContext(
                createClaimedIssueGuardContext(),
                async () => {
                  seedClaimedIssueGuard(RUN_REPOSITORY, 12);
                  const result = await runClaudeWithTimeout({
                    clock: fakeClock(),
                    prompt: "test",
                    timeoutSeconds: 30,
                    killAfterSeconds: 2,
                    agentBinaryPath: stub.path,
                    agentCredentialRoot: `${dir}/creds`,
                    env: (name) => env.get(name),
                  });
                  assert(
                    result.ok,
                    `expected ok, got ${!result.ok && result.error}`,
                  );
                  const log = parseLog(
                    await Deno.readTextFile(`${stub.dir}/${BROAD_LOG}`),
                  );
                  for (const name of [...checks.map(([n]) => n), environName]) {
                    assertEquals(log.get(name), "masked", name);
                  }
                },
              ),
          ),
      );

      // Positive control: the worker still reads every copy and the key, so
      // "masked" above is the agent's namespace, not a missing file.
      for (const path of [sourceHosts, stagedHosts, configHosts, keyPath]) {
        assert((await Deno.readTextFile(path)).length > 0, path);
      }
    }, "agent-run-spawn-test-");
  },
});

/** Written by the stub: whether a sibling run's token was readable. */
const SIBLING_LOG = "sibling-mask.log";

Deno.test({
  name:
    "on Linux, a provisioned run launches the agent unable to read a sibling run's token directory (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  // The mask is a Linux mount namespace; the agent stub is a bash script.
  ignore: Deno.build.os !== "linux",
  async fn() {
    if (!await userNamespacesAvailable()) return;
    const ownUid = resolveOwnUid();
    assertEquals(await probeAgentCredentialMask([], ownUid), { ok: true });

    await withTempDir(async (dir) => {
      const keyPath = await keyFile(dir);
      const credentialRoot = `${dir}/creds`;
      const gh = new FakeGitHub(() => Date.now());
      const sibling = await agentRunCredential.makeAgentCredentialDir(
        credentialRoot,
      );
      try {
        await Deno.writeTextFile(`${sibling}/token`, "sibling-token");
        const stubScript = [
          `if cat "${sibling}/token" >/dev/null 2>&1; then echo SIBLING=readable; else echo SIBLING=hidden; fi > "\${0%/*}/${SIBLING_LOG}"`,
          `printf '{"type":"result","result":"ok"}\\n'`,
          "exit 0",
        ].join("\n");

        await withStubbedFetch(
          gh.fetch,
          () =>
            withAgentStub(
              stubScript,
              (stub) =>
                withClaimedIssueGuardContext(
                  createClaimedIssueGuardContext(),
                  async () => {
                    seedClaimedIssueGuard(RUN_REPOSITORY, 12);
                    const result = await runClaudeWithTimeout({
                      clock: fakeClock(),
                      prompt: "test",
                      timeoutSeconds: 30,
                      killAfterSeconds: 2,
                      agentBinaryPath: stub.path,
                      agentCredentialRoot: credentialRoot,
                      env: appEnv(keyPath),
                    });
                    assert(
                      result.ok,
                      `expected ok, got ${!result.ok && result.error}`,
                    );
                    assertEquals(
                      (await Deno.readTextFile(`${stub.dir}/${SIBLING_LOG}`))
                        .trim(),
                      "SIBLING=hidden",
                    );
                  },
                ),
            ),
        );

        // Positive control: the mask is per agent namespace.
        assertEquals(
          await Deno.readTextFile(`${sibling}/token`),
          "sibling-token",
        );
      } finally {
        await Deno.remove(sibling, { recursive: true });
      }
    }, "agent-run-spawn-test-");
  },
});

Deno.test({
  name:
    "on Linux, when the credential mask probe fails, the run warns with the cause and launches the agent unmasked (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  // The mask is a Linux mount namespace; the agent stub is a bash script.
  ignore: Deno.build.os !== "linux",
  async fn() {
    // No namespace prerequisite: the probe fails against a missing binary
    // whether or not user namespaces are allowed.
    await withTempDir(async (dir) => {
      const keyPath = await keyFile(dir);
      const credentialRoot = `${dir}/creds`;
      const gh = new FakeGitHub(() => Date.now());
      const captured = capturingLogger();

      await withStubbedFetch(
        gh.fetch,
        () =>
          withAgentStub(
            keyMaskStub(keyPath),
            (stub) =>
              withClaimedIssueGuardContext(
                createClaimedIssueGuardContext(),
                async () => {
                  seedClaimedIssueGuard(RUN_REPOSITORY, 12);
                  const result = await runClaudeWithTimeout({
                    clock: fakeClock(),
                    prompt: "test",
                    timeoutSeconds: 30,
                    killAfterSeconds: 2,
                    agentBinaryPath: stub.path,
                    agentCredentialRoot: credentialRoot,
                    unshareBinary: `${dir}/no-such-unshare`,
                    logger: captured.logger,
                    env: appEnv(keyPath),
                  });
                  assert(
                    result.ok,
                    `expected ok, got ${!result.ok && result.error}`,
                  );
                  const unavailable = captured.warns.filter((m) =>
                    m.includes("[SECURITY] [AGENT_CREDENTIAL_MASK_UNAVAILABLE]")
                  );
                  assertEquals(unavailable.length, 1);
                  // Every POSIX sh names the missing path; the cause wording varies by shell (dash: "not found", bash: "No such file or directory").
                  assertStringIncludes(
                    unavailable[0] ?? "",
                    `${dir}/no-such-unshare`,
                  );
                  assertMatch(
                    unavailable[0] ?? "",
                    /not found|No such file or directory/,
                  );
                  // The agent was launched unmasked and still ran.
                  assertEquals(
                    (await Deno.readTextFile(`${stub.dir}/${KEY_LOG}`)).trim(),
                    "KEY=readable",
                  );
                },
              ),
          ),
      );
    }, "agent-run-spawn-test-");
  },
});

Deno.test({
  name:
    "in a container, a credential mask that cannot be verified refuses the launch and revokes the run's tokens, and one that can is applied (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os !== "linux",
  async fn() {
    if (!(await userNamespacesAvailable())) return;
    await withTempDir(async (dir) => {
      const keyPath = await keyFile(dir);
      // Passes the provider's isolation probe, then loses only the App key's
      // mask: the fault the provider probe cannot see.
      const leaky = `${dir}/leaky-unshare`;
      await Deno.writeTextFile(
        leaky,
        [
          "#!/bin/sh",
          'for a; do shift; if [ "$a" = "' + keyPath +
          '" ]; then a=/nonexistent; fi; set -- "$@" "$a"; done',
          'case "$*" in */nonexistent*) echo "App key mask lost" >&2; exit 3;; esac',
          'exec unshare "$@"',
        ].join("\n"),
      );
      await Deno.chmod(leaky, 0o755);
      const home = `${dir}/home`;
      await Deno.mkdir(`${dir}/work`, { recursive: true });
      await Deno.mkdir(home);
      const inContainer: EnvLookup = (name) =>
        ({
          HOME: home,
          WORK_DIR: `${dir}/work`,
          VIBE_IMAGE_AGENT_PROVIDERS: "claude",
        })[name] ?? appEnv(keyPath)(name);

      for (const unshareBinary of [leaky, "unshare"]) {
        const gh = new FakeGitHub(() => Date.now());
        await withStubbedFetch(
          gh.fetch,
          () =>
            withAgentStub(
              keyMaskStub(keyPath),
              (stub) =>
                withClaimedIssueGuardContext(
                  createClaimedIssueGuardContext(),
                  async () => {
                    seedClaimedIssueGuard(RUN_REPOSITORY, 12);
                    const result = await runClaudeWithTimeout({
                      clock: fakeClock(),
                      prompt: "test",
                      timeoutSeconds: 30,
                      killAfterSeconds: 2,
                      agentBinaryPath: stub.path,
                      agentCredentialRoot: `${dir}/creds`,
                      unshareBinary,
                      logger: capturingLogger().logger,
                      env: inContainer,
                      parentEnv: { PATH: "/usr/bin:/bin", HOME: home },
                    });
                    const log = `${stub.dir}/${KEY_LOG}`;
                    if (unshareBinary === leaky) {
                      assert(!result.ok, "an unmasked launch was allowed");
                      assertStringIncludes(
                        result.error.message,
                        "[SECURITY] [AGENT_CREDENTIAL_MASK_UNAVAILABLE]",
                      );
                      assertStringIncludes(
                        result.error.message,
                        "App key mask lost",
                      );
                      assertEquals(await exists(log), false);
                      assertEquals(gh.revoked.length, 2);
                    } else {
                      assert(
                        result.ok,
                        `expected ok, got ${!result.ok && result.error}`,
                      );
                      assertEquals(
                        (await Deno.readTextFile(log)).trim(),
                        "KEY=masked",
                      );
                    }
                  },
                ),
            ),
        );
      }
    }, "agent-run-spawn-test-");
  },
});

for (const repo of [RUN_REPOSITORY, undefined]) {
  Deno.test({
    name: repo
      ? "a managed run with no claim gets a token scoped to its `repo` option (Issue #6566)"
      : "a managed run with no claim and no `repo` is refused, and the agent never starts (Issue #6566)",
    permissions: { run: true, read: true, write: true, env: true },
    ignore: Deno.build.os === "windows",
    async fn() {
      await withTempDir(async (dir) => {
        const keyPath = await keyFile(dir);
        const gh = new ScopedGitHub([RUN_REPOSITORY, `${OWNER}/other`]);
        const stubBody = `${
          RECORD_ENV_STUB.replace(
            "exit 0",
            `printf '%s' "$GH_CONFIG_DIR" > "\${0%/*}/gh-config-dir"\nexit 0`,
          )
        }`;

        await withStubbedFetch(
          gh.fetch,
          () =>
            withAgentStub(stubBody, (stub) =>
              withWriteRepoAllowlistContext(
                createWriteRepoAllowlistContext(),
                () =>
                  withClaimedIssueGuardContext(
                    createClaimedIssueGuardContext(),
                    async () => {
                      const result = await runClaudeWithTimeout({
                        clock: fakeClock(),
                        prompt: "test",
                        timeoutSeconds: 30,
                        killAfterSeconds: 2,
                        agentBinaryPath: stub.path,
                        env: managedEnv(keyPath),
                        agentCredentialRoot: `${dir}/creds`,
                        ...(repo ? { repo } : {}),
                      });

                      if (repo === undefined) {
                        assert(!result.ok, "expected the run to be refused");
                        assertStringIncludes(
                          result.error.message,
                          "named no target repository",
                        );
                        assertEquals(gh.minted, []);
                        assertEquals(
                          await exists(`${stub.dir}/${ENV_LOG}`),
                          false,
                        );
                        return;
                      }
                      assert(
                        result.ok,
                        `expected ok, got ${!result.ok && result.error}`,
                      );
                      const seen = parseLog(
                        await Deno.readTextFile(`${stub.dir}/${ENV_LOG}`),
                      );
                      // Discovery, then the write and read pair.
                      assertEquals(gh.minted.length, 3);
                      assertEquals(seen.get("GH_TOKEN"), gh.minted[1]);
                      assertEquals(gh.mintBodies[1]?.repositories, ["target"]);
                      assertEquals(gh.mintBodies[2]?.repositories, ["target"]);
                      assertStringIncludes(
                        await Deno.readTextFile(`${stub.dir}/gh-config-dir`),
                        `${dir}/creds/`,
                      );
                      assertEquals(
                        [...gh.revoked].sort(),
                        [...gh.minted].sort(),
                      );
                    },
                  ),
              )),
        );
      }, "agent-run-spawn-test-");
    },
  });
}

/** Logs what GitHub credential the child could see (Issue #6566). */
const GITHUB_FREE_STUB = [
  `log="\${0%/*}/${ENV_LOG}"`,
  'for v in GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN VIBE_AGENT_GH_TOKEN_FILE GITHUB_APP_ID GITHUB_APP_PRIVATE_KEY_PATH; do if [ -n "${!v+x}" ]; then printf \'LEAKED_%s=set\\n\' "$v" >> "$log"; fi; done',
  'shopt -s nullglob dotglob; entries=("$GH_CONFIG_DIR"/*)',
  `printf 'GH_TOKEN_SEEN=%s\\nGH_CONFIG_DIR=%s\\nCONFIG_ENTRIES=%s\\n' "\${GH_TOKEN-unset}" "$GH_CONFIG_DIR" "\${#entries[@]}" >> "$log"`,
  'if [ -d "$GH_CONFIG_DIR" ]; then printf \'CONFIG_IS_DIR=yes\\n\' >> "$log"; fi',
  `printf '{"type":"result","result":"ok"}\\n'`,
  "exit 0",
].join("\n");

/** A worker environment carrying every GitHub token an agent must not get. */
const ambientEnv = (home: string): Record<string, string> => ({
  // The host PATH, so the gh guard shim finds the gh binary.
  PATH: Deno.env.get("PATH") ?? "",
  HOME: home,
  GH_TOKEN: "ambient-token",
  GITHUB_TOKEN: "ambient-token",
  GH_ENTERPRISE_TOKEN: "ambient-token",
  GITHUB_ENTERPRISE_TOKEN: "ambient-token",
  GH_CONFIG_DIR: `${home}/worker-gh`,
  GITHUB_APP_ID: APP_ID,
});

/**
 * Drive one production entry point on a managed host with a seeded single-repo
 * target, and assert its agent launched with no GitHub credential.
 */
async function assertGitHubFreeLaunch(
  entry: (
    run: (
      options: RunClaudeOptions,
    ) => ReturnType<typeof runClaudeWithTimeout>,
  ) => Promise<unknown>,
): Promise<void> {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    let fetches = 0;
    await withAgentStub(GITHUB_FREE_STUB, async (stub) => {
      const context = createWriteRepoAllowlistContext();
      await withStubbedFetch(() => {
        fetches++;
        return Promise.reject(new Error("no request expected"));
      }, () =>
        withWriteRepoAllowlistContext(context, async () => {
          seedWriteRepoAllowlist(RUN_REPOSITORY);
          await entry((options) =>
            runClaudeWithTimeout({
              ...options,
              clock: fakeClock(),
              cwd: dir,
              env: managedEnv(keyPath),
              parentEnv: ambientEnv(dir),
              agentBinaryPath: stub.path,
              agentCredentialRoot: `${dir}/creds`,
            })
          );
        }));
      const seen = parseLog(
        await Deno.readTextFile(`${stub.dir}/${ENV_LOG}`),
      );
      assertEquals([...seen.keys()].filter((k) => k.startsWith("LEAKED_")), []);
      assertEquals(seen.get("GH_TOKEN_SEEN"), "unset");
      assertEquals(seen.get("CONFIG_ENTRIES"), "0");
      assertEquals(seen.get("CONFIG_IS_DIR"), "yes");
      const configDir = seen.get("GH_CONFIG_DIR") ?? "";
      assertStringIncludes(configDir, `${dir}/creds/`);
      assertEquals(await exists(configDir), false);
    });
    assertEquals(fetches, 0);
  });
}

for (
  const [name, entry] of [
    [
      "the health probe",
      (run) =>
        checkClaudeHealth(30, undefined, undefined, undefined, undefined, run),
    ],
    ["the Fable probe", (run) => checkFableAvailable(30, undefined, run)],
    [
      "summarisation",
      (run) => summariseLargeContent({ content: "x", runner: run }),
    ],
    [
      "stream compaction",
      (run) =>
        defaultCompactionRunner({
          prompt: "/compact",
          providerId: "claude",
          sessionId: "11111111-2222-4333-8444-555555555555",
          timeoutSeconds: 30,
        }, run),
    ],
  ] as [string, Parameters<typeof assertGitHubFreeLaunch>[0]][]
) {
  Deno.test({
    name:
      `managed: ${name} launches with no GitHub credential and no request (Issue #6566)`,
    permissions: { run: true, read: true, write: true, env: true },
    ignore: Deno.build.os === "windows",
    fn: () => assertGitHubFreeLaunch(entry),
  });
}

Deno.test({
  name: "managed: an unmarked launch with no target is refused (Issue #6566)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    await withTempDir(async (dir) => {
      const keyPath = await keyFile(dir);
      await withAgentStub(MARKER_STUB, async (stub) => {
        const result = await withWriteRepoAllowlistContext(
          createWriteRepoAllowlistContext(),
          () =>
            runClaudeWithTimeout({
              clock: fakeClock(),
              prompt: "x",
              timeoutSeconds: 30,
              cwd: dir,
              env: managedEnv(keyPath),
              agentBinaryPath: stub.path,
              agentCredentialRoot: `${dir}/creds`,
            }),
        );
        assert(!result.ok);
        assertStringIncludes(
          result.error.message,
          "the run named no target repository",
        );
        assertEquals(await exists(`${stub.dir}/${RAN_MARKER}`), false);
      });
    });
  },
});

Deno.test({
  name:
    "unmanaged: a launch marked GitHub-free still gets the run's token (Issue #6566)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    await withTempDir(async (dir) => {
      const keyPath = await keyFile(dir);
      const github = new FakeGitHub(() => Date.now());
      await withAgentStub(RECORD_ENV_STUB, async (stub) => {
        const context = createWriteRepoAllowlistContext();
        await withStubbedFetch(
          github.fetch,
          () =>
            withWriteRepoAllowlistContext(context, async () => {
              seedWriteRepoAllowlist(RUN_REPOSITORY);
              const result = await runClaudeWithTimeout({
                clock: fakeClock(),
                prompt: "x",
                timeoutSeconds: 30,
                githubAccess: "none",
                cwd: dir,
                env: appEnv(keyPath),
                agentBinaryPath: stub.path,
                agentCredentialRoot: `${dir}/creds`,
              });
              assert(result.ok);
            }),
        );
        const seen = parseLog(
          await Deno.readTextFile(`${stub.dir}/${ENV_LOG}`),
        );
        assert((seen.get("GH_TOKEN") ?? "") !== "");
        assertEquals(seen.get("HELD"), seen.get("GH_TOKEN"));
      });
    });
  },
});

/** A HOME whose git configuration holds the operator's own GitHub logins. */
async function ambientGitHome(dir: string, extra = ""): Promise<string> {
  const home = `${dir}/home`;
  await Deno.mkdir(home);
  await writeExecutableScript(
    `${home}/ambient-helper`,
    "#!/bin/sh\nprintf 'username=ambient\\npassword=ambient-password\\n'\n",
  );
  await Deno.writeTextFile(
    `${home}/.gitconfig`,
    `[credential]\n\thelper = ${home}/ambient-helper\n` +
      `[http "https://github.com/org"]\n` +
      `\textraheader = AUTHORIZATION: basic ambient-header\n${extra}`,
  );
  return home;
}

/** `GIT_CONFIG_GLOBAL` is named, because a container sets it over HOME. */
const gitHomeEnv = (home: string): Record<string, string> => ({
  ...ambientEnv(home),
  GIT_CONFIG_GLOBAL: `${home}/.gitconfig`,
  GIT_CONFIG_NOSYSTEM: "1",
});

/** Records what the agent's own git would send to GitHub (Issue #6566). */
const GIT_LOGIN_STUB = [
  'dir="${0%/*}"',
  `printf 'protocol=https\\nhost=github.com\\npath=${RUN_REPOSITORY}.git\\n\\n' | git credential fill > "$dir/fill" 2>&1 || true`,
  'git config --get-urlmatch http.extraheader https://github.com/org/r > "$dir/header" 2>&1 || true',
  `printf '%s' "\${GIT_SSH_COMMAND-unset}" > "$dir/ssh"`,
  `printf '{"type":"result","result":"ok"}\\n'`,
  "exit 0",
].join("\n");

for (const managed of [true, false]) {
  Deno.test({
    name: managed
      ? "a managed agent's git cannot use the operator's GitHub logins (Issue #6566)"
      : "an unmanaged agent's git keeps the operator's configuration (Issue #6566)",
    permissions: { run: true, read: true, write: true, env: true },
    ignore: Deno.build.os === "windows",
    async fn() {
      await withTempDir(async (dir) => {
        const keyPath = await keyFile(dir);
        const home = await ambientGitHome(dir);
        const gh = new ScopedGitHub([RUN_REPOSITORY]);
        await withStubbedFetch(
          gh.fetch,
          () =>
            withAgentStub(
              GIT_LOGIN_STUB,
              (stub) =>
                withWriteRepoAllowlistContext(
                  createWriteRepoAllowlistContext(),
                  () =>
                    withClaimedIssueGuardContext(
                      createClaimedIssueGuardContext(),
                      async () => {
                        const result = await runClaudeWithTimeout({
                          clock: fakeClock(),
                          prompt: "test",
                          timeoutSeconds: 30,
                          killAfterSeconds: 2,
                          cwd: dir,
                          repo: RUN_REPOSITORY,
                          agentBinaryPath: stub.path,
                          env: managed ? managedEnv(keyPath) : appEnv(keyPath),
                          parentEnv: gitHomeEnv(home),
                          agentCredentialRoot: `${dir}/creds`,
                        });
                        assert(
                          result.ok,
                          `expected ok, got ${!result.ok && result.error}`,
                        );
                        const read = (name: string) =>
                          Deno.readTextFile(`${stub.dir}/${name}`);
                        const fill = await read("fill");
                        const header = await read("header");
                        const ssh = await read("ssh");
                        if (!managed) {
                          assertStringIncludes(
                            fill,
                            "password=ambient-password",
                          );
                          assertStringIncludes(header, "ambient-header");
                          assertEquals(ssh, "unset");
                          return;
                        }
                        assert(!fill.includes("ambient"), fill);
                        // The shim answers with the run's write token, which
                        // needs the repository path.
                        assertStringIncludes(
                          fill,
                          `password=${gh.minted[1]}\n`,
                        );
                        assertEquals(header.trim(), "");
                        assertEquals(ssh, SSH_REFUSED_COMMAND);
                      },
                    ),
                ),
            ),
        );
      }, "agent-run-spawn-test-");
    },
  });
}

Deno.test({
  name:
    "a managed launch is refused while a git URL holds a GitHub login (Issue #6566)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    await withTempDir(async (dir) => {
      const keyPath = await keyFile(dir);
      const home = await ambientGitHome(
        dir,
        `[url "https://someuser:stored-secret@github.com/"]\n\tinsteadOf = gh:\n`,
      );
      const gh = new ScopedGitHub([RUN_REPOSITORY]);
      await withStubbedFetch(
        gh.fetch,
        () =>
          withAgentStub(MARKER_STUB, (stub) =>
            withWriteRepoAllowlistContext(
              createWriteRepoAllowlistContext(),
              () =>
                withClaimedIssueGuardContext(
                  createClaimedIssueGuardContext(),
                  async () => {
                    const result = await runClaudeWithTimeout({
                      clock: fakeClock(),
                      prompt: "test",
                      timeoutSeconds: 30,
                      killAfterSeconds: 2,
                      cwd: dir,
                      repo: RUN_REPOSITORY,
                      agentBinaryPath: stub.path,
                      env: managedEnv(keyPath),
                      parentEnv: gitHomeEnv(home),
                      agentCredentialRoot: `${dir}/creds`,
                    });
                    assert(!result.ok, "expected the run to be refused");
                    const message = result.error.message;
                    assertStringIncludes(message, "Refused to start the agent");
                    assertStringIncludes(message, "holds a GitHub login");
                    assert(!message.includes("stored-secret"), message);
                    assert(!message.includes("someuser"), message);
                    assertEquals(
                      await exists(`${stub.dir}/${RAN_MARKER}`),
                      false,
                    );
                    assert(gh.minted.length > 0, "no token was minted");
                    assertEquals(
                      [...gh.revoked].sort(),
                      [...gh.minted].sort(),
                    );
                  },
                ),
            )),
      );
    }, "agent-run-spawn-test-");
  },
});
