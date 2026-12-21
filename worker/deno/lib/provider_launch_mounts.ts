/** Check every bind mount, including enclosing and read-only mounts (Issue #5973). */
import { basename, dirname, join, resolve } from "node:path";
import type { ContainerLaunchPlan } from "./container_launch.ts";

/** Normalise the entire path before following its longest existing prefix. */
export async function canonicalLaunchPath(path: string): Promise<string> {
  let existing = resolve(path);
  const missing: string[] = [];
  for (;;) {
    try {
      return join(await Deno.realPath(existing), ...missing.reverse());
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      const parent = dirname(existing);
      if (parent === existing) throw error;
      missing.push(basename(existing));
      existing = parent;
    }
  }
}

const contains = (parent: string, child: string) =>
  parent === child ||
  child.startsWith(parent.endsWith("/") ? parent : `${parent}/`) ||
  child.startsWith(parent.endsWith("\\") ? parent : `${parent}\\`);

/** No alternate spelling of an enclosing mount may re-expose the host pool. */
export async function assertProviderMountIsolation(
  plan: ContainerLaunchPlan,
  input: {
    credentialDir: string;
    stageRoot: string;
    providerSources: Readonly<Record<string, string>>;
  },
): Promise<void> {
  const credentialRoot = await canonicalLaunchPath(input.credentialDir);
  const stageRoot = await canonicalLaunchPath(input.stageRoot);
  const gh = await canonicalLaunchPath(`${input.credentialDir}/gh`);
  if (gh !== join(credentialRoot, "gh")) {
    throw new Error(
      "Refusing to launch: GitHub credential mount aliases another directory (Issue #5973).",
    );
  }
  const allowed = new Set(
    await Promise.all([
      ...Object.values(input.providerSources),
    ].map(canonicalLaunchPath)),
  );
  for (const mount of plan.mounts) {
    if (mount.volume) continue;
    const source = await canonicalLaunchPath(mount.source);
    if (source === gh) continue;
    if (allowed.has(source)) {
      if (
        !contains(stageRoot, source) || source === stageRoot ||
        contains(credentialRoot, source)
      ) {
        throw new Error(
          "Refusing to launch: provider isolation requires a dedicated staged source outside the credential pool (Issue #5973).",
        );
      }
      continue;
    }
    if (
      contains(source, credentialRoot) || contains(credentialRoot, source) ||
      contains(source, stageRoot) || contains(stageRoot, source)
    ) {
      throw new Error(
        "Refusing to launch: an enclosing or alternate mount exposes provider credentials or another launch (Issue #5973).",
      );
    }
  }
}
