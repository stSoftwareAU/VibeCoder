import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { parse as parseYaml } from "@std/yaml/parse";
import { WORKFLOW_SPECS } from "../lib/workflow_definitions.ts";
import { inspectUbuntuSecurityWorkflow } from "../lib/ubuntu_security_workflow.ts";

type Step = Record<string, unknown>;
interface Job {
  "runs-on": unknown;
  steps: Step[];
  container?: unknown;
}
interface Workflow {
  jobs: Record<string, Job>;
}
const cargo = WORKFLOW_SPECS.find((s) => s.id === "cargo-upgrade")!;

function changed(edit: (job: Job) => void): string {
  const workflow = parseYaml(cargo.template) as Workflow;
  edit(workflow.jobs.upgrade!);
  return JSON.stringify(workflow);
}

Deno.test("Ubuntu validator - all credentialed catalogue forms retain their guard", () => {
  assertEquals(
    WORKFLOW_SPECS.filter((s) => s.ubuntuSecurityGuard).map((s) => s.id).sort(),
    [
      "cargo-audit",
      "cargo-quality",
      "cargo-upgrade",
      "deno-audit",
      "deno-outdated",
      "deno-quality",
      "npm-audit",
    ],
  );
  for (const spec of WORKFLOW_SPECS.filter((s) => s.ubuntuSecurityGuard)) {
    for (
      const template of [
        spec.template,
        ...Object.values(spec.appTokenTemplates ?? {}),
      ]
    ) {
      assertEquals(
        inspectUbuntuSecurityWorkflow(template).problems,
        [],
        spec.id,
      );
    }
  }
});

Deno.test("Ubuntu validator - existing hosted integrations enforce ordering and failure handling", async () => {
  for (
    const [file, names] of [
      ["cargo-upgrade.yml", ["propose"]],
      ["container-apt-pins.yml", ["scheduled"]],
      ["dependency-audit.yml", ["deno-audit", "advisory-tracking"]],
      ["release-tag.yml", ["tag"]],
    ] as const
  ) {
    const raw = await Deno.readTextFile(
      new URL(`../../../.github/workflows/${file}`, import.meta.url),
    );
    const parsed = parseYaml(raw) as Workflow;
    parsed.jobs = Object.fromEntries(
      names.map((name) => [name, parsed.jobs[name]!]),
    );
    assertEquals(
      inspectUbuntuSecurityWorkflow(JSON.stringify(parsed)).problems,
      [],
      file,
    );
    parsed.jobs[names[0]]!.steps[1]!["continue-on-error"] = true;
    assertStringIncludes(
      inspectUbuntuSecurityWorkflow(JSON.stringify(parsed)).problems.join("; "),
      "fail-closed",
    );
  }
});

const refusals: [string, (job: Job) => void, string][] = [
  ["deleted guard", (j) => j.steps.splice(1, 1), "immediately follow checkout"],
  [
    "renamed guard",
    (j) => j.steps[1]!.id = "another_guard",
    "immediately follow checkout",
  ],
  [
    "guard after tooling",
    (j) => j.steps.splice(3, 0, j.steps.splice(1, 1)[0]!),
    "immediately follow checkout",
  ],
  ["conditional guard", (j) => j.steps[1]!.if = "success()", "unconditional"],
  [
    "unmirrored manifest condition",
    (j) => j.steps[1]!.if = "hashFiles('Cargo.toml') != ''",
    "fail-closed",
  ],
  [
    "ignored failure",
    (j) => j.steps[1]!["continue-on-error"] = true,
    "fail-closed",
  ],
  [
    "expression ignore",
    (j) => j.steps[1]!["continue-on-error"] = "${{ true }}",
    "fail-closed",
  ],
  [
    "shell failure swallowed",
    (j) => j.steps[1]!.run += " || true",
    "fail-closed",
  ],
  [
    "commented command",
    (j) => j.steps[1]!.run = "# " + j.steps[1]!.run,
    "fail-closed",
  ],
  [
    "wrong checkout directory",
    (j) => j.steps[0]!.with = { path: "candidate" },
    "immediately follow checkout",
  ],
  [
    "missing checkout",
    (j) => j.steps.shift(),
    "checkout must be the first step",
  ],
  [
    "failure notification",
    (j) => j.steps.at(-1)!.if = "failure()",
    "after a guard failure",
  ],
  [
    "always notification",
    (j) => j.steps.at(-1)!.if = "${{ always() }}",
    "after a guard failure",
  ],
  [
    "mixed-case status override",
    (j) => j.steps.at(-1)!.if = "${{ Always() }}",
    "after a guard failure",
  ],
  [
    "OR bypass",
    (j) =>
      j.steps.at(-1)!.if =
        "failure() && steps.ubuntu_security_floors.outcome == 'success' || always()",
    "after a guard failure",
  ],
  [
    "negated success",
    (j) => j.steps.at(-1)!.if = "!success()",
    "after a guard failure",
  ],
  [
    "quoted AND look-alike",
    (j) =>
      j.steps.at(-1)!.if =
        "always() && contains('x && steps.ubuntu_security_floors.outcome == ''success'' && x', 'x')",
    "after a guard failure",
  ],
  [
    "partly wrapped condition",
    (j) =>
      j.steps.at(-1)!.if =
        "${{ always() }} && steps.ubuntu_security_floors.outcome == 'success'",
    "after a guard failure",
  ],
  [
    "two wrapped conditions",
    (j) =>
      j.steps.at(-1)!.if =
        "${{ always() }} && ${{ steps.ubuntu_security_floors.outcome == 'success' }}",
    "after a guard failure",
  ],
  [
    "wrapped condition with a trailing newline",
    (j) =>
      j.steps.at(-1)!.if =
        "${{ always() && steps.ubuntu_security_floors.outcome == 'success' }}\n",
    "after a guard failure",
  ],
  [
    "nested OR bypass",
    (j) =>
      j.steps.at(-1)!.if =
        "always() && (steps.ubuntu_security_floors.outcome == 'success' || true)",
    "after a guard failure",
  ],
];
for (const [name, edit, reason] of refusals) {
  Deno.test(`Ubuntu validator - refuses ${name} with a valid control`, () => {
    assertEquals(inspectUbuntuSecurityWorkflow(cargo.template).problems, []);
    assert(
      inspectUbuntuSecurityWorkflow(cargo.template).jobs.includes("upgrade"),
    );
    assertStringIncludes(
      inspectUbuntuSecurityWorkflow(changed(edit)).problems.join("; "),
      reason,
    );
  });
}

