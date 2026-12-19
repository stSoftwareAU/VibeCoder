/**
 * Tests for findArm64BuildViolations in container_manifest.ts (Issue #6016).
 *
 * Every test reads the committed `.github/workflows/container-build.yml` or
 * derives a mutation of it, so the validator is proven against the real
 * workflow and against the shortcuts it must catch.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { findArm64BuildViolations } from "../lib/container_manifest.ts";

const WORKFLOW_URL = new URL(
  "../../../.github/workflows/container-build.yml",
  import.meta.url,
);

/** Replaces the first line matching `predicate` with `mutate(line)`. */
function mutateFirstLine(
  text: string,
  predicate: (line: string) => boolean,
  mutate: (line: string) => string,
): string {
  const lines = text.split("\n");
  const index = lines.findIndex(predicate);
  assert(index !== -1, "probe line not found in the workflow");
  lines[index] = mutate(lines[index]!);
  return lines.join("\n");
}

Deno.test("findArm64BuildViolations - the committed workflow builds the arm64 image and checks its Node pin", async () => {
  const real = await Deno.readTextFile(WORKFLOW_URL);
  assertStringIncludes(real, "ubuntu-24.04-arm");

  const violations = findArm64BuildViolations(real);
  assertEquals(violations, []);
});

Deno.test("findArm64BuildViolations - reports a workflow with no arm64 job", async () => {
  const real = await Deno.readTextFile(WORKFLOW_URL);
  const mutated = real.replace(
    "runs-on: ubuntu-24.04-arm",
    "runs-on: ubuntu-latest",
  );
  assert(mutated !== real, "mutation did not change the workflow");

  const violations = findArm64BuildViolations(mutated);
  assertEquals(violations.length, 1);
  assertStringIncludes(violations[0]!, "arm64 runner");
});

Deno.test("findArm64BuildViolations - reports an arm64 job whose Node check is commented out or short-circuited", async () => {
  const real = await Deno.readTextFile(WORKFLOW_URL);
  const isNodeProbe = (line: string) =>
    line.includes("node_reported=$(docker run --rm --entrypoint node");

  const commented = mutateFirstLine(
    real,
    isNodeProbe,
    (line) => line.replace(/^(\s*)/, "$1# "),
  );
  assert(commented !== real, "commenting out did not change the workflow");
  const commentedViolations = findArm64BuildViolations(commented);
  assertEquals(commentedViolations.length, 1);
  assertStringIncludes(commentedViolations[0]!, "node");

  const shortCircuited = mutateFirstLine(
    real,
    isNodeProbe,
    (line) => `${line} || true`,
  );
  assert(
    shortCircuited !== real,
    "short-circuiting did not change the workflow",
  );
  const shortCircuitedViolations = findArm64BuildViolations(shortCircuited);
  assertEquals(shortCircuitedViolations.length, 1);
  assertStringIncludes(shortCircuitedViolations[0]!, "node");
});

Deno.test("findArm64BuildViolations - reports an arm64 job that never builds the image", async () => {
  const real = await Deno.readTextFile(WORKFLOW_URL);
  const lines = real.split("\n");
  const echoIndex = lines.findIndex((line) =>
    line.includes("docker build (arm64)")
  );
  assert(echoIndex !== -1, "arm64 build echo not found in the workflow");
  const buildIndex = echoIndex + 1;
  assert(
    lines[buildIndex]!.includes("docker build -f"),
    "the line after the arm64 echo is not the docker build command",
  );
  lines[buildIndex] = `${lines[buildIndex]} || true`;
  const mutated = lines.join("\n");
  assert(mutated !== real, "short-circuiting did not change the workflow");

  const violations = findArm64BuildViolations(mutated);
  assertEquals(violations.length, 1);
  assertStringIncludes(violations[0]!, "never built");
});

Deno.test("findArm64BuildViolations - unreadable YAML is reported, never a clean pass", () => {
  const violations = findArm64BuildViolations("jobs: [unclosed");
  assertEquals(violations.length, 1);
  assertStringIncludes(violations[0]!, "could not be read");
});
