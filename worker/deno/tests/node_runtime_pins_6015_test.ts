/**
 * Regression tests for Issue #6015: generated and repaired fleet workflows
 * must not select a vulnerable or floating Node.js runtime.
 *
 * Expected values are literal on purpose — never derived from the policy
 * module under test.
 *
 * Australian English throughout (behaviour, organisation, authorised).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { parse as parseYaml } from "@std/yaml/parse";
import { assessNodeVersion } from "../lib/node_runtime_policy.ts";
import { WORKFLOW_SPECS } from "../lib/workflow_definitions.ts";
import { WORKFLOW_FILE_CHECKS } from "../lib/workflow_file_checks.ts";
import type { WorkflowFile } from "../lib/workflow_scan_common.ts";

const SHA = "3d3c42e5aac5ba805825da76410c181273ba90b1";
const USES = `actions/setup-node@${SHA} # v6.0.0`;

Deno.test("assessNodeVersion - affected 26.x releases are vulnerable", () => {
  for (const v of ["26.15.0", "26.14.0", "26.0.0"]) {
    const verdict = assessNodeVersion(v);
    assertEquals(verdict.kind, "vulnerable", v);
    if (verdict.kind === "vulnerable") assertEquals(verdict.floor, "26.15.1");
  }
});

Deno.test("assessNodeVersion - patched releases on each line pass", () => {
  for (
    const v of ["26.15.1", "v26.15.1", "26.16.0", "24.24.0", "22.24.0"]
  ) {
    assertEquals(assessNodeVersion(v).kind, "patched", v);
  }
  for (const v of ["24.23.0", "22.23.5"]) {
    assertEquals(assessNodeVersion(v).kind, "vulnerable", v);
  }
});

Deno.test("assessNodeVersion - unsupported lines are refused", () => {
  for (const v of ["25.9.0", "27.0.0", "20.19.0"]) {
    assertEquals(assessNodeVersion(v).kind, "unsupported", v);
  }
});

Deno.test("assessNodeVersion - floating aliases are refused", () => {
  for (
    const v of [
      "lts/*",
      "lts/jod",
      "latest",
      "current",
      "node",
      "26",
      "26.x",
      "24.24",
      ">=26.15.1",
      "^24.24.0",
      "",
    ]
  ) {
    assertEquals(assessNodeVersion(v).kind, "floating", JSON.stringify(v));
  }
});

function check() {
  const found = WORKFLOW_FILE_CHECKS.find((c) => c.id === "node-runtime-pins");
  assert(found !== undefined, "node-runtime-pins check missing");
  return found;
}

function workflow(steps: string, extraJob = ""): WorkflowFile {
  const rawText = `name: Node
on:
  pull_request:
    branches: [main]
permissions:
  contents: read
jobs:
  build:
    runs-on: ubuntu-latest
${extraJob}    steps:
${steps}`;
  return {
    path: ".github/workflows/node.yml",
    rawText,
    parsed: parseYaml(rawText),
    kind: "workflow",
  };
}

function setupNode(withBlock: string): string {
  return `      - uses: ${USES}\n${withBlock}`;
}

function flagged(file: WorkflowFile) {
  return check().run([file], { defaultBranch: "main" });
}

/** All text of the findings, for naming assertions. */
function text(file: WorkflowFile): string {
  return JSON.stringify(flagged(file));
}

Deno.test("node-runtime-pins - flags a quoted lts/* alias", () => {
  const t = text(
    workflow(setupNode('        with:\n          node-version: "lts/*"\n')),
  );
  assertStringIncludes(t, "lts/*");
  assertStringIncludes(t, "floating alias");
});

Deno.test("node-runtime-pins - flags a re-wrapped lts/* alias", () => {
  const f = workflow(
    setupNode('        with:\n          node-version:\n            "lts/*"\n'),
  );
  assertEquals(flagged(f).length, 1);
  assertStringIncludes(text(f), "floating alias");
});

Deno.test("node-runtime-pins - flags a YAML number", () => {
  const t = text(
    workflow(setupNode("        with:\n          node-version: 24\n")),
  );
  assertStringIncludes(t, "`24` is a floating alias");
});

Deno.test("node-runtime-pins - flags 26.15.0 below the floor", () => {
  const t = text(
    workflow(setupNode('        with:\n          node-version: "26.15.0"\n')),
  );
  assertStringIncludes(t, "`26.15.0` is below the patched floor 26.15.1");
});

Deno.test("node-runtime-pins - flags only the bad entry of a version list", () => {
  const f = workflow(
    setupNode(
      "        with:\n          node-version: |\n            24.24.0\n            26.15.0\n",
    ),
  );
  const t = text(f);
  assertEquals(flagged(f).length, 1);
  assertStringIncludes(t, "`26.15.0` is below the patched floor 26.15.1");
  assert(!t.includes("`24.24.0`"), "24.24.0 is patched and must not be named");
});

Deno.test("node-runtime-pins - flags a matrix with an unpatched element", () => {
  const f = workflow(
    setupNode("        with:\n          node-version: ${{ matrix.node }}\n"),
    "    strategy:\n      matrix:\n        node: [24, 26]\n",
  );
  const t = text(f);
  assertStringIncludes(t, "`24` is a floating alias");
  assertStringIncludes(t, "`26` is a floating alias");
});

