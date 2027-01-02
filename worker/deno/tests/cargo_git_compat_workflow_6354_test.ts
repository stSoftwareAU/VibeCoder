/**
 * Tests for the Cargo Git compatibility CI workflow (Issue #6354).
 *
 * Checks the real `.github/workflows/cargo-git-compat.yml` and `quality.yml`,
 * mutated copies of their text (each anchor must occur exactly once), and runs
 * the change filter step with `bash` against a temporary git repository.
 */

import { assert, assertEquals, assertNotEquals } from "@std/assert";
import { parse } from "@std/yaml/parse";

const ROOT = new URL("../../../", import.meta.url);
const WORKFLOW = Deno.readTextFileSync(
  new URL(".github/workflows/cargo-git-compat.yml", ROOT),
);
const QUALITY = Deno.readTextFileSync(
  new URL(".github/workflows/quality.yml", ROOT),
);

const RUNNERS = ["ubuntu-latest", "ubuntu-24.04-arm", "macos-15"];
const SCRIPT_RUN =
  "deno run --frozen --config worker/deno/deno.json --lock worker/deno/deno.lock " +
  "--allow-read --allow-write --allow-env --allow-run --allow-net=127.0.0.1 " +
  ".github/scripts/cargo-git-compat.ts < /dev/null";
const FILTER_PATHS = [
  "container/tools.json",
  "container/toolchains/rust.sh",
  ".github/workflows/cargo-git-compat.yml",
  ".github/scripts/cargo-git-compat*",
  "worker/deno/lib/cargo_git_dependency_mirror.ts",
  "worker/deno/lib/untrusted_gate_spawn.ts",
  "worker/deno/lib/untrusted_command_env.ts",
  "worker/deno/lib/git_guard_shim.ts",
  "worker/deno/lib/git_guard_cli.ts",
];

interface Step {
  id?: string;
  run?: string;
  "continue-on-error"?: unknown;
}
interface Job {
  if?: string;
  outputs?: Record<string, string>;
  needs?: string | string[];
  uses?: string;
  steps?: Step[];
  strategy?: { matrix?: { runner?: string[] } };
  "continue-on-error"?: unknown;
}
interface Workflow {
  jobs: Record<string, Job>;
}

function filterScript(workflowText: string): string {
  const doc = parse(workflowText) as Workflow;
  return doc.jobs.changes?.steps?.find((s) => s.id === "filter")?.run ?? "";
}

