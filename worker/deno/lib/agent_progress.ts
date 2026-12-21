/**
 * Agent-phase progress lines from the stream-json already in hand
 * (Issue #4169).
 *
 * A 70+ minute execute phase used to show nothing in `worker-*.log` between
 * "Processing issue …" and the outcome — indistinguishable from a hang, so
 * the operator's only gauges were host-side forensics through the work-dir
 * mount, which unattended operation and containment exist to make
 * unnecessary. The runner already parses the agent's `--output-format
 * stream-json` (the no-output watchdog proves the events are read); this
 * tracker folds those events into one compact line per interval:
 *
 *   [agent-progress] execute: 12m4s elapsed · 47 tool calls (last: Edit
 *   worker/deno/lib/container_runtime.ts, 8s ago)
 *
 * Emission is chunk-driven — no timers, so nothing can leak past a test
 * boundary or fire into a closed logger. A silent agent therefore emits
 * nothing, which is exactly the no-output watchdog's territory
 * (Issue #1825); this module reports activity, not silence.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { normaliseToolCall } from "./call_storm.ts";

/** Default milliseconds between progress lines. */
export const AGENT_PROGRESS_INTERVAL_MS = 60_000;

/** Longest tool-detail fragment carried into a progress line. */
const DETAIL_MAX_LENGTH = 80;

/**
 * How far back the tool-call history reaches, in milliseconds (Issue #2230).
 *
 * The call-storm guard counts calls over a sliding window of minutes, so
 * quarter of an hour of history is ample; anything older is dropped because
 * a timestamp nobody can ask about is only memory. A window longer than this
 * therefore undercounts — {@link AgentProgressTracker.toolCallsSince} says so.
 */
export const TOOL_CALL_HISTORY_MS = 900_000;

/**
 * Hard cap on retained tool-call timestamps (Issue #2230).
 *
 * The retention window alone is bounded by time, not by rate, and the runs
 * this guard exists for are precisely the ones calling tools as fast as they
 * can. The cap keeps the history a fixed size whatever the rate: 5000 calls
 * is far above any threshold worth configuring, and well below anything that
 * costs memory worth counting.
 */
export const TOOL_CALL_HISTORY_MAX = 5_000;

/** Options for {@link AgentProgressTracker}. */
export interface AgentProgressTrackerOptions {
  /** Phase name shown in each line (execute, planning, grill-me, …). */
  phase: string;
  /** Milliseconds between lines. Defaults to one minute. */
  intervalMs?: number;
  /** Sink for the progress lines (the worker logger's info). */
  log: (message: string) => void;
  /** Clock, injectable for tests. */
  now?: () => number;
}

/** The last tool call seen in the stream. */
interface LastToolCall {
  summary: string;
  atMs: number;
}

/**
 * The tracker's activity, readable (Issue #4293, part of #4290).
 *
 * The same data the progress line folds in, exposed so the progress-aware
 * timeout can ask "is this run still doing anything?" — how many tool
 * calls, when the last one was, and when the last stdout chunk arrived
 * (which distinguishes "streaming prose, no tools" from "nothing at all").
 */
export interface AgentActivitySnapshot {
  /** Tool calls seen since the run started. */
  toolCalls: number;
  /**
   * Tool name → number of calls, summing to {@link toolCalls} (Issue #2157).
   *
   * The same events the total counts, kept per name so a caller can ask how
   * often one tool was used — "how many `codegraph_explore` queries did the
   * agent make?" — without a second pass over the stream. Claude blocks are
   * keyed on the block `name`; Codex items on the resolved tool name (the
   * same label the progress line shows). Empty until the first tool call.
   */
  toolCallCounts: Readonly<Record<string, number>>;
  /** Epoch-ms of the most recent tool call, or undefined if none yet. */
  lastToolCallAtMs?: number;
  /**
   * Epoch-ms of the most recent stdout chunk fed to the tracker — every
   * `feed()` advances it, tool_use or not. Before any chunk it is the
   * construction time.
   */
  lastChunkAtMs: number;
  /**
   * The most recent tool call, as the progress line words it (Issue #2230) —
   * `Bash echo w252`. Undefined until the first tool call. The call-storm
   * reason carries it so an operator reading the log sees the loop itself,
   * not just its rate.
   */
  lastToolSummary?: string;
}

