/**
 * Regression tests for Issue #6292: on a pull request `semgrep ci` runs
 * `git fetch origin`, which a private repository refuses without the checkout
 * token, and it exits 0 on its own errors unless `--no-suppress-errors` is set.
 * The `semgrep` template keeps the token and passes the flag.
 *
 * Australian English throughout.
 */

import { assert, assertEquals, assertFalse } from "@std/assert";
import { parse as parseYaml } from "@std/yaml/parse";
import { checkoutSetsPersistCredentialsFalse } from "../lib/checkout_persist_credentials_scanner.ts";
import { WORKFLOW_SPECS } from "../lib/workflow_definitions.ts";
import { WORKFLOW_FILE_CHECKS } from "../lib/workflow_file_checks.ts";
import type { WorkflowFile } from "../lib/workflow_scan_common.ts";

interface Step {
  uses?: string;
  run?: string;
  [key: string]: unknown;
}

const TEMPLATE = WORKFLOW_SPECS.find((s) => s.id === "semgrep")!.template;

function workflowFile(rawText: string): WorkflowFile {
  return {
    path: ".github/workflows/semgrep.yml",
    rawText,
    parsed: parseYaml(rawText),
    kind: "workflow",
  };
}

Deno.test("semgrep template keeps the token for semgrep ci and fails on errors (Issue #6292)", () => {
  const parsed = parseYaml(TEMPLATE) as {
    permissions: unknown;
    jobs: { semgrep: { steps: Step[] } };
  };
  const steps = parsed.jobs.semgrep.steps;
  const checkouts = steps.filter((s) =>
    s.uses?.startsWith("actions/checkout@")
  );
  assertEquals(checkouts.length, 1);
  assertFalse(checkoutSetsPersistCredentialsFalse({ ...checkouts[0]! }));
  assertEquals(parsed.permissions, { contents: "read" });
  assert(steps.some((s) => s.run?.includes("--no-suppress-errors")));
  for (const check of WORKFLOW_FILE_CHECKS) {
    assertEquals(
      check.run([workflowFile(TEMPLATE)], { defaultBranch: "main" }),
      [],
      check.label,
    );
  }
});

Deno.test("semgrep template with semgrep scan instead is reported for the token (Issue #6292)", () => {
  const scanning = TEMPLATE.replace(
    "- run: semgrep ci ",
    "- run: semgrep scan ",
  );
  assert(scanning !== TEMPLATE, "the run line was not replaced");
  const check = WORKFLOW_FILE_CHECKS.find(
    (c) => c.id === "checkout-persist-credentials",
  )!;
  assertEquals(
    check.run([workflowFile(scanning)], { defaultBranch: "main" }).length,
    1,
  );
});
