/**
 * The retired-path comparison from inside a fleet worker container (#6184).
 *
 * A fleet run has no nested container runtime and may not read the
 * subscription login, so neither default of `compareRetiredPaths` can work
 * there. These two replace them on explicit request:
 *
 * - {@link inContainerExecutor} runs a generated project through the usual
 *   acceptance parent, in the worker's own container. The container is the
 *   outer boundary; candidate processes also run without Deno permissions.
 * - {@link recordedReplies} reads model replies someone recorded, and writes
 *   the prompt of each one still missing. It calls no model.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */
import { CONTAINER_RUNTIME_KINDS } from "./container_runtime.ts";
import { provisionEvalIsolation } from "./capability_security_eval.ts";
import { createEvalFixture } from "./capability_security_eval_container.ts";
import type { CapabilityModelRequest } from "./capability_security_eval_provider.ts";
import { EGRESS_RUNTIME_KIND_ENV } from "./egress_selfcheck.ts";
import { atomicWrite } from "./file_utils.ts";
import { computePromptHash } from "./prompt_hash.ts";
import type {
  RetiredExecute,
  RetiredInvocation,
  RetiredPromptPosition,
} from "./retired_paths_eval.ts";
import { commandOutputWithTimeout } from "./subprocess_timeout.ts";
import type { TokenUsage } from "./token_usage.ts";

/** Wall-clock bound on one execution, all of its processes included. */
export const IN_CONTAINER_TIMEOUT_MS = 60_000;
/** Data-segment bound on each process, in KiB: a heap cap alone misses buffers. */
const DATA_LIMIT_KB = 1024 * 1024;

export interface InContainerOptions {
  root: string;
  /** The launch plan's runtime kind. Default: this process's environment. */
  runtimeKind?: string | undefined;
  /** Tests may shorten the bound. */
  timeoutMs?: number;
}

/**
 * Run generated projects in this worker container. Refuses, as an unavailable
 * runtime does, unless the launch plan's container marker is present, so
 * generated code never runs on an operator's own machine by default.
 */
