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
 * A second kind of mask, the root mask, hides every run's per-run token
 * directory but the agent's own. The runs' directories share one root
 * (`agentCredentialRoot()`), so the root is overmounted with a fresh tmpfs
 * (mode 711, so the agent cannot list it) and only the agent's own directory is
 * bind-mounted back into it. The agent keeps its own token and cannot read
 * another concurrent run's.
 *
 * Every step `exec`s, so the child PID stays the agent's and the existing kill
 * paths are unchanged: the worker's `sh` execs `unshare`, which execs the inner
 * `sh`, which mounts the masks and then execs `unshare` again, which execs
 * `env`, which restores the caller's PATH and execs the agent.
 *
 * Tool resolution is the same for the probe and the launch. The outer script
 * saves the caller's PATH and switches to a fixed system PATH before it
 * resolves `unshare`, `id` and `mount`, and the inner script keeps that fixed
 * PATH for its mounts. Only the final command runs on the caller's PATH, so a
 * passing probe checks the binaries the launch will use.
 *
 * The worker's uid is never read through `Deno.uid()`, which needs
 * `--allow-sys=uid` the worker does not grant. The outer shell reads it with
 * `id -u` and the probe compares against {@link resolveOwnUid}, which stats
 * `$HOME`.
 *
 * The agent shares the worker's `/proc`. Runtimes that mask parts of `/proc`
 * (Docker, Podman and Apple container all do) make the kernel refuse a fresh
 * `/proc` mount in a nested user namespace, so a private one is not available.
 * What separates the processes is the user namespace itself: the kernel refuses
 * ptrace-class access (`environ`, `root`, `cwd`, opening a `fd`) from a child
 * user namespace to a process outside it, whatever the uid. The probe checks
 * that refusal against the worker's own PID when it is given one (Issue #5973).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { commandOutputWithTimeout } from "./subprocess_timeout.ts";
import { posix } from "node:path";

/**
 * POSIX sh run by the worker, outside any namespace. Positional arguments are
 * the `unshare` binary, the inner mask script, then the inner script's
 * arguments (mask count, mask paths, root-mask count, root-mask `root keep`
 * pairs, the command and its arguments). It saves the caller's PATH, then sets
 * a fixed system PATH and resolves `unshare`, `id` and `mount` on it. It reads
 * the worker's uid and gid with `id` before entering the namespace, then
 * `exec`s `unshare`, which maps the worker to root in a fresh user namespace
 * and runs the inner script there. The saved PATH is passed to the inner
 * script as its first positional argument.
 */
export const AGENT_CREDENTIAL_MASK_OUTER_SCRIPT =
  'set -e; u=$1; s=$2; shift 2; ap=$PATH; PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; export PATH; uid=$(id -u); gid=$(id -g); exec "$u" --user --map-root-user --mount -- /bin/sh -c "$s" vibe-agent-mask "$ap" "$uid" "$gid" "$@"';

/**
 * POSIX sh run inside the outer namespace: positional arguments are the saved
 * caller PATH, uid, gid, count, then `count` mask paths, then the root-mask
 * count `m`, then `m` `root keep` pairs, then the command and its arguments.
 * The fixed PATH set by the outer script stays in force for the mounts. Each
 * existing mask path is hidden. Each root is overmounted with an empty tmpfs
 * (mode 711) and its kept direct child is bind-mounted back. The subshell's cwd
 * is the kept directory, which still refers to the original after the
 * overmount, so `mount --no-canonicalize --bind .` re-exposes it. Without
 * that flag, mount resolves `.` back to the path now shadowed by the tmpfs.
 * The parent shell's cwd is untouched. A failing subshell aborts the launch
 * under `set -e`. The command is then `exec`'d inside a fresh user and mount
 * namespace mapped to `uid` and `gid`, and `env` restores the saved PATH for
 * that final command only.
 */
