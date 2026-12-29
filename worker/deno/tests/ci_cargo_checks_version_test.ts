/**
 * The CI cargo scan refused pushes over commands it had no need to reproduce:
 * VibeCoder's own `cargo clippy --version` toolchain assertion, and shell
 * syntax in the test-harness arguments of a coverage run.
 *
 * Uses Australian English spelling (behaviour, normalise, recognise, etc.).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import { scanWorkflowForCargoChecks } from "../lib/ci_cargo_checks.ts";

/** Scans a one-job workflow that sets up `toolchain` and then runs `run`. */
function scan(run: string, toolchain = "stable") {
  return scanWorkflowForCargoChecks(
    "ci.yml",
    JSON.stringify({
      on: "pull_request",
      jobs: {
        lint: {
          steps: [
            { uses: "dtolnay/rust-toolchain@v1", with: { toolchain } },
            { run },
          ],
        },
      },
    }),
  );
}

const EXPRESSION = "${{ steps.rust.outputs.version }}";

Deno.test("a cargo command that only prints a version is not a check", () => {
  for (const run of ["cargo clippy --version", "cargo clippy -V"]) {
    assertEquals(scan(run, EXPRESSION), { checks: [], unverifiable: [] }, run);
  }
});

Deno.test("a real clippy run under a toolchain expression still blocks", () => {
  for (const run of ["cargo clippy", "cargo clippy -- --version"]) {
    const result = scan(run, EXPRESSION);
    assertEquals(result.checks, [], run);
    assertEquals(result.unverifiable.length, 1, run);
    assertStringIncludes(result.unverifiable[0]!, "holds an expression");
  }
});

Deno.test("shell syntax in dropped test-harness arguments does not block the compile", () => {
  const result = scan(
    'cargo llvm-cov --lcov --locked -- --test-threads="$(nproc)" -q',
  );
  assertEquals(result.unverifiable, []);
  assertEquals(result.checks.map((c) => c.argv), [
    ["cargo", "+stable", "test", "--no-run", "--locked"],
  ]);
});

Deno.test("shell syntax still blocks before a test's `--`, and anywhere in clippy", () => {
  for (
    const run of [
      'cargo test -p "$CRATE" -- -q',
      'cargo clippy -- -D "$LINT"',
      "cargo test -- -q | tee out",
    ]
  ) {
    const result = scan(run);
    assertEquals(result.checks, [], run);
    assertEquals(result.unverifiable.length, 1, run);
  }
});