export function inContainerExecutor(
  options: InContainerOptions,
): RetiredExecute {
  const kind = "runtimeKind" in options
    ? options.runtimeKind
    : Deno.env.get(EGRESS_RUNTIME_KIND_ENV);
  const timeoutMs = Math.min(
    options.timeoutMs ?? IN_CONTAINER_TIMEOUT_MS,
    IN_CONTAINER_TIMEOUT_MS,
  );
  return async (task, files) => {
    const started = Date.now();
    const isolation = {
      runtime: kind ?? "none",
      image: "the worker's own container",
      imageDigest: null,
    };
    const unavailable = (stderr: string) => ({
      code: null,
      stdout: "",
      stderr,
      elapsedMs: Date.now() - started,
      isolation: {
        ...isolation,
        status: "unavailable" as const,
        detail: stderr,
      },
    });
    if (!CONTAINER_RUNTIME_KINDS.some((known) => known === kind)) {
      return unavailable(
        `in-container execution refused: ${EGRESS_RUNTIME_KIND_ENV} does not ` +
          "name a container runtime, so this is not a fleet worker container",
      );
    }
    const provisioned = provisionEvalIsolation();
    if (!provisioned.ok) return unavailable(provisioned.reason);
    const dir = await createEvalFixture({
      root: options.root,
      language: "typescript",
      source: JSON.stringify({ files }),
      exercise: { kind: "retired-paths", taskId: task.id },
    });
    try {
      // `timeout` leads a process group and SIGKILLs all of it, so a candidate
      // that never returns cannot outlive its parent.
      const out = await commandOutputWithTimeout("sh", {
        args: [
          "-c",
          `ulimit -d ${DATA_LIMIT_KB} && exec timeout -s KILL "$@"`,
          "retired-paths",
          String(timeoutMs / 1000),
          Deno.execPath(),
          "test",
          "--no-config",
          "--no-lock",
          "--no-remote",
          "--no-npm",
          "--deny-net",
          `--allow-read=${dir}`,
          `--allow-run=${Deno.execPath()}`,
          `${dir}/accept_test.ts`,
          "--",
          "--in-container",
        ],
        cwd: dir,
        env: { ...provisioned.env, DENO_DIR: `${dir}/cache` },
        clearEnv: true,
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
        timeoutMs: timeoutMs + 5_000,
      });
      const elapsedMs = Date.now() - started;
      const stderr = new TextDecoder().decode(out.stderr);
      return {
        code: out.code,
        stdout: new TextDecoder().decode(out.stdout),
        stderr: out.code === 137 && elapsedMs >= timeoutMs
          ? `execution stopped after ${timeoutMs}ms\n${stderr}`
          : stderr,
        elapsedMs,
        isolation: {
          ...isolation,
          status: "worker-container" as const,
          detail:
            "ran inside the worker's own container, not a nested one; candidate " +
            "processes had no network, environment, subprocess or write " +
            "permission and read only their own project; " +
            `${timeoutMs}ms wall clock, bounded heap, data segment and output`,
        },
      };
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  };
}

/** One recorded reply, `<prompt SHA-256>.json` in the replies directory. */
export interface RecordedReply {
  /** Repeats the file name, so a renamed or copied file is not used. */
  promptSha256: string;
  text: string;
  /** As the session reported them; left out when it did not. */
  servedModel?: string;
  servedEffort?: string;
  elapsedMs?: number;
  usage?: TokenUsage;
}

const optional = (value: unknown, type: "string" | "number") =>
  value === undefined ||
  (typeof value === type && (type === "string" || Number.isFinite(value)));

function parseReply(path: string, text: string): RecordedReply {
  const value = JSON.parse(text) as Record<string, unknown> | null;
  const usage = value?.usage as Record<string, unknown> | undefined;
  if (
    typeof value?.promptSha256 !== "string" ||
    typeof value.text !== "string" ||
    !optional(value.servedModel, "string") ||
    !optional(value.servedEffort, "string") ||
    !optional(value.elapsedMs, "number") ||
    (usage !== undefined &&
      ![
        "inputTokens",
        "outputTokens",
        "cacheCreationTokens",
        "cacheReadTokens",
      ].every((name) => Number.isFinite(usage?.[name])))
  ) throw new Error(`malformed recorded reply: ${path}`);
  return value as unknown as RecordedReply;
}

/**
 * Answer prompts from `dir`. A prompt with no reply is written there as
 * `prompt-<cell>-<first|repair>-<SHA-256>.txt` and its cell stays pending.
 * Nothing waits: add replies and run the same command again.
 */
export function recordedReplies(dir: string) {
  return async (
    request: CapabilityModelRequest,
    position: RetiredPromptPosition,
  ): Promise<RetiredInvocation> => {
    const sha256 = await computePromptHash(request.prompt);
    const path = `${dir}/${sha256}.json`;
    let reply: RecordedReply | undefined;
    try {
      reply = parseReply(path, await Deno.readTextFile(path));
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    if (reply?.promptSha256 === sha256) {
      return {
        ok: true,
        text: reply.text,
        attempts: [{
          ok: true,
          ...(reply.servedEffort ? { servedEffort: reply.servedEffort } : {}),
          servedModels: reply.servedModel ? [reply.servedModel] : [],
          ...(reply.usage ? { usage: reply.usage } : {}),
          costUsd: null,
          elapsedMs: reply.elapsedMs ?? null,
        }],
      };
    }
    const name = `prompt-${String(position.cell).padStart(2, "0")}-${
      position.repair ? "repair" : "first"
    }-${sha256}.txt`;
    await Deno.mkdir(dir, { recursive: true });
    const written = await atomicWrite({
      targetFile: `${dir}/${name}`,
      content: request.prompt,
      mode: 0o644,
    });
    if (!written.ok) throw written.error;
    return {
      ok: false,
      pending: true,
      text: "",
      attempts: [],
      reason: reply
        ? `${sha256}.json records a reply to another prompt; ${name} needs a reply`
        : `${name} needs a reply`,
    };
  };
}
