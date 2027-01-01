/**
 * release-notice command (Issues #690, #6369, part of #674).
 *
 * Prints one line at launch when this host is pinned to a release older than
 * the newest one, and nothing at all otherwise:
 *
 * ```text
 * A new release of Vibe Coder is available: 1.0.4 → 1.0.5. Run ./run.sh upgrade to install it.
 * ```
 *
 * Since Issue #6369 the answer is the host Rust program's
 * (`vibecoder release-notice`, container/vibecoder/src/release_notice.rs),
 * which `run.sh` and `run.ps1` start directly. This entry stays for a launcher
 * or supervisor that started before the update and still runs:
 *
 *   deno run --allow-env --allow-read --allow-run \
 *     mod.ts release-notice --base-dir /path/to/checkout
 *
 * It asks the same program, so its stdout and exit status are what they
 * were: the notice or an empty line, or a failure naming its reason with a
 * non-zero exit. The launcher treats a failure as a warning.
 *
 * **Notifying only.** This command changes no pin, installs nothing and never
 * moves the checkout — `./run.sh upgrade` (Issue #691) is what does that.
 *
 * Australian English spelling throughout (behaviour, colour, etc.).
 */

import type { Command, CommandResult } from "../types.ts";
import { askHostProgram, refusal } from "../lib/host_program.ts";
import {
  RELEASE_PROGRAM_ENV_NAMES,
  releaseAppTokenEnv,
  type ReleaseProgramOptions,
} from "../lib/release_check.ts";

/**
 * How long the program may take: one `git` and one `gh` call, each bounded
 * at a minute by the program itself.
 */
export const RELEASE_NOTICE_TIMEOUT_MS = 150_000;

/** What the command reports back to the launcher. */
export interface ReleaseNoticeResult {
  /** The checkout whose `.config.json` was consulted. */
  repoDir: string;
  /** Whether a notice was printed. */
  notify: boolean;
  /** The notice line, or "" when there was nothing to say. */
  line: string;
}

/** A trimmed non-empty string argument, or undefined. */
function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export const releaseNoticeCommand: Command = {
  name: "release-notice",
  description:
    "Print one line when a newer release than this frozen host's pin exists " +
    "(Issue #690). Answered by vibecoder release-notice (#6369)",

  execute(
    args: Record<string, unknown>,
  ): Promise<CommandResult<ReleaseNoticeResult>> {
    return printReleaseNotice(args);
  },
};

/**
 * Ask the program what this launch has to say about releases.
 *
 * @param args - `base-dir` (required): the checkout holding `.config.json`
 * @param program - Which program answers, and what it sees; omitted, the one
 *   lib/host_program.ts finds, with this process's environment
 * @returns The notice as the command's message, "" when there is nothing to
 *   say, or a fail-loud message naming what went wrong
 */
export async function printReleaseNotice(
  args: Record<string, unknown>,
  program: ReleaseProgramOptions = {},
): Promise<CommandResult<ReleaseNoticeResult>> {
  const repoDir = optionalString(args["base-dir"]);
  if (!repoDir) {
    return {
      success: false,
      message: "release-notice requires --base-dir <checkout>",
    };
  }
  // A failed mint decides nothing yet: a dynamic host is answered without
  // gh, and an App-required frozen one is refused for want of the token, so
  // the mint's reason is given only when the program refuses.
  let extraEnv: Record<string, string> = {};
  let mintFailure: string | undefined;
  try {
    extraEnv = await releaseAppTokenEnv(program);
  } catch (error) {
    mintFailure = (error as Error).message;
  }
  const question = {
    subcommand: "release-notice",
    args: ["--base-dir", repoDir],
    subject: "the release notice",
    envNames: RELEASE_PROGRAM_ENV_NAMES,
    timeoutMs: RELEASE_NOTICE_TIMEOUT_MS,
    ...(program.binary ? { binary: program.binary } : {}),
    ...(program.env ? { env: program.env } : {}),
    extraEnv,
  };
  let answer;
  try {
    answer = await askHostProgram(question);
  } catch (error) {
    return { success: false, message: (error as Error).message };
  }
  const refused = refusal(answer, question);
  if (refused) {
    return {
      success: false,
      message: mintFailure === undefined
        ? refused.message
        : `${mintFailure} (${refused.message})`,
    };
  }
  // Stdout is the notice, or empty: the launcher prints and logs whatever
  // it captures here, so anything else would become a spurious notice.
  const line = answer.output.stdout.trim();
  return {
    success: true,
    message: line,
    data: { repoDir, notify: line !== "", line },
  };
}
