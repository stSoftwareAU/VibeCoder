/**
 * Keeping every `Edit`/`Write` in a split `issue` run inside an executor
 * (Issue #2344, part of #2320).
 *
 * Issue #2343 tells the advisor in prose to make no edit itself. Prose is
 * advice: this module is the enforcement, and the measurement that says
 * whether it held.
 *
 * ## Why a hook, not `--disallowedTools`
 *
 * The session-level `--disallowed-tools` the worker already passes cannot
 * express "the advisor may not edit, the executor may" — a tool removed from
 * the session pool is gone for sub-agents too. The Claude CLI in the
 * container (2.1.261) *can* distinguish the caller: its `PreToolUse` hook
 * payload carries `agent_id`, documented in the CLI's own payload schema as
 *
 * > "Subagent identifier. Present only when the hook fires from within a
 * > subagent (e.g., a tool called by an AgentTool worker). Absent for the
 * > main thread, even in --agent sessions. Use this field (not agent_type) to
 * > distinguish subagent calls from main-thread calls."
 *
 * So the denial branch is the one taken: a `PreToolUse` hook matching
 * `Edit|Write|Agent|Task` denies edits when `agent_id` is absent (the advisor) and
 * allows it when it is present (an executor). A denial is a refused tool
 * call, not a failed run — the advisor is told why and delegates instead.
 *
 * The counting stays regardless, because a denial that silently stopped
 * firing would otherwise look identical to a well-behaved run: the run's
 * stream-json is summarised into the advisor edits that got through, the
 * denials that did not, the executors dispatched and the re-tasks issued.
 *
 * With the split key off nothing here is reached: no hook is configured, the
 * stream is not summarised, and the invocation is exactly today's.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type { ClaudeRunResult } from "./claude_runner.ts";
import { ISSUE_EXECUTOR_AGENT_NAME } from "./issue_executor_agents.ts";
import { resolveGuardDenoDir } from "./guard_deno_dir.ts";
import { resolveGuardModulePath } from "./guard_module_path.ts";
import { posixSingleQuote } from "./shell_quote.ts";

/** Message of the refusal raised when a split run stops with an executor unfinished (Issue #4599). */
export const UNFINISHED_ISSUE_EXECUTOR_MESSAGE =
  "Split issue run has unfinished executor work; refusing completion and PR creation (Issue #4599).";

/**
 * A terminal-for-this-invocation refusal: a split run ended with an executor
 * sub-agent still unfinished, so completion and PR creation are refused
 * (Issue #4599).
 *
 * It carries the invocation's result so the execute phase can preserve the
 * agent's uncommitted work on the issue branch (Issue #5048) instead of
 * treating the refusal as a worker crash.
 */
export class UnfinishedIssueExecutorError extends Error {
  constructor(
    message: string,
    readonly executionResult?: ClaudeRunResult,
  ) {
    super(message);
    this.name = "UnfinishedIssueExecutorError";
  }
}

/** File name of the guard entry point the hook command executes. */
export const ISSUE_EDIT_GUARD_MODULE = "issue_edit_guard_cli.ts";

/** The edit tools only an executor may call in a split run. */
export const ISSUE_EXECUTOR_EDIT_TOOLS: readonly string[] = ["Edit", "Write"];

/**
 * Marker opening every denial reason and log line this module emits.
 *
 * Stable by contract: the run log is grepped for it when a pilot run's
 * violations are read, so it must not be re-styled.
 */
export const ISSUE_EXECUTOR_DENIAL_MARKER = "[issue-executor-split]";

/** The `PreToolUse` matcher the hook is registered under. */
export const ISSUE_EXECUTOR_HOOK_MATCHER = [
  ...ISSUE_EXECUTOR_EDIT_TOOLS,
  "Agent",
  "Task",
].join("|");

/** The fields of a `PreToolUse` hook payload this guard reads. */
export interface IssueEditHookPayload {
  /** The event — only `PreToolUse` carries a permission decision. */
  hook_event_name?: unknown;
  /** The tool about to run, e.g. `Edit`. */
  tool_name?: unknown;
  /** Edit path for the carve-out, or dispatch execution mode. */
  tool_input?: { file_path?: unknown; run_in_background?: unknown };
  /** Present only when the call comes from a sub-agent (the executors). */
  agent_id?: unknown;
}