Deno.test("Ubuntu validator - wrapped commands and comment blocks retain valid placement", () => {
  const yaml = cargo.template
    .replace(
      "      - name: Verify Ubuntu",
      "      # first line\n      # second line\n      - name: Verify Ubuntu",
    )
    .replace(
      "run: bash .github/scripts/ensure-ubuntu-security-floors.sh",
      "run: |\n          set -euo pipefail\n          bash .github/scripts/ensure-ubuntu-security-floors.sh",
    );
  assertEquals(inspectUbuntuSecurityWorkflow(yaml).problems, []);
  const bad = yaml.replace(
    "          bash .github/scripts/ensure-ubuntu-security-floors.sh",
    "          # bash .github/scripts/ensure-ubuntu-security-floors.sh\n          true",
  );
  assertStringIncludes(
    inspectUbuntuSecurityWorkflow(bad).problems.join("; "),
    "fail-closed",
  );
});

Deno.test("Ubuntu validator - gated failure handlers keep notifications for later faults", () => {
  for (
    const condition of [
      "failure() && steps.ubuntu_security_floors.outcome == 'success'",
      "${{ failure() && steps.ubuntu_security_floors.outcome == 'success' && github.event_name == 'schedule' }}",
      "steps.ubuntu_security_floors.outcome == 'success' && always() && (true || false)",
      "always() && steps.ubuntu_security_floors.outcome == 'success'\n",
      "success()",
    ]
  ) {
    assertEquals(
      inspectUbuntuSecurityWorkflow(
        changed((j) => j.steps.at(-1)!.if = condition),
      ).problems,
      [],
      condition,
    );
  }
});

Deno.test("Ubuntu validator - optional Cargo jobs mirror the manifest condition on every later step", () => {
  const condition = "hashFiles('Cargo.toml') != ''";
  const optional = changed((j) => {
    for (const step of j.steps.slice(1)) step.if = condition;
  });
  assertEquals(inspectUbuntuSecurityWorkflow(optional).problems, []);
  const parsed = parseYaml(optional) as Workflow;
  delete parsed.jobs.upgrade!.steps.at(-1)!.if;
  assertStringIncludes(
    inspectUbuntuSecurityWorkflow(JSON.stringify(parsed)).problems.join("; "),
    "fail-closed",
  );
});

Deno.test("Ubuntu validator - unreadable, missing and unknown jobs are not credited", () => {
  assertEquals(inspectUbuntuSecurityWorkflow("jobs: [").problems, [
    "workflow YAML is unreadable",
  ]);
  assertEquals(inspectUbuntuSecurityWorkflow("{}").problems, [
    "workflow has no jobs mapping",
  ]);
  assertEquals(inspectUbuntuSecurityWorkflow("jobs: {}").problems, [
    "workflow has no jobs mapping",
  ]);
  assertStringIncludes(
    inspectUbuntuSecurityWorkflow(
      changed((j) => j["runs-on"] = "${{ matrix.os }}"),
    ).problems.join("; "),
    "cannot be verified",
  );
});

Deno.test("Ubuntu validator - other operating systems and Debian containers stay outside the host guard", () => {
  for (
    const edit of [
      (j: Job) => j["runs-on"] = "macos-latest",
      (j: Job) => j.container = "debian:bookworm",
    ]
  ) {
    assertEquals(inspectUbuntuSecurityWorkflow(changed(edit)), {
      jobs: [],
      problems: [],
    });
  }
});

