/**
 * Shared container-launch fixture: the repository's real manifest plus the
 * docker descriptor and launch inputs used to build a production launch plan
 * without starting a container (Issues #920, #5849).
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import type { ContainerLaunchInputs } from "../../lib/container_launch.ts";
import {
  type ContainerManifest,
  parseContainerManifest,
} from "../../lib/container_manifest.ts";
import {
  CONTAINER_RUNTIMES,
  type ContainerRuntimeDescriptor,
} from "../../lib/container_runtime.ts";

/** The repository's real manifest — the source of the in-container layout. */
export const MANIFEST: ContainerManifest = parseContainerManifest(
  await Deno.readTextFile(
    new URL("../../../../container/tools.json", import.meta.url),
  ),
);

export function dockerDescriptor(): ContainerRuntimeDescriptor {
  const candidate = CONTAINER_RUNTIMES["docker"];
  return {
    platform: "linux",
    kind: "docker",
    executable: candidate.executable,
    displayName: candidate.displayName,
    dialect: candidate.dialect,
    probed: ["docker"],
  };
}

export function launchInputs(credentialDir: string): ContainerLaunchInputs {
  return {
    descriptor: dockerDescriptor(),
    manifest: MANIFEST,
    image: "vibe-coder:0123456789ab",
    containerName: "vibe-coder-920",
    // The build stamp the launch plan resolves from the checkout (Issue #1572).
    buildCommit: "0123456789abcdef0123456789abcdef01234567",
    watchdogSeconds: 11_400,
    planEpochSeconds: 1_700_000_000,
    hostPaths: {
      homeDir: "/home/operator",
      baseDir: "/opt/VibeCoder",
      workDir: "/home/operator/auto-issue-work",
      logDir: "/home/operator/logs",
      configFile: "/opt/VibeCoder/.config.json",
      configStageDir: "/home/operator/.vibe-coder/run-config",
      credentialDir,
    },
  };
}
