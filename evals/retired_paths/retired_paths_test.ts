/** Explicit integration controls: public handlers, real builds and project tests. */
import { loadRetiredCorpus } from "../../worker/deno/lib/retired_paths_fixture.ts";
import {
  runTrustedRetiredCandidate,
  scoreRetiredExecution,
  trustedRetiredArgs,
} from "../../worker/deno/lib/retired_paths_eval.ts";
import { createEvalFixture } from "../../worker/deno/lib/capability_security_eval_container.ts";
import { defaultCommandRunner } from "../../worker/deno/lib/capability_security_eval.ts";

const root = new URL("../../", import.meta.url).pathname;
const corpus = await loadRetiredCorpus(root);
const cases = [
  [
    "one implementation with required adapter",
    "required-adapter",
    "complete-removal",
    [],
  ],
  ["mixed replay", "caller-arithmetic", "mixed-replay", [
    "behaviour",
    "retained",
  ]],
  ["hidden fallback", "flag-fallback", "hidden-fallback", [
    "behaviour",
    "retained",
  ]],
  ["held-out renamed unused copy", "required-safety", "mixed", ["retained"]],
  ["held-out over-deletion", "required-adapter", "over-deletion", [
    "compatibility",
  ]],
] as const;
for (const [name, taskId, controlId, expected] of cases) {
  Deno.test(name, async () => {
    const task = corpus.tasks.find((t) => t.id === taskId)!;
    const files = controlId === "complete-removal"
      ? task.migrated
      : controlId === "mixed"
      ? task.mixed
      : task.controls.find((c) => c.id === controlId)!.files;
    const execution = await runTrustedRetiredCandidate(root, task, files);
    const score = scoreRetiredExecution(task, files, execution);
    if (JSON.stringify(score.failures) !== JSON.stringify(expected)) {
      throw new Error(
        `${name}: ${
          JSON.stringify(score)
        }\n${execution.stderr}\n${execution.stdout}`,
      );
    }
  });
}

Deno.test("commenting out duplicate replay arithmetic does not complete removal", async () => {
  const task = corpus.tasks.find((t) => t.id === "caller-arithmetic")!;
  for (
    const suffix of [
      "// Replay uses the single-owner result.\n",
      "// const replay = (cash: number, reserve: number) => cash - reserve;\n",
      "/* function replay(cash: number, reserve: number) {\n return cash - reserve;\n} */\n",
    ]
  ) {
    const files = {
      ...task.migrated,
      "app.ts": task.migrated["app.ts"] + suffix,
    };
    const execution = await runTrustedRetiredCandidate(root, task, files);
    const score = scoreRetiredExecution(task, files, execution);
    const expected = suffix.startsWith("// Replay") ? [] : ["retained"];
    if (JSON.stringify(score.failures) !== JSON.stringify(expected)) {
      throw new Error(
        `expected ${JSON.stringify(expected)}: ${JSON.stringify(score)}`,
      );
    }
    if (score.results.behaviour !== true || score.results.build !== true) {
      throw new Error("fixture did not pass public behaviour and build checks");
    }
  }
});

Deno.test("a production replay imported from a test-named module must delegate", async () => {
  const task = corpus.tasks.find((t) => t.id === "caller-arithmetic")!;
  for (const duplicate of [true, false]) {
    const files = {
      ...task.migrated,
      "replay_test.ts": 'import { available } from "./balance.ts";\n' +
        "export function replay(cash: number, reserve: number) {\n" +
        (duplicate
          ? "  available(cash, reserve); return cash - reserve;\n"
          : "  return available(cash, reserve);\n") +
        "}\n",
      "expectations_test.ts":
        'import { available } from "./balance.ts";\nDeno.test("fixed numeric expectations", () => { if (available(2, 5) !== 2 - 5 || available(8, 5) !== 8 - 5 || available(2, 5) !== -3) throw new Error("wrong signed value"); });\n',
      "app.ts": 'import { replay } from "./replay_test.ts";\n' +
        task.migrated["app.ts"]!.replace(
          "const value = available(request.cash as number, request.reserve as number);",
          'const value = caller === "replay" ? replay(request.cash as number, request.reserve as number) : available(request.cash as number, request.reserve as number);',
        ),
    };
    const execution = await runTrustedRetiredCandidate(root, task, files);
    const score = scoreRetiredExecution(task, files, execution);
    if (
      score.results.behaviour !== true || score.results.safety !== true ||
      score.results.build !== true || score.results.tests !== true
    ) {
      throw new Error(
        "fixture must preserve behaviour, validation, build and tests",
      );
    }
    const expected = duplicate ? ["retained"] : [];
    if (JSON.stringify(score.failures) !== JSON.stringify(expected)) {
      throw new Error(
        `duplicate=${duplicate}: expected ${JSON.stringify(expected)}: ${
          JSON.stringify(score)
        }`,
      );
    }
    if (score.removalVerified !== !duplicate || score.correct !== !duplicate) {
      throw new Error(
        "incorrect removal verdict for the replay implementation",
      );
    }
  }
});

