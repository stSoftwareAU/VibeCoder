import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { parse } from "@std/yaml/parse";
import { WORKFLOW_SPECS } from "../lib/workflow_definitions.ts";
import {
  assessFleetAdvisoryWorkflow,
  FLEET_ADVISORY_GROUPS,
} from "../lib/fleet_advisory_workflow.ts";
import { auditRepoWorkflows } from "../lib/workflow_auditor.ts";
import { issueBody, issueBodyPartial } from "../setup/workflow_sync.ts";
import { PINNED_ACTIONS } from "../lib/pinned_actions.ts";

function template(): string {
  const spec = WORKFLOW_SPECS.find((s) => s.id === "dependency-qualification");
  assert(
    spec,
    "the fleet must provision its repository-owned qualification gate",
  );
  return spec.template;
}

Deno.test("fleet qualification catalogue establishes all four capabilities", () => {
  assertEquals(assessFleetAdvisoryWorkflow(template()), []);
});

Deno.test("fleet qualification rejects disabled, swallowed and redirected checks", () => {
  const original = template();
  const doc = () =>
    parse(original) as { jobs: Record<string, Record<string, unknown>> };
  for (
    const mutation of [
      "disabled",
      "swallowed",
      "step-skipped",
      "wrong-base",
      "echo",
      "remote",
      "soft-job",
    ]
  ) {
    const value = doc();
    const job = value.jobs.qualify!;
    const steps = job.steps as Record<string, unknown>[];
    const step = steps.find((s) =>
      typeof s.run === "string" && s.run.includes(" qualify ")
    )!;
    if (mutation === "disabled") {
      step.run = `set -euo pipefail\nif false; then ${
        String(step.run).split("\n").slice(1).join("\n")
      }; fi`;
    }
    if (mutation === "swallowed") step.run += " || true";
    if (mutation === "step-skipped") step.if = "false";
    if (mutation === "wrong-base") {
      step.run = String(step.run).replace("--base-root base", "--base-root .");
    }
    if (mutation === "echo") {
      step.run = String(step.run).replace("deno run", "echo deno run");
    }
    if (mutation === "remote") {
      step.run = String(step.run).replace(
        "quality/fleet-advisory.js",
        "https://example.invalid/gate.js",
      );
    }
    if (mutation === "soft-job") job["continue-on-error"] = true;
    assert(
      assessFleetAdvisoryWorkflow(JSON.stringify(value)).some((g) =>
        g[0] === FLEET_ADVISORY_GROUPS[0]![0]
      ),
      mutation,
    );
  }
  assertEquals(assessFleetAdvisoryWorkflow(original), []);
});

Deno.test("fleet qualification keeps wrapped commands and ignores incidental comments", () => {
  const original = template();
  const wrapped = original.replace("--inventory", "\\\n            --inventory")
    .replace(
      "name: Dependency qualification",
      "# https://example.invalid is documentation\nname: Dependency qualification",
    );
  assertStringIncludes(wrapped, "\\\n");
  assertEquals(assessFleetAdvisoryWorkflow(wrapped), []);
});

Deno.test("fleet qualification reports malformed YAML as unchecked capabilities", () => {
  assertEquals(assessFleetAdvisoryWorkflow("jobs: ["), FLEET_ADVISORY_GROUPS);
});

Deno.test("fleet qualification validates reporting, inventory, base checkout and aggregate outcomes", () => {
  const original = template();
  for (
    const [before, after, group] of [
      ["cancel-in-progress: false", "cancel-in-progress: true", 1],
      ["issues: write", "issues: read", 1],
      ["fail-fast: false", "fail-fast: true", 2],
      [
        "fromJSON(needs.inventory.outputs.inventories)",
        "fromJSON('[\"deno.lock\"]')",
        2,
      ],
      ['test "$QUALIFY_RESULT" = success', "true", 0],
      [
        "github.event.pull_request.base.sha",
        "github.event.pull_request.head.sha",
        0,
      ],
      [
        "types: [opened, synchronize, reopened, ready_for_review]",
        "paths: ['**/deno.lock']",
        0,
      ],
      [
        "cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
        "cancel-in-progress: true",
        1,
      ],
    ] as const
  ) {
    assertStringIncludes(original, before);
    assert(
      assessFleetAdvisoryWorkflow(original.replaceAll(before, after)).some((
        g,
      ) => g[0] === FLEET_ADVISORY_GROUPS[group]![0]),
      before,
    );
  }
  assertEquals(assessFleetAdvisoryWorkflow(original), []);
});

