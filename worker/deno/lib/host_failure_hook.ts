/**
 * The host-side `callbacks.host_failure` hook (Issue #2107, parent #2088).
 *
 * A host-level failure — the launcher crash-looping, the checkout update
 * failing run after run — happens *before* any issue is claimed and before a
 * container exists, so none of the post-run hooks can report it. This module
 * is that report: the same contract the post-run callbacks use (a versioned
 * JSON document at `VIBECODER_CALLBACK_CONTEXT`, scalar `VIBECODER_*` facts,
 * a cleared environment, a bounded spawn), fired from the host.
 *
 * Since Issue #6591 the rules are the host program's
 * (`vibecoder host-failure-hook`, container/vibecoder/src/host_failure_hook.rs):
 * the targeted read of the configuration, the document and environment the
 * hook is started with, and the start itself. This module asks it, for the
 * restart recorder and the checkout update alike.
 *
 * ```mermaid
 * flowchart LR
 *     F["Host failure persists"] --> R["readHostFailureHook(.config.json)"]
 *     R -- none --> N["Nothing to run"]
 *     R -- invalid --> E["config_invalid — reported, never repaired"]
 *     R -- hook --> I["invokeHostFailureHook"]
 *     I --> O["CallbackInvocation — ok / failed / timed_out / spawn_failed"]
 * ```
 *
 * ## Boundaries this module holds
 *
 * - **A targeted read.** The host validates `callbacks.host_failure` and
 *   `callbacks.timeout_seconds` only. A `success` hook naming a path that
 *   exists only inside the container is correct configuration, and must not
 *   stop the host hook from firing.
 * - **Never throws.** A missing, unreadable or malformed config file is
 *   reported as `none` or `invalid`; an un-spawnable hook, or a program that
 *   cannot be asked, is recorded as `spawn_failed`. The failure being
 *   escalated is not made worse by the escalation.
 * - **A host path.** Unlike every other callback key, this one is resolved on
 *   the host's own filesystem — see `run_callbacks_config.ts`.
 * - **Scalars in the environment, multi-line facts in the document.** The log
 *   tail and the free-text detail live only in the JSON document; the
 *   environment carries one-line facts, as the rest of the contract does.
 *   The caller redacts the log tail before it reaches this module.
 *
 * Australian English spelling used throughout (behaviour, organisation).
 */

import type { EnvLookup } from "./env_lookup.ts";
import { askHostProgram, refusal } from "./host_program.ts";
import type { CallbackInvocation } from "./run_callbacks.ts";
import { INHERITED_ENV_VARS } from "./run_callbacks.ts";
import {
  type WorkerBuildFacts,
  workerBuildFacts,
} from "./worker_build_info.ts";

/** Which host-level path is failing. */
export type HostFailureCondition = "launcher" | "checkout_update";

/**
 * Whether this is the first report of the streak or a repeat while it
 * persists, and how many reports have been delivered including this one.
 */
export interface HostFailureDelivery {
  kind: "first" | "repeat";
  count: number;
}

/** Checkout facts, when the failing condition is the checkout update. */
export interface HostFailureCheckout {
  branch: string;
  dirtyFiles: number;
}

/**
 * Facts about a persisting host-level failure, handed to the hook.
 *
 * Optional facts the host could not supply are omitted from both the document
 * and the environment rather than emitted empty, so a hook's presence test is
 * truthful.
 */
export interface HostFailurePayload {
  /** Host the failure is on. */
  host: string;
  /** Which host-level path is failing. */
  condition: HostFailureCondition;
  /** Phase within that condition that failed. */
  phase: string;
  /** Consecutive failures of this condition, including this one. */
  consecutiveFailures: number;
  /** Exit status of the most recent attempt, when one was observed. */
  lastExitStatus?: number;
  /** Seconds the host will wait before retrying, when it backs off. */
  backoffSeconds?: number;
  /** ISO-8601 timestamp of the first failure in the streak. */
  streakStartedAt: string;
  /** First report of this streak, or a repeat while it persists. */
  delivery: HostFailureDelivery;
  /** Attempt number that produced this report. */
  attempt: number;
  /** Tail of the failing attempt's output, when captured. */
  logTail?: string;
  /** Free-text diagnosis, when the host has one. */
  detail?: string;
  /** Checkout facts, when the condition is the checkout update. */
  checkout?: HostFailureCheckout;
}

