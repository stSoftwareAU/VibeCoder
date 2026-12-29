/**
 * The Codex output adapter (Issue #1695, parent #1694).
 *
 * Historical derived fixtures and recorded 0.179.0 and 0.180.0 CLI streams
 * cover both event envelope generations. Provenance is recorded in
 * worker/deno/tests/fixtures/agent_output/README.md.
 *
 * Australian English spelling throughout (behaviour, organisation).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { CODEX_OUTPUT_ADAPTER } from "../lib/codex_output_adapter.ts";

const FIXTURE_DIR = new URL("./fixtures/agent_output/", import.meta.url);

/** Read a fixture; a missing one fails loudly rather than testing nothing. */
function fixture(name: string): string {
  return Deno.readTextFileSync(new URL(name, FIXTURE_DIR));
}

const SUCCESS = fixture("codex-0.147.0-success.jsonl");
const USAGE_LIMIT = fixture("codex-0.147.0-usage-limit.jsonl");
const RATE_LIMIT = fixture("codex-0.147.0-rate-limit-429.jsonl");
const AUTH_401 = fixture("codex-0.147.0-auth-401.jsonl");
const NOT_LOGGED_IN_ERR = fixture("codex-0.147.0-not-logged-in.stderr");
const MODEL_UNAVAILABLE = fixture("codex-0.147.0-model-unavailable.jsonl");
const MALFORMED = fixture("codex-0.147.0-malformed.jsonl");
const LEGACY = fixture("codex-0.147.0-legacy-envelope.jsonl");

/** Fixed clock so a `resets_in_seconds` window is asserted exactly. */
const NOW_MS = Date.UTC(2026, 8, 9, 4, 0, 0);

Deno.test("codex adapter - real 0.179.0 JSON stream preserves the completed result and usage", () => {
  const decoded = CODEX_OUTPUT_ADAPTER.decode(
    fixture("codex-0.179.0-recorded.jsonl"),
  );
  assertEquals(decoded.status, "completed");
  assertEquals(decoded.textSource, "final");
  assertEquals(decoded.text, "fixture success");
  assertEquals(decoded.sessionId, "01a29653-0200-7ff1-bc70-a81e81d48b5d");
  assertEquals(decoded.usage?.inputTokens, 8);
  assertEquals(decoded.usage?.cacheReadTokens, 4);
  assertEquals(decoded.usage?.outputTokens, 3);
});

Deno.test("codex adapter - real 0.179.0 tool output cannot replace the final answer", () => {
  const decoded = CODEX_OUTPUT_ADAPTER.decode(
    fixture("codex-0.179.0-tool-recorded.jsonl"),
  );
  assertEquals(decoded.status, "completed");
  assertEquals(decoded.textSource, "final");
  assertEquals(decoded.text, "fixture success");
  assertEquals(decoded.sessionId, "01a296b3-5608-7143-9f2f-b2ac710fd070");
  assertEquals(decoded.usage?.inputTokens, 16);
  assertEquals(decoded.usage?.cacheReadTokens, 8);
  assertEquals(decoded.usage?.outputTokens, 6);
});

Deno.test("codex adapter - real 0.180.0 MCP task stream decodes to its final answer", () => {
  const decoded = CODEX_OUTPUT_ADAPTER.decode(
    fixture("codex-0.180.0-mcp-task-recorded.jsonl"),
  );
  assertEquals(decoded.status, "completed");
  assertEquals(decoded.text, "fixture success");
  assertEquals(decoded.errors, []);
  assertEquals(decoded.malformedLines, 0);
  // input_tokens (24) includes the cached count (8).
  assertEquals(decoded.usage, {
    inputTokens: 16,
    outputTokens: 6,
    cacheCreationTokens: 0,
    cacheReadTokens: 8,
  });
});

