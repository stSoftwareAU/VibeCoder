/**
 * Is a missing worker image one the launcher is about to build (Issue #6085)?
 *
 * The image tag is derived from the checkout, so a merge that changes an image
 * input makes the babysitter look for a tag that the worker's launcher builds
 * only at its next start. That wait clears by itself. A host with no worker
 * image at all, or one that has waited {@link BABYSITTER_IMAGE_WAIT_MAX_MS},
 * needs someone to act, so it is still reported.
 */

import {
  parseImageListing,
  selectSupersededImages,
} from "./container_image_prune.ts";
import { dialectForExecutable } from "./container_watchdog.ts";
import type { EnvLookup } from "./env_lookup.ts";
import { atomicWrite } from "./file_utils.ts";
import { runWithTimeout } from "./subprocess_timeout.ts";

/**
 * How long the image may stay missing. The launcher builds it when the current
 * worker run ends, which its run cap bounds at 3 hours; this is twice that.
 */
export const BABYSITTER_IMAGE_WAIT_MAX_MS = 6 * 60 * 60_000;

const LIST_TIMEOUT_MS = 30_000;

/** Lists the runtime's local images, or throws with the cause. */
export type ListImages = (
  runtime: string,
  env: Record<string, string>,
) => Promise<string>;

/** Per-host babysitter state directory; undefined when no home is known. */
export function resolveBabysitterStateDir(env: EnvLookup): string | undefined {
  const home = env("HOME");
  const root = env("XDG_STATE_HOME") ?? (home && `${home}/.local/state`);
  return root ? `${root}/vibe-coder/fleet-pr-babysitter` : undefined;
}

/** Where the time the image was first found missing is kept between passes. */
export function babysitterImageWaitFile(env: EnvLookup): string | undefined {
  const dir = resolveBabysitterStateDir(env);
  return dir && `${dir}/image-wait.json`;
}

/** The production {@link ListImages}: the runtime's own listing. */
export async function listRuntimeImages(
  runtime: string,
  env: Record<string, string>,
): Promise<string> {
  const args = [...dialectForExecutable(runtime).imageListArgs];
  const result = await runWithTimeout(runtime, args, {
    timeoutMs: LIST_TIMEOUT_MS,
    env,
    clearEnv: true,
  });
  if (!result.ok) throw result.error;
  if (result.value.timedOut) throw new Error("the image listing timed out");
  if (!result.value.success) {
    throw new Error(
      `the image listing exited ${result.value.code}: ${result.value.stderr.trim()}`,
    );
  }
  return result.value.stdout;
}

/** The recorded start of the wait; now when none, or none usable, is stored. */
async function missingSince(path: string, now: number): Promise<number> {
  try {
    const saved = JSON.parse(await Deno.readTextFile(path))?.missingSince;
    if (Number.isFinite(saved) && saved <= now) return saved;
  } catch (error) {
    if (
      !(error instanceof Deno.errors.NotFound || error instanceof SyntaxError)
    ) throw error;
  }
  await Deno.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true });
  const written = await atomicWrite({
    targetFile: path,
    content: JSON.stringify({ missingSince: now }),
  });
  if (!written.ok) throw written.error;
  return now;
}

/**
 * Whether to wait for the launcher to build `image`, with the reason. The wait
 * is timed from the first pass that missed any image, not per tag, so a run of
 * image-changing merges cannot extend it.
 */
export async function assessMissingImage(input: {
  runtime: string;
  image: string;
  runtimeEnv: Record<string, string>;
  stateFile: string | undefined;
  now: number;
  listImages: ListImages;
}): Promise<{ wait: boolean; reason: string }> {
  try {
    const records = parseImageListing(
      await input.listImages(input.runtime, input.runtimeEnv),
    );
    if (selectSupersededImages({ records, keep: [input.image] }).length === 0) {
      return { wait: false, reason: "this host has no worker image at all" };
    }
    if (input.stateFile === undefined) {
      return { wait: false, reason: "HOME is not set, so no wait is timed" };
    }
    const waited = input.now - await missingSince(input.stateFile, input.now);
    if (waited >= BABYSITTER_IMAGE_WAIT_MAX_MS) {
      return {
        wait: false,
        reason: `the launcher has not built ${input.image} in ${
          Math.floor(waited / 3_600_000)
        } hours`,
      };
    }
    return {
      wait: true,
      reason:
        `waiting for the worker's launcher to build ${input.image} at its next start; an earlier worker image is present`,
    };
  } catch (error) {
    return {
      wait: false,
      reason: `could not tell whether the launcher will build it: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}

/** Ends the wait once the image is present, so the next one is timed afresh. */
export async function endImageWait(
  stateFile: string | undefined,
): Promise<void> {
  if (stateFile === undefined) return;
  try {
    await Deno.remove(stateFile);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}