function problems(workflowText: string, qualityText: string): string[] {
  const doc = parse(workflowText) as Workflow;
  const quality = parse(qualityText) as Workflow;
  const found: string[] = [];
  const compat = doc.jobs.compat;
  if (compat?.if !== "needs.changes.outputs.run == 'true'") {
    found.push("compat job is not gated on the changes output");
  }
  if (![compat?.needs].flat().includes("changes")) {
    found.push("compat job does not need changes");
  }
  if (doc.jobs.changes?.outputs?.run !== "${{ steps.filter.outputs.run }}") {
    found.push("changes job does not output the filter result");
  }
  const runners = compat?.strategy?.matrix?.runner ?? [];
  for (const runner of RUNNERS) {
    if (!runners.includes(runner)) found.push(`matrix lacks ${runner}`);
  }
  if (compat?.["continue-on-error"] !== undefined) {
    found.push("compat job sets continue-on-error");
  }
  if (compat?.steps?.some((s) => s["continue-on-error"] !== undefined)) {
    found.push("compat step sets continue-on-error");
  }
  const runsScript = compat?.steps?.some((s) =>
    s.run?.split("\n").some((line) => line.trim() === SCRIPT_RUN)
  );
  if (!runsScript) found.push("compat script is not run");
  // Whole shell words, so a comment or a longer path cannot stand in.
  const words = filterScript(workflowText).split("\n")
    .filter((line) => !line.trim().startsWith("#"))
    .flatMap((line) => line.split(/\s+/))
    .map((word) => word.replace(/\)"$/, "").replace(/^'(.*)'$/, "$1"));
  for (const path of FILTER_PATHS) {
    if (!words.includes(path)) found.push(`filter lacks ${path}`);
  }
  if (
    quality.jobs["cargo-git-compat"]?.uses !==
      "./.github/workflows/cargo-git-compat.yml"
  ) {
    found.push("quality.yml does not call cargo-git-compat.yml");
  }
  if (![quality.jobs.gate?.needs].flat().includes("cargo-git-compat")) {
    found.push("gate does not need cargo-git-compat");
  }
  return found;
}

/** Replace `from`, which must occur exactly once, with `to`. */
function mutate(text: string, from: string, to: string): string {
  assertEquals(
    text.split(from).length - 1,
    1,
    `anchor must occur exactly once: ${JSON.stringify(from)}`,
  );
  return text.replace(from, () => to);
}

Deno.test("real cargo-git-compat workflow and quality.yml pass every check", () => {
  assertEquals(problems(WORKFLOW, QUALITY), []);
});

Deno.test("each broken workflow invariant produces exactly its finding", () => {
  const cases: [string, string, string][] = [
    [", macos-15]", "]", "matrix lacks macos-15"],
    [
      "  compat:\n",
      "  compat:\n    continue-on-error: true\n",
      "compat job sets continue-on-error",
    ],
    [
      "      - name: Compare Cargo Git dependency handling\n",
      "      - name: Compare Cargo Git dependency handling\n        continue-on-error: true\n",
      "compat step sets continue-on-error",
    ],
    ["          deno run ", "          echo ", "compat script is not run"],
    [
      "            container/tools.json \\\n",
      "",
      "filter lacks container/tools.json",
    ],
    [
      "    if: needs.changes.outputs.run == 'true'\n",
      "",
      "compat job is not gated on the changes output",
    ],
    ["    needs: changes\n", "", "compat job does not need changes"],
    [
      "      run: ${{ steps.filter.outputs.run }}\n",
      "      run: 'false'\n",
      "changes job does not output the filter result",
    ],
  ];
  for (const [from, to, finding] of cases) {
    assertEquals(problems(mutate(WORKFLOW, from, to), QUALITY), [finding]);
  }
  assertEquals(
    problems(
      WORKFLOW,
      mutate(QUALITY, "      - cargo-git-compat\n", ""),
    ),
    ["gate does not need cargo-git-compat"],
  );
  assertEquals(
    problems(
      WORKFLOW,
      mutate(
        QUALITY,
        "uses: ./.github/workflows/cargo-git-compat.yml",
        "uses: ./.github/workflows/other.yml",
      ),
    ),
    ["quality.yml does not call cargo-git-compat.yml"],
  );
});

Deno.test("filter step decides from the real diff and fails closed", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const repo = `${dir}/repo`;
    await Deno.mkdir(`${repo}/container`, { recursive: true });
    const env = {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    };
    const git = async (...args: string[]) => {
      const out = await new Deno.Command("git", {
        args: ["-c", "commit.gpgsign=false", ...args],
        cwd: repo,
        env,
        stdin: "null",
      }).output();
      assert(out.success, new TextDecoder().decode(out.stderr));
      return new TextDecoder().decode(out.stdout).trim();
    };
    const commit = async (file: string) => {
      await Deno.writeTextFile(`${repo}/${file}`, `${file}\n`);
      await git("add", "-A");
      await git("commit", "-q", "-m", file);
      return await git("rev-parse", "HEAD");
    };
    await git("init", "-q");
    const base = await commit("first.txt");
    const unrelated = await commit("unrelated.txt");
    const tools = await commit("container/tools.json");

    const filter = async (event: string, from: string, to: string) => {
      const output = `${dir}/output`;
      await Deno.writeTextFile(output, "");
      const out = await new Deno.Command("bash", {
        args: ["-c", filterScript(WORKFLOW)],
        cwd: repo,
        env: {
          ...env,
          EVENT_NAME: event,
          BASE_SHA: from,
          HEAD_SHA: to,
          GITHUB_OUTPUT: output,
        },
        stdin: "null",
      }).output();
      return { code: out.code, output: await Deno.readTextFile(output) };
    };

    assertEquals(await filter("pull_request", unrelated, tools), {
      code: 0,
      output: "run=true\n",
    });
    assertEquals(await filter("pull_request", base, unrelated), {
      code: 0,
      output: "run=false\n",
    });
    const unknown = await filter("pull_request", "0".repeat(40), tools);
    assertNotEquals(unknown.code, 0);
    assertEquals(unknown.output, "");
    assertEquals(await filter("workflow_dispatch", "", ""), {
      code: 0,
      output: "run=true\n",
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
