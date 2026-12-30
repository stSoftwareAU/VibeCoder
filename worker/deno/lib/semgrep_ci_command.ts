/**
 * Does a `run:` script call `semgrep ci`? (Issue #6292)
 *
 * Only `ci` runs `git fetch`; `semgrep scan`, and `semgrep ci/rules` (which
 * scans a path), do not count. Used by the checkout-credential scanner and the
 * semgrep token-drift scanner.
 *
 * Australian English spelling used throughout.
 */

import { shellCommands } from "./shell_command_words.ts";

const SEMGREP_CI = /(?:^|[\s(`"'/])semgrep[ \t]+ci(?=$|[\s)`"';|&])/;

/** True when a command in `run`, other than a print, calls `semgrep ci`. */
export function runsSemgrepCi(run: string): boolean {
  return shellCommands(run).some(({ words }) =>
    words[0] !== "echo" && words[0] !== "printf" &&
    SEMGREP_CI.test(words.join(" "))
  );
}
