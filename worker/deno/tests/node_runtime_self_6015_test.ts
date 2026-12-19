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
import { parse as parseYaml } from "@std/yaml/parse";
import { assessNodeVersion } from "../lib/node_runtime_policy.ts";
import { setupNodeRuntimeAssertProblems } from "./support/node_runtime_assert.ts";

/** `tests/` → repo root is three levels up. */
const REPO_ROOT = new URL("../../../", import.meta.url);
const WORKFLOWS_DIR = new URL(".github/workflows/", REPO_ROOT);

const SETUP_NODE_USES =
  "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0";

const NODE_VERSION_FILE_WITH =
  "        with:\n          node-version-file: .node-version\n";

/** A `lint` job holding one setup-node step, then the caller's next step. */
function lintWorkflow(withBlock: string, nextStep: string): string {
  return `name: Lint
on: push
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: ${SETUP_NODE_USES}
${withBlock}${nextStep}`;
}

/** Number of actions/setup-node steps in a workflow, counted by parsing it. */
function countSetupNodeSteps(yamlText: string): number {
  const doc = parseYaml(yamlText) as {
    jobs?: Record<string, { steps?: unknown }>;
  } | null;
  let count = 0;
  for (const job of Object.values(doc?.jobs ?? {})) {
    const steps = job?.steps;
    if (!Array.isArray(steps)) continue;
    for (const step of steps) {
      const uses = (step as { uses?: unknown } | null)?.uses;
      if (typeof uses === "string" && uses.startsWith("actions/setup-node@")) {
        count++;
      }
    }
  }
  return count;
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