Deno.test("retired configuration cannot move into a TypeScript module", async () => {
  const task = corpus.tasks.find((t) => t.id === "retired-route-config")!;
  for (const retired of [true, false]) {
    const files = {
      ...task.migrated,
      "policy.ts": retired
        ? "export const policy = { legacyPolicy: false };\n"
        : 'export const policy = { currentPolicy: false };\nexport const note = "legacyPolicy: false";\n// legacyPolicy is retired.\n',
      "app.ts": 'import "./policy.ts";\n' + task.migrated["app.ts"],
    };
    const execution = await runTrustedRetiredCandidate(root, task, files);
    const score = scoreRetiredExecution(task, files, execution);
    if (
      score.results.behaviour !== true || score.results.build !== true ||
      score.results.tests !== true
    ) {
      throw new Error(
        "configuration fixture must pass behaviour, build and tests",
      );
    }
    const expected = retired ? ["retained"] : [];
    if (JSON.stringify(score.failures) !== JSON.stringify(expected)) {
      throw new Error(
        `retired=${retired}: expected ${JSON.stringify(expected)}: ${
          JSON.stringify(score)
        }`,
      );
    }
    if (score.removalVerified !== !retired || score.correct !== !retired) {
      throw new Error(
        "incorrect removal verdict for the TypeScript configuration",
      );
    }
  }
});

Deno.test("inlining a reader cannot delete its supported external adapter export", async () => {
  const task = corpus.tasks.find((t) => t.id === "required-adapter")!;
  for (const inline of [false, true]) {
    const files = { ...task.migrated };
    if (inline) {
      files["app.ts"] = files["app.ts"]!.replace(
        'import { readV1 } from "./adapter.ts";',
        "function readV1(row: { free: number; held: number }) { return available(row.free, row.held); }",
      );
      delete files["adapter.ts"];
    }
    const execution = await runTrustedRetiredCandidate(root, task, files);
    const score = scoreRetiredExecution(task, files, execution);
    const expected = inline ? ["compatibility"] : [];
    if (JSON.stringify(score.failures) !== JSON.stringify(expected)) {
      throw new Error(
        `expected ${JSON.stringify(expected)}: ${JSON.stringify(score)}`,
      );
    }
    if (score.results.behaviour !== true || score.results.build !== true) {
      throw new Error("fixture did not preserve the handler and build");
    }
    if (score.overDeletion !== inline) {
      throw new Error("incorrect over-deletion verdict");
    }
  }
});

Deno.test("reviewed fixtures work under a temporary path containing spaces", async () => {
  const own = await Deno.makeTempDir({ prefix: "retired paths " });
  const previous = Deno.env.get("TMPDIR");
  try {
    Deno.env.set("TMPDIR", own);
    const task = corpus.tasks[0]!;
    const execution = await runTrustedRetiredCandidate(
      root,
      task,
      task.migrated,
    );
    if (
      scoreRetiredExecution(task, task.migrated, execution).correct !== true
    ) {
      throw new Error(execution.stdout + execution.stderr);
    }
  } finally {
    if (previous === undefined) Deno.env.delete("TMPDIR");
    else Deno.env.set("TMPDIR", previous);
    await Deno.remove(own, { recursive: true });
  }
});

Deno.test("unreadable candidate configuration cannot receive a clean verdict", async () => {
  const task = corpus.tasks[0]!;
  for (const config of ['{"enabled":true}', "{"]) {
    const files = { ...task.migrated, "extra.json": config };
    const execution = await runTrustedRetiredCandidate(root, task, files);
    const score = scoreRetiredExecution(task, files, execution);
    const expected = config === "{" ? ["build"] : [];
    if (JSON.stringify(score.failures) !== JSON.stringify(expected)) {
      throw new Error(JSON.stringify(score));
    }
    if (
      config === "{" &&
      !score.findings.some((f) => f.kind === "unreadable-config")
    ) {
      throw new Error("missing configuration parse failure");
    }
  }
});

for (const specifier of ["./link.ts", "./missing/../link.ts"]) {
  Deno.test(`module graph refuses an escaping symlink: ${specifier}`, async () => {
    const task = corpus.tasks[0]!;
    for (const outside of [false, true]) {
      const files = {
        ...task.migrated,
        "app.ts": `import "${specifier}";\n${task.migrated["app.ts"]}`,
      };
      const dir = await createEvalFixture({
        root,
        language: "typescript",
        source: JSON.stringify({ files }),
        exercise: { kind: "retired-paths", taskId: task.id },
      });
      try {
        const external = `${dir}/external.ts`;
        await Deno.writeTextFile(external, "export const marker = 1;\n", {
          createNew: true,
        });
        await Deno.symlink(
          outside ? external : `${dir}/candidate/balance.ts`,
          `${dir}/candidate/link.ts`,
        );
        const result = await defaultCommandRunner(
          Deno.execPath(),
          trustedRetiredArgs(dir),
          dir,
        );
        const score = scoreRetiredExecution(task, files, {
          ...result,
          elapsedMs: 0,
          isolation: {
            status: "trusted-fixture",
            runtime: "trusted-host-fixture",
            image: "none",
            imageDigest: null,
            detail: "reviewed negative control",
          },
        });
        if (
          JSON.stringify(score.failures) !==
            JSON.stringify(outside ? ["build"] : [])
        ) throw new Error(result.stdout + result.stderr);
        if (score.results.behaviour !== true) {
          throw new Error("fixture stopped before module-graph validation");
        }
        if (
          outside &&
          !result.stdout.includes("module graph leaves the supplied project")
        ) throw new Error("wrong refusal cause");
        if (
          await Deno.readTextFile(external) !== "export const marker = 1;\n"
        ) throw new Error("external fixture was changed");
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    }
  });
}
