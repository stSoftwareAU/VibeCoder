/**
 * Tests for the CI warm-up scanner that the pre-push gate uses to repeat the
 * warm-up steps before `deno task test:unit` (Issue #5897).
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import { assertEquals } from "@std/assert";
import {
  mergeUnitTestWarmupScans,
  runsOnPullRequest,
  scanWorkflowForUnitTestWarmups,
} from "../lib/ci_deno_warmup.ts";

const FILE = ".github/workflows/ci.yml";

Deno.test("warm-up step before test:unit is reported under the top directory", () => {
  const text = `on: pull_request
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: deno task warm
      - run: deno task test:unit
`;
  assertEquals(scanWorkflowForUnitTestWarmups(FILE, text), {
    warmups: { ".": ["warm"] },
    notChecked: [],
  });
});

Deno.test("job working-directory keys the result by that directory", () => {
  const plain = `on: pull_request
jobs:
  test:
    defaults:
      run:
        working-directory: worker/deno
    steps:
      - run: deno task warm
      - run: deno task test:unit
`;
  const dotSlash = plain.replace(
    "working-directory: worker/deno",
    "working-directory: ./worker/deno/",
  );
  assertEquals(scanWorkflowForUnitTestWarmups(FILE, plain), {
    warmups: { "worker/deno": ["warm"] },
    notChecked: [],
  });
  assertEquals(scanWorkflowForUnitTestWarmups(FILE, dotSlash), {
    warmups: { "worker/deno": ["warm"] },
    notChecked: [],
  });
});

Deno.test("warm-up in a different working-directory is not included", () => {
  const text = `on: pull_request
jobs:
  test:
    steps:
      - working-directory: worker/deno
        run: deno task warm
      - run: deno task test:unit
`;
  assertEquals(scanWorkflowForUnitTestWarmups(FILE, text), {
    warmups: { ".": [] },
    notChecked: [],
  });
});

Deno.test("warm-up after test:unit is not included", () => {
  const text = `on: pull_request
jobs:
  test:
    steps:
      - run: deno task test:unit
      - run: deno task warm
`;
  assertEquals(scanWorkflowForUnitTestWarmups(FILE, text), {
    warmups: { ".": [] },
    notChecked: [],
  });
});

Deno.test("warm-up in another job is not included", () => {
  const text = `on: pull_request
jobs:
  warm:
    steps:
      - run: deno task warm
  test:
    steps:
      - run: deno task test:unit
`;
  assertEquals(scanWorkflowForUnitTestWarmups(FILE, text), {
    warmups: { ".": [] },
    notChecked: [],
  });
});

Deno.test("multi-line run with warm-up and another command is not a warm-up", () => {
  const text = `on: pull_request
jobs:
  test:
    steps:
      - run: |
          deno task warm
          echo hi
      - run: deno task test:unit
`;
  assertEquals(scanWorkflowForUnitTestWarmups(FILE, text), {
    warmups: { ".": [] },
    notChecked: [],
  });
});

Deno.test("run block with a comment above a lone warm-up command is a warm-up", () => {
  const text = `on: pull_request
jobs:
  test:
    steps:
      - run: |
          # prime the cache
          deno task warm
      - run: deno task test:unit
`;
  assertEquals(scanWorkflowForUnitTestWarmups(FILE, text), {
    warmups: { ".": ["warm"] },
    notChecked: [],
  });
});

Deno.test("test:unit on a second line after echo still counts as the test step", () => {
  const text = `on: pull_request
jobs:
  test:
    steps:
      - run: deno task warm
      - run: |
          echo hi
          deno task test:unit
`;
  assertEquals(scanWorkflowForUnitTestWarmups(FILE, text), {
    warmups: { ".": ["warm"] },
    notChecked: [],
  });
});

Deno.test("deno task warm with arguments is not a warm-up", () => {
  const text = `on: pull_request
jobs:
  test:
    steps:
      - run: deno task warm --flag
      - run: deno task test:unit
`;
  assertEquals(scanWorkflowForUnitTestWarmups(FILE, text), {
    warmups: { ".": [] },
    notChecked: [],
  });
});

Deno.test("push-only workflow yields nothing", () => {
  const text = `on: push
jobs:
  test:
    steps:
      - run: deno task warm
      - run: deno task test:unit
`;
  assertEquals(scanWorkflowForUnitTestWarmups(FILE, text), {
    warmups: {},
    notChecked: [],
  });
});

Deno.test("list and scalar pull_request trigger forms both work", () => {
  const listForm = `on: [pull_request]
jobs:
  test:
    steps:
      - run: deno task warm
      - run: deno task test:unit
`;
  const scalarForm = `on: pull_request
jobs:
  test:
    steps:
      - run: deno task warm
      - run: deno task test:unit
`;
  assertEquals(scanWorkflowForUnitTestWarmups(FILE, listForm), {
    warmups: { ".": ["warm"] },
    notChecked: [],
  });
  assertEquals(scanWorkflowForUnitTestWarmups(FILE, scalarForm), {
    warmups: { ".": ["warm"] },
    notChecked: [],
  });
});

Deno.test("test step with a matrix working-directory yields nothing", () => {
  const text = `on: pull_request
jobs:
  test:
    steps:
      - run: deno task warm
      - working-directory: \${{ matrix.dir }}
        run: deno task test:unit
`;
  assertEquals(scanWorkflowForUnitTestWarmups(FILE, text), {
    warmups: {},
    notChecked: [],
  });
});

Deno.test("unparseable YAML naming test:unit is reported as not checked", () => {
  const text = "on: pull_request\njobs: [\n  deno task test:unit\n";
  assertEquals(scanWorkflowForUnitTestWarmups(FILE, text), {
    warmups: {},
    notChecked: [FILE],
  });
});

Deno.test("unparseable YAML not naming test:unit yields nothing", () => {
  const text = "jobs: [\n  deno task warm\n";
  assertEquals(scanWorkflowForUnitTestWarmups(FILE, text), {
    warmups: {},
    notChecked: [],
  });
});

Deno.test("merge unions warm-ups per directory and dedupes notChecked", () => {
  const merged = mergeUnitTestWarmupScans([
    { warmups: { ".": ["warm", "lint"] }, notChecked: ["a.yml"] },
    {
      warmups: { ".": ["lint", "fmt"], "worker/deno": ["warm"] },
      notChecked: ["a.yml", "b.yml"],
    },
  ]);
  assertEquals(merged, {
    warmups: { ".": ["warm", "lint", "fmt"], "worker/deno": ["warm"] },
    notChecked: ["a.yml", "b.yml"],
  });
});

Deno.test("a long non-matching run line returns no warm-up", () => {
  const run = `deno task ${"a".repeat(50_000)}!`;
  const text = `on: pull_request
jobs:
  test:
    steps:
      - run: ${JSON.stringify(run)}
      - run: deno task test:unit
`;
  assertEquals(scanWorkflowForUnitTestWarmups(FILE, text), {
    warmups: { ".": [] },
    notChecked: [],
  });
});

/** A push and pull_request workflow whose warm-up step and job carry the given `if:` lines. */
const conditionalWorkflow = (stepIf: string, jobIf = "") =>
  `on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
${jobIf === "" ? "" : `    if: ${jobIf}\n`}    steps:
      - run: deno task publish
${stepIf === "" ? "" : `        if: ${stepIf}\n`}      - run: deno task warm
      - run: deno task test:unit
`;

