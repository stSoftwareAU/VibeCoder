/**
 * Tests for workflow_run_mode.ts — how a workflow is started, and whether it
 * is a recovery or diagnostic route (Issue #6567).
 */

import { assertEquals } from "@std/assert";
import { parse as parseYaml } from "@std/yaml/parse";
import {
  isRecoveryOrDiagnostic,
  workflowRunMode,
} from "../lib/workflow_run_mode.ts";
import type { WorkflowFile } from "../lib/workflow_scan_common.ts";

function file(path: string, rawText: string): WorkflowFile {
  return { path, rawText, parsed: parseYaml(rawText), kind: "workflow" };
}

const mode = (yaml: string) => workflowRunMode(parseYaml(yaml));

Deno.test("workflow run mode - manual only", () => {
  assertEquals(mode("on: workflow_dispatch"), "manual-only");
  assertEquals(mode("on: [workflow_dispatch]"), "manual-only");
  assertEquals(mode("on:\n  workflow_dispatch:\n"), "manual-only");
});

Deno.test("workflow run mode - reusable only, callers decide", () => {
  assertEquals(mode("on: workflow_call"), "reusable-only");
  assertEquals(mode("on: [workflow_call, workflow_dispatch]"), "reusable-only");
});

Deno.test("workflow run mode - every other trigger is automated", () => {
  for (
    const event of [
      "push",
      "pull_request",
      "schedule",
      "release",
      "workflow_run",
      "repository_dispatch",
      "merge_group",
      "issues",
    ]
  ) {
    assertEquals(mode(`on: [workflow_dispatch, ${event}]`), "automated", event);
    assertEquals(mode(`on: [workflow_call, ${event}]`), "automated", event);
  }
});

Deno.test("workflow run mode - unreadable is unknown", () => {
  assertEquals(workflowRunMode(null), "unknown");
  assertEquals(workflowRunMode("on: push"), "unknown");
  assertEquals(mode("name: x"), "unknown");
  assertEquals(mode("on: {}"), "unknown");
  assertEquals(mode("on: 3"), "unknown");
});

const jobs = "jobs:\n  ship:\n    runs-on: x\n";
const recovery = (path: string, yaml: string) =>
  isRecoveryOrDiagnostic(file(`.github/workflows/${path}`, yaml));

Deno.test("recovery vocabulary - filename, name or every job", () => {
  assertEquals(recovery("ship.yml", `name: Ship\n${jobs}`), false);
  assertEquals(recovery("pwa-rescue.yml", `name: Ship\n${jobs}`), true);
  assertEquals(recovery("ship.yml", `name: PWA Rescue\n${jobs}`), true);
  assertEquals(recovery("ship.yml", `name: Roll back\n${jobs}`), true);
  assertEquals(recovery("ship.yml", `name: Break-glass\n${jobs}`), true);
  assertEquals(
    recovery("ship.yml", "jobs:\n  a:\n    name: Diagnostics\n  restore: {}\n"),
    true,
  );
  assertEquals(
    recovery("ship.yml", "jobs:\n  a:\n    name: Diagnostics\n  ship: {}\n"),
    false,
  );
});

Deno.test("recovery vocabulary - whole words only, never comments or steps", () => {
  assertEquals(recovery("debugger-release.yml", `name: Ship\n${jobs}`), false);
  assertEquals(
    recovery(
      "ship.yml",
      `# rescue\nname: Ship\njobs:\n  ship:\n    steps:\n      - name: rollback\n        run: echo recover\n`,
    ),
    false,
  );
});