Deno.test("node-runtime-pins - flags an unverifiable expression", () => {
  const t = text(
    workflow(
      setupNode("        with:\n          node-version: ${{ inputs.node }}\n"),
    ),
  );
  assertStringIncludes(t, "inputs.node");
  assertStringIncludes(t, "unverifiable");
});

Deno.test("node-runtime-pins - flags node-version-file as unverifiable", () => {
  const t = text(
    workflow(
      setupNode("        with:\n          node-version-file: .node-version\n"),
    ),
  );
  assertStringIncludes(t, "node-version-file");
  assertStringIncludes(t, "unverifiable");
});

Deno.test("node-runtime-pins - flags a setup-node step with no with block", () => {
  const t = text(workflow(`      - uses: ${USES}\n`));
  assertStringIncludes(t, "no `node-version` is set");
});

Deno.test("scanNodeRuntimePins - odd YAML shapes are reported, not dropped", () => {
  const listWith = text(
    workflow(setupNode("        with:\n          - node-version: 24.24.0\n")),
  );
  assertStringIncludes(listWith, "no `node-version` is set");
  const listVersion = text(
    workflow(setupNode("        with:\n          node-version: [24.24.0]\n")),
  );
  assertStringIncludes(listVersion, "is not a string and is unverifiable");
});

Deno.test("node-runtime-pins - flags a composite action", () => {
  const rawText = `name: Setup
runs:
  using: composite
  steps:
    - uses: ${USES}
      with:
        node-version: lts/*
`;
  const file: WorkflowFile = {
    path: ".github/actions/setup/action.yml",
    rawText,
    parsed: parseYaml(rawText),
    kind: "composite-action",
  };
  const found = flagged(file);
  assertEquals(found.length, 1);
  assertStringIncludes(JSON.stringify(found), "lts/*");
});

Deno.test("node-runtime-pins - flags unparseable YAML that mentions setup-node", () => {
  const file: WorkflowFile = {
    path: ".github/workflows/broken.yml",
    rawText: `jobs: [\n  uses: ${USES}\n`,
    parsed: null,
    kind: "workflow",
  };
  const found = flagged(file);
  assertEquals(found.length, 1);
  assertStringIncludes(JSON.stringify(found), "did not parse");
});

Deno.test("node-runtime-pins - leaves compliant pins alone", () => {
  const clean: WorkflowFile[] = [
    workflow(setupNode('        with:\n          node-version: "26.15.1"\n')),
    workflow(setupNode("        with:\n          node-version: 24.24.0\n")),
    workflow(
      setupNode("        with:\n          node-version: ${{ matrix.node }}\n"),
      "    strategy:\n      matrix:\n        node: [22.24.0, 24.24.0]\n",
    ),
    workflow(
      `      - uses: actions/setup-python@${SHA} # v5.0.0\n        with:\n          python-version: "3.12"\n`,
    ),
    workflow(
      "      - run: |\n          echo 'node-version: lts/*'\n          echo done\n",
    ),
    workflow(
      `      # node-version: lts/*\n${
        setupNode('        with:\n          node-version: "26.15.1"\n')
      }`,
    ),
  ];
  for (const file of clean) assertEquals(flagged(file), [], file.rawText);
});

Deno.test("node-runtime-pins - hostile whitespace cannot cause backtracking", () => {
  const pad = " ".repeat(50_000);
  assertEquals(assessNodeVersion(`${pad}x`).kind, "floating");
  const expression = `\${{${pad}!`;
  const f = workflow(
    setupNode(`        with:\n          node-version: "${expression}"\n`),
  );
  assertEquals(flagged(f).length, 1);
  const matrixLike = `\${{ matrix.${"a".repeat(50_000)}`;
  const g = workflow(
    setupNode(`        with:\n          node-version: "${matrixLike}"\n`),
  );
  assertEquals(flagged(g).length, 1);
});

Deno.test("rendered templates pin the patched Node and assert the runtime", () => {
  let examined = 0;
  for (const spec of WORKFLOW_SPECS) {
    if (!spec.template.includes("actions/setup-node")) continue;
    assert(!spec.template.includes("lts/*"), `${spec.id} still uses lts/*`);
    const parsed = parseYaml(spec.template) as {
      jobs: Record<string, { steps: Array<Record<string, unknown>> }>;
    };
    for (const job of Object.values(parsed.jobs)) {
      job.steps.forEach((step, i) => {
        if (!String(step.uses ?? "").startsWith("actions/setup-node@")) return;
        examined++;
        assertEquals(
          (step.with as Record<string, unknown>)["node-version"],
          "26.15.1",
        );
        assertEquals(
          job.steps[i + 1]?.run,
          'test "$(node --version)" = "v26.15.1"',
        );
      });
    }
    const file: WorkflowFile = {
      path: `.github/workflows/${spec.suggestedFilename}`,
      rawText: spec.template,
      parsed,
      kind: "workflow",
    };
    assertEquals(flagged(file), [], spec.id);
  }
  assertEquals(examined, 4);
});
