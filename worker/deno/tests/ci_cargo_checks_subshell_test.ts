/**
 * The CI cargo scan could not read a `( ... )` subshell, so a NEAT-AI workflow
 * that tests a pinned checkout of another repository with
 * `(cd "${SOURCE_DIR}" && cargo test ...)` made every Rust push there fail at
 * completion as `push_failure` (stSoftwareAU/NEAT-AI#4489).
 *
 * Uses Australian English spelling (behaviour, normalise, recognise, etc.).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import { scanWorkflowForCargoChecks } from "../lib/ci_cargo_checks.ts";

/** Scans a one-step workflow with this `env` and these `run` lines. */
function scan(env: Record<string, string>, ...run: string[]) {
  return scanWorkflowForCargoChecks(
    "ci.yml",
    JSON.stringify({
      on: "pull_request",
      jobs: { test: { steps: [{ env, run: run.join("\n") }] } },
    }),
  );
}

const OUTPUT = { SOURCE_DIR: "${{ steps.discovery.outputs.source-dir }}" };

Deno.test("cargo in a step-output directory neither blocks the push nor becomes a check", () => {
  for (const word of ['"${SOURCE_DIR}"', "$SOURCE_DIR"]) {
    const result = scan(
      {
        ...OUTPUT,
        RUSTFLAGS: "${{ steps.discovery.outputs.rustflags }}",
      },
      "set -euo pipefail",
      `(cd ${word} && cargo test --release --lib lifecycle_tests::)`,
      `(cd ${word} && cargo test --release --test issue_2588_gpu_process_worker)`,
    );
    assertEquals(result, { checks: [], unverifiable: [] }, word);
  }
});

Deno.test("a cd in a subshell sets its cargo directory and ends with the subshell", () => {
  const result = scan(
    OUTPUT,
    "(cd rust && cargo clippy)",
    '(cd "${SOURCE_DIR}" && cargo test)',
    "cargo clippy --locked",
  );
  assertEquals(result.unverifiable, []);
  assertEquals(result.checks.map((c) => [c.workingDirectory, c.argv]), [
    ["rust", ["cargo", "clippy"]],
    [".", ["cargo", "clippy", "--locked"]],
  ]);
});

Deno.test("a cd to a variable that is not purely a step output still blocks", () => {
  const cases: [Record<string, string>, string[]][] = [
    [{}, ['(cd "${SOURCE_DIR}" && cargo test)']],
    [{ SOURCE_DIR: "${{ matrix.crate }}" }, [
      '(cd "${SOURCE_DIR}" && cargo test)',
    ]],
    [{ SOURCE_DIR: "rust/${{ steps.a.outputs.b }}" }, [
      '(cd "${SOURCE_DIR}" && cargo test)',
    ]],
    [OUTPUT, ["SOURCE_DIR=rust", '(cd "${SOURCE_DIR}" && cargo test)']],
    [OUTPUT, ['(cd "${SOURCE_DIR}/sub" && cargo test)']],
    [OUTPUT, ['(cd "${SOURCE_DIR}" && cd .. && cargo test)']],
  ];
  for (const [env, run] of cases) {
    const result = scan(env, ...run);
    assertEquals(result.checks, [], run.join("; "));
    assertEquals(result.unverifiable.length, 1, run.join("; "));
    assertStringIncludes(result.unverifiable[0]!, "cd form");
  }
});

Deno.test("a pipe or a nested group in a subshell still blocks", () => {
  for (
    const line of [
      "(cargo test | tee out)",
      "((cd rust && cargo test --locked) && ls)",
    ]
  ) {
    const result = scan({}, line);
    assertEquals(result.checks, [], line);
    assertEquals(result.unverifiable.length, 1, line);
  }
});