Deno.test("a push-only, disabled or unreadable step condition keeps that step out of the warm-ups (PR #5940 review)", () => {
  for (
    const stepIf of [
      "github.event_name == 'push'",
      "${{ github.event_name == 'push' }}",
      "github.event_name != 'pull_request'",
      "false",
      "${{ false }}",
      "startsWith(github.ref, 'refs/tags/')",
    ]
  ) {
    assertEquals(
      scanWorkflowForUnitTestWarmups(FILE, conditionalWorkflow(stepIf)),
      { warmups: { ".": ["warm"] }, notChecked: [] },
      stepIf,
    );
  }
});

Deno.test("a step condition that holds for a pull request keeps the step, as an unconditional one is kept (PR #5940 review)", () => {
  for (
    const stepIf of [
      "",
      "true",
      "always()",
      "${{ success() }}",
      "github.event_name == 'pull_request'",
      'github.event_name != "push"',
    ]
  ) {
    assertEquals(
      scanWorkflowForUnitTestWarmups(FILE, conditionalWorkflow(stepIf)),
      { warmups: { ".": ["publish", "warm"] }, notChecked: [] },
      stepIf,
    );
  }
});

Deno.test("a disabled, push-only or unreadable job condition keeps the whole job out (PR #5940 review)", () => {
  for (
    const jobIf of [
      "false",
      "github.event_name == 'push'",
      "github.repository == 'o/r'",
    ]
  ) {
    assertEquals(
      scanWorkflowForUnitTestWarmups(FILE, conditionalWorkflow("", jobIf)),
      { warmups: {}, notChecked: [] },
      jobIf,
    );
  }
  assertEquals(
    scanWorkflowForUnitTestWarmups(
      FILE,
      conditionalWorkflow("", "github.event_name == 'pull_request'"),
    ),
    { warmups: { ".": ["publish", "warm"] }, notChecked: [] },
  );
});

Deno.test("runsOnPullRequest reads booleans, wrapped expressions and event-name tests only", () => {
  assertEquals(runsOnPullRequest(undefined), true);
  assertEquals(runsOnPullRequest(true), true);
  assertEquals(runsOnPullRequest(false), false);
  assertEquals(runsOnPullRequest("${{ !cancelled() }}"), true);
  assertEquals(runsOnPullRequest("github.event_name == 'pull_request'"), true);
  assertEquals(runsOnPullRequest("github.event_name == 'push'"), false);
  assertEquals(runsOnPullRequest("github.event_name != 'push'"), true);
  assertEquals(runsOnPullRequest("github.event_name != 'pull_request'"), false);
  assertEquals(
    runsOnPullRequest(
      "github.event_name == 'pull_request' || github.event_name == 'push'",
    ),
    false,
  );
  assertEquals(runsOnPullRequest(1), false);
});