Deno.test("codex adapter - the recorded lost-thread refusal is invalid-session (Issue #6268)", () => {
  const stderr = fixture("codex-0.180.0-lost-session.stderr");
  const failure = CODEX_OUTPUT_ADAPTER.classify(
    { stdout: "", stderr, exitCode: 1 },
    CODEX_OUTPUT_ADAPTER.decode(""),
  );

  assertEquals(failure?.category, "invalid-session");
  assertEquals(failure?.terminal, false);
  assertStringIncludes(
    failure?.message ?? "",
    "no rollout found for thread id",
  );
});

Deno.test("codex adapter - an unrelated rollout failure is not a refused session (Issue #6268)", () => {
  const failure = CODEX_OUTPUT_ADAPTER.classify(
    {
      stdout: "",
      stderr: "Error: rollout failed for deployment 12",
      exitCode: 1,
    },
    CODEX_OUTPUT_ADAPTER.decode(""),
  );

  assertEquals(failure?.category, "task-failure");
});

Deno.test("codex adapter - a completed turn yields the final agent message, session, usage and progress", () => {
  const decoded = CODEX_OUTPUT_ADAPTER.decode(SUCCESS);

  assertEquals(decoded.status, "completed");
  assertEquals(decoded.textSource, "final");
  assertStringIncludes(decoded.text, "Fixed the parser and the suite passes.");
  assertEquals(decoded.sessionId, "0199a5b2-7f31-7c4a-9e08-2b6a4c1d5e77");
  // Codex's input_tokens (18,342) includes the cached count (16,000).
  assertEquals(decoded.usage?.inputTokens, 2342);
  assertEquals(decoded.usage?.cacheReadTokens, 16000);
  assertEquals(decoded.usage?.outputTokens, 1201);
  assert(decoded.progress.events >= 3, "item events were not counted");
});

/** A minimal completed Codex turn carrying the given `usage` object. */
function turnWithUsage(usage: Record<string, number>): string {
  return [
    '{"type":"item.completed","item":{"type":"agent_message","text":"done"}}',
    JSON.stringify({ type: "turn.completed", usage }),
  ].join("\n");
}

Deno.test("codex adapter - cached input is not counted again as uncached input (Issue #5125)", () => {
  const decoded = CODEX_OUTPUT_ADAPTER.decode(turnWithUsage({
    input_tokens: 1200,
    cached_input_tokens: 900,
    output_tokens: 300,
  }));

  assertEquals(decoded.usage, {
    inputTokens: 300,
    outputTokens: 300,
    cacheCreationTokens: 0,
    cacheReadTokens: 900,
  });
});

Deno.test("codex adapter - usage without cached_input_tokens keeps the whole input uncached (Issue #5125)", () => {
  const decoded = CODEX_OUTPUT_ADAPTER.decode(turnWithUsage({
    input_tokens: 500,
    output_tokens: 20,
  }));

  assertEquals(decoded.usage?.inputTokens, 500);
  assertEquals(decoded.usage?.cacheReadTokens, 0);
});

Deno.test("codex adapter - cached input above total input never yields negative uncached input (Issue #5125)", () => {
  const decoded = CODEX_OUTPUT_ADAPTER.decode(turnWithUsage({
    input_tokens: 100,
    cached_input_tokens: 150,
    output_tokens: 5,
  }));

  assertEquals(decoded.usage?.inputTokens, 0);
  assertEquals(decoded.usage?.cacheReadTokens, 150);
});

Deno.test("codex adapter - a success quoting a rate limit is a success, not a refusal", () => {
  const decoded = CODEX_OUTPUT_ADAPTER.decode(SUCCESS);
  const failure = CODEX_OUTPUT_ADAPTER.classify(
    { stdout: SUCCESS, stderr: "", exitCode: 0 },
    decoded,
  );

  assertStringIncludes(decoded.text, "429 Too Many Requests");
  assertEquals(failure, undefined);
});