/**
 * Files the advisor writes itself, whatever the split says.
 *
 * The prompt requires the advisor to write **the run's own record** — the PR
 * summary, and the PR-feedback reply the worker posts — and Issue #2343's own
 * block reserves exactly that to it ("the run's own record — the PR summary
 * file and anything else this prompt tells you to write yourself"). Denying
 * those would make a split run unable to finish, so they are carved out here
 * rather than left to collide at runtime.
 */
const ADVISOR_RUN_RECORD_PATTERNS: readonly RegExp[] = [
  // docs/archive/pr-summaries/pr-summary-<issue>.md
  /(^|\/)docs\/archive\/pr-summaries\/pr-summary-[^/]+\.md$/,
  // The PR-feedback reply file (`PR_RESPONSE_MESSAGE_FILE`).
  /(^|\/)\.pr_response_message$/,
];

/**
 * Whether a path is one of the advisor's own run-record files.
 *
 * Linear over a two-entry pattern list, both anchored at a path separator, so
 * there is no backtracking surface and no partial-path match.
 *
 * @param filePath - The `file_path` the tool was called with
 * @returns `true` when the advisor is the author the prompt names
 */
export function isAdvisorRunRecordPath(filePath: string): boolean {
  return ADVISOR_RUN_RECORD_PATTERNS.some((pattern) => pattern.test(filePath));
}

/** What the guard decided about one tool call. */
export type IssueEditHookDecision =
  | { readonly deny: false }
  | { readonly deny: true; readonly tool: string; readonly reason: string };

/** A non-empty string, or undefined for anything else. */
function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** Read one field of an unknown value, or undefined when it is not an object. */
function fieldOf(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/**
 * Decide whether an advisor edit or non-foreground dispatch must be denied.
 *
 * Deny exactly when the tool is one of {@link ISSUE_EXECUTOR_EDIT_TOOLS} and
 * the payload carries **no** `agent_id` — the CLI's own signal for "the main
 * thread called this", which in a split run is the advisor. Everything else
 * is allowed except advisor Agent/Task calls without explicit foreground mode.
 * Sub-agent calls and payloads for another event are allowed.
 *
 * @param payload - The hook payload, as parsed from the guard's stdin
 * @returns The decision, carrying the tool name and reason when denying
 */
export function decideIssueEditHook(payload: unknown): IssueEditHookDecision {
  if (typeof payload !== "object" || payload === null) return { deny: false };
  const input = payload as IssueEditHookPayload;

  const event = text(input.hook_event_name);
  if (event !== undefined && event !== "PreToolUse") return { deny: false };

  const tool = text(input.tool_name);
  if (
    (tool === "Agent" || tool === "Task") && text(input.agent_id) === undefined
  ) {
    return input.tool_input?.run_in_background === false ? { deny: false } : {
      deny: true,
      tool,
      reason:
        `${ISSUE_EXECUTOR_DENIAL_MARKER} ${tool} denied: dispatch with run_in_background: false so the advisor can inspect the completed work (Issue #4599).`,
    };
  }
  if (tool === undefined || !ISSUE_EXECUTOR_EDIT_TOOLS.includes(tool)) {
    return { deny: false };
  }

  // The caller test. Present → a sub-agent called it, which in a split run is
  // an executor and exactly where the edit belongs.
  if (text(input.agent_id) !== undefined) return { deny: false };

  // The advisor's own record stays the advisor's own (see
  // {@link isAdvisorRunRecordPath}).
  const filePath = text(input.tool_input?.file_path);
  if (filePath !== undefined && isAdvisorRunRecordPath(filePath)) {
    return { deny: false };
  }

  return {
    deny: true,
    tool,
    reason: `${ISSUE_EXECUTOR_DENIAL_MARKER} ${tool} denied: in a split run ` +
      `every Edit/Write is made by an "${ISSUE_EXECUTOR_AGENT_NAME}" ` +
      `sub-agent. Dispatch one with the edit instead (Issue #2344).`,
  };
}

/**
 * Render the guard's stdout for a decision.
 *
 * A denial is the CLI's documented `PreToolUse` shape
 * (`hookSpecificOutput.permissionDecision`); an allow writes nothing at all,
 * which the CLI reads as "no opinion" and runs the tool.
 *
 * @param decision - What {@link decideIssueEditHook} returned
 * @returns The JSON line to write to stdout, or `""` to stay silent
 */
export function renderIssueEditHookOutput(
  decision: IssueEditHookDecision,
): string {
  if (!decision.deny) return "";
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: decision.reason,
    },
  });
}

