import {
  assert,
  assertEquals,
  assertNotEquals,
  assertStringIncludes,
} from "@std/assert";
import { parse as parseYaml } from "@std/yaml/parse";
import { WORKFLOW_SPECS } from "../lib/workflow_definitions.ts";
import { PINNED_ACTIONS } from "../lib/pinned_actions.ts";
import { specForRepo } from "../lib/app_token_workflows.ts";
import {
  type CommandOutput,
  issueBody,
  syncWorkflowsForRepo,
} from "../setup/workflow_sync.ts";
import { withTempDir } from "./support/temp_tree.ts";

const guardPath = ".github/scripts/ensure-ubuntu-security-floors.sh";
const guardSource = () =>
  Deno.readTextFile(new URL(`../../../${guardPath}`, import.meta.url));

function spec(id: string) {
  const found = WORKFLOW_SPECS.find((s) => s.id === id);
  assert(found);
  return found;
}

function jobs(template: string) {
  return (parseYaml(template) as {
    jobs: Record<string, { steps: Record<string, unknown>[] }>;
  }).jobs;
}

Deno.test("Ubuntu rollout - credentialed templates guard immediately after checkout", () => {
  for (const id of ["cargo-upgrade", "deno-outdated"]) {
    const original = spec(id);
    for (const path of [undefined, "federated", "environment"] as const) {
      const selected = specForRepo(
        "owner/repo",
        original,
        path
          ? [{ repo: "owner/repo", filename: original.suggestedFilename, path }]
          : [],
      );
      for (const [name, job] of Object.entries(jobs(selected.template))) {
        assertStringIncludes(String(job.steps[0]!.uses), "actions/checkout@");
        assertEquals(
          job.steps[1]!.id,
          "ubuntu_security_floors",
          `${id}/${path}/${name}`,
        );
        assertEquals(job.steps[1]!.run, `bash ${guardPath}`);
        assertEquals(job.steps[1]!.if, undefined);
        assertEquals(job.steps[1]!["continue-on-error"], undefined);
      }
    }
  }
  for (const id of ["cargo-audit", "deno-audit", "npm-audit"]) {
    const steps = jobs(spec(id).template).track!.steps;
    assertEquals(steps[1]!.id, "ubuntu_security_floors", id);
    assertEquals(
      steps[1]!.run,
      `bash ${id === "deno-audit" ? "candidate/" : ""}${guardPath}`,
    );
  }
});

Deno.test("Ubuntu rollout - provisioning carries the canonical guard with dependent YAML", async () => {
  const canonical = await guardSource();
  const body = issueBody(spec("cargo-upgrade"), { ...PINNED_ACTIONS });
  assertStringIncludes(body, `\`\`\`bash\n${canonical.trimEnd()}\n\`\`\``);
  assertStringIncludes(body, "same commit");
  assertStringIncludes(body, guardPath);
});

