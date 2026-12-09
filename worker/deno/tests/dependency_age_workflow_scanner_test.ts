/** Explicit minimum-age bypasses in workflow commands (Issue #5751). */
import { assertEquals, assertStringIncludes } from "@std/assert";
import { parse as parseYaml } from "@std/yaml/parse";
import { scanDependencyAgeBypasses } from "../lib/dependency_age_workflow_scanner.ts";
import type { WorkflowFile } from "../lib/workflow_scan_common.ts";

function workflow(run: string): WorkflowFile {
  const rawText =
    `name: Update\non: workflow_dispatch\njobs:\n  update:\n    steps:\n      - run: |\n${
      run.split("\n").map((line) => `          ${line}`).join("\n")
    }\n`;
  return {
    path: ".github/workflows/update.yml",
    rawText,
    parsed: parseYaml(rawText),
    kind: "workflow",
  };
}

Deno.test("scanDependencyAgeBypasses - catches native literal zero-age overrides in wrapped commands", () => {
  for (
    const run of [
      "deno outdated --update --minimum-dependency-age=0",
      'deno update --min-dep-age "0"',
      "env CI=1 deno outdated \\\n  --minimum-dependency-age=PT0H --update",
      "# dependency refresh\n# keep unrelated work moving\nsudo deno update --minimum-dependency-age 000",
      "if true; then deno install --min-dep-age='0'; fi",
    ]
  ) {
    const findings = scanDependencyAgeBypasses([workflow(run)]);
    assertEquals(findings.length, 1, run);
    assertStringIncludes(findings[0]!.suggestedFix, "eligible predecessor");
    assertStringIncludes(findings[0]!.evidence, "deno");
  }
});

Deno.test("scanDependencyAgeBypasses - preserves configured ages and ignores prose look-alikes", () => {
  for (
    const run of [
      "deno outdated --update --minimum-dependency-age=P7D",
      "deno outdated --update",
      "# deno update --minimum-dependency-age=0",
      'echo "deno update --minimum-dependency-age=0"',
      "deno eval 'console.log(\"--min-dep-age=0\")'",
    ]
  ) assertEquals(scanDependencyAgeBypasses([workflow(run)]), [], run);
});

Deno.test("scanDependencyAgeBypasses - known open findings deduplicate filing and malformed YAML is not a clean scan", () => {
  const file = workflow("deno update --min-dep-age=0");
  const first = scanDependencyAgeBypasses([file]);
  assertEquals(first.length, 1);
  assertEquals(
    scanDependencyAgeBypasses([file], {
      knownOpenFindingIds: [first[0]!.findingId],
    }),
    [],
  );
  const invalid = scanDependencyAgeBypasses([{ ...file, parsed: null }]);
  assertEquals(invalid.length, 1);
  assertStringIncludes(invalid[0]!.whyItMatters, "could not be checked");
});

Deno.test("scanDependencyAgeBypasses - catches native pnpm zero-age flags", () => {
  for (
    const run of [
      "pnpm install --minimum-release-age=0",
      'pnpm update --minimum-release-age "0"',
      "pnpm add chalk --minimum-release-age=0.0",
      "env CI=1 pnpm dlx --minimum-release-age=0 tool",
      "pnpm up --minimum-release-age 000",
    ]
  ) {
    const findings = scanDependencyAgeBypasses([workflow(run)]);
    assertEquals(findings.length, 1, run);
    assertStringIncludes(findings[0]!.evidence, "pnpm");
  }
});

Deno.test("scanDependencyAgeBypasses - does not treat a nonzero pnpm age or unrelated command as a bypass", () => {
  for (
    const run of [
      "pnpm install --minimum-release-age=1440",
      "pnpm update",
      "pnpm run example --minimum-release-age=0",
      "# pnpm add --minimum-release-age=0",
      'echo "pnpm install --minimum-release-age=0"',
      "pnpm install --minimum-dependency-age=0",
    ]
  ) assertEquals(scanDependencyAgeBypasses([workflow(run)]), [], run);
});