/** Tool-like Codex item types counted as progress (Issue #1702). */
const CODEX_TOOL_ITEM_TYPES = new Set([
  "command_execution",
  "command",
  "function_call",
  "mcp_tool_call",
  "mcp_tool",
  "tool",
]);

/** Folds stream-json chunks into periodic one-line progress reports. */
export class AgentProgressTracker {
  readonly #phase: string;
  readonly #intervalMs: number;
  readonly #log: (message: string) => void;
  readonly #now: () => number;
  readonly #startMs: number;
  #carry = "";
  #toolCalls = 0;
  /** Tool name → calls, beside the total (Issue #2157). */
  #toolCallCounts = new Map<string, number>();
  #lastTool: LastToolCall | undefined;
  #lastEmitMs: number;
  #lastChunkMs: number;
  /** Recent tool-call times, oldest first, for the call-storm guard. */
  #toolCallTimes: number[] = [];
  /**
   * The normalised key of each call in {@link #toolCallTimes}, index for
   * index, so the guard can count the novel ones (Issue #2773).
   */
  #toolCallKeys: string[] = [];
  /** Codex item ids already counted, so started+completed is not two calls. */
  #seenCodexItems = new Set<string>();
  /**
   * A tool step is in flight: a `tool_use` arrived and its `tool_result`
   * has not (Claude), or a Codex `item.started` has no `item.completed` yet.
   * The silence watchdog reads this through {@link activityInFlight}
   * (Issue #6032), so the signal is control flow, not telemetry. A stream
   * the tracker cannot parse leaves the flag unset and the watchdog behaves
   * exactly as it did before the flag existed — the fail-safe direction.
   */
  #pendingClaudeTools = new Set<string>();
  #pendingCodexItems = new Set<string>();
  /**
   * An assistant message is being generated: a `message_start` arrived and
   * no `message_stop` or `stop_reason` delta has closed it. A long API turn
   * is silence on the wire, not a hung agent, so the watchdog suspends for
   * it too (Issue #6032).
   */
  #messageInFlight = false;

  constructor(options: AgentProgressTrackerOptions) {
    this.#phase = options.phase;
    this.#intervalMs = options.intervalMs ?? AGENT_PROGRESS_INTERVAL_MS;
    this.#log = options.log;
    this.#now = options.now ?? Date.now;
    this.#startMs = this.#now();
    this.#lastEmitMs = this.#startMs;
    this.#lastChunkMs = this.#startMs;
  }

