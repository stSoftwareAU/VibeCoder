/**
 * Tests for semgrep_ci_command.ts (Issue #6292): does a `run:` script call
 * `semgrep ci`, the one subcommand that runs `git fetch`?
 *
 * Australian English throughout.
 */

import { assertEquals } from "@std/assert";
import { runsSemgrepCi } from "../lib/semgrep_ci_command.ts";

const CASES: readonly [string, boolean][] = [
  ["semgrep ci", true],
  ["semgrep ci --config p/default --no-suppress-errors", true],
  ["set -euo pipefail\nsemgrep ci --config p/default\n", true],
  ["semgrep \\\n  ci", true],
  ["timeout 600 semgrep ci", true],
  ["if ! semgrep ci; then\n  exit 1\nfi", true],
  ["/usr/local/bin/semgrep ci", true],
  ["docker run --rm semgrep/semgrep semgrep ci", true],
  ["(semgrep ci)", true],
  ['bash -c "semgrep ci"', true],
  ["X=1 semgrep ci", true],
  ["semgrep scan --config p/default", false],
  ["semgrep --config p/default .", false],
  ["# semgrep ci", false],
  ["semgrep scan # not semgrep ci", false],
  ['echo "semgrep ci"', false],
  ["printf 'semgrep ci\\n'", false],
  ["pip install semgrep\nci/build.sh", false],
  ["semgrep ci/rules", false],
  ["semgrep ci-rules", false],
  ["mysemgrep ci", false],
];

for (const [run, expected] of CASES) {
  Deno.test(`runsSemgrepCi - ${JSON.stringify(run)} is ${expected}`, () => {
    assertEquals(runsSemgrepCi(run), expected);
  });
}

Deno.test("runsSemgrepCi - a hostile long input is false", () => {
  assertEquals(
    runsSemgrepCi(`bash -c "semgrep${" ".repeat(100_000)}x"`),
    false,
  );
});
