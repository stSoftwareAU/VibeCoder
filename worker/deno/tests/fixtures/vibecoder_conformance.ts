/**
 * Drives `vibecoder callback-conformance`, the Rust port of the
 * `callback-conformance` command, from the Deno tests (Issue #6241).
 *
 * Australian English spelling used throughout.
 */

import type { CallbackConformanceReport } from "../../lib/callback_conformance.ts";
import { runWithTimeout } from "../../lib/subprocess_timeout.ts";

/** What one run printed and how it ended, shaped like a command result. */
export interface RustConformanceResult {
  success: boolean;
  message: string;
  /** The report; absent after a refusal. */
  data?: CallbackConformanceReport;
}

/** `vibecoder` as an absolute path, so a child with another PATH can run it. */
async function vibecoderPath(): Promise<string> {
  for (const dir of (Deno.env.get("PATH") ?? "").split(":")) {
    if (!dir.startsWith("/")) continue;
    try {
      const info = await Deno.stat(`${dir}/vibecoder`);
      if (info.isFile && ((info.mode ?? 0) & 0o111) !== 0) {
        return `${dir}/vibecoder`;
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  throw new Error(
    "vibecoder is not on PATH; build it with: cargo install --locked " +
      "--path container/vibecoder",
  );
}

/** PATH, TMPDIR and HOME: all a default run is given. */
function defaultEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ["PATH", "TMPDIR", "HOME"]) {
    const value = Deno.env.get(name);
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/** Run the subcommand with exactly these arguments and this environment. */
export async function rustConformanceArgv(
  argv: string[],
  env: Record<string, string> = defaultEnv(),
): Promise<RustConformanceResult> {
  const result = await runWithTimeout(
    await vibecoderPath(),
    ["callback-conformance", ...argv],
    {
      timeoutMs: 120_000,
      clearEnv: true,
      env: { ...env, OUTPUT_JSON: "true" },
    },
  );
  if (!result.ok) throw result.error;
  const { code, stdout, stderr, timedOut } = result.value;
  if (timedOut || (code !== 0 && code !== 1) || /^vibecoder:/.test(stderr)) {
    throw new Error(`vibecoder callback-conformance exit ${code}: ${stderr}`);
  }
  const lines = stdout.split("\n");
  const json = lines.indexOf("{");
  return {
    success: code === 0,
    message: (json < 0 ? lines : lines.slice(0, json)).join("\n"),
    ...(json < 0 ? {} : { data: JSON.parse(lines.slice(json).join("\n")) }),
  };
}

/** A string `parseArgs` would not hand on unchanged has to be JSON-quoted. */
function flagValue(value: unknown): string {
  if (typeof value !== "string" || value.includes("\u0000")) {
    return JSON.stringify(value);
  }
  try {
    JSON.parse(value);
  } catch {
    return value;
  }
  return JSON.stringify(value);
}

/** Run the subcommand with the arguments the TypeScript command would take. */
export function rustConformance(
  args: Record<string, unknown>,
  env?: Record<string, string>,
): Promise<RustConformanceResult> {
  const argv = Object.entries(args).flatMap(([key, value]) =>
    value === true ? [`--${key}`] : [`--${key}`, flagValue(value)]
  );
  return rustConformanceArgv(argv, env);
}