/**
 * The log line a denial writes, naming the tool that was denied.
 *
 * @param tool - The denied tool name, e.g. `Edit`
 * @returns A single line, no trailing newline
 */
export function formatIssueEditDenialLog(tool: string): string {
  if (tool === "Agent" || tool === "Task") {
    return `${ISSUE_EXECUTOR_DENIAL_MARKER} denied advisor ${tool} call — dispatch must set run_in_background: false (Issue #4599); the run continues.`;
  }
  return `${ISSUE_EXECUTOR_DENIAL_MARKER} denied advisor ${tool} call — the ` +
    `edit belongs to an "${ISSUE_EXECUTOR_AGENT_NAME}" sub-agent ` +
    `(Issue #2344); the run continues.`;
}

/**
 * Build the `--settings` payload that installs the guard for one run.
 *
 * Passed as a JSON **string**, which `--settings` accepts beside a path, so a
 * split run writes no file and a key-off run carries no argument at all.
 *
 * @param opts.denoPath - Absolute path of the `deno` binary running the guard
 * @param opts.guardModulePath - Absolute path of the guard entry point
 * @param opts.denoDir - Read-only Deno cache to pin the guard child to, so the
 *   agent's own environment cannot point it at a cache it prepared
 *   (Issue #1448's finding, applied to this guard). Omitted inherits the
 *   environment, as on a host with no baked seed.
 * @returns The settings object the CLI merges for this invocation
 */
export function buildIssueExecutorHookSettings(opts: {
  denoPath: string;
  guardModulePath: string;
  denoDir?: string;
}): Record<string, unknown> {
  const pinnedCache = opts.denoDir
    ? `DENO_DIR=${posixSingleQuote(opts.denoDir)} `
    : "";
  const command = `${pinnedCache}${posixSingleQuote(opts.denoPath)} run ` +
    `--quiet --no-config --no-lock ${posixSingleQuote(opts.guardModulePath)}`;
  return {
    hooks: {
      PreToolUse: [
        {
          matcher: ISSUE_EXECUTOR_HOOK_MATCHER,
          hooks: [{ type: "command", command }],
        },
      ],
    },
  };
}

/**
 * The settings a production split run installs the guard with.
 *
 * Resolves the running `deno` binary and the guard module — through
 * {@link resolveGuardModulePath}, so the guard executed is the read-only
 * checkout's copy rather than the writable staged one the agent could edit
 * (Issue #1444). Both are injectable, so a test asserts the shape without
 * depending on where it runs.
 *
 * @param opts.denoPath - Override the resolved `deno` binary
 * @param opts.guardModulePath - Override the resolved guard entry point
 * @returns The settings object, ready to be JSON-stringified into `--settings`
 */
export function resolveIssueExecutorHookSettings(
  opts: { denoPath?: string; guardModulePath?: string } = {},
): Record<string, unknown> {
  // The image's baked read-only Deno seed, when there is one. `""` asks for
  // no per-run fallback: where no read-only seed exists — a developer host,
  // the test suite — the guard child inherits the environment's cache, as
  // every other Deno the worker spawns there does.
  const cache = resolveGuardDenoDir("");
  return buildIssueExecutorHookSettings({
    denoPath: opts.denoPath ?? Deno.execPath(),
    guardModulePath: opts.guardModulePath ??
      resolveGuardModulePath(ISSUE_EDIT_GUARD_MODULE, import.meta.url),
    ...(cache.readOnly ? { denoDir: cache.path } : {}),
  });
}

/** Counts read off a split run's own stream, for the run-stats comment. */
export interface IssueExecutorSplitStats {
  /**
   * Advisor `Edit`/`Write` calls that went through — the violations.
   *
   * `0` on a run where the guard is enforcing, because a denied call made no
   * edit. The denials are counted separately by {@link deniedAdvisorEdits}.
   */
  advisorEditCalls: number;
  /** Tool names of the advisor edit calls the guard denied, in call order. */
  deniedAdvisorEdits: readonly string[];
  /** Executor sub-agents dispatched by the advisor. */
  executorDispatches: number;
  /** Re-tasks issued to an executor already dispatched. */
  executorRetasks: number;
}