/** What a targeted read of `callbacks.host_failure` found. */
export type HostFailureHookConfig =
  /** No hook is configured — nothing to run, and not a fault. */
  | { kind: "none" }
  /** A validated hook. */
  | { kind: "hook"; path: string; timeoutSeconds: number }
  /** The configuration could not be read or is malformed. */
  | { kind: "invalid"; error: string };

/** The host program's subcommand for the hook. */
const HOOK_SUBCOMMAND = "host-failure-hook";

/** Longer than the hook's own budget: the program stops it after a grace. */
const PROGRAM_SLACK_MS = 30_000;

/** Describe a fault without leaking a stack trace. */
function faultMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Ask the program one step; a refusal is thrown with the step named. */
async function askHookProgram(
  step: string,
  request: Record<string, unknown>,
  timeoutMs?: number,
  extraEnv?: Record<string, string>,
): Promise<unknown> {
  const question = {
    subcommand: HOOK_SUBCOMMAND,
    // On stdin: the payload carries the log tail, which an argument could
    // neither hold nor keep from other local users.
    args: [step, "--request", "-"],
    stdin: JSON.stringify(request),
    subject: `the host failure hook ${step}`,
    envNames: [],
    ...(timeoutMs ? { timeoutMs } : {}),
    ...(extraEnv ? { extraEnv } : {}),
  };
  const answer = await askHostProgram(question);
  const refused = refusal(answer, question);
  if (refused) {
    throw new Error(`${HOOK_SUBCOMMAND} ${step}: ${refused.message}`, {
      cause: refused,
    });
  }
  // The program's own warnings, such as a context file it could not remove.
  for (const line of answer.output.stderr.split("\n")) {
    if (line.trim() !== "") console.error(line);
  }
  return JSON.parse(answer.output.stdout);
}

/**
 * Read `callbacks.host_failure` and `callbacks.timeout_seconds` from the
 * host's `.config.json`. Never throws.
 *
 * A missing file, a configuration with no `callbacks` block, and a block
 * without `host_failure` all mean the same thing — no hook — and are reported
 * as `none`. Everything else is a fault the operator must see, and is
 * reported as `invalid` with the message rather than silently answered as
 * "no hook configured".
 */
export async function readHostFailureHook(
  configPath: string,
): Promise<HostFailureHookConfig> {
  try {
    return await askHookProgram("read", {
      configPath,
    }) as HostFailureHookConfig;
  } catch (error) {
    return {
      kind: "invalid",
      error: `${configPath} could not be read: ${faultMessage(error)}`,
    };
  }
}

/** Where the program reads inherited values a caller describes. */
const INHERITED_PREFIX = "VIBECODER_HOST_HOOK_INHERITED_";

/**
 * The inherited names' values in `env`, under the program's prefix: in its
 * environment, not its arguments, which other processes can read. The
 * program applies the contract's rules to them (a proxy URL with
 * credentials is dropped) as it does to its own environment.
 */
function inheritedValues(env: EnvLookup): Record<string, string> {
  const values: Record<string, string> = {};
  for (const name of INHERITED_ENV_VARS) {
    const value = env(name);
    if (value !== undefined) values[`${INHERITED_PREFIX}${name}`] = value;
  }
  return values;
}

/** Where the hook is started from: tests pass the environment it inherits. */
export interface HostFailureHookOptions {
  /** The environment the hook inherits its minimum from. */
  env?: EnvLookup;
  /** The worker's build facts (Issue #2444); read once when omitted. */
  facts?: WorkerBuildFacts;
}

/**
 * Run the host-failure hook once.
 *
 * Never throws: the hook's own fault is recorded as `failed`, `timed_out` or
 * `spawn_failed` and returned, so the host reports it rather than losing the
 * failure it was escalating. A program that cannot be asked is
 * `spawn_failed` too, with why.
 */
export async function invokeHostFailureHook(
  payload: HostFailurePayload,
  hook: { path: string; timeoutSeconds: number },
  options: HostFailureHookOptions = {},
): Promise<CallbackInvocation> {
  const startedMs = Date.now();
  try {
    return await askHookProgram(
      "invoke",
      {
        payload,
        hook,
        facts: options.facts ?? workerBuildFacts(),
        ...(options.env ? { inheritedFromPrefix: true } : {}),
      },
      hook.timeoutSeconds * 1000 + PROGRAM_SLACK_MS,
      options.env ? inheritedValues(options.env) : undefined,
    ) as CallbackInvocation;
  } catch (error) {
    return {
      event: "host_failure",
      path: hook.path,
      status: "spawn_failed",
      exitCode: -1,
      stdout: "",
      stderr: faultMessage(error),
      durationMs: Date.now() - startedMs,
    };
  }
}
