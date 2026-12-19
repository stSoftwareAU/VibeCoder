/**
 * Runtime-assert validator for Issue #6015: every `actions/setup-node` step
 * must be followed by a step that asserts the Node runtime it selected, so a
 * runner-cache fallback or a floating selection fails before any input is
 * processed.
 *
 * Shared by the workflow tests that pin VibeCoder's own CI and the rendered
 * fleet templates, so the two cannot drift apart.
 *
 * Australian English spelling used throughout (behaviour, recognised, etc.).
 */

import { parse as parseYaml } from "@std/yaml/parse";

/** Read `key` from a YAML mapping, or `undefined` for anything else. */
function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  return (value as Record<string, unknown>)[key];
}

/** Problems with each actions/setup-node step whose next step does not assert the runtime it selected. */
export function setupNodeRuntimeAssertProblems(yamlText: string): string[] {
  const doc = parseYaml(yamlText) as {
    jobs?: Record<string, unknown>;
  } | null;
  const problems: string[] = [];
  for (const [jobName, job] of Object.entries(doc?.jobs ?? {})) {
    const steps = field(job, "steps");
    if (!Array.isArray(steps)) continue;
    for (let i = 0; i < steps.length; i++) {
      const uses = field(steps[i], "uses");
      if (typeof uses !== "string" || !uses.startsWith("actions/setup-node@")) {
        continue;
      }
      const withBlock = field(steps[i], "with");
      const nodeVersion = field(withBlock, "node-version");
      const nodeVersionFile = field(withBlock, "node-version-file");
      let expected: string;
      if (typeof nodeVersion === "string") {
        expected = `test "$(node --version)" = "v${nodeVersion}"`;
      } else if (typeof nodeVersionFile === "string") {
        expected = `test "$(node --version)" = "v$(cat ${nodeVersionFile})"`;
      } else {
        problems.push(
          `${jobName} step ${i}: no exact node-version or node-version-file`,
        );
        continue;
      }
      const next = field(steps[i + 1], "run");
      if (typeof next !== "string" || next.trim() !== expected) {
        problems.push(
          `${jobName} step ${i}: next step does not assert ${expected}`,
        );
      }
    }
  }
  return problems;
}