/** A Contents API and issue-store fake, with raw file reads and durable dedup rows. */
function repository(
  files: Map<string, string>,
  previous: { title: string; body: string; state?: "OPEN" | "CLOSED" }[] = [],
) {
  const requests: typeof previous = [];
  let assetFailure: string | undefined;
  const ok = (stdout: string): CommandOutput => ({
    success: true,
    stdout,
    stderr: "",
  });
  const fail = (stderr: string): CommandOutput => ({
    success: false,
    stdout: "",
    stderr,
  });
  const runner = (cmd: string[]): Promise<CommandOutput> => {
    const endpoint = cmd[2];
    if (cmd[1] === "api") {
      if (endpoint === "repos/owner/repo") {
        return Promise.resolve(ok("private"));
      }
      if (endpoint === "repos/owner/repo/languages") {
        return Promise.resolve(ok('{"Rust":100}'));
      }
      if (endpoint === "repos/owner/repo/contents/") {
        return Promise.resolve(
          ok(JSON.stringify([{ name: "Cargo.toml", type: "file" }])),
        );
      }
      if (endpoint === "repos/owner/repo/contents/.github/workflows") {
        return Promise.resolve(ok(JSON.stringify(
          [...files.keys()]
            .filter((p) => p.startsWith(".github/workflows/"))
            .map((p) => ({ name: p.split("/").pop(), type: "file" })),
        )));
      }
      const prefix = "repos/owner/repo/contents/";
      if (endpoint?.startsWith(prefix)) {
        const path = endpoint.slice(prefix.length);
        if (path === guardPath && assetFailure) {
          return Promise.resolve(fail(assetFailure));
        }
        const content = files.get(path);
        return Promise.resolve(
          content === undefined ? fail("Not Found (HTTP 404)") : ok(content),
        );
      }
    }
    if (cmd[1] === "issue" && cmd[2] === "list") {
      const search = cmd[cmd.indexOf("--search") + 1] ?? "";
      return Promise.resolve(ok(JSON.stringify(
        [...previous, ...requests]
          .filter((r) =>
            search.includes(
              r.body.match(/<!-- vibe-coder:workflow-sync:[^\n]+-->/)?.[0] ??
                "no tag",
            )
          )
          .map((r, i) => ({
            number: i + 1,
            body: r.body,
            state: r.state ?? "OPEN",
            author: { login: "fleet" },
          })),
      )));
    }
    if (cmd[1] === "pr") return Promise.resolve(ok("[]"));
    if (cmd[1] === "issue" && cmd[2] === "view") {
      return Promise.resolve(ok('{"comments":[]}'));
    }
    if (cmd[1] === "issue" && cmd[2] === "create") {
      requests.push({
        title: cmd[cmd.indexOf("--title") + 1]!,
        body: cmd[cmd.indexOf("--body") + 1]!,
      });
      return Promise.resolve(
        ok(`https://github.com/owner/repo/issues/${requests.length}`),
      );
    }
    throw new Error(`Unexpected fixture command: ${cmd.join(" ")}`);
  };
  const sync = (localRepoPath?: string) =>
    syncWorkflowsForRepo("owner/repo", {
      runCommand: runner,
      localRepoPath,
      fleetAuthors: ["fleet"],
      resolvePins: () =>
        Promise.resolve({ pins: { ...PINNED_ACTIONS }, failures: [] }),
    });
  return {
    requests,
    sync,
    failAsset: (message: string) => assetFailure = message,
  };
}

Deno.test("Ubuntu rollout - existing repositories with a missing or outdated guard receive one upgrade request", async () => {
  for (const guard of [undefined, "#!/bin/bash\nexit 0\n"]) {
    const update = spec("cargo-upgrade");
    const files = new Map([[
      `.github/workflows/${update.suggestedFilename}`,
      update.template,
    ]]);
    if (guard !== undefined) files.set(guardPath, guard);
    const repo = repository(files);
    assertEquals((await repo.sync()).ok, true);
    const upgrades = () =>
      repo.requests.filter((r) => r.title.includes("Cargo Dependency Updates"));
    assertEquals(upgrades().length, 1);
    assertStringIncludes(upgrades()[0]!.body, await guardSource());
    assertStringIncludes(upgrades()[0]!.body, "same commit");
    assertEquals((await repo.sync()).ok, true);
    assertEquals(upgrades().length, 1);
    files.set(guardPath, await guardSource());
    const healthy = repository(files);
    assertEquals((await healthy.sync()).ok, true);
    assertEquals(
      healthy.requests.filter((r) =>
        r.title.includes("Cargo Dependency Updates")
      ),
      [],
    );
  }
});

Deno.test("Ubuntu rollout - new repository requests bundle guard and workflow", async () => {
  const repo = repository(new Map());
  assertEquals((await repo.sync()).ok, true);
  const request = repo.requests.find((r) =>
    r.title === "Add Cargo Dependency Updates workflow"
  );
  assert(request);
  assertStringIncludes(request.body, await guardSource());
});

