/**
 * Issue #6015: VibeCoder's own CI must assert the Node runtime that
 * actions/setup-node selected, and must read a patched .node-version.
 *
 * Expected values are literal on purpose, so the validator cannot pass by
 * agreeing with itself.
 *
 * Australian English throughout (behaviour, organisation, recognised).
 */

import { assert, assertEquals } from "@std/assert";
import { assessNodeVersion } from "../lib/node_runtime_policy.ts";
import {
  countSetupNodeSteps,
  setupNodeRuntimeAssertProblems,
} from "./support/node_runtime_assert.ts";

/** `tests/` → repo root is three levels up. */
const REPO_ROOT = new URL("../../../", import.meta.url);
const WORKFLOWS_DIR = new URL(".github/workflows/", REPO_ROOT);

const SETUP_NODE_USES =
  "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0";

const NODE_VERSION_FILE_WITH =
  "        with:\n          node-version-file: .node-version\n";

/** A `lint` job holding one setup-node step, then the caller's next step. */
function lintWorkflow(
  withBlock: string,
  nextStep: string,
  uses = SETUP_NODE_USES,
): string {
  return `name: Lint
on: push
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: ${uses}
${withBlock}${nextStep}`;
}

Deno.test("VibeCoder's own workflows assert the effective Node runtime after setup-node", async () => {
  let setupNodeSteps = 0;
  for await (const entry of Deno.readDir(WORKFLOWS_DIR)) {
    if (!entry.isFile || !/\.ya?ml$/.test(entry.name)) continue;
    const path = `.github/workflows/${entry.name}`;
    const text = await Deno.readTextFile(new URL(entry.name, WORKFLOWS_DIR));
    setupNodeSteps += countSetupNodeSteps(text);
    assertEquals(setupNodeRuntimeAssertProblems(text), [], path);
  }
  // Positive control: without at least one setup-node step the loop above
  // would pass vacuously.
  assert(
    setupNodeSteps >= 1,
    "no setup-node steps found under .github/workflows",
  );
});

Deno.test("VibeCoder's .node-version is a patched release under the fleet Node policy", async () => {
  const raw = await Deno.readTextFile(new URL(".node-version", REPO_ROOT));
  assertEquals(assessNodeVersion(raw).kind, "patched", raw);
});

Deno.test("runtime-assert validator accepts a node-version-file step followed by its assert", () => {
  const yaml = lintWorkflow(
    NODE_VERSION_FILE_WITH,
    `      - run: 'test "$(node --version)" = "v$(cat .node-version)"'\n`,
  );
  assertEquals(setupNodeRuntimeAssertProblems(yaml), []);
});

Deno.test("runtime-assert validator rejects a node-version-file step without the assert", () => {
  const yaml = lintWorkflow(NODE_VERSION_FILE_WITH, "      - run: npm ci\n");
  assertEquals(setupNodeRuntimeAssertProblems(yaml), [
    'lint step 0: next step does not assert test "$(node --version)" = "v$(cat .node-version)"',
  ]);
});

Deno.test("runtime-assert validator rejects an assert reading a different version file", () => {
  const yaml = lintWorkflow(
    NODE_VERSION_FILE_WITH,
    `      - run: 'test "$(node --version)" = "v$(cat .nvmrc)"'\n`,
  );
  assertEquals(setupNodeRuntimeAssertProblems(yaml).length, 1);
});

Deno.test("runtime-assert validator rejects a setup-node step with no exact selection", () => {
  const yaml = lintWorkflow(
    "        with:\n          cache: npm\n",
    `      - run: 'test "$(node --version)" = "v$(cat .node-version)"'\n`,
  );
  assertEquals(setupNodeRuntimeAssertProblems(yaml), [
    "lint step 0: no exact node-version or node-version-file",
  ]);
});

Deno.test("runtime-assert validator rejects an assert step guarded by if: false", () => {
  const yaml = lintWorkflow(
    NODE_VERSION_FILE_WITH,
    `      - if: false
        run: 'test "$(node --version)" = "v$(cat .node-version)"'
`,
  );
  assertEquals(setupNodeRuntimeAssertProblems(yaml), [
    "lint step 0: runtime assert step carries if, which can stop it failing the job",
  ]);
});

Deno.test("runtime-assert validator rejects an assert step with continue-on-error", () => {
  const yaml = lintWorkflow(
    NODE_VERSION_FILE_WITH,
    `      - continue-on-error: true
        run: 'test "$(node --version)" = "v$(cat .node-version)"'
`,
  );
  assertEquals(setupNodeRuntimeAssertProblems(yaml), [
    "lint step 0: runtime assert step carries continue-on-error, which can stop it failing the job",
  ]);
});

Deno.test("runtime-assert validator rejects an assert step run by another shell", () => {
  const yaml = lintWorkflow(
    NODE_VERSION_FILE_WITH,
    `      - shell: python {0}
        run: 'test "$(node --version)" = "v$(cat .node-version)"'
`,
  );
  assertEquals(setupNodeRuntimeAssertProblems(yaml), [
    "lint step 0: runtime assert step carries shell, which can stop it failing the job",
  ]);
});

Deno.test("runtime-assert validator accepts a named assert written as a run block", () => {
  const yaml = lintWorkflow(
    NODE_VERSION_FILE_WITH,
    `      - name: Assert Node runtime
        run: |
          test "$(node --version)" = "v$(cat .node-version)"
`,
  );
  assertEquals(setupNodeRuntimeAssertProblems(yaml), []);
});

Deno.test("runtime-assert validator matches setup-node case-insensitively, like the scanner", () => {
  const yaml = lintWorkflow(
    NODE_VERSION_FILE_WITH,
    "      - run: npm ci\n",
    "Actions/Setup-Node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce",
  );
  assertEquals(countSetupNodeSteps(yaml), 1);
  assertEquals(setupNodeRuntimeAssertProblems(yaml), [
    'lint step 0: next step does not assert test "$(node --version)" = "v$(cat .node-version)"',
  ]);
});
