import { assert, assertEquals } from "@std/assert";
import { parse } from "@std/yaml/parse";
import { WORKFLOW_SPECS } from "../lib/workflow_definitions.ts";
import { isSetupNodeStep } from "../lib/setup_node_step.ts";

const ROOT = new URL("../../../", import.meta.url);
const LOCAL_INSTALL = [
  "set -euo pipefail",
  'TOOLCHAIN_MANIFEST="${GITHUB_WORKSPACE}/container/tools.json" \\',
  '  CURL_RETRY="--retry 8 --retry-delay 3 --retry-all-errors --connect-timeout 20" \\',
  "  bash container/toolchains/npm.sh",
].join("\n");

type Step = Record<string, unknown>;

function stepsIn(text: string): Step[][] {
  const doc = parse(text) as { jobs?: Record<string, { steps?: Step[] }> };
  if (!doc?.jobs || typeof doc.jobs !== "object") {
    throw new Error("workflow jobs are missing");
  }
  return Object.values(doc.jobs).flatMap((job) => {
    if (!job || typeof job !== "object") throw new Error("invalid job");
    if (job.steps === undefined) return [];
    if (!Array.isArray(job.steps)) throw new Error("invalid steps");
    return [job.steps];
  });
}

function npmProblems(text: string, expectedRun: string): string[] {
  try {
    let count = 0;
    const problems: string[] = [];
    for (const steps of stepsIn(text)) {
      for (let i = 0; i < steps.length; i++) {
        if (!isSetupNodeStep(steps[i])) continue;
        count++;
        // #6015 owns the intervening Node assert; preserve its position.
        const install = steps[i + 2];
        if (install?.run?.toString().trim() !== expectedRun) {
          problems.push(
            "setup-node must be followed by the manifest npm install after the Node assert",
          );
        } else if (
          Object.keys(install).some((k) => k !== "name" && k !== "run")
        ) {
          problems.push("npm install must be unconditional and fail the job");
        }
      }
    }
    if (count === 0) problems.push("no setup-node installation was checked");
    return problems;
  } catch {
    return ["workflow YAML could not be checked"];
  }
}

function workflow(run = LOCAL_INSTALL, extra = ""): string {
  return `jobs:
  lint:
    steps:
      # Multiple comments and a named uses step must preserve the check.
      # The run is a block scalar, as in the live workflow.
      - name: Node
        uses: actions/setup-node@${"a".repeat(40)}
      - run: test node
      - name: npm
${extra}        run: |
${run.split("\n").map((line) => `          ${line}`).join("\n")}
`;
}

Deno.test("npm CI parity accepts the manifest installer and rejects a missing, altered or guarded install", () => {
  assertEquals(npmProblems(workflow(), LOCAL_INSTALL), []);
  for (
    const run of [
      "npm --version",
      LOCAL_INSTALL.replace("container/tools.json", "other/tools.json"),
      LOCAL_INSTALL.replace(
        "bash container/toolchains/npm.sh",
        "echo bash container/toolchains/npm.sh",
      ),
      LOCAL_INSTALL + " || true",
      "# " + LOCAL_INSTALL.replaceAll("\n", "\n# "),
    ]
  ) {
    assertEquals(npmProblems(workflow(run), LOCAL_INSTALL), [
      "setup-node must be followed by the manifest npm install after the Node assert",
    ]);
  }
  for (
    const extra of [
      "        if: false\n",
      "        continue-on-error: true\n",
      "        shell: sh\n",
    ]
  ) {
    assertEquals(npmProblems(workflow(LOCAL_INSTALL, extra), LOCAL_INSTALL), [
      "npm install must be unconditional and fail the job",
    ]);
  }
  assertEquals(npmProblems("jobs: [", LOCAL_INSTALL), [
    "workflow YAML could not be checked",
  ]);
  assertEquals(npmProblems("jobs: {}", LOCAL_INSTALL), [
    "no setup-node installation was checked",
  ]);
});

Deno.test("npm CI parity keeps the live Node assertion and installs the container npm", async () => {
  const live = await Deno.readTextFile(
    new URL(".github/workflows/markdown-lint.yml", ROOT),
  );
  assertEquals(npmProblems(live, LOCAL_INSTALL), []);
});

Deno.test("generated workflows verify the same npm artefact and effective version as the container", async () => {
  const manifest = JSON.parse(
    await Deno.readTextFile(new URL("container/tools.json", ROOT)),
  );
  const npm = manifest.toolchains.find((t: { id: string }) => t.id === "npm");
  assert(npm);
  let checked = 0;
  for (const spec of WORKFLOW_SPECS) {
    const document = parse(spec.template) as Record<string, unknown>;
    if (!Object.hasOwn(document, "jobs")) {
      // The catalogue also carries Dependabot configuration, not workflow jobs.
      assertEquals(document.version, 2, spec.id);
      assert(Array.isArray(document.updates), spec.id);
      continue;
    }
    for (const steps of stepsIn(spec.template)) {
      for (let i = 0; i < steps.length; i++) {
        if (!isSetupNodeStep(steps[i])) continue;
        checked++;
        const run = steps[i + 2]?.run;
        assertEquals(typeof run, "string", spec.id);
        const commands = String(run).trim().split("\n");
        assertEquals(commands[0], "set -euo pipefail");
        assert(
          commands.includes(
            `  -o "$archive" "https://registry.npmjs.org/npm/-/npm-${npm.version}.tgz"`,
          ),
        );
        assert(
          commands.includes(
            `echo "${npm.sha256.noarch}  $archive" | sha256sum -c -`,
          ),
        );
        assert(commands.includes('npm install -g --ignore-scripts "$archive"'));
        assertEquals(
          commands.at(-1),
          `test "$(npm --version)" = "${npm.version}"`,
        );
        assertEquals(npmProblems(spec.template, String(run).trim()), []);
        for (
          const changed of [
            String(run).replace(npm.version, "0.0.0"),
            String(run).replace(npm.sha256.noarch, "0".repeat(64)),
          ]
        ) {
          const altered = parse(spec.template) as {
            jobs: Record<string, { steps?: Step[] }>;
          };
          const alteredStep = Object.values(altered.jobs)
            .flatMap((job) => job.steps ?? []).find((step) => step.run === run);
          assert(alteredStep);
          alteredStep.run = changed;
          assertEquals(
            npmProblems(JSON.stringify(altered), String(run).trim()),
            [
              "setup-node must be followed by the manifest npm install after the Node assert",
            ],
          );
        }
      }
    }
  }
  assert(checked > 0, "no generated npm installation was checked");
});
