/**
 * Install and remove the cron check that revives the macOS LaunchAgent.
 *
 * The check itself is `infra/host/launchagent-guard.sh`. It runs from cron
 * because every repair the worker makes to itself starts from `run.sh`, and a
 * host where launchd has lost the agent, or holds a launcher that never
 * returns, runs no `run.sh` at all.
 *
 * It is installed with the agent and removed with it, so a host whose operator
 * runs `./loop.sh` by hand never has an agent brought back behind them.
 *
 * Australian English spelling throughout (behaviour, honoured).
 */

import { atomicWrite } from "../lib/file_utils.ts";
import type { LaunchAgentResult } from "./launchagent.ts";

/** Marks the one crontab line this module owns. */
export const GUARD_CRON_MARKER = "# vibe-launchagent-guard";

/** Bound on one `crontab` call; macOS may hold it on a permission prompt. */
const CRONTAB_TIMEOUT_MS = 120_000;

/** How the guard reaches the user's crontab (injected in tests). */
export interface CrontabDriver {
  /**
   * The current crontab, or `""` when the user has none.
   *
   * @throws When it cannot be read. "Unreadable" must never look like "empty":
   *   the next write would delete the operator's own entries.
   */
  read(): Promise<string>;
  /** Replace the crontab. Throws when it is refused. */
  write(content: string): Promise<void>;
}

/** Where the guard's files live and what it restores. */
export interface GuardConfig {
  /** Root of the VibeCoder checkout that holds the guard script. */
  scriptDir: string;
  /** The guard's own directory (see {@link guardStateDir}). */
  stateDir: string;
  /** The installed LaunchAgent plist to keep a copy of. */
  plistPath: string;
  /** The host log directory. */
  logsDir: string;
}

/**
 * The guard's state directory.
 *
 * @param home - The user's home directory
 * @returns The directory the saved plist lives in
 */
export function guardStateDir(home: string): string {
  return `${home}/.vibe-coder/launchagent-guard`;
}

/** Quote a path for the shell cron starts; cron itself reads `%` as newline. */
function cronQuote(path: string): string {
  if (/[\r\n]/.test(path)) {
    throw new Error("a path holding a line break cannot go in a crontab");
  }
  return `'${path.replaceAll("'", `'\\''`)}'`.replaceAll("%", "\\%");
}

/**
 * The crontab line that runs the guard.
 *
 * @param scriptDir - Root of the VibeCoder checkout
 * @param stateDir - The guard's state directory
 * @returns One crontab line, without its newline
 */
export function guardCronLine(scriptDir: string, stateDir: string): string {
  const script = cronQuote(`${scriptDir}/infra/host/launchagent-guard.sh`);
  return `*/5 * * * * /bin/bash ${script} ${cronQuote(stateDir)} ` +
    `>/dev/null 2>&1 ${GUARD_CRON_MARKER}`;
}

/** The crontab without the guard's line, every other line untouched. */
function withoutGuard(crontab: string): string {
  return crontab.split("\n")
    .filter((line) => !line.endsWith(GUARD_CRON_MARKER))
    .join("\n");
}

async function writeOwnerOnly(path: string, content: string): Promise<void> {
  const result = await atomicWrite({
    targetFile: path,
    content,
    mode: 0o600,
  });
  if (!result.ok) {
    throw new Error(`could not write ${path}: ${result.error.message}`);
  }
}

/**
 * Save the plist and schedule the guard. Safe to run again.
 *
 * @param config - What to guard and where
 * @param crontab - How to reach the crontab (injected in tests)
 * @returns Whether the guard is scheduled, and why not when it is not
 */
export async function installGuard(
  config: GuardConfig,
  crontab: CrontabDriver = systemCrontab,
): Promise<LaunchAgentResult> {
  try {
    const line = guardCronLine(config.scriptDir, config.stateDir);
    const plist = await Deno.readTextFile(config.plistPath);
    const agentDir = config.plistPath.slice(
      0,
      config.plistPath.lastIndexOf("/"),
    );
    await Deno.mkdir(config.stateDir, { recursive: true, mode: 0o700 });
    await writeOwnerOnly(`${config.stateDir}/launch-agent-dir`, agentDir);
    await writeOwnerOnly(`${config.stateDir}/log-dir`, config.logsDir);
    await writeOwnerOnly(`${config.stateDir}/agent.plist`, plist);

    const current = await crontab.read();
    const others = withoutGuard(current);
    const separator = others === "" || others.endsWith("\n") ? "" : "\n";
    const wanted = `${others}${separator}${line}\n`;
    if (wanted !== current) await crontab.write(wanted);
    return {
      ok: true,
      message: "LaunchAgent guard scheduled: cron checks the worker every " +
        "5 minutes",
    };
  } catch (error) {
    return {
      ok: false,
      message: "The LaunchAgent guard could not be scheduled, so nothing " +
        "will bring the worker back if launchd loses it: " +
        (error instanceof Error ? error.message : String(error)),
    };
  }
}

/**
 * Remove the guard, so a deliberate uninstall stays uninstalled.
 *
 * The saved plist goes first: without it the script does nothing, so a crontab
 * that cannot be edited still cannot bring the agent back.
 *
 * @param stateDir - The guard's state directory
 * @param crontab - How to reach the crontab (injected in tests)
 * @returns Whether the guard is gone
 */
export async function removeGuard(
  stateDir: string,
  crontab: CrontabDriver = systemCrontab,
): Promise<LaunchAgentResult> {
  try {
    await Deno.remove(stateDir, { recursive: true }).catch((error) => {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    });
    const current = await crontab.read();
    const others = withoutGuard(current);
    if (others !== current) await crontab.write(others);
    return { ok: true, message: "LaunchAgent guard removed" };
  } catch (error) {
    return {
      ok: false,
      message: `The LaunchAgent guard could not be fully removed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}

/** The real crontab on this host. */
const systemCrontab: CrontabDriver = {
  async read(): Promise<string> {
    const output = await new Deno.Command("crontab", {
      args: ["-l"],
      stdout: "piped",
      stderr: "piped",
      signal: AbortSignal.timeout(CRONTAB_TIMEOUT_MS),
    }).output();
    if (output.success) return new TextDecoder().decode(output.stdout);
    const reason = new TextDecoder().decode(output.stderr).trim();
    if (/no crontab for/i.test(reason)) return "";
    throw new Error(`crontab -l failed: ${reason || `exit ${output.code}`}`);
  },
  async write(content: string): Promise<void> {
    const child = new Deno.Command("crontab", {
      args: ["-"],
      stdin: "piped",
      stdout: "null",
      stderr: "piped",
      signal: AbortSignal.timeout(CRONTAB_TIMEOUT_MS),
    }).spawn();
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(content));
    await writer.close();
    const output = await child.output();
    if (!output.success) {
      const reason = new TextDecoder().decode(output.stderr).trim();
      throw new Error(`crontab refused: ${reason || `exit ${output.code}`}`);
    }
  },
};
