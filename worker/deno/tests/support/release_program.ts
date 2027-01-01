/**
 * A checkout for asking the host program about releases (Issue #6369).
 *
 * `vibecoder release-notice` and `vibecoder release-check` run `git` and `gh`
 * from PATH, so a test gives them stand-ins: `git` names an origin and `gh`
 * answers with what the test wrote, recording how it was called. The program
 * itself is the real one on the test's PATH, and sees only the environment
 * {@link ReleaseCheckout.env} describes.
 */

import { envFrom } from "./env_lookup.ts";
import type { EnvLookup } from "../../lib/env_lookup.ts";
import { realVibecoderPath } from "./log_dir_program.ts";

/** What the `gh` stand-in does. */
export interface FakeGh {
  stdout?: string;
  stderr?: string;
  exit?: number;
}

/** A checkout with stand-ins, and the way to ask the program about it. */
export interface ReleaseCheckout {
  /** The checkout: `--base-dir`. */
  dir: string;
  /** The program to start. */
  binary: string;
  /** The program's environment: the stand-ins first on PATH. */
  env: EnvLookup;
  /**
   * Where the `gh` stand-in reads `gh.stdout`, `gh.stderr` and `gh.exit`, so
   * a test can change its answer between calls.
   */
  ghDir: string;
  /** Each `gh` call's arguments, oldest first. */
  ghCalls(): Promise<string[][]>;
  cleanup(): Promise<void>;
}

/** `gh release list --json` output for plain releases with these tags. */
export function releaseList(tags: readonly string[]): string {
  return JSON.stringify(
    tags.map((tagName) => ({ tagName, isDraft: false, isPrerelease: false })),
  );
}

/**
 * Make a checkout whose `.config.json` is `config` (none when null; a string
 * is written as it is), whose origin is `origin`, and whose `gh` does `gh`.
 */
export async function releaseCheckout(options: {
  config: Record<string, unknown> | string | null;
  gh?: FakeGh;
  origin?: string;
}): Promise<ReleaseCheckout> {
  const root = await Deno.makeTempDir({ prefix: "release_program_" });
  const dir = `${root}/checkout`;
  const bin = `${root}/bin`;
  await Deno.mkdir(dir);
  await Deno.mkdir(bin);
  if (options.config !== null) {
    await Deno.writeTextFile(
      `${dir}/.config.json`,
      typeof options.config === "string"
        ? options.config
        : `${JSON.stringify(options.config, null, 2)}\n`,
    );
  }
  const gh = options.gh ?? { stdout: "[]" };
  await Deno.writeTextFile(`${root}/gh.stdout`, gh.stdout ?? "");
  await Deno.writeTextFile(`${root}/gh.stderr`, gh.stderr ?? "");
  await Deno.writeTextFile(`${root}/gh.exit`, String(gh.exit ?? 0));
  await Deno.writeTextFile(
    `${root}/origin`,
    `${options.origin ?? "https://github.com/org/repo.git"}\n`,
  );
  const script = async (name: string, body: string) => {
    await Deno.writeTextFile(`${bin}/${name}`, `#!/bin/sh\n${body}\n`);
    await Deno.chmod(`${bin}/${name}`, 0o755);
  };
  await script("git", `cat '${root}/origin'`);
  await script(
    "gh",
    [
      `printf '%s\\0' "$@" >> '${root}/gh.calls'`,
      `printf '\\n' >> '${root}/gh.calls'`,
      `cat '${root}/gh.stdout'`,
      `cat '${root}/gh.stderr' >&2`,
      `exit "$(cat '${root}/gh.exit')"`,
    ].join("\n"),
  );
  return {
    dir,
    ghDir: root,
    binary: realVibecoderPath(),
    env: envFrom({ PATH: `${bin}:/usr/bin:/bin`, HOME: root }),
    ghCalls: async () => {
      let text = "";
      try {
        text = await Deno.readTextFile(`${root}/gh.calls`);
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      return text.split("\n").filter((line) => line !== "").map((line) =>
        line.split("\0").filter((arg) => arg !== "")
      );
    },
    cleanup: () => Deno.remove(root, { recursive: true }),
  };
}
