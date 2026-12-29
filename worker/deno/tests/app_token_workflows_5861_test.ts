/**
 * GitHub App tokens for selected dependency-update workflows (Issue #5861).
 * Everything is synthetic: no App, trust policy, key or token exists.
 */

import {
  assert,
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { parse as parseYaml } from "@std/yaml/parse";
import {
  federatedTrustPolicy,
  MAX_FEDERATED_WORKFLOWS,
  parseAppTokenWorkflows,
  specForRepo,
} from "../lib/app_token_workflows.ts";
import { loadConfig } from "../lib/config.ts";
import { PINNED_ACTIONS } from "../lib/pinned_actions.ts";
import { WORKFLOW_SPECS } from "../lib/workflow_definitions.ts";
import { syncBestPracticesForRepo } from "../setup/best_practices_sync.ts";
import { syncWorkflowsForRepo } from "../setup/workflow_sync.ts";
import { emptyEnv } from "./support/env_lookup.ts";
import { withTempDir } from "./support/agent_run_credential_fixtures.ts";

interface Step {
  id?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}
interface Job {
  if?: string;
  environment?: string;
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  steps: Step[];
}
interface Workflow {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, Job>;
}

const FORMS = WORKFLOW_SPECS.flatMap((spec) =>
  Object.entries(spec.appTokenTemplates ?? {}).map(([path, text]) => ({
    name: `${spec.id} (${path})`,
    spec,
    path,
    text,
    workflow: parseYaml(text) as Workflow,
  }))
);
const REPO = "acme/widgets";
const CARGO = `${REPO}/.github/workflows/cargo-upgrade.yml`;
const cargo = WORKFLOW_SPECS.find((spec) => spec.id === "cargo-upgrade")!;

Deno.test("app token workflows - only the dependency updates have an App form, and their default is untouched (Issue #5861)", () => {
  assertEquals(
    WORKFLOW_SPECS.filter((spec) => spec.appTokenTemplates).map((spec) =>
      spec.id
    ).sort(),
    ["cargo-upgrade", "deno-outdated"],
  );
  for (const spec of WORKFLOW_SPECS) {
    assertEquals(specForRepo(REPO, spec, []).template, spec.template);
    assert(!spec.template.includes("create-github-app-token"), spec.id);
  }
});

Deno.test("app token workflows - one job can mint, and it runs no dependency code (Issue #5861)", () => {
  for (const { name, path, workflow, spec } of FORMS) {
    assertEquals(workflow.permissions, { contents: "read" }, name);
    assertEquals(Object.keys(workflow.on).sort(), [...spec.triggers].sort());
    const jobs = Object.entries(workflow.jobs);
    assertEquals(jobs.length, 2, name);
    const [[, update], [proposeId, propose]] = jobs as [
      [string, Job],
      [string, Job],
    ];
    assertEquals(proposeId, "propose");

    assertEquals(update.permissions, undefined, name);
    assertEquals(update.environment, undefined, name);
    assertEquals(Object.keys(update.outputs ?? {}), ["changed"], name);
    assert(!JSON.stringify(update).includes("secrets."), name);

    assertStringIncludes(
      propose.if ?? "",
      "github.ref_name == github.event.repository.default_branch",
    );
    assertEquals(propose.outputs, undefined, name);
    assertEquals(
      propose.permissions,
      path === "federated"
        ? { contents: "read", "id-token": "write" }
        : { contents: "read" },
      name,
    );
    assertEquals(
      propose.environment,
      path === "federated" ? undefined : "production",
      name,
    );
    assertEquals(
      propose.steps.flatMap((step) => step.run ? [step.run] : []),
      [
        "bash .github/scripts/ensure-ubuntu-security-floors.sh",
        'git apply --binary "$RUNNER_TEMP/dependency-update.patch"',
      ],
      name,
    );
  }
});

Deno.test("app token workflows - the token is minted for this repository with two permissions and is the only one used (Issue #5861)", () => {
  const pin = PINNED_ACTIONS["actions/create-github-app-token"]!;
  for (const { name, path, text, workflow } of FORMS) {
    const steps = workflow.jobs["propose"]!.steps;
    const mint = steps.find((step) =>
      step.uses?.startsWith("actions/create-github-app-token@")
    )!;
    assertEquals(mint.uses, `actions/create-github-app-token@${pin.sha}`);
    assertEquals(mint.with, {
      "client-id": "${{ vars.DEPENDENCY_UPDATE_APP_CLIENT_ID }}",
      ...(path === "environment"
        ? { "private-key": "${{ secrets.DEPENDENCY_UPDATE_APP_PRIVATE_KEY }}" }
        : {}),
      repositories: "${{ github.repository }}",
      "permission-contents": "write",
      "permission-pull-requests": "write",
    }, name);
    const open = steps.at(-1)!;
    assert(open.uses?.startsWith("peter-evans/create-pull-request@"), name);
    assertEquals(
      open.with?.["token"],
      `\${{ steps.${mint.id}.outputs.token }}`,
      "a refused mint must have nothing to fall back to",
    );
    assert(
      !/ACTIONS_PUSH|secrets\.GITHUB_TOKEN|github\.token/.test(text),
      name,
    );
    if (path === "federated") assert(!text.includes("secrets."), name);
    assertEquals(text.split("steps.app-token.outputs.token").length, 2, name);
  }
});

Deno.test("app token workflows - the trust policy names one repository, workflow, branch and its events (Issue #5861)", () => {
  assertEquals(federatedTrustPolicy(REPO, cargo, "Develop"), {
    repository: REPO,
    workflow: ".github/workflows/cargo-upgrade.yml",
    branch: "Develop",
    events: ["schedule", "workflow_dispatch"],
  });
});

Deno.test("app token workflows - a mistyped or oversized selection is refused by name (Issue #5861)", () => {
  assertEquals(parseAppTokenWorkflows(undefined), []);
  assertEquals(parseAppTokenWorkflows({ [CARGO]: "federated" }), [
    { repo: REPO, filename: "cargo-upgrade.yml", path: "federated" },
  ]);
  for (
    const [raw, expected] of [
      [[], "expected an object"],
      [{ "cargo-upgrade.yml": "federated" }, "cargo-upgrade.yml"],
      [{ [`${REPO}/.github/workflows/semgrep.yml`]: "federated" }, "semgrep"],
      [{ [CARGO]: "pat" }, "pat"],
    ] as const
  ) {
    assertThrows(() => parseAppTokenWorkflows(raw), Error, expected);
  }
  const many = (count: number, path: string) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => [
        `acme/r${i}/.github/workflows/cargo-upgrade.yml`,
        path,
      ]),
    );
  parseAppTokenWorkflows(many(MAX_FEDERATED_WORKFLOWS, "federated"));
  parseAppTokenWorkflows(many(MAX_FEDERATED_WORKFLOWS + 1, "environment"));
  assertThrows(
    () =>
      parseAppTokenWorkflows(many(MAX_FEDERATED_WORKFLOWS + 1, "federated")),
    Error,
    "at most 10",
  );
});

