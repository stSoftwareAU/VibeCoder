/**
 * Codex's refusal to resume a thread it no longer holds is retried without the
 * session (Issue #6268).
 *
 * `codex exec resume <id>` for a thread missing from CODEX_HOME exits 1 before
 * any model call (recorded from 0.180.0; 0.179.0 words it the same). The
 * runner drops the session and retries once.
 *
 * The stub agent (named by path) logs whether each invocation resumed and
 * refuses with the recorded stderr.
 *
 * Uses Australian English throughout.
 */

import { assert, assertEquals } from "@std/assert";
import { runClaudeWithRetry } from "../lib/claude_runner.ts";
import {
  detectInvalidSessionId,
  detectResumedSessionUnusable,
} from "../lib/claude_executor.ts";
import {
  agentProviderById,
  IMAGE_AGENT_PROVIDERS_ENV,
} from "../lib/agent_provider.ts";
import type { Logger } from "../types.ts";
import { withAgentStub } from "./support/agent_stub.ts";
import { fakeClock } from "./support/fake_clock.ts";

const ID = "019b0000-0000-7000-8000-000000000000";
const ARG_LOG = "args.log";

const REFUSAL = Deno.readTextFileSync(
  new URL(
    "./fixtures/agent_output/codex-0.180.0-lost-session.stderr",
    import.meta.url,
  ),
).trimEnd();

Deno.test("detectInvalidSessionId - matches Codex's recorded lost-thread refusal", () => {
  assert(detectInvalidSessionId(REFUSAL));
  assert(detectResumedSessionUnusable(REFUSAL));
});

Deno.test("detectInvalidSessionId - Codex look-alikes do not fire", () => {
  for (
    const text of [
      "no rollout found",
      "rollout found for thread id",
      "Error: no such thread",
    ]
  ) {
    assertEquals(detectInvalidSessionId(text), false, text);
    assertEquals(detectResumedSessionUnusable(text), false, text);
  }
});

/** Stub: log whether the run resumed; refuse a resume with the recording. */
const STUB_BODY = [
  `argLog="$(dirname "$0")/${ARG_LOG}"`,
  `seen=none`,
  `for arg in "$@"; do`,
  `  [ "$arg" = "resume" ] && seen=resume`,
  `done`,
  `printf '%s\\n' "$seen" >> "$argLog"`,
  `if [ "$seen" != "none" ]; then`,
  `  cat >&2 <<'REFUSAL'`,
  REFUSAL,
  `REFUSAL`,
  `  exit 1`,
  `fi`,
  `printf '%s\\n' '{"type":"thread.started","thread_id":"${ID}"}'`,
  `printf '%s\\n' '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"done"}}'`,
  `printf '%s\\n' '{"type":"turn.completed","usage":{"input_tokens":8,"output_tokens":2}}'`,
  `exit 0`,
].join("\n");

Deno.test({
  name:
    "runClaudeWithRetry - codex resume of a missing thread retries without the session (Issue #6268)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const securityEvents: string[] = [];
    const warnings: string[] = [];
    const logger = {
      info: () => {},
      warn: (message: string) => {
        warnings.push(message);
      },
      error: () => {},
      debug: () => {},
      security: (event: string) => {
        securityEvents.push(event);
      },
      skipReason: () => {},
      timing: () => {},
      scanSummary: () => {},
      workerSummary: () => {},
    } as unknown as Logger;

    await withAgentStub(STUB_BODY, async (stub) => {
      const result = await runClaudeWithRetry(
        {
          clock: fakeClock(),
          prompt: "test",
          phase: "issue",
          agentProvider: "codex",
          // Host-native replay: this fixture exercises the CLI session refusal.
          env: (name: string) =>
            name === IMAGE_AGENT_PROVIDERS_ENV ? "" : undefined,
          agentBinaryPath: stub.path,
          timeoutSeconds: 30,
          killAfterSeconds: 2,
          logger,
          sessionResumeState: {
            sessionId: ID,
            phaseCount: 1,
            providerId: "codex",
          },
        },
        { maxRetries: 0, maxWaitSeconds: 1, initialWaitInterval: 0 },
      );
      const invocations = (await Deno.readTextFile(`${stub.dir}/${ARG_LOG}`))
        .split("\n")
        .filter(Boolean);

      assert(result.ok);
      if (!result.ok) return;
      assertEquals(invocations, ["resume", "none"]);
      assertEquals(result.value.exitCode, 0);
      assert(securityEvents.includes("INVALID_SESSION_ID"));
      // Codex was sent no session flag, so the warning must not name one.
      const name = agentProviderById("codex")!.displayName;
      const refusals = warnings.filter((w) =>
        w.includes(name) &&
        w.includes(`refused session "${ID}"`) &&
        w.includes("Retrying once without it")
      );
      assertEquals(refusals.length, 1, warnings.join(" | "));
      assert(!refusals[0]!.includes("session flags"), refusals[0]);
      assert(!refusals[0]!.includes("--session-id"), refusals[0]);
    }, { prefix: "codex_session_refusal_stub_" });
  },
});