Deno.test("Ubuntu rollout - old advisory floors receive a deduplicated current security request", async () => {
  const update = spec("cargo-upgrade");
  const canonical = await guardSource();
  const sqliteLine = "                [sqlite3]=3.45.1-1ubuntu2.15\n";
  const oldGuards = [
    [
      "1",
      canonical
        .replace("[curl]=8.5.0-2ubuntu10.18", "[curl]=8.5.0-2ubuntu10.17")
        .replace("                [sudo]=1.9.15p5-3ubuntu5.24.04.6\n", "")
        .replace(sqliteLine, ""),
    ],
    ["2", canonical.replace(sqliteLine, "")],
  ] as const;
  const files = new Map([
    [`.github/workflows/${update.suggestedFilename}`, update.template],
  ]);
  for (const [version, old] of oldGuards) {
    assertNotEquals(old, canonical, `version ${version}`);
    files.set(guardPath, old);
    for (const state of ["OPEN", "CLOSED"] as const) {
      const label = `version ${version} ${state}`;
      const repo = repository(files, [{
        title: "Complete Cargo Dependency Updates workflow",
        body: `<!-- vibe-ubuntu-security-floors version="${version}" -->\n` +
          "<!-- vibe-coder:workflow-sync:partial:cargo-upgrade -->",
        state,
      }]);
      const upgrades = () =>
        repo.requests.filter((r) =>
          r.title.includes("Cargo Dependency Updates")
        );
      assertEquals((await repo.sync()).ok, true);
      assertEquals(upgrades().length, 1, label);
      assertStringIncludes(upgrades()[0]!.body, canonical);
      assertEquals(
        upgrades()[0]!.body.split("\n")[0],
        '<!-- vibe-ubuntu-security-floors version="3" -->',
      );
      assertEquals((await repo.sync()).ok, true);
      assertEquals(upgrades().length, 1, label);
    }
  }
  files.set(guardPath, canonical);
  const healthy = repository(files);
  assertEquals((await healthy.sync()).ok, true);
  assertEquals(
    healthy.requests.filter((r) =>
      r.title.includes("Cargo Dependency Updates")
    ),
    [],
  );
});

Deno.test("Ubuntu rollout - an older request cannot suppress a missing guarded workflow", async () => {
  // workflow_sync.ts passes the rollout marker for a missing guarded spec, so
  // an unmarked request, open or closed, no longer suppresses one that
  // carries the guard (PR #6343 review).
  const title = "Add Cargo Dependency Updates workflow";
  for (const state of ["OPEN", "CLOSED"] as const) {
    const repo = repository(new Map(), [{
      title,
      body:
        "The fleet raised this.\n<!-- vibe-coder:workflow-sync:cargo-upgrade -->",
      state,
    }]);
    const filed = () => repo.requests.filter((r) => r.title === title);
    assertEquals((await repo.sync()).ok, true);
    assertEquals(filed().length, 1, state);
    assertStringIncludes(filed()[0]!.body, await guardSource());
    assertEquals((await repo.sync()).ok, true);
    assertEquals(filed().length, 1, state);
  }
});

Deno.test("Ubuntu rollout - asset query failure fails the sync before issue creation", async () => {
  const update = spec("cargo-upgrade");
  const repo = repository(
    new Map([[
      `.github/workflows/${update.suggestedFilename}`,
      update.template,
    ]]),
  );
  repo.failAsset("HTTP 403: API rate limit exceeded");
  const result = await repo.sync();
  assertEquals(result.ok, false);
  assertStringIncludes(result.error ?? "", "API rate limit exceeded");
  assertEquals(repo.requests, []);
});

Deno.test("Ubuntu rollout - a previous capability request cannot suppress the security upgrade", async () => {
  const update = spec("cargo-upgrade");
  const files = new Map([[
    `.github/workflows/${update.suggestedFilename}`,
    update.template,
  ]]);
  for (
    const prefix of [
      "Previous capability rollout.\n",
      '## Example\n`<!-- vibe-ubuntu-security-floors version="3" -->`\n',
      '## Example\n<!-- vibe-ubuntu-security-floors version="3" -->\n',
    ]
  ) {
    const repo = repository(files, [{
      title: "Complete Cargo Dependency Updates workflow",
      body: prefix + "<!-- vibe-coder:workflow-sync:partial:cargo-upgrade -->",
    }]);
    assertEquals((await repo.sync()).ok, true);
    assertEquals(
      repo.requests.filter((r) => r.title.includes("Cargo Dependency Updates"))
        .length,
      1,
    );
    assertEquals((await repo.sync()).ok, true);
    assertEquals(
      repo.requests.filter((r) => r.title.includes("Cargo Dependency Updates"))
        .length,
      1,
    );
  }
});

