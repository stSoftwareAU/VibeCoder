/**
 * Hide the worker's broad credential paths from the coding agent (Issue #5879).
 *
 * The agent runs as the same uid as the worker, so a path-based read would
 * reach the GitHub App private key and the worker's own `gh` config. When the
 * agent holds a per-run token, it is launched inside a nested user and mount
 * namespace in which those paths are masked: a directory gets an empty
 * mode-000 tmpfs, a file gets `/dev/null` bind-mounted over it. The masks are
 * made in an outer user namespace and the agent runs in an inner one, so the
 * agent cannot unmount them.
 *
 * Every step `exec`s, so the child PID stays the agent's and the existing kill
 * paths are unchanged: the worker's `sh` execs `unshare`, which execs the inner
 * `sh`, which mounts the masks and then execs `unshare` again, which execs the
 * agent.
 *
 * The worker's uid is never read through `Deno.uid()`, which needs
 * `--allow-sys=uid` the worker does not grant. The outer shell reads it with
 * `id -u` and the probe compares against {@link resolveOwnUid}, which stats
 * `$HOME`.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { commandOutputWithTimeout } from "./subprocess_timeout.ts";
import { posix } from "node:path";

/**
 * POSIX sh run by the worker, outside any namespace. Positional arguments are
 * the `unshare` binary, the inner mask script, then the inner script's
 * arguments (mask count, mask paths, the command and its arguments). It reads
 * the worker's uid and gid with `id` before entering the namespace, then
 * `exec`s `unshare`, which maps the worker to root in a fresh user namespace
 * and runs the inner script there.
 */
export const AGENT_CREDENTIAL_MASK_OUTER_SCRIPT =
  'set -e; u=$1; s=$2; shift 2; uid=$(id -u); gid=$(id -g); exec "$u" --user --map-root-user --mount -- /bin/sh -c "$s" vibe-agent-mask "$uid" "$gid" "$@"';

/**
 * POSIX sh run inside the outer namespace: positional arguments are uid, gid,
 * count, then `count` mask paths, then the command and its arguments. Each
 * existing mask path is hidden, then the command is `exec`'d inside a fresh
 * user and mount namespace mapped to `uid` and `gid`.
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
 * The real path of `p`, with symlinks resolved, or the lexically resolved path
 * when it cannot be read (for example, it does not exist). Reads the
 * filesystem: this is what stops a symlink from pointing the mask at an
 * ancestor of the agent's own checkout.
 */
function realPathOrResolved(p: string): string {
  try {
    return Deno.realPathSync(p);
  } catch {
    return posix.resolve(p);
  }
}

/**
 * The paths to mask: the App key file, the worker's gh config directory and
 * `$HOME/.config/gh`, in that order. Relative, empty and undefined values are
 * dropped. Every remaining candidate and every `keep` path is resolved through
 * `realPath` (by default {@link realPathOrResolved}, which reads the filesystem
 * to follow symlinks) before comparison. Any candidate that equals or contains
 * a `keep` path is dropped, so the agent's own working tree and token
 * directory are never masked, and the masks are de-duplicated and returned as
 * their real paths, because `mount` follows symlinks.
 *
 * Pure when `realPath` is supplied; the default reads the filesystem.
 */
export function agentCredentialMaskPaths(input: {
  appKeyPath?: string;
  workerGhConfigDir?: string;
  home?: string;
  keep: string[];
  /** Resolves a path to its real path. Defaults to reading the filesystem. */
  realPath?: (p: string) => string;
}): string[] {
  const realPath = input.realPath ?? realPathOrResolved;
  const real = (p: string): string => realPath(posix.resolve(p));
  const candidates = [
    input.appKeyPath,
    input.workerGhConfigDir,
    input.home ? `${input.home}/.config/gh` : undefined,
  ];
  const keep = input.keep
    .filter((k) => k !== "")
    .map((k) => real(k));
  const masks: string[] = [];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === "") continue;
    if (!posix.isAbsolute(candidate)) continue;
    const resolved = real(candidate);
    if (masks.includes(resolved)) continue;
    if (keep.some((k) => isSameOrAncestor(resolved, k))) continue;
    masks.push(resolved);
  }
  return masks;
}

/**
 * The spawn that runs `binary args` with `masks` hidden. The returned command
 * is `/bin/sh` running {@link AGENT_CREDENTIAL_MASK_OUTER_SCRIPT}, which reads
 * the worker's uid and gid, then `exec`s `unshareBinary` as a user-namespace
 * root that runs {@link AGENT_CREDENTIAL_MASK_SCRIPT}, which mounts the masks
 * and `exec`s the command as the worker's own uid and gid. Every step `exec`s,
 * so the child PID stays the agent's.
 */
export function maskedAgentSpawn(
  binary: string,
  args: string[],
  masks: string[],
  unshareBinary = "unshare",
): { binary: string; args: string[] } {
  return {
    binary: "/bin/sh",
    args: [
      "-c",
      AGENT_CREDENTIAL_MASK_OUTER_SCRIPT,
      "vibe-agent-mask-outer",
      unshareBinary,
      AGENT_CREDENTIAL_MASK_SCRIPT,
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
 * `String(expectedUid)`, so a failure to start is never read as success.
 *
 * `expectedUid` is the worker's own uid, normally {@link resolveOwnUid}. When it
 * is null the uid cannot be read, so the probe refuses without spawning
 * anything. Never throws: a spawn error is returned as the reason.
 */
export async function probeAgentCredentialMask(
  masks: string[],
  expectedUid: number | null,
  unshareBinary = "unshare",
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (expectedUid === null) {
    return {
      ok: false,
      reason:
        "the worker's own uid could not be read (HOME is unset or unreadable)",
    };
  }
  const spawn = maskedAgentSpawn(
    "/bin/sh",
    ["-c", AGENT_CREDENTIAL_MASK_PROBE_SCRIPT, "probe", ...masks],
    masks,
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
    if (output.success && printedUid === String(expectedUid)) {
      return { ok: true };
    }
    const cause = firstStderrLine(output.stderr) ??
      (output.success
        ? `uid mismatch: printed "${printedUid}", expected ${expectedUid}`
        : `exit code ${output.code}`);
    return { ok: false, reason: cause };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: message.slice(0, PROBE_REASON_MAX_CHARS) };
  }
}
