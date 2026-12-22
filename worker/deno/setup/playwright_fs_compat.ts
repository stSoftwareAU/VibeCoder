/** Compatibility for Playwright's optional WSL detection under scoped Deno permissions. */
import fs from "node:fs";

/** An inaccessible WSL marker is unavailable; other errors retain their meaning. */
export function browserProbeExists(
  path: fs.PathLike,
  probe: (path: fs.PathLike) => boolean,
): boolean {
  try {
    return probe(path);
  } catch (error) {
    if (
      path === "/proc/sys/fs/binfmt_misc/WSLInterop" &&
      error instanceof Deno.errors.NotCapable
    ) return false;
    throw error;
  }
}

/** Preserve the runtime's denial rather than granting access to special proc files. */
export function installBrowserFsCompatibility(): void {
  const original = fs.existsSync;
  fs.existsSync = (path) => browserProbeExists(path, original);
}
