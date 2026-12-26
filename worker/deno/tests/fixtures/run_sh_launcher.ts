/**
 * What the `run_sh_launcher*_test.ts` suites share (the `run.sh` counterpart
 * of the shared `launcher_harness.ts`).
 *
 * The suite is three files so CI can run them on separate runners; see
 * `lib/integration_test_manifest.ts`.
 *
 * Australian English spelling throughout (behaviour, colour, etc.).
 */

import { containerTargetPaths } from "../../lib/container_launch.ts";
import { activeAgentProvider } from "../../lib/agent_provider.ts";
import { parseContainerManifest } from "../../lib/container_manifest.ts";
import { resolveContainerImageReference } from "../../lib/container_image_hash.ts";
import {
  BASH_LAUNCHER,
  type Harness,
  type LauncherInvocation,
  type LaunchOutcome,
  REPO_ROOT,
  runLauncher as runHarnessLauncher,
  spawnLauncher as spawnHarnessLauncher,
} from "./launcher_harness.ts";

export const RUN_SH = `${REPO_ROOT}/run.sh`;

export const MANIFEST = parseContainerManifest(
  await Deno.readTextFile(`${REPO_ROOT}/container/tools.json`),
);
export const TARGETS = containerTargetPaths(MANIFEST);
/** The staged credential directory is named for the launcher's container. */
export function stagedMounts(mounts: string[]): string[] {
  return mounts.map((m) =>
    m.replace(
      /\/run-credentials\/vibe-coder-\d+\//,
      "/run-credentials/<container>/",
    )
  );
}

export const PROVIDER_SUBDIR = activeAgentProvider().credentials.subdir;
export const IMAGE = await resolveContainerImageReference(REPO_ROOT);

/** Run `run.sh` under the shared launcher harness. */
export function runLauncher(harness: Harness): Promise<LaunchOutcome> {
  return runHarnessLauncher(harness, BASH_LAUNCHER);
}

/** Start `run.sh` under the shared launcher harness. */
export function spawnLauncher(harness: Harness): Deno.ChildProcess {
  return spawnHarnessLauncher(harness, BASH_LAUNCHER);
}

/** The value that follows `flag` in a recorded argument list (Issue #4498). */
export function argAfter(args: string[], flag: string): string | undefined {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args[at + 1];
}

/**
 * `run.sh` under the usual 022 umask (Issue #1299).
 *
 * The umask is inherited, not configurable, so a mode the launcher declines
 * to set explicitly is whatever the invoking shell happened to allow. Fixing
 * it here is what makes a permissions assertion mean something on a host — or
 * a CI runner — that happens to run the suite under a stricter umask.
 */
export const PERMISSIVE_UMASK_LAUNCHER: LauncherInvocation = {
  name: "run.sh (umask 022)",
  command: "bash",
  args: ["-c", 'umask 022; exec bash "$0"', RUN_SH],
};

export async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether this host has the bound `run.sh` puts its helpers under (`timeout`
 * on Linux, `gtimeout` on macOS with coreutils installed).
 *
 * Asked rather than assumed: with neither on PATH the launcher applies no
 * bound at all, so a status of 124 is the command's own and means whatever
 * the command meant by it (Issue #1020).
 */
export async function hasTimeoutCommand(): Promise<boolean> {
  for (const candidate of ["timeout", "gtimeout"]) {
    try {
      const { success } = await new Deno.Command(candidate, {
        args: ["--version"],
        stdout: "null",
        stderr: "null",
      }).output();
      if (success) return true;
    } catch {
      // Not on PATH; try the other spelling.
    }
  }
  return false;
}