/** A `tool_use` block, as far as this summariser reads one. */
interface ToolUseBlock {
  type?: unknown;
  id?: unknown;
  name?: unknown;
  input?: Record<string, unknown>;
}

/** Tool names the CLI dispatches a sub-agent under. */
const DISPATCH_TOOLS: readonly string[] = ["Task", "Agent"];

/** Tool name that continues an already-dispatched sub-agent. */
const CONTINUE_TOOL = "SendMessage";

/**
 * The address a continuation names: `to`, else `recipient`, else `agent_id`.
 *
 * @param input - The `SendMessage` input
 * @returns The non-empty target, or undefined when the call names none
 */
function continuationTarget(
  input: Record<string, unknown> | undefined,
): string | undefined {
  if (!input) return undefined;
  return text(input.to) ?? text(input.recipient) ?? text(input.agent_id);
}

/**
 * Whether a dispatch/continue tool call names an executor by name.
 *
 * A dispatch names the sub-agent **type** (`subagent_type`), which is exactly
 * {@link ISSUE_EXECUTOR_AGENT_NAME}. A continuation may name a running
 * **instance** by its instance name — `executor`, or `executor-2` where several
 * run — so an instance is matched on that prefix rather than on equality alone.
 * A continuation addressed by the agent id its dispatch returned is recognised
 * by {@link ExecutorRoster}, which holds those ids (Issue #5660); this function
 * matches the name only.
 */
function namesExecutor(input: Record<string, unknown> | undefined): boolean {
  if (!input) return false;
  const type = text(input.subagent_type) ?? text(input.agent_type);
  if (type !== undefined) return type === ISSUE_EXECUTOR_AGENT_NAME;
  const target = continuationTarget(input);
  if (target === undefined) return false;
  const lowered = target.toLowerCase();
  return lowered === ISSUE_EXECUTOR_AGENT_NAME ||
    lowered.startsWith(`${ISSUE_EXECUTOR_AGENT_NAME}-`) ||
    lowered.startsWith(`${ISSUE_EXECUTOR_AGENT_NAME}_`);
}

/** Flatten a `tool_result` content field to the text it carries. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      typeof block === "object" && block !== null
        ? text((block as { text?: unknown }).text) ?? ""
        : ""
    )
    .join("\n");
}

/**
 * The executor dispatches a split run has made, and the agent ids the CLI gave
 * them (Issue #5660).
 *
 * A continuation can address a running executor by the agent id its dispatch
 * returned, which the type does not reveal. The stream carries that id on the
 * dispatch's `task_started` event and on the dispatch's own tool result, so the
 * roster learns it from the stream. It is the one owner of that recognition,
 * shared by {@link hasUnfinishedIssueExecutor} and
 * {@link summariseIssueExecutorSplitRun}, so they cannot disagree on what a
 * re-task is.
 */
class ExecutorRoster {
  /** `tool_use` ids of the executor dispatches seen so far. */
  private readonly dispatches = new Set<string>();
  /** Agent ids the CLI gave those dispatches. */
  private readonly agentIds = new Set<string>();

  /**
   * Record an executor dispatch by its `tool_use` id.
   *
   * @param toolUseId - The dispatch call's id
   */
  recordDispatch(toolUseId: string): void {
    this.dispatches.add(toolUseId);
  }

  /**
   * Learn an agent id from one advisor-level stream event.
   *
   * Read from a `task_started` system event for a known dispatch, and from a
   * user event whose only `tool_result` answers a known dispatch: its
   * `tool_use_result.agentId`.
   *
   * @param event - A parsed stream-json event from the advisor
   */
  observe(event: unknown): void {
    if (fieldOf(event, "type") === "system") {
      if (fieldOf(event, "subtype") === "task_started") {
        this.learn(
          fieldOf(event, "tool_use_id"),
          fieldOf(event, "task_id"),
        );
      }
      return;
    }
    if (fieldOf(event, "type") !== "user") return;
    const blocks = fieldOf(fieldOf(event, "message"), "content");
    if (!Array.isArray(blocks)) return;
    const results = blocks.filter((block) =>
      fieldOf(block, "type") === "tool_result"
    );
    if (results.length !== 1) return;
    this.learn(
      fieldOf(results[0], "tool_use_id"),
      fieldOf(fieldOf(event, "tool_use_result"), "agentId"),
    );
  }