Deno.test("codex adapter - JSON envelopes are never handed back as prose", () => {
  const envelopesOnly = [
    '{"type":"thread.started","thread_id":"t-9"}',
    '{"type":"turn.started"}',
  ].join("\n");

  const decoded = CODEX_OUTPUT_ADAPTER.decode(envelopesOnly);

  assertEquals(decoded.text, "");
  assertEquals(decoded.textSource, "none");
  assertEquals(decoded.status, "incomplete");
});

Deno.test("codex adapter - a subscription window carries its scope and reset", () => {
  const decoded = CODEX_OUTPUT_ADAPTER.decode(USAGE_LIMIT);
  const failure = CODEX_OUTPUT_ADAPTER.classify(
    { stdout: USAGE_LIMIT, stderr: "", exitCode: 1, nowMs: NOW_MS },
    decoded,
  );

  assertEquals(decoded.status, "failed");
  assertEquals(failure?.category, "quota-exhausted");
  assertEquals(failure?.evidence, "structured");
  assertEquals(failure?.quota?.scope, "weekly");
  assertEquals(failure?.quota?.resetEpochMs, NOW_MS + 259_200_000);
  assertEquals(failure?.terminal, true);
});

Deno.test("codex adapter - a 429 is a transient rate limit with its retry-after, not an exhausted subscription", () => {
  const decoded = CODEX_OUTPUT_ADAPTER.decode(RATE_LIMIT);
  const failure = CODEX_OUTPUT_ADAPTER.classify(
    { stdout: RATE_LIMIT, stderr: "", exitCode: 1, nowMs: NOW_MS },
    decoded,
  );

  assertEquals(failure?.category, "rate-limit");
  assertEquals(failure?.httpStatus, 429);
  assertEquals(failure?.retryAfterSeconds, 30);
  assertEquals(failure?.terminal, false);
  assertEquals(failure?.quota, undefined);
});

Deno.test("codex adapter - a 401 is authentication, never model-unavailable", () => {
  const decoded = CODEX_OUTPUT_ADAPTER.decode(AUTH_401);
  const failure = CODEX_OUTPUT_ADAPTER.classify(
    { stdout: AUTH_401, stderr: "", exitCode: 1 },
    decoded,
  );

  assertEquals(failure?.category, "authentication");
  assertEquals(failure?.httpStatus, 401);
});

Deno.test("codex adapter - a stderr-only failure with no events at all still classifies", () => {
  const decoded = CODEX_OUTPUT_ADAPTER.decode("");
  const failure = CODEX_OUTPUT_ADAPTER.classify(
    { stdout: "", stderr: NOT_LOGGED_IN_ERR, exitCode: 1 },
    decoded,
  );

  assertEquals(decoded.status, "unknown");
  assertEquals(failure?.category, "authentication");
  assertEquals(failure?.evidence, "prose");
  assertStringIncludes(failure?.message ?? "", "codex login");
});

Deno.test("codex adapter - a refused model is model-unavailable", () => {
  const decoded = CODEX_OUTPUT_ADAPTER.decode(MODEL_UNAVAILABLE);
  const failure = CODEX_OUTPUT_ADAPTER.classify(
    { stdout: MODEL_UNAVAILABLE, stderr: "", exitCode: 1 },
    decoded,
  );

  assertEquals(failure?.category, "model-unavailable");
  assertEquals(failure?.terminal, true);
});

Deno.test("codex adapter - malformed and truncated JSONL is skipped, never thrown on", () => {
  const decoded = CODEX_OUTPUT_ADAPTER.decode(MALFORMED);

  assertEquals(decoded.text, "Partial run: the branch is pushed.");
  assertEquals(decoded.textSource, "final");
  assert(decoded.malformedLines >= 2, "malformed lines were not counted");
  // The turn never completed, so the run is incomplete — not a success.
  assertEquals(decoded.status, "incomplete");
});

