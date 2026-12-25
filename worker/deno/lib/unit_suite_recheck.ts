/**
 * Tell an intermittent unit suite from a broken tree (Issue #5969).
 *
 * The merge gate reads a failing unit suite as the merged tree's fault, and
 * three such refusals roll a milestone branch back. A test that fails and then
 * passes on the very same tree says nothing about the merge. This module names
 * the tests that failed, so the gate can run just those again.
 *
 * Australian English spelling used throughout.
 */

/** More failures than this read as a broken tree, not as a flaky test. */
export const MAX_RECHECKED_TESTS = 10;

/** One line of Deno's closing `FAILURES` list: `<name> => <file>:<line>:<col>`. */
const FAILURE_LINE = /^(.+) => \S+:\d+:\d+$/;

// deno-lint-ignore no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;

/**
 * The top-level tests a `deno test` run says failed, or undefined when the
 * output does not name every failure as a test that can be run again: no
 * `FAILURES` list, a file that failed to load, or too many to be intermittent.
 */
export function failedDenoTests(output: string): string[] | undefined {
  const lines = output.replace(ANSI, "").split("\n").map((l) => l.trimEnd());
  const start = lines.lastIndexOf(" FAILURES ".trimEnd());
  if (start === -1) return undefined;
  const names = new Set<string>();
  for (const line of lines.slice(start + 1)) {
    if (line === "") {
      if (names.size === 0) continue;
      break;
    }
    const name = FAILURE_LINE.exec(line)?.[1];
    if (name === undefined) return undefined;
    // A failed step is listed as `test ... step`; the filter names the test.
    names.add(name.split(" ... ")[0]!);
  }
  return names.size > 0 && names.size <= MAX_RECHECKED_TESTS
    ? [...names]
    : undefined;
}

/** The `deno test` arguments that run exactly these tests. */
export function recheckFilterArgs(names: readonly string[]): string[] {
  const escaped = names.map((n) => n.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&"));
  return ["--filter", `/^(?:${escaped.join("|")})$/`];
}

/**
 * Whether the second run really ran and passed the named tests. A filter that
 * matched nothing also exits 0, so the count is read as well.
 */
export function recheckPassed(
  run: { code: number; output: string },
  names: readonly string[],
): boolean {
  if (run.code !== 0) return false;
  const passed = /\| (\d+) passed\b/.exec(run.output.replace(ANSI, ""))?.[1];
  return passed !== undefined && Number(passed) >= names.length;
}