  /**
   * Read the activity signal (Issue #4293). Pure: no side effects, no
   * timers — safe to call from a watchdog at any cadence.
   */
  snapshot(): AgentActivitySnapshot {
    return {
      toolCalls: this.#toolCalls,
      toolCallCounts: Object.fromEntries(this.#toolCallCounts),
      ...(this.#lastTool
        ? {
          lastToolCallAtMs: this.#lastTool.atMs,
          lastToolSummary: this.#lastTool.summary,
        }
        : {}),
      lastChunkAtMs: this.#lastChunkMs,
    };
  }

  /**
   * Whether an agent activity is in flight: a tool step without its result,
   * or an assistant message whose generation has not stopped. The silence
   * watchdog suspends while this is true (Issue #6032).
   */
  activityInFlight(): boolean {
    return this.#pendingClaudeTools.size > 0 ||
      this.#pendingCodexItems.size > 0 || this.#messageInFlight;
  }

  /**
   * Tool calls recorded at or after `sinceMs` (Issue #2230).
   *
   * Pure, like {@link snapshot}: the sliding-window count the call-storm
   * guard reads. History older than {@link TOOL_CALL_HISTORY_MS} — or beyond
   * the retained maximum — has been dropped, so a window wider than the
   * retention counts only what is left rather than inventing the rest.
   *
   * @param sinceMs - Epoch-ms the window opens at, inclusive.
   * @returns How many tool calls fall inside the window.
   */
  toolCallsSince(sinceMs: number): number {
    let count = 0;
    // Oldest first, so the first in-window entry ends the scan.
    for (let i = this.#toolCallTimes.length - 1; i >= 0; i--) {
      const atMs = this.#toolCallTimes[i];
      if (atMs === undefined || atMs < sinceMs) break;
      count++;
    }
    return count;
  }

  /**
   * Distinct normalised tool calls recorded at or after `sinceMs`
   * (Issue #2773) — the novel share of {@link toolCallsSince}'s window.
   *
   * A poll loop repeats the same few calls, so this stays small however
   * busy it is; an investigation reading one file after another keeps it
   * close to the total. Keys come from `normaliseToolCall`.
   *
   * @param sinceMs - Epoch-ms the window opens at, inclusive.
   * @returns How many distinct calls fall inside the window.
   */
  novelToolCallsSince(sinceMs: number): number {
    const distinct = new Set<string>();
    for (let i = this.#toolCallTimes.length - 1; i >= 0; i--) {
      const atMs = this.#toolCallTimes[i];
      if (atMs === undefined || atMs < sinceMs) break;
      distinct.add(this.#toolCallKeys[i] ?? "");
    }
    return distinct.size;
  }

  /**
   * Record one tool call: total, per-tool tally (Issue #2157), last-call
   * summary, and call-storm history with its novelty key (Issues #2230,
   * #2773).
   */
  #recordCall(
    name: string,
    summary: string,
    key: string,
    atMs: number,
  ): void {
    this.#toolCalls++;
    this.#toolCallCounts.set(name, (this.#toolCallCounts.get(name) ?? 0) + 1);
    this.#lastTool = { summary, atMs };
    this.#toolCallTimes.push(atMs);
    this.#toolCallKeys.push(key);
    const cutoff = atMs - TOOL_CALL_HISTORY_MS;
    let drop = 0;
    while (
      drop < this.#toolCallTimes.length &&
      (this.#toolCallTimes[drop] ?? 0) < cutoff
    ) drop++;
    const overflow = this.#toolCallTimes.length - drop - TOOL_CALL_HISTORY_MAX;
    if (overflow > 0) drop += overflow;
    if (drop > 0) {
      this.#toolCallTimes.splice(0, drop);
      this.#toolCallKeys.splice(0, drop);
    }
  }

  /**
   * Feed decoded stream-json text. Partial lines are carried until their
   * newline arrives; anything unparseable is ignored. Only recognised events
   * change the watchdog's in-flight activity signal.
   */
  feed(text: string): void {
    // Every chunk advances the chunk clock (Issue #4293) — including chunks
    // with no tool_use, so a caller can tell prose from silence.
    //
    // The clock is read ONCE and that reading dates both the chunk and every
    // tool call found in it (Issue #508). Reading it again per tool call let a
    // millisecond tick land in between, dating the call after the chunk that
    // carried it and breaking the lastToolCallAtMs <= lastChunkAtMs invariant
    // the progress-extension gate relies on.
    const atMs = this.#now();
    this.#lastChunkMs = atMs;
    this.#carry += text;
    const pieces = this.#carry.split("\n");
    this.#carry = pieces.pop() ?? "";
    for (const line of pieces) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const record = asRecord(parsed);
      if (!record) continue;
      this.#recordClaudeActivity(record, atMs);
      this.#recordCodexItems(record, atMs);
    }
    this.#maybeEmit();
  }

  #recordClaudeActivity(record: Record<string, unknown>, atMs: number): void {
    // Claude Code wraps partial API events in stream_event. The unwrapped
    // event is also accepted. A null stop_reason on message_start is not a
    // completion, and unrelated text or input fields cannot change state.
    const event = record.type === "stream_event"
      ? asRecord(record.event)
      : record;
    if (event?.type === "message_start") this.#messageInFlight = true;
    if (
      event?.type === "message_stop" ||
      (event?.type === "message_delta" &&
        typeof asRecord(event.delta)?.stop_reason === "string")
    ) this.#messageInFlight = false;
    if (event?.type === "content_block_start") {
      const block = asRecord(event.content_block);
      if (block?.type === "tool_use" && typeof block.id === "string") {
        this.#pendingClaudeTools.add(block.id);
      }
    }

    const message = asRecord(record.message);
    if (!message || !Array.isArray(message.content)) return;
    for (const value of message.content) {
      const block = asRecord(value);
      if (!block) continue;
      if (block.type === "tool_use") {
        if (record.type === "assistant" && typeof block.id === "string") {
          this.#pendingClaudeTools.add(block.id);
        }
        const name = String(block.name ?? "tool");
        const input = block.input;
        const detail = describeToolInput(input);
        this.#recordCall(
          name,
          detail ? `${name} ${detail}` : name,
          normaliseToolCall(name, input),
          atMs,
        );
      } else if (
        record.type === "user" && block.type === "tool_result" &&
        typeof block.tool_use_id === "string"
      ) {
        this.#pendingClaudeTools.delete(block.tool_use_id);
      }
    }
  }

  /**
   * Count Codex `item.started` / `item.completed` tool-like events
   * (Issue #1702). Reasoning and the final agent message are not tools.
   */
  #recordCodexItems(record: Record<string, unknown>, atMs: number): void {
    const msg = asRecord(record.msg);
    const kind = typeof record.type === "string"
      ? record.type
      : typeof msg?.type === "string"
      ? msg.type
      : undefined;
    if (kind !== "item.started" && kind !== "item.completed") return;
    const item = asRecord(record.item ?? msg?.item);
    if (!item) return;
    const id = typeof item.id === "string" ? item.id : undefined;
    if (id) {
      if (kind === "item.started") this.#pendingCodexItems.add(id);
      else this.#pendingCodexItems.delete(id);
    }
    const itemType = typeof item.item_type === "string"
      ? item.item_type
      : typeof item.type === "string"
      ? item.type
      : undefined;
    if (!itemType || !CODEX_TOOL_ITEM_TYPES.has(itemType)) return;
    if (id) {
      if (this.#seenCodexItems.has(id)) return;
      this.#seenCodexItems.add(id);
    }
    const name = itemType === "command_execution" || itemType === "command"
      ? "Bash"
      : itemType === "mcp_tool_call" || itemType === "mcp_tool"
      ? String(item.name ?? item.server ?? "mcp")
      : String(item.name ?? itemType);
    const input = {
      command: item.command,
      path: item.path,
      file_path: item.file_path,
      url: item.url,
    };
    const detail = describeToolInput(input);
    this.#recordCall(
      name,
      detail ? `${name} ${detail}` : name,
      normaliseToolCall(name, input),
      atMs,
    );
  }

  #maybeEmit(): void {
    const now = this.#now();
    if (now - this.#lastEmitMs < this.#intervalMs) return;
    this.#lastEmitMs = now;

    const calls = this.#toolCalls === 1 ? "1 tool call" : (
      `${this.#toolCalls} tool calls`
    );
    const last = this.#lastTool
      ? ` (last: ${this.#lastTool.summary}, ${
        formatDuration(now - this.#lastTool.atMs)
      } ago)`
      : "";
    this.#log(
      `[agent-progress] ${this.#phase}: ${
        formatDuration(now - this.#startMs)
      } elapsed · ${calls}${last}`,
    );
  }
}

/** A structured stream event, excluding primitives and arrays. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** The most operator-useful fragment of a tool call's input. */
function describeToolInput(input: unknown): string {
  if (typeof input !== "object" || input === null) return "";
  const record = input as Record<string, unknown>;
  const candidate = record.file_path ?? record.path ?? record.command ??
    record.pattern ?? record.url;
  if (typeof candidate !== "string" || !candidate) return "";
  const flat = candidate.replace(/\s+/g, " ").trim();
  return flat.length > DETAIL_MAX_LENGTH
    ? `${flat.slice(0, DETAIL_MAX_LENGTH)}…`
    : flat;
}

/** Compact duration: 45s, 1m3s, 12m0s. */
function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m${seconds}s` : `${seconds}s`;
}
