/**
 * Runtime-assert validator for Issue #6015: every `actions/setup-node` step
 * must be followed by a step that asserts the Node runtime it selected, so a
 * runner-cache fallback or a floating selection fails before any input is
 * processed. The assert step may carry only `name` and `run`: any other key
 * (`if`, `continue-on-error`, `shell`) can stop it failing the job.
 *
 * Shared by the workflow tests that pin VibeCoder's own CI and the rendered
 * fleet templates, so the two cannot drift apart. The setup-node match is the
 * scanner's own {@link isSetupNodeStep}.
 *
 * Australian English spelling used throughout (behaviour, recognised, etc.).
 */

import { parse as parseYaml } from "@std/yaml/parse";
import { isSetupNodeStep } from "../../lib/node_runtime_pin_scanner.ts";

/** Read `key` from a YAML mapping, or `undefined` for anything else. */
function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  return (value as Record<string, unknown>)[key];
}

/** Each job's name and its `steps` list, for every job that has one. */
function jobStepLists(yamlText: string): [string, unknown[]][] {
  const doc = parseYaml(yamlText) as {
    jobs?: Record<string, unknown>;
  } | null;
  const lists: [string, unknown[]][] = [];
  for (const [jobName, job] of Object.entries(doc?.jobs ?? {})) {
    const steps = field(job, "steps");
    if (Array.isArray(steps)) lists.push([jobName, steps]);
  }
  return lists;
}

/** Number of actions/setup-node steps in a workflow, counted by parsing it. */
export function countSetupNodeSteps(yamlText: string): number {
  let count = 0;
  for (const [, steps] of jobStepLists(yamlText)) {
    for (const step of steps) {
      if (isSetupNodeStep(step)) count++;
    }
  }
  return count;
}

/** Problems with each actions/setup-node step whose next step does not assert the runtime it selected. */
export function setupNodeRuntimeAssertProblems(yamlText: string): string[] {
  const problems: string[] = [];
  for (const [jobName, steps] of jobStepLists(yamlText)) {
    for (let i = 0; i < steps.length; i++) {
      if (!isSetupNodeStep(steps[i])) continue;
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
      const next = steps[i + 1];
      const nextRun = field(next, "run");
      if (typeof nextRun !== "string" || nextRun.trim() !== expected) {
        problems.push(
          `${jobName} step ${i}: next step does not assert ${expected}`,
        );
        continue;
      }
      // Allowlist, fail closed: a matching run is only accepted when the
      // step carries no key beyond `name` and `run`. A matching run implies
      // the step is a mapping, so Object.keys is safe here.
      const extra = Object.keys(next as Record<string, unknown>).find(
        (key) => key !== "name" && key !== "run",
      );
      if (extra !== undefined) {
        problems.push(
          `${jobName} step ${i}: runtime assert step carries ${extra}, which can stop it failing the job`,
        );
      }
    }
  }
  return problems;
}
