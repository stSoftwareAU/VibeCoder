/**
 * What the host's container store holds, by kind (Issue #6114).
 *
 * Only the launcher can see the store, and it used to be sized once, at
 * launch, so growth during a cycle was never recorded. This is the one bounded
 * reading both launchers take when the host is short of disk: images, the
 * containers' own writable layers, and volumes.
 *
 * Apple container keeps the store as directories under its application-support
 * path, so they are sized with `du`. Docker and Podman keep it where the
 * launcher often cannot read, so the runtime is asked (`system df`).
 *
 * A part that cannot be read in time is `null`, never 0.
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import { runWithTimeout } from "./subprocess_timeout.ts";
import { parseDuBytes } from "./work_volume_prune.ts";

/** Budget for the whole reading; the launcher waits no longer than this. */
export const STORE_USAGE_TIMEOUT_MS = 20_000;

/** Bytes per kind; `null` is not measured. */
export interface ContainerStoreUsage {
  images: number | null;
  containers: number | null;
  volumes: number | null;
}

/** Runs one command, or `null` when it failed or ran out of time. */
export type StoreUsageRun = (
  executable: string,
  args: string[],
  timeoutMs: number,
) => Promise<string | null>;

/** The Apple container store's directories, by the kind they hold. */
const APPLE_STORE_DIRS = {
  images: ["content", "snapshots"],
  containers: ["containers"],
  volumes: ["volumes"],
} as const;

const SYSTEM_DF_KINDS: Readonly<Record<string, keyof ContainerStoreUsage>> = {
  "Images": "images",
  "Containers": "containers",
  "Local Volumes": "volumes",
};

const UNITS: Readonly<Record<string, number>> = {
  b: 1,
  kb: 1e3,
  mb: 1e6,
  gb: 1e9,
  tb: 1e12,
};

/** `12.3GB` as `docker system df` prints it, in bytes; `null` when it is not. */
export function parseSystemDfSize(text: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*([kmgt]?b)$/i.exec(text.trim());
  if (m === null) return null;
  return Math.round(Number(m[1]) * UNITS[m[2]!.toLowerCase()]!);
}

async function defaultRun(
  executable: string,
  args: string[],
  timeoutMs: number,
): Promise<string | null> {
  const result = await runWithTimeout(executable, args, { timeoutMs });
  if (!result.ok || result.value.timedOut || !result.value.success) return null;
  return result.value.stdout;
}

/** The sum, or `null` when any term is unknown. */
function sum(sizes: readonly (number | null)[]): number | null {
  let total = 0;
  for (const size of sizes) {
    if (size === null) return null;
    total += size;
  }
  return total;
}

/** The runtime's bare name, from a path that may be a Windows one. */
export function runtimeName(executable: string): string {
  return (executable.replace(/\\/g, "/").split("/").pop() ?? "")
    .replace(/\.exe$/i, "").toLowerCase();
}

/** Take one reading of the store. Never throws. */
export async function measureContainerStore(options: {
  runtime: string;
  storePath?: string;
  timeoutMs?: number;
  run?: StoreUsageRun;
}): Promise<ContainerStoreUsage> {
  const timeoutMs = options.timeoutMs ?? STORE_USAGE_TIMEOUT_MS;
  const run = async (exe: string, args: string[]): Promise<string | null> => {
    try {
      return await (options.run ?? defaultRun)(exe, args, timeoutMs);
    } catch {
      return null;
    }
  };
  const usage: ContainerStoreUsage = {
    images: null,
    containers: null,
    volumes: null,
  };
  if (runtimeName(options.runtime) === "container") {
    if (options.storePath === undefined) return usage;
    // Side by side, so the budget covers the reading and not each directory.
    await Promise.all(
      (Object.keys(APPLE_STORE_DIRS) as (keyof ContainerStoreUsage)[]).map(
        async (kind) => {
          usage[kind] = sum(
            await Promise.all(
              APPLE_STORE_DIRS[kind].map(async (dir) => {
                const out = await run("du", [
                  "-sk",
                  `${options.storePath}/${dir}`,
                ]);
                return out === null ? null : parseDuBytes(out);
              }),
            ),
          );
        },
      ),
    );
    return usage;
  }
  const out = await run(options.runtime, [
    "system",
    "df",
    "--format",
    "{{.Type}}\t{{.Size}}",
  ]);
  for (const line of (out ?? "").split("\n")) {
    const [type, size] = line.split("\t");
    const kind = SYSTEM_DF_KINDS[(type ?? "").trim()];
    if (kind !== undefined) usage[kind] = parseSystemDfSize(size ?? "");
  }
  return usage;
}

/**
 * The line both launchers read and log: `images=<bytes> containers=<bytes>
 * volumes=<bytes>`, with `unknown` for a part that was not measured.
 */
export function formatContainerStoreUsage(usage: ContainerStoreUsage): string {
  return (["images", "containers", "volumes"] as const)
    .map((kind) => `${kind}=${usage[kind] ?? "unknown"}`).join(" ");
}
