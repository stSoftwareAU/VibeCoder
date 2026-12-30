/**
 * Builds the checkout's Rust `vibecoder` binary for the unit tests
 * (Issue #6236), so they do not run the older one baked into the image.
 *
 * The one owner of the build rule: the quality gate and
 * `deno task test:unit` both call it.
 *
 * Australian English spelling used throughout.
 */

import { delimiter, join } from "node:path";
import { runWithTimeout } from "./subprocess_timeout.ts";

/** Budget for the release build. */
const BUILD_TIMEOUT_MS = 600_000;

/**
 * Build `container/vibecoder` and put it first on PATH.
 *
 * The crate has no dependencies, so the build is offline.
 *
 * @param env - The whole environment cargo is found and run with.
 * @param checkout - The repository root.
 * @returns A copy of `env` with the build's `release` directory first on PATH,
 *   or `env` itself when cargo is not installed.
 * @throws When the build fails or times out; the message carries cargo's stderr.
 */
export async function withCheckoutVibecoder(
  env: Record<string, string>,
  checkout: string,
): Promise<Record<string, string>> {
  const targetDir = env.CARGO_TARGET_DIR || join(checkout, "target");
  const result = await runWithTimeout("cargo", [
    "build",
    "--quiet",
    "--release",
    "--locked",
    "--offline",
    "--manifest-path",
    join(checkout, "container", "vibecoder", "Cargo.toml"),
    "--target-dir",
    targetDir,
  ], {
    env,
    clearEnv: true,
    timeoutMs: BUILD_TIMEOUT_MS,
    captureOutputOnTimeout: true,
  });
  const failed = "cargo build of the container/vibecoder crate failed";
  if (!result.ok) {
    if (result.error instanceof Deno.errors.NotFound) {
      console.warn(
        "cargo is not on PATH: the tests use the `vibecoder` found there",
      );
      return env;
    }
    throw new Error(`${failed}: ${result.error.message}`);
  }
  if (!result.value.success) {
    throw new Error(
      `${failed} (exit ${result.value.code}):\n${result.value.stderr}`,
    );
  }
  const path = [join(targetDir, "release"), env.PATH].filter(Boolean);
  return { ...env, PATH: path.join(delimiter) };
}
