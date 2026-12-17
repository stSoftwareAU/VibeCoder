/**
 * Hide the worker's broad credential paths from the coding agent (Issue #5879).
 *
 * The agent runs as the same uid as the worker, so a path-based read would
 * reach the GitHub App private key and the worker's own `gh` config. When the
 * agent holds a per-run token, it is launched inside a nested user and mount
 * namespace in which those paths are masked: a directory gets an empty
 * mode-000 tmpfs, a file gets `/dev/null` bind-mounted over it. The masks are
 * made in an outer user namespace and the agent runs in an inner one, so the
 * agent cannot unmount them. `unshare` and `sh` both `exec`, so the child PID
 * stays the agent's and the existing kill paths are unchanged.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { commandOutputWithTimeout } from "./subprocess_timeout.ts";
import { posix } from "node:path";

/**
 * POSIX sh: positional arguments are uid, gid, count, then `count` mask paths,
 * then the command and its arguments. Each existing mask path is hidden, then
 * the command is exec'd inside a fresh user and mount namespace.
 */
export const AGENT_CREDENTIAL_MASK_SCRIPT =
  'set -e; uid=$1; gid=$2; n=$3; shift 3; i=0; while [ "$i" -lt "$n" ]; do p=$1; shift; if [ -d "$p" ]; then mount -t tmpfs -o mode=000,size=4k none "$p"; elif [ -e "$p" ]; then mount --bind /dev/null "$p"; fi; i=$((i+1)); done; exec unshare --user --mount --map-user="$uid" --map-group="$gid" -- "$@"';

/** Script run inside the masked namespace; exits 3 if a mask is still visible. */
const AGENT_CREDENTIAL_MASK_PROBE_SCRIPT =
  'for p in "$@"; do if [ -d "$p" ]; then if ls "$p" >/dev/null 2>&1; then exit 3; fi; elif [ -e "$p" ]; then if [ -s "$p" ]; then exit 3; fi; fi; done; id -u';

const PROBE_TIMEOUT_MS = 10_000;
const PROBE_REASON_MAX_CHARS = 300;

/** True when `candidate` equals `path` or is one of its ancestors. */
function isSameOrAncestor(candidate: string, path: string): boolean {
  if (path === candidate) return true;
  const prefix = candidate.endsWith("/") ? candidate : `${candidate}/`;
  return path.startsWith(prefix);
}

/**
 * The paths to mask: the App key file, the worker's gh config directory and
 * `$HOME/.config/gh`, in that order. Relative, empty and undefined values are
 * dropped, the rest are normalised and de-duplicated, and any candidate that
 * equals or contains a `keep` path is dropped so the agent's own working tree
 * and token directory are never masked. Pure: no filesystem access.
 */
export function agentCredentialMaskPaths(input: {
  appKeyPath?: string;
  workerGhConfigDir?: string;
  home?: string;
  keep: string[];
}): string[] {
  const candidates = [
    input.appKeyPath,
    input.workerGhConfigDir,
    input.home ? `${input.home}/.config/gh` : undefined,
  ];
  const keep = input.keep
    .filter((k) => k !== "")
    .map((k) => posix.resolve(k));
  const masks: string[] = [];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === "") continue;
    if (!posix.isAbsolute(candidate)) continue;
    const normalised = posix.resolve(candidate);
    if (masks.includes(normalised)) continue;
    if (keep.some((k) => isSameOrAncestor(normalised, k))) continue;
    masks.push(normalised);
  }
  return masks;
}

/**
 * The spawn that runs `binary args` with `masks` hidden: `unshareBinary`
 * enters a user and mount namespace as root, then the mask script runs and
 * execs the command as `ids.uid` and `ids.gid`.
 */
export function maskedAgentSpawn(
  binary: string,
  args: string[],
  masks: string[],
  ids: { uid: number; gid: number },
  unshareBinary = "unshare",
): { binary: string; args: string[] } {
  return {
    binary: unshareBinary,
    args: [
      "--user",
      "--map-root-user",
      "--mount",
      "--",
      "/bin/sh",
      "-c",
      AGENT_CREDENTIAL_MASK_SCRIPT,
      "vibe-agent-mask",
      String(ids.uid),
      String(ids.gid),
      String(masks.length),
      ...masks,
      binary,
      ...args,
    ],
  };
}

/** The first non-empty stderr line, trimmed and capped. */
function firstStderrLine(stderr: Uint8Array): string | undefined {
  const text = new TextDecoder().decode(stderr);
  const line = text.split("\n").map((l) => l.trim()).find((l) => l !== "");
  return line === undefined ? undefined : line.slice(0, PROBE_REASON_MAX_CHARS);
}

/**
 * Confirm that the masked namespace really hides `masks`. Runs the probe
 * script inside the mask and is ok only when it exits 0 and prints
 * `ids.uid`, so a failure to start is never read as success. Never throws:
 * a spawn error is returned as the reason.
 */
export async function probeAgentCredentialMask(
  masks: string[],
  ids: { uid: number; gid: number },
  unshareBinary = "unshare",
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const spawn = maskedAgentSpawn(
    "/bin/sh",
    ["-c", AGENT_CREDENTIAL_MASK_PROBE_SCRIPT, "probe", ...masks],
    masks,
    ids,
    unshareBinary,
  );
  try {
    const output = await commandOutputWithTimeout(spawn.binary, {
      args: spawn.args,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      clearEnv: true,
      env: { PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin" },
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    const printedUid = new TextDecoder().decode(output.stdout).trim();
    if (output.success && printedUid === String(ids.uid)) return { ok: true };
    const cause = firstStderrLine(output.stderr) ??
      (output.success
        ? `uid mismatch: printed "${printedUid}", expected ${ids.uid}`
        : `exit code ${output.code}`);
    return { ok: false, reason: cause };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: message.slice(0, PROBE_REASON_MAX_CHARS) };
  }
}