Deno.test("codex adapter - the legacy msg envelope decodes to the same contract", () => {
  const decoded = CODEX_OUTPUT_ADAPTER.decode(LEGACY);

  assertEquals(decoded.status, "completed");
  assertEquals(decoded.text, "Rebased onto the milestone branch and pushed.");
  assertEquals(decoded.sessionId, "0199a5b2-7f31-7c4a-9e08-2b6a4c1d5e7d");
  // input_tokens (9,100) includes the cached count (8,000).
  assertEquals(decoded.usage?.inputTokens, 1100);
  assertEquals(decoded.usage?.cacheReadTokens, 8000);
  assertEquals(decoded.usage?.outputTokens, 430);
  // A window that is merely 41.5% used is reported, not treated as exhausted.
  assertEquals(decoded.quota?.usedFraction, 0.415);
  assertEquals(decoded.quota?.scope, "five-hour");
});

Deno.test("codex adapter - a used-but-not-exhausted window is no failure at all", () => {
  const decoded = CODEX_OUTPUT_ADAPTER.decode(LEGACY);
  const failure = CODEX_OUTPUT_ADAPTER.classify(
    { stdout: LEGACY, stderr: "", exitCode: 0 },
    decoded,
  );

  assertEquals(failure, undefined);
});

Deno.test("codex adapter - the worker's own cancellation outranks the stream", () => {
  const decoded = CODEX_OUTPUT_ADAPTER.decode(USAGE_LIMIT);
  const failure = CODEX_OUTPUT_ADAPTER.classify(
    { stdout: USAGE_LIMIT, stderr: "", exitCode: 143, cancelled: true },
    decoded,
  );

  assertEquals(failure?.category, "cancelled");
  assertEquals(failure?.evidence, "process");
});

Deno.test("codex adapter - unknown structured error fields are preserved verbatim", () => {
  const decoded = CODEX_OUTPUT_ADAPTER.decode(USAGE_LIMIT);
  const error = decoded.errors.find((e) => e.code === "usage_limit_reached");

  assert(error, "the structured error was not captured");
  assertEquals(error?.raw.plan_type, "pro");
});

Deno.test("codex adapter - plain-text stdout is passed through, not thrown away", () => {
  const panic =
    "thread 'main' panicked at codex-core/src/lib.rs:42\nnote: run with RUST_BACKTRACE=1\n";

  const decoded = CODEX_OUTPUT_ADAPTER.decode(panic);

  assertEquals(decoded.textSource, "raw");
  assertEquals(decoded.text, panic);
  assertEquals(decoded.status, "unknown");
});

Deno.test("codex adapter - a JSON object that is no event at all is counted, not dropped", () => {
  const decoded = CODEX_OUTPUT_ADAPTER.decode(
    '{"unrecognised":"envelope"}\n{"type":"turn.started"}\n',
  );

  assertEquals(decoded.malformedLines, 1);
});

Deno.test("codex adapter - a refused session is invalid-session, not an ordinary failure", () => {
  const stdout = JSON.stringify({
    type: "turn.failed",
    error: {
      type: "session_not_found",
      message: "No recorded session to resume for this thread.",
    },
  });

  const failure = CODEX_OUTPUT_ADAPTER.classify(
    { stdout, stderr: "", exitCode: 1 },
    CODEX_OUTPUT_ADAPTER.decode(stdout),
  );

  assertEquals(failure?.category, "invalid-session");
  assertEquals(failure?.terminal, false);
});