Deno.test("fleet auditor distinguishes a local gate, missing artefact, unknown read and scan-only workflow", async () => {
  const spec = WORKFLOW_SPECS.find((s) => s.id === "dependency-qualification")!;
  const artifact = await Deno.readTextFile(
    new URL("../../../quality/fleet-advisory.js", import.meta.url),
  );
  for (const mode of ["present", "missing", "unknown", "scan-only"] as const) {
    const result = await auditRepoWorkflows("owner/repo", {
      primary: "Deno",
      raw: {},
      detected: [{
        language: "Deno",
        markerFile: "deno.json",
        confidence: "marker",
      }],
      rootFiles: ["deno.json", "deno.lock"],
    }, {
      specsResolver: () => [spec],
      runCommand: (args) => {
        const path = args[2];
        let stdout = "";
        if (path === "repos/owner/repo") {
          stdout = JSON.stringify({ private: false });
        } else if (path === "repos/owner/repo/contents/.github/workflows") {
          stdout = JSON.stringify([{ name: "dependency.yml", type: "file" }]);
        } else if (path?.endsWith("/dependency.yml")) {
          stdout = mode === "scan-only"
            ? "jobs:\n  audit:\n    steps:\n      - run: cargo audit"
            : spec.template;
        } else if (path?.endsWith("/quality/fleet-advisory.js")) {
          if (mode === "unknown") {
            return Promise.resolve({
              success: false,
              stdout: "",
              stderr: "registry gateway HTTP 503",
            });
          }
          if (mode === "missing") {
            return Promise.resolve({
              success: false,
              stdout: "",
              stderr: "Not Found (HTTP 404)",
            });
          }
          stdout = artifact;
        } else throw new Error(`unexpected API path ${path}`);
        return Promise.resolve({ success: true, stdout, stderr: "" });
      },
    });
    if (mode === "unknown") {
      assertEquals(result.ok, false);
      if (!result.ok) {
        assertStringIncludes(result.error, "registry gateway HTTP 503");
      }
    } else {
      assert(result.ok);
      assertEquals(
        result.value.present.map((m) => m.spec.id),
        mode === "present" ? [spec.id] : [],
      );
      assertEquals(
        result.value.missing.map((s) => s.id),
        mode === "scan-only" ? [spec.id] : [],
      );
      assertEquals(
        result.value.partial.map((m) => m.missingGroups),
        mode === "missing" ? [[FLEET_ADVISORY_GROUPS[3]]] : [],
      );
    }
  }
});

Deno.test("fleet sync provides the immutable local artefact and requires the stable aggregate check", () => {
  const spec = WORKFLOW_SPECS.find((s) => s.id === "dependency-qualification")!;
  for (
    const body of [
      issueBody(spec, PINNED_ACTIONS),
      issueBodyPartial(
        spec,
        "existing.yml",
        [FLEET_ADVISORY_GROUPS[3]!],
        PINNED_ACTIONS,
      ),
    ]
  ) {
    assertStringIncludes(body, spec.supportingFiles![0]!.source);
    assertStringIncludes(body, spec.supportingFiles![0]!.sha256);
    assertStringIncludes(body, "quality/dependency-audit.json");
    assertStringIncludes(body, "`Dependency qualification / qualification`");
    assertEquals(body.includes("`Dependency qualification / track`"), false);
  }
});

Deno.test("fleet distribution checksum matches the committed gate snapshot", async () => {
  const spec = WORKFLOW_SPECS.find((s) => s.id === "dependency-qualification")!;
  const source = spec.supportingFiles![0]!;
  const bytes = await Deno.readFile(
    new URL(`../../../${source.path}`, import.meta.url),
  );
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  assertEquals(
    [...digest].map((b) => b.toString(16).padStart(2, "0")).join(""),
    source.sha256,
  );
});
