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

/** Index of the `if [[ "${<tool>_reported}" ...` line of the arm64 job. */
function comparisonIndex(lines: string[], tool: string): number {
  const index = lines.findIndex((line) =>
    line.includes(`if [[ "\${${tool}_reported}"`)
  );
  assert(index !== -1, `${tool} comparison not found in the workflow`);
  return index;
}

/** Index of the first line at or after `from` whose trimmed text is `text`. */
function indexFrom(lines: string[], from: number, text: string): number {
  const index = lines.findIndex((line, i) => i >= from && line.trim() === text);
  assert(index !== -1, `"${text}" not found after line ${from + 1}`);
  return index;
}

/** The workflow with the `<tool>` comparison block deleted through its `fi`. */
function removeComparisonBlock(text: string, tool: string): string {
  const lines = text.split("\n");
  const start = comparisonIndex(lines, tool);
  const end = indexFrom(lines, start, "fi");
  lines.splice(start, end - start + 1);
  return lines.join("\n");
}

/** The workflow with the `<tool>` comparison's `exit 1` replaced by `true`. */
function replaceComparisonExit(text: string, tool: string): string {
  const lines = text.split("\n");
  const start = comparisonIndex(lines, tool);
  const exit = indexFrom(lines, start, "exit 1");
  lines[exit] = lines[exit]!.replace("exit 1", "true");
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
  assertStringIncludes(
    commentedViolations[0]!,
    "image's node --version differs from the node pin",
  );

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
  assertStringIncludes(
    shortCircuitedViolations[0]!,
    "image's node --version differs from the node pin",
  );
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
  assertStringIncludes(violations[0]!, "(Issue #6016)");
});

Deno.test("findArm64BuildViolations - a node comparison block deleted from the arm64 job is reported", async () => {
  const real = await Deno.readTextFile(WORKFLOW_URL);
  const mutated = removeComparisonBlock(real, "node");
  assert(
    mutated !== real,
    "deleting the comparison did not change the workflow",
  );

  const violations = findArm64BuildViolations(mutated);
  assertEquals(violations.length, 1);
  assertStringIncludes(
    violations[0]!,
    "image's node --version differs from the node pin",
  );
});

Deno.test("findArm64BuildViolations - a node comparison whose exit 1 became true is reported", async () => {
  const real = await Deno.readTextFile(WORKFLOW_URL);
  const mutated = replaceComparisonExit(real, "node");
  assert(mutated !== real, "replacing exit 1 did not change the workflow");

  const violations = findArm64BuildViolations(mutated);
  assertEquals(violations.length, 1);
  assertStringIncludes(
    violations[0]!,
    "image's node --version differs from the node pin",
  );
});

Deno.test("findArm64BuildViolations - an npm probe commented out of the arm64 job is reported", async () => {
  const real = await Deno.readTextFile(WORKFLOW_URL);
  const mutated = mutateFirstLine(
    real,
    (line) => line.includes("npm_reported=$(docker run --rm --entrypoint npm"),
    (line) => line.replace(/^(\s*)/, "$1# "),
  );
  assert(
    mutated !== real,
    "commenting out the npm probe did not change the workflow",
  );

  const violations = findArm64BuildViolations(mutated);
  assertEquals(violations.length, 1);
  assertStringIncludes(
    violations[0]!,
    "image's npm --version differs from the npm pin",
  );
});

Deno.test("findArm64BuildViolations - an npm comparison block deleted from the arm64 job is reported", async () => {
  const real = await Deno.readTextFile(WORKFLOW_URL);
  const mutated = removeComparisonBlock(real, "npm");
  assert(
    mutated !== real,
    "deleting the comparison did not change the workflow",
  );

  const violations = findArm64BuildViolations(mutated);
  assertEquals(violations.length, 1);
  assertStringIncludes(
    violations[0]!,
    "image's npm --version differs from the npm pin",
  );
});

Deno.test("findArm64BuildViolations - an if: key on the arm64 job is reported", async () => {
  const real = await Deno.readTextFile(WORKFLOW_URL);
  const lines = real.split("\n");
  const runsOn = lines.indexOf("    runs-on: ubuntu-24.04-arm");
  assert(runsOn !== -1, "arm64 runs-on line not found in the workflow");
  lines.splice(runsOn + 1, 0, "    if: false");
  const mutated = lines.join("\n");
  assert(mutated !== real, "inserting if: did not change the workflow");

  const violations = findArm64BuildViolations(mutated);
  assertEquals(violations.length, 1);
  assertStringIncludes(violations[0]!, "has an if: key");
});

