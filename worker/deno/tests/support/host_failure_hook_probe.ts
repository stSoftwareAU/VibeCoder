/**
 * Run the host failure hook for real and read back what it was given
 * (Issue #6591).
 *
 * The host program starts the hook, so a test cannot see the spawn through a
 * seam. This writes a `/bin/sh` hook that copies its environment and its
 * context document beside itself, fires it through `invokeHostFailureHook`,
 * and returns what the hook saw.
 *
 * Australian English spelling throughout (behaviour, organisation).
 */

import {
  type HostFailureHookOptions,
  type HostFailurePayload,
  invokeHostFailureHook,
} from "../../lib/host_failure_hook.ts";
import type { CallbackInvocation } from "../../lib/run_callbacks.ts";

/** What one real start of the hook produced. */
export interface HookProbe {
  invocation: CallbackInvocation;
  /** The context document, or `undefined` when the hook never read it. */
  document?: Record<string, unknown>;
  /** The hook's whole environment, as `env` printed it. */
  env: Record<string, string>;
}

/** Shell-quote a path for the hook body. */
function quoted(path: string): string {
  return `'${path.replaceAll("'", `'\\''`)}'`;
}

/**
 * Fire the hook once with `payload`.
 *
 * @param options.body - Shell to run after the hook has recorded what it saw
 * @param options.timeoutSeconds - The hook's budget (default 10)
 */
export async function probeHostFailureHook(
  payload: HostFailurePayload,
  options: HostFailureHookOptions & {
    body?: string;
    timeoutSeconds?: number;
  } = {},
): Promise<HookProbe> {
  const dir = await Deno.makeTempDir({ prefix: "vibecoder-host-hook-" });
  try {
    const hook = `${dir}/host-failure.sh`;
    await Deno.writeTextFile(
      hook,
      [
        "#!/bin/sh",
        `env > ${quoted(`${dir}/env`)}`,
        `cat "$VIBECODER_CALLBACK_CONTEXT" > ${quoted(`${dir}/document.json`)}`,
        options.body ?? "",
      ].join("\n") + "\n",
    );
    await Deno.chmod(hook, 0o755);
    const invocation = await invokeHostFailureHook(payload, {
      path: hook,
      timeoutSeconds: options.timeoutSeconds ?? 10,
    }, { env: options.env, facts: options.facts });
    const env: Record<string, string> = {};
    const printed = await Deno.readTextFile(`${dir}/env`).catch(() => "");
    for (const line of printed.split("\n")) {
      const at = line.indexOf("=");
      if (at > 0) env[line.slice(0, at)] = line.slice(at + 1);
    }
    const text = await Deno.readTextFile(`${dir}/document.json`).catch(
      () => undefined,
    );
    return {
      invocation,
      document: text ? JSON.parse(text) : undefined,
      env,
    };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}
