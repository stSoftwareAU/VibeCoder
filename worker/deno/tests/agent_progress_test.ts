/**
 * Tests for the agent-phase progress tracker (Issue #4169).
 *
 * A 70+ minute execute phase used to show nothing in worker-*.log between
 * "Processing issue …" and the outcome — indistinguishable from a hang
 * without host access. The worker already parses the agent's stream-json
 * (the no-output watchdog proves it); the tracker turns those events into
 * one compact progress line per interval.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  type AgentActivitySnapshot,
  AgentProgressTracker,
} from "../lib/agent_progress.ts";
import {
  agentStubGate,
  createAgentStub,
  releaseAgentStub,
} from "./support/agent_stub.ts";
import { fakeClock } from "./support/fake_clock.ts";
import type { Logger } from "../types.ts";

function toolUseLine(name: string, input: Record<string, unknown>): string {
  return JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", name, input }] },
  }) + "\n";
}

Deno.test("agent_progress - stays silent before the interval elapses", () => {
  let clock = 1_000_000;
  const lines: string[] = [];
  const tracker = new AgentProgressTracker({
    phase: "execute",
    intervalMs: 60_000,
    log: (m) => lines.push(m),
    now: () => clock,
  });

  tracker.feed(toolUseLine("Edit", { file_path: "worker/deno/lib/a.ts" }));
  clock += 30_000;
  tracker.feed(toolUseLine("Bash", { command: "deno test" }));
  assertEquals(lines, [], "no line before the interval");
});

Deno.test("agent_progress - emits one compact line per interval with the last tool call", () => {
  let clock = 1_000_000;
  const lines: string[] = [];
  const tracker = new AgentProgressTracker({
    phase: "execute",
    intervalMs: 60_000,
    log: (m) => lines.push(m),
    now: () => clock,
  });

  tracker.feed(toolUseLine("Read", { file_path: "README.md" }));
  clock += 55_000;
  tracker.feed(toolUseLine("Edit", { file_path: "worker/deno/lib/b.ts" }));
  clock += 8_000; // 63s since start — interval elapsed
  tracker.feed(toolUseLine("Bash", { command: "git status" }));

  assertEquals(lines.length, 1, "exactly one line per interval");
  const line = lines[0]!;
  assertStringIncludes(line, "[agent-progress] execute");
  assertStringIncludes(line, "1m3s elapsed");
  assertStringIncludes(line, "3 tool calls");
  assertStringIncludes(line, "Bash git status");
  assertStringIncludes(line, "0s ago");

  // The next interval produces the next line, not a flood.
  clock += 30_000;
  tracker.feed(toolUseLine("Write", { file_path: "notes.md" }));
  assertEquals(lines.length, 1);
  clock += 31_000;
  tracker.feed(toolUseLine("Edit", { file_path: "worker/deno/lib/c.ts" }));
  assertEquals(lines.length, 2);
  assertStringIncludes(lines[1]!, "5 tool calls");
});

Deno.test("agent_progress - reassembles tool_use events split across chunks", () => {
  let clock = 1_000_000;
  const lines: string[] = [];
  const tracker = new AgentProgressTracker({
    phase: "planning",
    intervalMs: 1_000,
    log: (m) => lines.push(m),
    now: () => clock,
  });

  const whole = toolUseLine("Edit", { file_path: "split/across/chunks.ts" });
  tracker.feed(whole.slice(0, 25));
  clock += 2_000;
  tracker.feed(whole.slice(25));

  assertEquals(lines.length, 1);
  assertStringIncludes(lines[0]!, "1 tool call");
  assertStringIncludes(lines[0]!, "split/across/chunks.ts");
});

Deno.test("agent_progress - non-JSON noise and text blocks never break tracking", () => {
  let clock = 1_000_000;
  const lines: string[] = [];
  const tracker = new AgentProgressTracker({
    phase: "grill-me",
    intervalMs: 1_000,
    log: (m) => lines.push(m),
    now: () => clock,
  });

  tracker.feed("not json at all\n{broken json\n");
  tracker.feed(
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "thinking aloud" }] },
    }) + "\n",
  );
  clock += 2_000;
  tracker.feed("more noise\n");

  assertEquals(lines.length, 1, "activity without tool calls still reports");
  assertStringIncludes(lines[0]!, "0 tool calls");
  assertStringIncludes(lines[0]!, "grill-me");
});

Deno.test("agent_progress - long bash commands are truncated in the summary", () => {
  let clock = 1_000_000;
  const lines: string[] = [];
  const tracker = new AgentProgressTracker({
    phase: "execute",
    intervalMs: 1_000,
    log: (m) => lines.push(m),
    now: () => clock,
  });

  tracker.feed(toolUseLine("Bash", { command: "x".repeat(300) }));
  clock += 2_000;
  tracker.feed("\n"); // interval check fires with the long call still last

  assert(lines[0]!.length < 260, `line too long: ${lines[0]!.length}`);
  assertStringIncludes(lines[0]!, "…");
});

// ---------------------------------------------------------------------------
// snapshot() — the readable activity signal (Issue #4293, part of #4290)
// ---------------------------------------------------------------------------

Deno.test("agent_progress - snapshot before any chunk: zero calls, no tool time, no chunk time advanced (Issue #4293)", () => {
  const clock = 1_000_000;
  const tracker = new AgentProgressTracker({
    phase: "execute",
    log: () => undefined,
    now: () => clock,
  });
  const snap = tracker.snapshot();
  assertEquals(snap.toolCalls, 0);
  assertEquals(snap.lastToolCallAtMs, undefined);
  // Nothing fed yet: the chunk time is the construction time.
  assertEquals(snap.lastChunkAtMs, 1_000_000);
});

Deno.test("agent_progress - snapshot: prose-only chunks advance lastChunkAtMs but never lastToolCallAtMs (Issue #4293)", () => {
  let clock = 1_000_000;
  const tracker = new AgentProgressTracker({
    phase: "execute",
    log: () => undefined,
    now: () => clock,
  });
  clock += 5_000;
  tracker.feed(
    '{"type":"assistant","message":{"content":[{"type":"text","text":"thinking…"}]}}\n',
  );
  clock += 5_000;
  tracker.feed("plain prose that is not JSON at all\n");
  const snap = tracker.snapshot();
  assertEquals(snap.toolCalls, 0);
  assertEquals(snap.lastToolCallAtMs, undefined);
  assertEquals(snap.lastChunkAtMs, 1_010_000);
});

Deno.test("agent_progress - snapshot: one tool call, then many, with the last call's time (Issue #4293)", () => {
  let clock = 1_000_000;
  const tracker = new AgentProgressTracker({
    phase: "execute",
    log: () => undefined,
    now: () => clock,
  });
  clock += 1_000;
  tracker.feed(toolUseLine("Read", { file_path: "a.ts" }));
  let snap = tracker.snapshot();
  assertEquals(snap.toolCalls, 1);
  assertEquals(snap.lastToolCallAtMs, 1_001_000);
  assertEquals(snap.lastChunkAtMs, 1_001_000);

  for (let i = 0; i < 4; i++) {
    clock += 1_000;
    tracker.feed(toolUseLine("Bash", { command: `step ${i}` }));
  }
  snap = tracker.snapshot();
  assertEquals(snap.toolCalls, 5);
  assertEquals(snap.lastToolCallAtMs, 1_005_000);
});

Deno.test("agent_progress - snapshot: a tool call is stamped with its own chunk's time, so lastToolCallAtMs never overtakes lastChunkAtMs (Issue #508)", () => {
  // A clock that ticks on every read — the real millisecond tick that used to
  // land between feed()'s chunk stamp and the tool call's own Date.now(),
  // leaving the tool call dated after the chunk that carried it.
  let clock = 1_000_000;
  const tracker = new AgentProgressTracker({
    phase: "execute",
    log: () => undefined,
    now: () => ++clock,
  });
  tracker.feed(toolUseLine("Read", { file_path: "a.ts" }));
  const snap = tracker.snapshot();
  assertEquals(snap.toolCalls, 1);
  assert(snap.lastToolCallAtMs !== undefined);
  assertEquals(
    snap.lastToolCallAtMs,
    snap.lastChunkAtMs,
    "a tool call carries the timestamp of the chunk it arrived in",
  );

  // The invariant holds across many tool calls in one chunk too.
  tracker.feed(
    `${toolUseLine("Bash", { command: "one" })}\n${
      toolUseLine("Bash", { command: "two" })
    }`,
  );
  const later = tracker.snapshot();
  assertEquals(later.toolCalls, 3);
  assert(
    later.lastChunkAtMs >= later.lastToolCallAtMs!,
    `chunk ${later.lastChunkAtMs} must not precede tool call ${later.lastToolCallAtMs}`,
  );
});

Deno.test("agent_progress - snapshot: a tool_use line split across two feeds counts once, at the completing chunk's time (Issue #4293)", () => {
  let clock = 1_000_000;
  const tracker = new AgentProgressTracker({
    phase: "execute",
    log: () => undefined,
    now: () => clock,
  });
  const line = toolUseLine("Edit", { file_path: "worker/deno/lib/x.ts" });
  const cut = Math.floor(line.length / 2);
  clock += 1_000;
  tracker.feed(line.slice(0, cut));
  assertEquals(tracker.snapshot().toolCalls, 0, "half a line is not a call");
  assertEquals(tracker.snapshot().lastChunkAtMs, 1_001_000);
  clock += 1_000;
  tracker.feed(line.slice(cut));
  const snap = tracker.snapshot();
  assertEquals(snap.toolCalls, 1);
  assertEquals(snap.lastToolCallAtMs, 1_002_000);
});

Deno.test("agent_progress - snapshot: malformed and non-JSON lines never throw and never count as tool activity (Issue #4293)", () => {
  let clock = 1_000_000;
  const tracker = new AgentProgressTracker({
    phase: "execute",
    log: () => undefined,
    now: () => clock,
  });
  clock += 1_000;
  tracker.feed(
    '{"type":"assistant","message":{"content":[{"type":"tool_use"\n',
  ); // truncated JSON mentioning tool_use
  tracker.feed('not json but says "tool_use" in prose\n');
  tracker.feed("{}\n");
  tracker.feed('{"message":{"content":"tool_use"}}\n'); // content not an array
  const snap = tracker.snapshot();
  assertEquals(snap.toolCalls, 0);
  assertEquals(snap.lastToolCallAtMs, undefined);
  assertEquals(snap.lastChunkAtMs, 1_001_000);
});

Deno.test({
  name:
    "agent_progress - runClaudeWithTimeout logs progress lines from a live stream (Issue #4169)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const toolLine = JSON.stringify({
      type: "assistant",
      message: {
        content: [{
          type: "tool_use",
          name: "Edit",
          input: { file_path: "worker/deno/lib/live.ts" },
        }],
      },
    });
    // Named by path, never installed on the process-wide `PATH` (Issue #960).
    // The gap between the two chunks is the test's to place, not a `sleep`'s
    // (PR #1170 follow-up): the stub blocks on the gate, the test advances the
    // runner's own clock past the progress interval, and only then releases
    // it — so the second chunk is provably on the far side of the interval on
    // any host under any load.
    const stub = await createAgentStub(
      `printf '%s\\n' '${toolLine}'\n` +
        agentStubGate() +
        `printf '%s\\n' '${toolLine}'\n` +
        `printf '%s\\n' '{"type":"result","result":"done"}'\n`,
      { prefix: "agent_progress_stub_" },
    );

    const logs: string[] = [];
    const logger = {
      info: (m: string) => logs.push(m),
      warn: (m: string) => logs.push(m),
      error: (m: string) => logs.push(m),
    } as unknown as Logger;

    try {
      const { runClaudeWithTimeout } = await import(
        "../lib/claude_runner.ts"
      );
      const clock = fakeClock();
      const firstChunk = Promise.withResolvers<void>();
      const run = runClaudeWithTimeout({
        clock,
        prompt: "test",
        agentBinaryPath: stub.path,
        phase: "execute",
        timeoutSeconds: 30,
        killAfterSeconds: 1,
        progressIntervalMs: 1_000,
        logger,
        onActivity: () => firstChunk.resolve(),
      });
      // The first chunk has landed, so the tracker's emit clock is set.
      await firstChunk.promise;
      // One interval passes — the deadline is 30 s away and untouched.
      await clock.advance(1_000);
      await releaseAgentStub(stub);
      const result = await run;
      assert(result.ok);
      const progressLines = logs.filter((m) =>
        m.includes("[agent-progress] execute")
      );
      assert(
        progressLines.length >= 1,
        `expected a progress line; logs: ${logs.join(" | ")}`,
      );
      assertStringIncludes(progressLines[0]!, "tool call");
      assertStringIncludes(progressLines[0]!, "worker/deno/lib/live.ts");
    } finally {
      await stub.dispose();
    }
  },
});

Deno.test({
  name:
    "agent_progress - runClaudeWithTimeout builds and feeds the tracker with NO logger: the activity signal exists, no progress lines are emitted (Issue #4293)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const toolLine = JSON.stringify({
      type: "assistant",
      message: {
        content: [{
          type: "tool_use",
          name: "Edit",
          input: { file_path: "worker/deno/lib/live.ts" },
        }],
      },
    });
    // Named by path, never installed on the process-wide `PATH` (Issue #960).
    const stub = await createAgentStub(
      `printf '%s\\n' '${toolLine}'\n` +
        `printf '%s\\n' '${toolLine}'\n` +
        `printf '%s\\n' '{"type":"result","result":"done"}'\n`,
      { prefix: "agent_progress_stub_" },
    );

    const snapshots: AgentActivitySnapshot[] = [];
    // A console spy: with no logger, NOTHING may be printed for progress.
    const printed: string[] = [];
    const originalError = console.error;
    const originalLog = console.log;
    console.error = (...args: unknown[]) => printed.push(args.join(" "));
    console.log = (...args: unknown[]) => printed.push(args.join(" "));
    try {
      const { runClaudeWithTimeout } = await import(
        "../lib/claude_runner.ts"
      );
      const result = await runClaudeWithTimeout({
        prompt: "test",
        agentBinaryPath: stub.path,
        phase: "execute",
        timeoutSeconds: 30,
        killAfterSeconds: 1,
        clock: fakeClock(),
        // Zero, not one (PR #1170 follow-up): on the injected clock no time
        // passes between chunks, so only a zero interval still means "would
        // emit on every chunk IF a sink existed" — which is the whole claim.
        progressIntervalMs: 0,
        onActivity: (snap) => snapshots.push(snap),
        // no logger
      });
      assert(result.ok);
      assert(snapshots.length >= 1, "the tracker must be fed without a logger");
      const last = snapshots[snapshots.length - 1]!;
      assertEquals(last.toolCalls, 2);
      assert(last.lastToolCallAtMs !== undefined);
      assert(last.lastChunkAtMs >= last.lastToolCallAtMs!);
      assertEquals(
        printed.filter((m) => m.includes("[agent-progress]")),
        [],
        "no progress lines without a logger",
      );
    } finally {
      console.error = originalError;
      console.log = originalLog;
      await stub.dispose();
    }
  },
});

function codexItemLine(
  kind: "item.started" | "item.completed",
  item: Record<string, unknown>,
): string {
  return JSON.stringify({ type: kind, item }) + "\n";
}

Deno.test("agent_progress - counts Codex command_execution items (Issue #1702)", () => {
  let clock = 1_000_000;
  const lines: string[] = [];
  const tracker = new AgentProgressTracker({
    phase: "execute",
    intervalMs: 60_000,
    log: (m) => lines.push(m),
    now: () => clock,
  });

  tracker.feed(codexItemLine("item.started", {
    id: "item_0",
    item_type: "reasoning",
    text: "thinking",
  }));
  tracker.feed(codexItemLine("item.completed", {
    id: "item_1",
    item_type: "command_execution",
    command: "deno test",
  }));
  clock += 61_000;
  tracker.feed(codexItemLine("item.completed", {
    id: "item_2",
    item_type: "agent_message",
    text: "done",
  }));

  assertEquals(lines.length, 1);
  assertStringIncludes(lines[0]!, "1 tool call");
  assertStringIncludes(lines[0]!, "Bash deno test");
});

Deno.test("agent_progress - started then completed of the same Codex item counts once (Issue #1702)", () => {
  const tracker = new AgentProgressTracker({
    phase: "execute",
    intervalMs: 60_000,
    log: () => undefined,
    now: () => 1_000_000,
  });
  const item = {
    id: "item_9",
    item_type: "command_execution",
    command: "git status",
  };
  tracker.feed(codexItemLine("item.started", item));
  tracker.feed(codexItemLine("item.completed", item));
  assertEquals(tracker.snapshot().toolCalls, 1);
});

Deno.test("agent_progress - a Codex MCP task stays in flight across its progress updates (Issue #6268)", () => {
  const tracker = new AgentProgressTracker({
    phase: "execute",
    intervalMs: 60_000,
    log: () => undefined,
    now: () => 1_000_000,
  });
  const lines = Deno.readTextFileSync(
    new URL(
      "./fixtures/agent_output/codex-0.180.0-mcp-task-recorded.jsonl",
      import.meta.url,
    ),
  ).split("\n").filter(Boolean);

  assertEquals(tracker.activityInFlight(), false);
  let inCall = false;
  let updates = 0;
  for (const line of lines) {
    const { type, item } = JSON.parse(line);
    tracker.feed(`${line}\n`);
    if (item?.type === "mcp_tool_call") {
      inCall = type !== "item.completed";
      if (type === "item.updated") updates++;
    }
    assertEquals(tracker.activityInFlight(), inCall, line);
  }
  assertEquals(updates, 4);
  assertEquals(tracker.snapshot().toolCalls, 1);
});

// =============================================================================
// Per-tool tally (Issue #2157)
// =============================================================================

Deno.test("agent_progress - tallies Claude tool_use blocks by name (Issue #2157)", () => {
  const tracker = new AgentProgressTracker({
    phase: "execute",
    intervalMs: 60_000,
    log: () => undefined,
    now: () => 1_000_000,
  });

  tracker.feed(toolUseLine("Read", { file_path: "README.md" }));
  tracker.feed(toolUseLine("Read", { file_path: "AGENTS.md" }));
  tracker.feed(toolUseLine("Bash", { command: "deno test" }));
  tracker.feed(
    toolUseLine("mcp__codegraph__codegraph_explore", { query: "who calls x" }),
  );
  tracker.feed(
    toolUseLine("mcp__codegraph__codegraph_explore", { query: "callers of y" }),
  );

  const snapshot = tracker.snapshot();
  assertEquals(snapshot.toolCallCounts, {
    Read: 2,
    Bash: 1,
    mcp__codegraph__codegraph_explore: 2,
  });
  // The total is unchanged and still equals the sum of the tally.
  assertEquals(snapshot.toolCalls, 5);
  assertEquals(
    Object.values(snapshot.toolCallCounts).reduce((a, b) => a + b, 0),
    snapshot.toolCalls,
  );
});

Deno.test("agent_progress - tallies Codex mcp_tool_call items by name (Issue #2157)", () => {
  const tracker = new AgentProgressTracker({
    phase: "execute",
    intervalMs: 60_000,
    log: () => undefined,
    now: () => 1_000_000,
  });

  tracker.feed(codexItemLine("item.completed", {
    id: "item_1",
    item_type: "mcp_tool_call",
    server: "codegraph",
    name: "codegraph_explore",
  }));
  tracker.feed(codexItemLine("item.completed", {
    id: "item_2",
    item_type: "mcp_tool_call",
    server: "codegraph",
    name: "codegraph_explore",
  }));
  // No name — the server stands in, exactly as the progress line's label does.
  tracker.feed(codexItemLine("item.completed", {
    id: "item_3",
    item_type: "mcp_tool",
    server: "codegraph",
  }));
  tracker.feed(codexItemLine("item.completed", {
    id: "item_4",
    item_type: "command_execution",
    command: "deno test",
  }));

  const snapshot = tracker.snapshot();
  assertEquals(snapshot.toolCallCounts, {
    codegraph_explore: 2,
    codegraph: 1,
    Bash: 1,
  });
  assertEquals(snapshot.toolCalls, 4);
});

Deno.test("agent_progress - a Codex item seen started then completed is tallied once (Issue #2157)", () => {
  const tracker = new AgentProgressTracker({
    phase: "execute",
    intervalMs: 60_000,
    log: () => undefined,
    now: () => 1_000_000,
  });
  const item = {
    id: "item_7",
    item_type: "mcp_tool_call",
    server: "codegraph",
    name: "codegraph_explore",
  };
  tracker.feed(codexItemLine("item.started", item));
  tracker.feed(codexItemLine("item.completed", item));

  const snapshot = tracker.snapshot();
  assertEquals(snapshot.toolCallCounts, { codegraph_explore: 1 });
  assertEquals(snapshot.toolCalls, 1);
});

Deno.test("agent_progress - non-tool lines leave the tally empty (Issue #2157)", () => {
  const tracker = new AgentProgressTracker({
    phase: "execute",
    intervalMs: 60_000,
    log: () => undefined,
    now: () => 1_000_000,
  });

  tracker.feed('{"type":"system","subtype":"init"}\n');
  tracker.feed(
    '{"type":"assistant","message":{"content":[{"type":"text","text":"hi"}]}}\n',
  );
  tracker.feed(codexItemLine("item.completed", {
    id: "item_0",
    item_type: "reasoning",
    text: "thinking",
  }));
  tracker.feed("not json at all\n");

  const snapshot = tracker.snapshot();
  assertEquals(snapshot.toolCallCounts, {});
  assertEquals(snapshot.toolCalls, 0);
});

Deno.test({
  name:
    "agent_progress - runClaudeWithTimeout carries the per-tool tally on runStats (Issue #2157)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const line = (name: string) =>
      JSON.stringify({
        type: "assistant",
        message: {
          content: [{
            type: "tool_use",
            name,
            input: { file_path: "worker/deno/lib/live.ts" },
          }],
        },
      });
    const stub = await createAgentStub(
      `printf '%s\\n' '${line("Edit")}'\n` +
        `printf '%s\\n' '${line("mcp__codegraph__codegraph_explore")}'\n` +
        `printf '%s\\n' '${line("mcp__codegraph__codegraph_explore")}'\n` +
        `printf '%s\\n' '{"type":"result","result":"done"}'\n`,
      { prefix: "agent_progress_stub_" },
    );

    try {
      const { runClaudeWithTimeout } = await import("../lib/claude_runner.ts");
      const result = await runClaudeWithTimeout({
        prompt: "test",
        agentBinaryPath: stub.path,
        phase: "execute",
        timeoutSeconds: 30,
        killAfterSeconds: 1,
        clock: fakeClock(),
      });
      assert(result.ok);
      assertEquals(result.value.runStats?.toolCallCounts, {
        Edit: 1,
        mcp__codegraph__codegraph_explore: 2,
      });
    } finally {
      await stub.dispose();
    }
  },
});

Deno.test({
  name:
    "agent_progress - runClaudeWithTimeout leaves toolCallCounts absent for a stream with no tool events (Issue #2157)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const stub = await createAgentStub(
      `printf '%s\\n' '{"type":"result","result":"done"}'\n`,
      { prefix: "agent_progress_stub_" },
    );

    try {
      const { runClaudeWithTimeout } = await import("../lib/claude_runner.ts");
      const result = await runClaudeWithTimeout({
        prompt: "test",
        agentBinaryPath: stub.path,
        phase: "execute",
        timeoutSeconds: 30,
        killAfterSeconds: 1,
        clock: fakeClock(),
      });
      assert(result.ok);
      assertEquals(result.value.runStats?.toolCallCounts, undefined);
    } finally {
      await stub.dispose();
    }
  },
});

// ---------------------------------------------------------------------------
// In-flight activity for the silence watchdog (Issue #6032)
// ---------------------------------------------------------------------------

Deno.test("agent_progress - activityInFlight follows tool_use and tool_result", () => {
  const tracker = new AgentProgressTracker({
    phase: "test",
    log: () => {},
    now: () => 1000,
  });
  assertEquals(tracker.activityInFlight(), false);
  tracker.feed(
    `{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"cargo build"}}]}}\n`,
  );
  assertEquals(tracker.activityInFlight(), true);
  tracker.feed(
    `{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"done"}]}}\n`,
  );
  assertEquals(tracker.activityInFlight(), false);
});

Deno.test("agent_progress - activityInFlight follows assistant message boundaries", () => {
  const tracker = new AgentProgressTracker({
    phase: "test",
    log: () => {},
    now: () => 1000,
  });
  tracker.feed(
    `{"type":"message_start","message":{"id":"m1","role":"assistant","model":"opus"}}\n`,
  );
  assertEquals(tracker.activityInFlight(), true);
  tracker.feed(`{"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n`);
  assertEquals(tracker.activityInFlight(), false);
  tracker.feed(
    `{"type":"message_start","message":{"id":"m2","role":"assistant","model":"opus"}}\n`,
  );
  tracker.feed(`{"type":"message_stop"}\n`);
  assertEquals(tracker.activityInFlight(), false);
});

Deno.test("agent_progress - Codex item.started and item.completed bracket tool activity", () => {
  const tracker = new AgentProgressTracker({
    phase: "test",
    log: () => {},
    now: () => 1000,
  });
  tracker.feed(
    `{"type":"item.started","item":{"id":"c1","item_type":"command_execution","command":"cargo build"}}\n`,
  );
  assertEquals(tracker.activityInFlight(), true);
  tracker.feed(
    `{"type":"item.completed","item":{"id":"c1","item_type":"command_execution","command":"cargo build"}}\n`,
  );
  assertEquals(tracker.activityInFlight(), false);
});

Deno.test("agent_progress - parallel Claude tools stay active until their own results arrive (Issue #6032)", () => {
  const tracker = new AgentProgressTracker({
    phase: "test",
    log: () => {},
  });
  tracker.feed(
    `{"type":"assistant","message":{"content":[{"type":"tool_use","id":"a","name":"Bash"},{"type":"tool_use","id":"b","name":"Bash"}]}}\n`,
  );
  assertEquals(tracker.activityInFlight(), true);
  tracker.feed(
    `{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"a"}]}}\n`,
  );
  assertEquals(tracker.activityInFlight(), true);
  tracker.feed(
    `{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"b"}]}}\n`,
  );
  assertEquals(tracker.activityInFlight(), false);
});

Deno.test("agent_progress - wrapped Claude message_start stays active with null stop reason (Issue #6032)", () => {
  const tracker = new AgentProgressTracker({
    phase: "test",
    log: () => {},
  });
  tracker.feed(
    `{"type":"stream_event","event":{"type":"message_start","message":{"role":"assistant","stop_reason":null}}}\n`,
  );
  assertEquals(tracker.activityInFlight(), true);
  tracker.feed(
    `{"type":"stream_event","event":{"type":"message_delta","delta":{"stop_reason":"end_turn"}}}\n`,
  );
  assertEquals(tracker.activityInFlight(), false);
  tracker.feed(
    `{"type":"assistant","message":{"content":[{"type":"text","text":"tool_use"}]}}\n`,
  );
  tracker.feed(`broken JSON "tool_use"\n`);
  assertEquals(tracker.activityInFlight(), false);
});

Deno.test("agent_progress - parallel Codex items are matched by id (Issue #6032)", () => {
  const tracker = new AgentProgressTracker({
    phase: "test",
    log: () => {},
  });
  tracker.feed(codexItemLine("item.started", {
    id: "a",
    type: "command_execution",
  }));
  tracker.feed(codexItemLine("item.started", {
    id: "b",
    type: "command_execution",
  }));
  tracker.feed(codexItemLine("item.completed", {
    id: "a",
    type: "command_execution",
  }));
  assertEquals(tracker.activityInFlight(), true);
  tracker.feed(codexItemLine("item.completed", {
    id: "b",
    type: "command_execution",
  }));
  assertEquals(tracker.activityInFlight(), false);
});