export const AGENT_CREDENTIAL_MASK_SCRIPT =
  'set -e; ap=$1; uid=$2; gid=$3; n=$4; shift 4; i=0; while [ "$i" -lt "$n" ]; do p=$1; shift; if [ -d "$p" ]; then mount -t tmpfs -o mode=000,size=4k none "$p"; elif [ -e "$p" ]; then mount --bind /dev/null "$p"; fi; i=$((i+1)); done; m=$1; shift; j=0; while [ "$j" -lt "$m" ]; do r=$1; c=$2; shift 2; b=${c##*/}; (cd "$c" && mount -t tmpfs -o mode=711,size=4k none "$r" && mkdir -m 700 "$r/$b" && mount --no-canonicalize --bind . "$r/$b"); j=$((j+1)); done; exec unshare --user --mount --map-user="$uid" --map-group="$gid" -- env PATH="$ap" "$@"';

/**
 * Script run inside the masked namespace. Arguments are `n masks... m (root
 * keep)...`. Exits 3 if a mask is still visible and 4 if a root mask shows
 * anything but its kept child or the kept directory is unreadable. Before each
 * exit it prints the cause to stderr, naming the path, so the probe's reason
 * says why. The mask tools it runs inside (`unshare`, `id` and `mount` in the
 * outer and inner scripts) are resolved on the same fixed PATH as the launch's.
 */
const AGENT_CREDENTIAL_MASK_PROBE_SCRIPT =
  'n=$1; shift; i=0; while [ "$i" -lt "$n" ]; do p=$1; shift; if [ -d "$p" ]; then if ls "$p" >/dev/null 2>&1; then echo "masked path still readable inside the namespace: $p" >&2; exit 3; fi; elif [ -e "$p" ]; then if [ -s "$p" ]; then echo "masked path still readable inside the namespace: $p" >&2; exit 3; fi; fi; i=$((i+1)); done; m=$1; shift; j=0; while [ "$j" -lt "$m" ]; do r=$1; c=$2; shift 2; if [ "$(ls -A "$r")" != "${c##*/}" ]; then echo "credential root $r shows more than the run\'s own directory" >&2; exit 4; fi; if ! ls "$c" >/dev/null 2>/dev/null; then echo "the run\'s own token directory $c is unreadable inside the namespace" >&2; exit 4; fi; j=$((j+1)); done; id -u';

/**
 * Run before the mask checks when the caller names the worker's PID. Exits 5
 * if the worker's environment, root, working directory or open files can be
 * reached through `/proc`: any of them would lead round the masks. Listing
 * `fd` is allowed by file mode alone, so the check follows a descriptor link.
 */
const WORKER_PROCESS_PROBE_SCRIPT =
  'w=$1; shift; if [ ! -d /proc/self ]; then echo "/proc is not mounted, so the worker process boundary cannot be checked" >&2; exit 5; fi; if head -c 1 "/proc/$w/environ" >/dev/null 2>&1 || ls "/proc/$w/root/" >/dev/null 2>&1 || ls "/proc/$w/cwd/" >/dev/null 2>&1 || readlink "/proc/$w/fd/0" >/dev/null 2>&1; then echo "the worker process $w is still reachable through /proc" >&2; exit 5; fi; ';

const PROBE_TIMEOUT_MS = 10_000;
const PROBE_REASON_MAX_CHARS = 300;

/** True when `candidate` equals `path` or is one of its ancestors. */
function isSameOrAncestor(candidate: string, path: string): boolean {
  if (path === candidate) return true;
  const prefix = candidate.endsWith("/") ? candidate : `${candidate}/`;
  return path.startsWith(prefix);
}

/**
 * The real path of `p`, resolved in three steps: `posix.resolve` normalises the
 * whole path first, so `..` and `.` are removed before any symlink is followed;
 * the longest prefix that exists is then canonicalised with `Deno.realPathSync`,
 * which follows symlinks; and the part that does not exist is appended as it
 * was. Reads the filesystem: this is what stops a symlink from pointing the mask
 * at an ancestor of the agent's own checkout.
 */
function realPathOrResolved(p: string): string {
  const normalised = posix.resolve(p);
  let existing = normalised;
  let tail = "";
  for (;;) {
    try {
      const real = Deno.realPathSync(existing);
      return tail === "" ? real : posix.join(real, tail);
    } catch {
      const parent = posix.dirname(existing);
      if (parent === existing) return normalised;
      const name = posix.basename(existing);
      tail = tail === "" ? name : posix.join(name, tail);
      existing = parent;
    }
  }
}

