/**
 * run-cap command (Issue #6206).
 *
 * Prints the run's hard cap in seconds, derived from `.config.json`
 * `run_target_seconds` and `run_finish_seconds`, so `loop.sh` never spells
 * the arithmetic itself. The launch plan derives its watchdog from the same
 * function, so the supervisor and the launcher cannot disagree.
 *
 * Usage:
 *   deno run --allow-env --allow-read mod.ts run-cap [--config .config.json]
 *
 * Stdout carries the number and nothing else, and the command returns no
 * `data`, for the reasons `log_dir.ts` gives: a launcher captures it.
 *
 * Australian English spelling used throughout (behaviour, colour, etc.).
 */

import type { Command, CommandResult, WorkerConfig } from "../types.ts";
import { processEnvLookup } from "../lib/env_lookup.ts";
import { resolveHostConfigPath } from "../lib/host_config_path.ts";
import { resolveRunWindow } from "../lib/run_window.ts";

/**
 * Read a configuration file and derive the run's hard cap.
 *
 * @param configFile - Host path of the worker configuration file.
 * @returns The cap in seconds; the default when the file does not exist.
 * @throws When the file is unreadable, is not a JSON object, or states a
 *   window that cannot work.
 */
export async function readRunCapSeconds(configFile: string): Promise<number> {
  let text: string;
  try {
    text = await Deno.readTextFile(configFile);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return resolveRunWindow({}).maxSeconds;
    }
    throw new Error(
      `Cannot resolve the run cap: ${configFile} is unreadable ` +
        `(${(error as Error).message}).`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // The parser's message can quote the file, which may hold a credential.
    throw new Error(
      `Cannot resolve the run cap: ${configFile} is not valid JSON.`,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `Cannot resolve the run cap: ${configFile} is not a JSON object.`,
    );
  }
  return resolveRunWindow(parsed).maxSeconds;
}

export const runCapCommand: Command = {
  name: "run-cap",
  description:
    "Print the run's hard cap in seconds, derived from the .config.json " +
    '"run_target_seconds" and "run_finish_seconds" keys (Issue #6206)',
  /**
   * @param args - `--config` names the configuration file; omitted, the
   *   host's own is used.
   * @param _config - Unused: the file is re-read here so a broken one cannot
   *   be masked by `mod.ts` falling back to the default configuration.
   * @returns The cap, printed verbatim on stdout.
   */
  async execute(
    args: Record<string, unknown>,
    _config: WorkerConfig,
  ): Promise<CommandResult> {
    const configFile = typeof args["config"] === "string"
      ? args["config"]
      : resolveHostConfigPath({ baseDir: Deno.cwd(), env: processEnvLookup });
    return {
      success: true,
      message: String(await readRunCapSeconds(configFile)),
    };
  },
};