Deno.test("findArm64BuildViolations - continue-on-error on the arm64 job is reported", async () => {
  const real = await Deno.readTextFile(WORKFLOW_URL);
  const lines = real.split("\n");
  const runsOn = lines.indexOf("    runs-on: ubuntu-24.04-arm");
  assert(runsOn !== -1, "arm64 runs-on line not found in the workflow");
  lines.splice(runsOn + 1, 0, "    continue-on-error: true");
  const mutated = lines.join("\n");
  assert(
    mutated !== real,
    "inserting continue-on-error did not change the workflow",
  );

  const violations = findArm64BuildViolations(mutated);
  assertEquals(violations.length, 1);
  assertStringIncludes(violations[0]!, "sets continue-on-error");
});

Deno.test("findArm64BuildViolations - continue-on-error on an arm64 step is reported", async () => {
  const real = await Deno.readTextFile(WORKFLOW_URL);
  const lines = real.split("\n");
  const build = lines.indexOf(
    "      - name: Build the arm64 image with Docker",
  );
  assert(build !== -1, "arm64 build step not found in the workflow");
  lines.splice(build + 1, 0, "        continue-on-error: true");
  const mutated = lines.join("\n");
  assert(
    mutated !== real,
    "inserting continue-on-error did not change the workflow",
  );

  const violations = findArm64BuildViolations(mutated);
  assertEquals(violations.length, 1);
  assertStringIncludes(violations[0]!, "has a step with continue-on-error");
});

/** The workflow with the first `if: env.IMAGE_CHANGED == 'true'` after `stepName` set to `gate`. */
function regateStep(text: string, stepName: string, gate: string): string {
  const lines = text.split("\n");
  const step = lines.indexOf(`      - name: ${stepName}`);
  assert(step !== -1, `step "${stepName}" not found in the workflow`);
  const gateLine = indexFrom(lines, step, "if: env.IMAGE_CHANGED == 'true'");
  lines[gateLine] = `        if: ${gate}`;
  return lines.join("\n");
}

Deno.test("findArm64BuildViolations - a step-level if: false on the arm64 build step is reported", async () => {
  const real = await Deno.readTextFile(WORKFLOW_URL);
  const mutated = regateStep(
    real,
    "Build the arm64 image with Docker",
    "false",
  );
  assert(mutated !== real, "re-gating the build step did not change it");

  const violations = findArm64BuildViolations(mutated);
  assertEquals(violations.length, 1);
  assertStringIncludes(violations[0]!, "never runs docker build -f");
});

Deno.test("findArm64BuildViolations - a step-level if: false on the arm64 verify step is reported", async () => {
  const real = await Deno.readTextFile(WORKFLOW_URL);
  const mutated = regateStep(
    real,
    "Verify the arm64 Node runtime against the manifest",
    "false",
  );
  assert(mutated !== real, "re-gating the verify step did not change it");

  const violations = findArm64BuildViolations(mutated);
  assertEquals(violations.length, 2);
  assertStringIncludes(
    violations[0]!,
    "image's node --version differs from the node pin",
  );
  assertStringIncludes(
    violations[1]!,
    "image's npm --version differs from the npm pin",
  );
});

Deno.test("findArm64BuildViolations - the arm64 build step gated on the skip condition is reported", async () => {
  const real = await Deno.readTextFile(WORKFLOW_URL);
  const mutated = regateStep(
    real,
    "Build the arm64 image with Docker",
    "env.IMAGE_CHANGED != 'true'",
  );
  assert(mutated !== real, "re-gating the build step did not change it");

  const violations = findArm64BuildViolations(mutated);
  assertEquals(violations.length, 1);
  assertStringIncludes(violations[0]!, "never runs docker build -f");
});

Deno.test("findArm64BuildViolations - a step-level IMAGE_CHANGED override on the arm64 build step is reported", async () => {
  const real = await Deno.readTextFile(WORKFLOW_URL);
  const lines = real.split("\n");
  const build = lines.indexOf(
    "      - name: Build the arm64 image with Docker",
  );
  assert(build !== -1, "arm64 build step not found in the workflow");
  lines.splice(
    build + 1,
    0,
    "        env:",
    '          IMAGE_CHANGED: "false"',
  );
  const mutated = lines.join("\n");
  assert(mutated !== real, "inserting a step env did not change the workflow");

  const violations = findArm64BuildViolations(mutated);
  assertEquals(violations.length, 1);
  assertStringIncludes(violations[0]!, "never runs docker build -f");
});

Deno.test("findArm64BuildViolations - a constant IMAGE_CHANGED on the arm64 job is reported", async () => {
  const real = await Deno.readTextFile(WORKFLOW_URL);
  const mutated = real.replace(
    'IMAGE_CHANGED: "${{ needs.changes.outputs.image }}"',
    'IMAGE_CHANGED: "false"',
  );
  assert(
    mutated !== real,
    "replacing IMAGE_CHANGED did not change the workflow",
  );

  const violations = findArm64BuildViolations(mutated);
  assertEquals(violations.length, 1);
  assertStringIncludes(
    violations[0]!,
    "IMAGE_CHANGED is not ${{ needs.changes.outputs.image }}",
  );
});