/** A guarded audit workflow that lacks only the advisory-tracking capability. */
async function capabilityGapFiles(): Promise<Map<string, string>> {
  const audit = spec("cargo-audit");
  const tracking = audit.detectionPatternGroups[1]![0]!;
  assertStringIncludes(audit.template, tracking);
  return new Map([
    [
      `.github/workflows/${audit.suggestedFilename}`,
      audit.template.replaceAll(tracking, "untracked"),
    ],
    [guardPath, await guardSource()],
  ]);
}

Deno.test("Ubuntu rollout - an older request still suppresses a gap that is not the guard", async () => {
  const files = await capabilityGapFiles();
  const title = "Complete Cargo Security Audit workflow";
  const older = {
    title,
    body:
      "The fleet raised this.\n<!-- vibe-coder:workflow-sync:partial:cargo-audit -->",
  };
  for (
    const [previous, raised] of [
      [[], 1],
      [[{ ...older, state: "OPEN" as const }], 0],
      [[{ ...older, state: "CLOSED" as const }], 0],
    ] as const
  ) {
    const repo = repository(files, [...previous]);
    assertEquals((await repo.sync()).ok, true);
    assertEquals(
      repo.requests.filter((r) => r.title === title).length,
      raised,
    );
  }
});

Deno.test("Ubuntu rollout - a request for another gap does not suppress a later guard gap", async () => {
  const files = await capabilityGapFiles();
  const repo = repository(files);
  const gaps = () =>
    repo.requests
      .filter((r) => r.title === "Complete Cargo Security Audit workflow")
      .map((r) => r.body.includes("Ubuntu advisory guard placement"));
  assertEquals((await repo.sync()).ok, true);
  assertEquals(gaps(), [false]);

  files.delete(guardPath);
  assertEquals((await repo.sync()).ok, true);
  assertEquals(gaps(), [false, true]);

  // The guard request itself is then the one that suppresses a repeat.
  assertEquals((await repo.sync()).ok, true);
  assertEquals(gaps(), [false, true]);
});

Deno.test("Ubuntu rollout - existing unguarded or bypassed workflows are upgraded with a current asset", async () => {
  const update = spec("cargo-upgrade");
  for (
    const edit of [
      (steps: Record<string, unknown>[]) => steps.splice(1, 1),
      (steps: Record<string, unknown>[]) =>
        steps[1]!["continue-on-error"] = true,
      (steps: Record<string, unknown>[]) => steps[1]!.if = "success()",
      (steps: Record<string, unknown>[]) => steps.at(-1)!.if = "failure()",
    ]
  ) {
    const parsed = parseYaml(update.template) as {
      jobs: Record<string, { steps: Record<string, unknown>[] }>;
    };
    edit(parsed.jobs.upgrade!.steps);
    const repo = repository(
      new Map([
        [
          `.github/workflows/${update.suggestedFilename}`,
          JSON.stringify(parsed),
        ],
        [guardPath, await guardSource()],
      ]),
    );
    assertEquals((await repo.sync()).ok, true);
    const requests = repo.requests.filter((r) =>
      r.title.includes("Cargo Dependency Updates")
    );
    assertEquals(requests.length, 1);
    assertStringIncludes(requests[0]!.body, "failure handling");
  }
});

Deno.test("Ubuntu rollout - local guard upgrades and missing-file API fallback use the sync entry point", async () => {
  const update = spec("cargo-upgrade");
  const canonical = await guardSource();
  for (
    const [local, remote, raised] of [
      [undefined, canonical, 0],
      [undefined, "old guard", 1],
      ["old guard", canonical, 1],
      [canonical, "old guard", 0],
    ] as const
  ) {
    await withTempDir(async (dir) => {
      await Deno.mkdir(`${dir}/.github/workflows`, { recursive: true });
      await Deno.mkdir(`${dir}/.github/scripts`);
      await Deno.writeTextFile(
        `${dir}/.github/workflows/${update.suggestedFilename}`,
        update.template,
      );
      if (local !== undefined) {
        await Deno.writeTextFile(`${dir}/${guardPath}`, local);
      }
      const repo = repository(new Map([[guardPath, remote]]));
      assertEquals((await repo.sync(dir)).ok, true);
      assertEquals(
        repo.requests.filter((r) =>
          r.title.includes("Cargo Dependency Updates")
        ).length,
        raised,
      );
      if (local !== undefined) {
        assertEquals(await Deno.readTextFile(`${dir}/${guardPath}`), local);
      }
    });
  }
});