  /**
   * Whether a `tool_use` block is a continuation aimed at an executor: a
   * `SendMessage` that names an executor, or is addressed to the agent id of one.
   *
   * @param block - A content block of an advisor assistant event
   * @returns `true` for a continuation aimed at an executor
   */
  isExecutorContinuation(block: ToolUseBlock | null | undefined): boolean {
    if (block?.type !== "tool_use" || block.name !== CONTINUE_TOOL) {
      return false;
    }
    if (namesExecutor(block.input)) return true;
    const target = continuationTarget(block.input);
    return target !== undefined && this.agentIds.has(target);
  }

  /** Remember an agent id, if it belongs to a known executor dispatch. */
  private learn(toolUseId: unknown, agentId: unknown): void {
    const dispatchId = text(toolUseId);
    const id = text(agentId);
    if (
      dispatchId !== undefined && id !== undefined &&
      this.dispatches.has(dispatchId)
    ) {
      this.agentIds.add(id);
    }
  }
}

/**
 * Require a synchronous result for every advisor executor dispatch before a
 * split invocation can succeed. A launch acknowledgement is not completion.
 * A continuation counts as unfinished until its `task_notification` reports
 * `completed` (Issue #5660). Missing ids and malformed/truncated stream lines
 * fail closed.
 *
 * @param rawStreamOutput - The invocation's stream-json output
 * @returns Whether executor work is unfinished or cannot be verified
 */
export function hasUnfinishedIssueExecutor(rawStreamOutput: string): boolean {
  const pending = new Set<string>();
  const background = new Set<string>();
  const continuations = new Set<string>();
  const roster = new ExecutorRoster();
  for (const line of rawStreamOutput.split("\n")) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return true;
    }
    if (!event || typeof event !== "object") return true;
    if (event.parent_tool_use_id != null) continue;
    roster.observe(event);
    if (event.type === "system") {
      // A resumed executor reports through a task_notification, and only a
      // completed one finishes it (Issue #5660).
      const id = text(event.tool_use_id);
      if (
        event.subtype === "task_notification" &&
        event.status === "completed" && id !== undefined &&
        continuations.has(id)
      ) {
        continuations.delete(id);
      }
      continue;
    }
    const blocks = event.message?.content;
    if (!Array.isArray(blocks)) continue;
    for (const block of blocks) {
      if (
        event.type === "assistant" && block?.type === "tool_use" &&
        DISPATCH_TOOLS.includes(block.name) &&
        namesExecutor(block.input)
      ) {
        const id = text(block.id);
        if (!id) return true;
        pending.add(id);
        roster.recordDispatch(id);
        if (block.input?.run_in_background !== false) background.add(id);
      } else if (
        event.type === "assistant" && roster.isExecutorContinuation(block)
      ) {
        const id = text(block.id);
        if (!id) return true;
        continuations.add(id);
      } else if (
        event.type === "user" && block?.type === "tool_result" &&
        pending.has(block.tool_use_id)
      ) {
        // The CLI can return a background-launch acknowledgement as a tool
        // result. Its structured isAsync flag and launch text are not a
        // completed executor result, even if foreground was requested.
        const body = resultText(block.content);
        if (
          background.has(block.tool_use_id) ||
          event.tool_use_result?.isAsync === true ||
          /\bagent launched|\brunning (?:in the )?background|\boutput_file\s*:/i
            .test(body)
        ) continue;
        if (block.is_error === true) return true;
        pending.delete(block.tool_use_id);
      } else if (
        event.type === "user" && block?.type === "tool_result" &&
        continuations.has(block.tool_use_id)
      ) {
        // A refused resume, or one that failed, started no executor, so there
        // is nothing to wait for. A success acknowledgement is not a report.
        if (
          block.is_error === true || event.tool_use_result?.success === false
        ) {
          continuations.delete(block.tool_use_id);
        }
      }
    }
  }
  return pending.size > 0 || continuations.size > 0;
}