Deno.test("app token workflows - the worker refuses a configuration with a bad selection (Issue #5861)", async () => {
  await withTempDir(async (dir) => {
    const path = `${dir}/config.json`;
    await Deno.writeTextFile(
      path,
      JSON.stringify({ app_token_workflows: { [CARGO]: "pat" } }),
    );
    const message = await loadConfig(path, { env: emptyEnv }).then(
      () => "loaded",
      (error) => String(error),
    );
    assertStringIncludes(message, "app_token_workflows");
  });
});

/** Runs the audit over one workflow and returns the issue bodies it filed. */
async function audited(
  content: string,
  selection: Record<string, string>,
): Promise<string[]> {
  const bodies: string[] = [];
  await withTempDir(async (dir) => {
    await Deno.mkdir(`${dir}/.github/workflows`, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/.github/workflows/cargo-upgrade.yml`,
      content,
    );
    const result = await syncBestPracticesForRepo(REPO, {
      localRepoPath: dir,
      labelCacheDir: `${dir}/labels`,
      appTokenWorkflows: parseAppTokenWorkflows(selection),
      authorOptions: { fleetAuthors: ["fleet-bot"] },
      log: () => {},
      ghCommandFn: (cmd) => {
        const done = (stdout: string) =>
          Promise.resolve({ success: true, stdout, stderr: "" });
        if (cmd.includes(".default_branch")) return done("Develop\n");
        if (cmd[1] === "issue" && cmd[2] === "list") return done("[]");
        if (cmd[1] === "issue" && cmd[2] === "create") {
          bodies.push(cmd[cmd.indexOf("--body") + 1]!);
        }
        return done("");
      },
    });
    assert(result.ok, result.error);
  });
  return bodies;
}

Deno.test("app token workflows - the audit moves only a selected workflow off the PAT (Issue #5861)", async () => {
  assertEquals(await audited(cargo.template, {}), []);

  const [body] = await audited(cargo.template, { [CARGO]: "federated" });
  assertStringIncludes(body!, "app-token-selected");
  assertStringIncludes(body!, cargo.appTokenTemplates!.federated.trim());
  assertStringIncludes(body!, "Branch: `Develop`");
  assertStringIncludes(body!, "Events: `schedule`, `workflow_dispatch`");

  for (const path of ["federated", "environment"] as const) {
    assertEquals(
      await audited(cargo.appTokenTemplates![path], { [CARGO]: path }),
      [],
    );
  }
  assertEquals(
    (await audited(cargo.appTokenTemplates!.environment, {
      [CARGO]: "federated",
    })).length,
    1,
  );
});

Deno.test("app token workflows - an App token with a fallback is reported, selected or not (Issue #5861)", async () => {
  for (const fallback of ["ACTIONS_PUSH", "GITHUB_TOKEN"]) {
    const content = cargo.appTokenTemplates!.federated.replace(
      "steps.app-token.outputs.token }}",
      () => `steps.app-token.outputs.token || secrets.${fallback} }}`,
    );
    const [body] = await audited(content, {});
    assertStringIncludes(body ?? "", "pr-creator-token", fallback);
  }
});

Deno.test("app token workflows - workflow-sync recommends the App form with its trust policy only where selected (Issue #5861)", async () => {
  const filed = async (selection: Record<string, string>) => {
    let body = "";
    await syncWorkflowsForRepo(REPO, {
      appTokenWorkflows: parseAppTokenWorkflows(selection),
      fleetAuthors: ["fleet-bot"],
      log: () => {},
      resolvePins: () =>
        Promise.resolve({ pins: { ...PINNED_ACTIONS }, failures: [] }),
      runCommand: (cmd) => {
        const text = cmd.join(" ");
        const done = (stdout: string, success = true) =>
          Promise.resolve({ success, stdout, stderr: success ? "" : "404" });
        if (cmd.includes(".default_branch")) return done("main\n");
        if (text.includes("issue create")) {
          const candidate = cmd[cmd.indexOf("--body") + 1]!;
          if (candidate.includes("cargo-upgrade.yml")) body = candidate;
          return done("");
        }
        if (text.includes("issue list")) return done("[]");
        if (text.includes(".github")) return done("[]");
        if (text.includes("/languages")) return done('{"Rust": 1}');
        if (text.includes("/contents/")) {
          return done('[{"name":"Cargo.toml","type":"file"}]');
        }
        return done("[]");
      },
    });
    return body;
  };
  const plain = await filed({});
  assertStringIncludes(plain, "secrets.ACTIONS_PUSH");
  assert(!plain.includes("Before merging"));
  const selected = await filed({ [CARGO]: "federated" });
  assertStringIncludes(selected, "id-token: write");
  assertStringIncludes(selected, "Branch: `main`");
  assert(!selected.includes("ACTIONS_PUSH"));
});
