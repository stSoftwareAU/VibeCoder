/**
 * Tests for deployment prerequisite extraction (Issue #5725).
 *
 * Verifies that `Requires deployment of #N` and `Depends on deployment of #N`
 * are parsed, that code-quoted phrases are ignored, and that the plain
 * dependency parser does not misread the new form.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import { assertEquals } from "@std/assert";
import { extractDeploymentPrerequisites } from "../lib/deployment_prerequisites.ts";
import { extractDependencyReferences } from "../lib/issue_dependencies.ts";

Deno.test("extractDeploymentPrerequisites parses both phrasings, sorted and de-duplicated", () => {
  const body =
    "Requires deployment of #12\nDepends on deployment of #7\nrequires deployment of #12";
  assertEquals(extractDeploymentPrerequisites(body), [7, 12]);
});

Deno.test("extractDeploymentPrerequisites ignores phrases inside code spans and fenced blocks", () => {
  const body = [
    "Requires deployment of #3",
    "`Requires deployment of #8`",
    "```",
    "Depends on deployment of #9",
    "```",
  ].join("\n");
  assertEquals(extractDeploymentPrerequisites(body), [3]);
});

Deno.test("extractDeploymentPrerequisites ignores a plain dependency", () => {
  assertEquals(extractDeploymentPrerequisites("Depends on #5"), []);
});

Deno.test("extractDeploymentPrerequisites ignores a cross-repo reference", () => {
  assertEquals(
    extractDeploymentPrerequisites("Requires deployment of owner/repo#5"),
    [],
  );
});

Deno.test("extractDependencyReferences does not misread a deployment prerequisite", () => {
  assertEquals(extractDependencyReferences("Depends on deployment of #5"), []);
});

Deno.test("extractDeploymentPrerequisites returns [] for an empty body", () => {
  assertEquals(extractDeploymentPrerequisites(""), []);
});

Deno.test("extractDeploymentPrerequisites completes on a long whitespace run", () => {
  const hostile = "Requires" + " ".repeat(50000) + "x";
  assertEquals(extractDeploymentPrerequisites(hostile), []);
});
