/**
 * container-restart-helper command (Issue #6675).
 *
 * The host program records each launcher outcome
 * (`vibecoder container-restart-backoff record`). Two of its answers are
 * still this TypeScript's, because they go through the worker's own code,
 * and the program asks for them here: one JSON request on stdin, one JSON
 * answer on the last stdout line.
 *
 *   - `--step issue-comment`: the crash report's comment on the issue in
 *     flight (`notifyCrashViaIssueComment`), which goes through the worker's
 *     `gh` chokepoint, until #6677 moves it to the program.
 *   - `--step pool-budget`: whether another Claude pool token has budget,
 *     until #6678 moves it.
 *
 * Nobody but the program starts this. It never fails an answer it can give:
 * a comment that throws is "not posted", a pool probe that fails is "no
 * other token".
 *
 * Australian English spelling throughout (behaviour, colour, etc.).
 */

import type { Command, CommandResult } from "../types.ts";
import {
  type CrashNotificationConfig,
  type CrashNotificationParams,
  notifyCrashViaIssueComment,
} from "../lib/crash_notification.ts";
import { setSelfHealEventsWorkDir } from "../lib/self_heal_events.ts";
import { poolHasAnotherTokenWithBudget } from "../lib/claude_pool_budget.ts";
import { discoverProviderTokenFiles } from "../lib/credential_preflight.ts";
import {
  CLAUDE_PROVIDER_ID,
  resolveAgentProvider,
} from "../lib/agent_provider.ts";

/** The most a request may hold: a crash report with its 40-line log tail. */
const MAX_REQUEST_BYTES = 1024 * 1024;

async function readRequest(
  stdin: ReadableStream<Uint8Array>,
): Promise<Record<string, unknown>> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    size += chunk.byteLength;
    if (size > MAX_REQUEST_BYTES) {
      throw new Error(`the request is larger than ${MAX_REQUEST_BYTES} bytes`);
    }
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  const request = JSON.parse(new TextDecoder().decode(bytes));
  if (
    typeof request !== "object" || request === null || Array.isArray(request)
  ) {
    throw new Error("the request must be a JSON object");
  }
  return request as Record<string, unknown>;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** One step's answer. */
export async function answerRestartHelper(
  step: string,
  request: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  switch (step) {
    case "issue-comment": {
      // The comment's own fault events go to the outcome's work directory,
      // as they did when the recorder ran in this process.
      setSelfHealEventsWorkDir(text(request.workDir));
      try {
        const result = await notifyCrashViaIssueComment(
          request.config as CrashNotificationConfig,
          request.params as CrashNotificationParams,
        );
        return { delivered: result.ok && result.value.delivered };
      } catch (error: unknown) {
        console.error(
          `[container-restart-helper] the issue comment failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return { delivered: false };
      }
    }
    case "pool-budget": {
      try {
        // Claude is the only provider with a token pool (Issue #919).
        const provider = resolveAgentProvider(CLAUDE_PROVIDER_ID);
        const dir = text(request.credentialDir) ?? "";
        const tokens = await discoverProviderTokenFiles(dir, provider);
        return {
          anotherTokenHasBudget: await poolHasAnotherTokenWithBudget(
            tokens,
            undefined,
            { log: (message) => console.error(message) },
          ),
        };
      } catch {
        // An unshortened pause is the behaviour this host has always had.
        return { anotherTokenHasBudget: false };
      }
    }
    default:
      throw new Error(`container-restart-helper has no step ${step}`);
  }
}

export const containerRestartHelperCommand: Command = {
  name: "container-restart-helper",
  description:
    "Answer the host program's restart recorder: the crash report's issue " +
    "comment and the pool budget (Issue #6675)",

  async execute(
    args: Record<string, unknown>,
  ): Promise<CommandResult<Record<string, unknown>>> {
    const step = text(args["step"]);
    if (!step) {
      return {
        success: false,
        message: "container-restart-helper requires --step <name>",
      };
    }
    try {
      const answer = await answerRestartHelper(
        step,
        await readRequest(Deno.stdin.readable),
      );
      return { success: true, message: JSON.stringify(answer), data: answer };
    } catch (error: unknown) {
      return {
        success: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  },
};
