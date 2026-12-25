/**
 * container-store-usage command (Issue #6114).
 *
 * Called by `run.sh` / `run.ps1` when the host is short of disk: one bounded
 * reading of what the container store holds, for the retained record. It reads
 * only; nothing is removed.
 *
 * Usage:
 *   deno run --allow-env --allow-read --allow-run \
 *     mod.ts container-store-usage --runtime container \
 *     [--store-path "$HOME/Library/Application Support/com.apple.container"]
 *
 * Prints `images=<bytes> containers=<bytes> volumes=<bytes>`, with `unknown`
 * for a part that could not be read in time.
 *
 * Australian English spelling throughout (behaviour, colour, etc.).
 */

import type { Command, CommandResult } from "../types.ts";
import {
  type ContainerStoreUsage,
  formatContainerStoreUsage,
  measureContainerStore,
  type StoreUsageRun,
} from "../lib/container_store_usage.ts";
import { dialectForExecutable } from "../lib/container_watchdog.ts";

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export const containerStoreUsageCommand: Command = {
  name: "container-store-usage",
  description:
    "Print what the host container store holds: images, containers and volumes (Issue #6114)",

  execute(
    args: Record<string, unknown>,
  ): Promise<CommandResult<ContainerStoreUsage>> {
    return storeUsage(args);
  },
};

/** Do the work. Separated so the tests can call it without the registry. */
export async function storeUsage(
  args: Record<string, unknown>,
  run?: StoreUsageRun,
): Promise<CommandResult<ContainerStoreUsage>> {
  const runtime = optionalString(args["runtime"]);
  if (!runtime) {
    return {
      success: false,
      message: "container-store-usage requires --runtime <executable>",
    };
  }
  try {
    // Refuses a runtime the launchers do not support.
    dialectForExecutable(runtime);
  } catch (error) {
    return { success: false, message: (error as Error).message };
  }
  const usage = await measureContainerStore({
    runtime,
    storePath: optionalString(args["store-path"]),
    ...(run === undefined ? {} : { run }),
  });
  return {
    success: true,
    message: formatContainerStoreUsage(usage),
    data: usage,
  };
}