Deno.test("Ubuntu validator - a read-only built-in token alone does not extend the rollout to unrelated jobs", () => {
  const workflow = parseYaml(cargo.template) as Workflow & {
    permissions: unknown;
  };
  workflow.permissions = { contents: "read", issues: "read" };
  workflow.jobs.upgrade!.steps = [{
    run: "gh issue list",
    env: { GH_TOKEN: "${{ github.token }}" },
  }];
  assertEquals(inspectUbuntuSecurityWorkflow(JSON.stringify(workflow)), {
    jobs: [],
    problems: [],
  });
  // The same token written through `secrets` is not a credential either.
  for (
    const token of [
      "${{ secrets.GITHUB_TOKEN }}",
      "${{ secrets.github_token }}",
      "${{ secrets [ 'GITHUB_TOKEN' ] }}",
      '${{ secrets["GITHUB_TOKEN"] }}',
    ]
  ) {
    workflow.jobs.upgrade!.steps[0]!.env = { GH_TOKEN: token };
    assertEquals(inspectUbuntuSecurityWorkflow(JSON.stringify(workflow)), {
      jobs: [],
      problems: [],
    }, token);
  }
  // Another secret beside it, or a look-alike name, still selects the job.
  for (
    const token of [
      "${{ secrets.ACTIONS_PUSH || secrets.GITHUB_TOKEN }}",
      "${{ secrets.GITHUB_TOKEN || secrets['ACTIONS_PUSH'] }}",
      "${{ secrets.GITHUB_TOKEN_ADMIN }}",
    ]
  ) {
    workflow.jobs.upgrade!.steps[0]!.env = { GH_TOKEN: token };
    assertEquals(
      inspectUbuntuSecurityWorkflow(JSON.stringify(workflow)).jobs,
      ["upgrade"],
      token,
    );
  }
  workflow.jobs.upgrade!.steps[0]!.env = { GH_TOKEN: "${{ github.token }}" };
  workflow.permissions = { contents: "read", issues: "write" };
  assertStringIncludes(
    inspectUbuntuSecurityWorkflow(JSON.stringify(workflow)).problems.join("; "),
    "checkout must be the first step",
  );
});

Deno.test("Ubuntu validator - credential references cannot hide in bracket syntax", () => {
  const workflow = parseYaml(cargo.template) as Workflow & {
    permissions: unknown;
  };
  workflow.permissions = { contents: "read" };
  workflow.jobs.upgrade!.steps.at(-1)!.with = {
    token: "${{ secrets [ 'ACTIONS_PUSH' ] }}",
  };
  assertEquals(inspectUbuntuSecurityWorkflow(JSON.stringify(workflow)).jobs, [
    "upgrade",
  ]);
  workflow.jobs.upgrade!.steps.splice(1, 1);
  assertStringIncludes(
    inspectUbuntuSecurityWorkflow(JSON.stringify(workflow)).problems.join("; "),
    "fail-closed",
  );
});

Deno.test("Ubuntu validator - workflow credentials and inherited working directories remain visible", () => {
  const workflow = parseYaml(cargo.template) as Workflow & {
    permissions: unknown;
    env?: unknown;
    defaults?: unknown;
  };
  workflow.permissions = { contents: "read" };
  workflow.env = { GH_TOKEN: "${{ secrets.ACTIONS_PUSH }}" };
  delete workflow.jobs.upgrade!.steps.at(-1)!.with;
  workflow.jobs.upgrade!.steps.splice(1, 1);
  assertStringIncludes(
    inspectUbuntuSecurityWorkflow(JSON.stringify(workflow)).problems.join("; "),
    "fail-closed",
  );

  const defaulted = parseYaml(cargo.template) as typeof workflow;
  defaulted.defaults = { run: { "working-directory": "alternate" } };
  (defaulted.jobs.upgrade! as Job & { defaults: unknown }).defaults = {
    run: { shell: "bash" },
  };
  assertStringIncludes(
    inspectUbuntuSecurityWorkflow(JSON.stringify(defaulted)).problems.join(
      "; ",
    ),
    "fail-closed",
  );
  assertEquals(inspectUbuntuSecurityWorkflow(cargo.template).problems, []);
});

Deno.test("Ubuntu validator - hostile expression whitespace and brace runs return a verdict", () => {
  const whitespace = " ".repeat(100_000);
  for (
    const condition of [`failure${whitespace}x`, `\${{${whitespace}always() }}`]
  ) {
    const problems = inspectUbuntuSecurityWorkflow(changed((j) =>
      j.steps.at(-1)!.if = condition
    )).problems;
    assertEquals(problems.length, condition.includes("always()") ? 1 : 0);
  }
  const raw = changed((j) =>
    j.steps.at(-1)!.env = { NOTE: "${{".repeat(100_000) + "x" }
  );
  assertEquals(inspectUbuntuSecurityWorkflow(raw).problems, []);
});