/** The workflow with `inserted` lines placed after the arm64 job's `afterLine`. */
function insertAfter(
  text: string,
  afterLine: string,
  inserted: string[],
): string {
  const lines = text.split("\n");
  const index = lines.indexOf(afterLine);
  assert(index !== -1, `"${afterLine}" not found in the workflow`);
  lines.splice(index + 1, 0, ...inserted);
  return lines.join("\n");
}

Deno.test("findArm64BuildViolations - an arm64 job that does not need changes is reported", async () => {
  const real = await Deno.readTextFile(WORKFLOW_URL);
  const lines = real.split("\n");
  const runsOn = lines.indexOf("    runs-on: ubuntu-24.04-arm");
  assert(lines[runsOn - 1] === "    needs: changes", "arm64 needs not found");
  lines.splice(runsOn - 1, 1);
  const mutated = lines.join("\n");

  const violations = findArm64BuildViolations(mutated);
  assertEquals(violations.length, 1);
  assertStringIncludes(violations[0]!, "does not need changes");
});

Deno.test("findArm64BuildViolations - an arm64 step writing GITHUB_ENV is reported", async () => {
  const real = await Deno.readTextFile(WORKFLOW_URL);
  const mutated = mutateFirstLine(
    real,
    (line) => line.includes("the arm64 build is skipped (Issue #6016)"),
    (line) => `${line}\n          echo IMAGE_CHANGED=false >> "$GITHUB_ENV"`,
  );
  assert(mutated !== real, "inserting a GITHUB_ENV write changed nothing");

  const violations = findArm64BuildViolations(mutated);
  assertEquals(violations.length, 1);
  assertStringIncludes(violations[0]!, "writes GITHUB_ENV or GITHUB_PATH");
});

Deno.test("findArm64BuildViolations - a shell: override on the arm64 verify step is reported", async () => {
  const real = await Deno.readTextFile(WORKFLOW_URL);
  const mutated = insertAfter(
    real,
    "      - name: Verify the arm64 Node runtime against the manifest",
    ["        shell: cat {0}"],
  );

  const violations = findArm64BuildViolations(mutated);
  assertEquals(violations.length, 2);
  assertStringIncludes(violations[0]!, "node --version differs");
  assertStringIncludes(violations[1]!, "npm --version differs");
});

Deno.test("findArm64BuildViolations - a default run shell on the arm64 job is reported", async () => {
  const real = await Deno.readTextFile(WORKFLOW_URL);
  const mutated = insertAfter(real, "    runs-on: ubuntu-24.04-arm", [
    "    defaults:",
    "      run:",
    "        shell: cat {0}",
  ]);

  const violations = findArm64BuildViolations(mutated);
  assertEquals(violations.length, 1);
  assertStringIncludes(violations[0]!, "sets a default run shell");
});

Deno.test("findArm64BuildViolations - a wrapped ${{ }} step gate is not the exact image gate and is reported", async () => {
  const real = await Deno.readTextFile(WORKFLOW_URL);
  const mutated = regateStep(
    real,
    "Build the arm64 image with Docker",
    "${{ env.IMAGE_CHANGED == 'true' }}",
  );

  const violations = findArm64BuildViolations(mutated);
  assertEquals(violations.length, 1);
  assertStringIncludes(violations[0]!, "never runs docker build -f");
});

Deno.test("findArm64BuildViolations - an env: on the arm64 verify step is reported", async () => {
  const real = await Deno.readTextFile(WORKFLOW_URL);
  const mutated = insertAfter(
    real,
    "      - name: Verify the arm64 Node runtime against the manifest",
    ["        env:", "          IMAGE: some-other-image:arm64"],
  );

  const violations = findArm64BuildViolations(mutated);
  assertEquals(violations.length, 2);
  assertStringIncludes(violations[0]!, "node --version differs");
  assertStringIncludes(violations[1]!, "npm --version differs");
});

Deno.test("findArm64BuildViolations - a BASH_ENV in the arm64 job env is reported", async () => {
  const real = await Deno.readTextFile(WORKFLOW_URL);
  const mutated = insertAfter(real, "      IMAGE: vibe-coder:ci-arm64", [
    "      BASH_ENV: /tmp/skip.sh",
  ]);

  const violations = findArm64BuildViolations(mutated);
  assertEquals(violations.length, 1);
  assertStringIncludes(violations[0]!, "env sets BASH_ENV");
});

Deno.test("findArm64BuildViolations - a container: on the arm64 job is reported", async () => {
  const real = await Deno.readTextFile(WORKFLOW_URL);
  const mutated = insertAfter(real, "    runs-on: ubuntu-24.04-arm", [
    "    container: alpine:3",
  ]);

  const violations = findArm64BuildViolations(mutated);
  assertEquals(violations.length, 1);
  assertStringIncludes(violations[0]!, "sets container:");
});