/**
 * Summarise a split run's stream-json into the counts the pilot is read by.
 *
 * Attribution is the CLI's own: a stream line whose `parent_tool_use_id` is
 * null was produced by the main thread — the advisor — and a non-null one was
 * produced inside the sub-agent that tool call started. So an executor's edits
 * are never counted against the advisor, and vice versa.
 *
 * A **dispatch** is a `Task`/`Agent` call naming the executor sub-agent; a
 * **re-task** is a `SendMessage` continuation addressed to an executor already
 * running, which is how the advisor hands back a diff that did not match. A
 * re-task is addressed either by name or by the agent id its dispatch returned
 * (Issue #5660). A fresh dispatch starts a fresh executor and is counted as a
 * dispatch.
 *
 * A denial is read from the `result` line's `permission_denials` array — the
 * CLI's own record — and, failing that, from the guard's marker in the tool
 * result. A denied call made no edit, so it leaves {@link
 * IssueExecutorSplitStats.advisorEditCalls} untouched.
 *
 * Malformed lines are skipped rather than thrown on: the summary is
 * observability, and a truncated stream must not fail a run that otherwise
 * succeeded.
 *
 * @param rawStreamOutput - The run's raw stream-json (NDJSON) output
 * @returns The four counts, all zero on a stream with nothing to count
 */
export function summariseIssueExecutorSplitRun(
  rawStreamOutput: string,
): IssueExecutorSplitStats {
  /** Advisor edit `tool_use` ids → the tool they called. */
  const advisorEdits = new Map<string, string>();
  const denied: string[] = [];
  let executorDispatches = 0;
  let executorRetasks = 0;
  const roster = new ExecutorRoster();

  for (const line of rawStreamOutput.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || !trimmed.startsWith("{")) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue; // Skip malformed NDJSON lines.
    }

    const message = parsed.message as { content?: unknown } | undefined;
    const blocks = Array.isArray(message?.content) ? message.content : [];
    // Null/absent parent = the main thread, i.e. the advisor.
    const fromAdvisor = parsed.parent_tool_use_id == null;
    if (fromAdvisor) roster.observe(parsed);

    if (parsed.type === "assistant" && fromAdvisor) {
      for (const block of blocks as ToolUseBlock[]) {
        if (block?.type !== "tool_use") continue;
        const name = text(block.name);
        if (name === undefined) continue;
        if (ISSUE_EXECUTOR_EDIT_TOOLS.includes(name)) {
          advisorEdits.set(text(block.id) ?? `${advisorEdits.size}`, name);
        } else if (
          DISPATCH_TOOLS.includes(name) && namesExecutor(block.input)
        ) {
          executorDispatches++;
          const id = text(block.id);
          if (id !== undefined) roster.recordDispatch(id);
        } else if (roster.isExecutorContinuation(block)) {
          executorRetasks++;
        }
      }
      continue;
    }

    // The CLI's own record of every refused call, on the final `result` line:
    // `permission_denials: [{ tool_name, tool_use_id, tool_input }]`. First
    // choice, because it does not depend on the denial reason surviving into
    // the tool result's prose.
    if (parsed.type === "result" && Array.isArray(parsed.permission_denials)) {
      for (const entry of parsed.permission_denials) {
        if (typeof entry !== "object" || entry === null) continue;
        const id = text((entry as { tool_use_id?: unknown }).tool_use_id);
        const tool = id === undefined ? undefined : advisorEdits.get(id);
        if (tool === undefined || id === undefined) continue;
        advisorEdits.delete(id);
        denied.push(tool);
      }
      continue;
    }

    if (parsed.type !== "user") continue;
    for (const block of blocks as { type?: unknown; tool_use_id?: unknown }[]) {
      if (block?.type !== "tool_result") continue;
      const id = text(block.tool_use_id);
      const tool = id === undefined ? undefined : advisorEdits.get(id);
      if (tool === undefined || id === undefined) continue;
      const body = resultText((block as { content?: unknown }).content);
      // Second source: the guard's own marker, echoed into the tool result.
      if (!body.includes(ISSUE_EXECUTOR_DENIAL_MARKER)) continue;
      // The guard refused this one: it made no edit, so it is a denial
      // rather than a violation.
      advisorEdits.delete(id);
      denied.push(tool);
    }
  }

  return {
    advisorEditCalls: advisorEdits.size,
    deniedAdvisorEdits: denied,
    executorDispatches,
    executorRetasks,
  };
}