/**
 * The paths to mask: the App key file, the worker's gh config directory, the
 * credential directory's gh sub-directory (the source the staged config is
 * copied from) and `$HOME/.config/gh`, in that order. Relative, empty and undefined values are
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
  /** The credential directory's gh sub-directory, which holds `hosts.yml`. */
  credentialGhDir?: string;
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
    input.credentialGhDir,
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

/** A directory hidden except for one kept direct child. */
export interface AgentCredentialRootMask {
  /** Real path of the directory to hide. */
  root: string;
  /** Real path of the one direct child of `root` that stays visible. */
  keep: string;
}

/**
 * The root mask for one run: hide `root` except `ownDir`. Both are resolved
 * through `realPath` (by default {@link realPathOrResolved}). Returns null
 * unless both are absolute and `ownDir` is a direct child of `root`, and null
 * when `root` equals or contains any `keep` path (the agent's cwd), because
 * hiding it would hide the agent's checkout.
 *
 * Pure when `realPath` is supplied; the default reads the filesystem.
 */
export function agentCredentialRootMask(input: {
  root: string;
  ownDir: string;
  keep: string[];
  /** Resolves a path to its real path. Defaults to reading the filesystem. */
  realPath?: (p: string) => string;
}): AgentCredentialRootMask | null {
  if (!posix.isAbsolute(input.root) || !posix.isAbsolute(input.ownDir)) {
    return null;
  }
  const realPath = input.realPath ?? realPathOrResolved;
  const real = (p: string): string => realPath(posix.resolve(p));
  const root = real(input.root);
  const ownDir = real(input.ownDir);
  if (posix.dirname(ownDir) !== root) return null;
  const keep = input.keep.filter((k) => k !== "").map((k) => real(k));
  if (keep.some((k) => isSameOrAncestor(root, k))) return null;
  return { root, keep: ownDir };
}

/**
 * The spawn that runs `binary args` with `masks` hidden. The returned command
 * is `/bin/sh` running {@link AGENT_CREDENTIAL_MASK_OUTER_SCRIPT}, which saves
 * the caller's PATH, switches to a fixed system PATH, reads the worker's uid and
 * gid, then `exec`s `unshareBinary` as a user-namespace root that runs
 * {@link AGENT_CREDENTIAL_MASK_SCRIPT}. That script mounts the masks and `exec`s
 * the command as the worker's own uid and gid, on the caller's PATH. The caller
 * supplies the PATH through its own environment, not in `args`. Arguments after
 * the script are the mask count and paths, then the root-mask count and each
 * `root keep` pair, then the command. Every step `exec`s, so the child PID
 * stays the agent's.
 */
export function maskedAgentSpawn(
  binary: string,
  args: string[],
  masks: string[],
  unshareBinary = "unshare",
  rootMasks: AgentCredentialRootMask[] = [],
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
      String(rootMasks.length),
      ...rootMasks.flatMap((m) => [m.root, m.keep]),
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
 * `String(expectedUid)`, so a failure to start is never read as success. The
 * reason for a refusal is the probe's first stderr line, which names the cause
 * (for example, the mask path still readable), or the exit code when the probe
 * printed nothing.
 *
 * `expectedUid` is the worker's own uid, normally {@link resolveOwnUid}. When it
 * is null the uid cannot be read, so the probe refuses without spawning
 * anything. Never throws: a spawn error is returned as the reason.
 *
 * With `workerPid`, it also refuses when that process's environment, root,
 * working directory or open files can be reached through `/proc` from inside
 * the namespace (Issue #5973).
 */
export async function probeAgentCredentialMask(
  masks: string[],
  expectedUid: number | null,
  unshareBinary = "unshare",
  rootMasks: AgentCredentialRootMask[] = [],
  workerPid?: number,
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
    [
      "-c",
      (workerPid === undefined ? "" : WORKER_PROCESS_PROBE_SCRIPT) +
      AGENT_CREDENTIAL_MASK_PROBE_SCRIPT,
      "probe",
      ...(workerPid === undefined ? [] : [String(workerPid)]),
      String(masks.length),
      ...masks,
      String(rootMasks.length),
      ...rootMasks.flatMap((m) => [m.root, m.keep]),
    ],
    masks,
    unshareBinary,
    rootMasks,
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