Deno.test("codex adapter - a refusal that states no window takes the window the stream reported", () => {
  const stdout = [
    JSON.stringify({
      id: "0",
      msg: {
        type: "token_count",
        info: { total_token_usage: { input_tokens: 10, output_tokens: 2 } },
        rate_limits: {
          primary: {
            used_percent: 100,
            window_minutes: 300,
            resets_in_seconds: 600,
          },
        },
      },
    }),
    JSON.stringify({
      type: "turn.failed",
      error: {
        type: "usage_limit_reached",
        message: "You have hit your limit.",
      },
    }),
  ].join("\n");

  const failure = CODEX_OUTPUT_ADAPTER.classify(
    { stdout, stderr: "", exitCode: 1, nowMs: NOW_MS },
    CODEX_OUTPUT_ADAPTER.decode(stdout),
  );

  assertEquals(failure?.category, "quota-exhausted");
  // The refusal named no window; the stream's own 300-minute one fills it.
  assertEquals(failure?.quota?.scope, "five-hour");
  assertEquals(failure?.quota?.resetEpochMs, NOW_MS + 600_000);
  assertEquals(failure?.quota?.usedFraction, 1);
});

Deno.test("codex adapter - a 402 Insufficient Balance is an exhausted allowance, not a task failure (Issue #2613)", () => {
  const failure = CODEX_OUTPUT_ADAPTER.classify(
    {
      stdout: "",
      stderr: "API Error: 402 Insufficient Balance",
      exitCode: 1,
    },
    CODEX_OUTPUT_ADAPTER.decode(""),
  );

  assertEquals(failure?.category, "quota-exhausted");
  assertEquals(failure?.httpStatus, 402);
});

Deno.test("codex adapter - a transport failure in prose is network, never a rate limit", () => {
  const stderr = "error: stream disconnected before completion: ECONNRESET";
  const failure = CODEX_OUTPUT_ADAPTER.classify(
    { stdout: "", stderr, exitCode: 1 },
    CODEX_OUTPUT_ADAPTER.decode(""),
  );

  assertEquals(failure?.category, "network");
  assertEquals(failure?.evidence, "prose");
  assertStringIncludes(failure?.message ?? "", "could not reach the API");
});

Deno.test("codex adapter - an unrecognised non-zero exit is a task failure", () => {
  const failure = CODEX_OUTPUT_ADAPTER.classify(
    { stdout: "", stderr: "something odd happened", exitCode: 3 },
    CODEX_OUTPUT_ADAPTER.decode(""),
  );

  assertEquals(failure?.category, "task-failure");
  assertEquals(failure?.evidence, "process");
  assertStringIncludes(failure?.message ?? "", "exited 3");
});

/** The provider's own safety-flag text, with its curly apostrophe (Issue #5506). */
const SAFETY_FLAG_MESSAGE =
  "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. If you’re doing authorized security work that requires more cyber permissive safeguards, apply for Daybreak access via https://platform.openai.com/settings/organization/status-and-access before retrying.";

Deno.test("codex adapter - a safety-flag refusal is a task failure, never an authentication refusal (Issue #5506)", () => {
  const stdout = [
    JSON.stringify({ type: "error", message: SAFETY_FLAG_MESSAGE }),
    JSON.stringify({
      type: "turn.failed",
      error: { message: SAFETY_FLAG_MESSAGE },
    }),
  ].join("\n");

  const failure = CODEX_OUTPUT_ADAPTER.classify(
    { stdout, stderr: "", exitCode: 1 },
    CODEX_OUTPUT_ADAPTER.decode(stdout),
  );

  assertEquals(failure?.category, "task-failure");
  assert(
    (failure?.message ?? "").startsWith(
      "Codex refused the content as a safety risk",
    ),
    failure?.message,
  );
});

Deno.test("codex adapter - a hostile safety-flag prefix with no risk word returns and is not the safety refusal (Issue #5506)", () => {
  const hostile = "content was flagged for possible " + " ".repeat(50_000) +
    "x";
  const stdout = JSON.stringify({
    type: "turn.failed",
    error: { message: hostile },
  });

  const failure = CODEX_OUTPUT_ADAPTER.classify(
    { stdout, stderr: "", exitCode: 1 },
    CODEX_OUTPUT_ADAPTER.decode(stdout),
  );

  assert(
    !(failure?.message ?? "").startsWith(
      "Codex refused the content as a safety risk",
    ),
    failure?.message,
  );
});
