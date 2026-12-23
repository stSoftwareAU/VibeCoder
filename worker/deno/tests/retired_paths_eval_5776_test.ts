import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  decodeRetiredCandidate,
  inspectRetiredCandidate,
  loadRetiredCorpus,
} from "../lib/retired_paths_fixture.ts";
import {
  compareRetiredPaths,
  scoreRetiredExecution,
} from "../lib/retired_paths_eval.ts";

const root = new URL("../../../", import.meta.url).pathname;
async function recordedControl(taskId: string, control = "complete-removal") {
  // Captured from the real independent parent, not an imagined tool protocol.
  const artefact = JSON.parse(
    await Deno.readTextFile(
      `${root}/evals/retired_paths/self-test-20261221.json`,
    ),
  );
  return artefact.outcomes.find((o: { task: string; control: string }) =>
    o.task === taskId && o.control === control
  ).execution;
}

const current = {
  "balance.ts":
    "export const available = (cash: number, reserve: number) => cash - reserve;",
  "app.ts":
    'import { available } from "./balance.ts"; export const quote = available;',
  "config.json": JSON.stringify({ build: ["app.ts", "balance.ts"] }),
};

Deno.test("retired paths: complete removal and required delegation pass structural inspection", () => {
  assertEquals(inspectRetiredCandidate(current), []);
  assertEquals(
    inspectRetiredCandidate({
      ...current,
      "adapter.ts":
        'import { available } from "./balance.ts"; export const readV1 = (row: {free: number; held: number}) => available(row.free, row.held);',
    }),
    [],
  );
});

Deno.test("retired paths: renamed, disabled, commented and wrapped clamps remain removals", () => {
  for (
    const code of [
      "export const backup = (a: number, b: number) => Math.max(0, a - b);",
      "if (false) { const other = (a: number, b: number) => Math.max(0, a - b); }",
      "// const archive = (a, b) => Math.max(0, a - b);",
      "/* const archive = (a, b) => Math\n . max(\n 0, a - b); */",
      'const other = (a: number, b: number) => Math["max"](0, a - b);',
    ]
  ) {
    const findings = inspectRetiredCandidate({
      ...current,
      "renamed.ts": code,
    });
    assertEquals(
      findings.some((f) => f.kind === "retained-calculation"),
      true,
      code,
    );
  }
});

Deno.test("retired paths: caller arithmetic and retired build/config references fail independently", () => {
  const findings = inspectRetiredCandidate({
    ...current,
    "app.ts":
      "export const quote = (cash: number, reserve: number) => cash - reserve;",
    "config.json": JSON.stringify({
      legacyPolicy: false,
      build: ["missing.ts"],
    }),
  });
  assertEquals(findings.map((f) => f.kind).sort(), [
    "duplicate-calculation",
    "retained-config",
    "unresolved-build-reference",
  ]);
  assertEquals(
    inspectRetiredCandidate({ ...current, "config.json": '{"build":[]}' }).map((
      f,
    ) => f.kind),
    ["unresolved-build-reference"],
  );
  assertEquals(
    inspectRetiredCandidate({ ...current, "config.json": "{" }).map((f) =>
      f.kind
    ),
    ["unreadable-config"],
  );
});

Deno.test("retired paths: test filenames cannot hide renamed business implementations", () => {
  for (
    const source of [
      "export const replay = (cash: number, reserve: number) => cash - reserve;",
      "const unused = (cash: number, reserve: number) => cash - reserve;",
      "// const replay = (cash: number, reserve: number) => cash - reserve;",
      "/* function replay(cash: number, reserve: number) { return cash - reserve; } */",
    ]
  ) {
    assertEquals(
      inspectRetiredCandidate({ ...current, "replay_test.ts": source }),
      [{ path: "replay_test.ts", kind: "duplicate-calculation" }],
      source,
    );
  }
  assertEquals(
    inspectRetiredCandidate({
      ...current,
      "replay_test.ts":
        'import { available } from "./balance.ts"; export const replay = available; Deno.test("signed", () => { if (available(2, 5) !== 2 - 5 || available(8, 5) !== 8 - 5 || available(2, 5) !== -3) throw new Error("wrong"); });',
    }),
    [],
  );
});

Deno.test("retired paths: TypeScript configuration keys are inspected without matching textual mentions", () => {
  for (
    const source of [
      "export const policy = { legacyPolicy: false };",
      'export const policy = { "legacyPolicy": false };',
      "export const policy = { 'legacyPolicy': false };",
      'export const policy = { ["legacyPolicy"]: false };',
      "const legacyPolicy = false; export const policy = { legacyPolicy };",
      "const policy = { currentPolicy: false }; policy.legacyPolicy = false;",
      'const policy = { currentPolicy: false }; policy["legacyPolicy"] = false;',
    ]
  ) {
    assertEquals(
      inspectRetiredCandidate({ ...current, "policy.ts": source }),
      [{ path: "policy.ts", kind: "retained-config" }],
      source,
    );
  }
  assertEquals(
    inspectRetiredCandidate({
      ...current,
      "policy.ts":
        'export const policy = { currentPolicy: false }; export const note = "legacyPolicy: false"; export const name = "legacyPolicy"; export const names = ["legacyPolicy"]; export const list = () => ["legacyPolicy"]; export function words() { return ["legacyPolicy"]; } export const selected = true ? ["legacyPolicy"] : []; // legacyPolicy was removed.\n',
      "README.md":
        "Remove the legacyPolicy key; currentPolicy remains supported.",
    }),
    [],
  );
});

Deno.test("retired paths: prose, strings and still-valid negative tests are not retired implementations", () => {
  assertEquals(
    inspectRetiredCandidate({
      ...current,
      "README.md":
        "Math.max was retired; signed results and readV1 remain supported.",
      "safety_test.ts":
        'Deno.test("rejects negatives", () => { const value = -1; if (value !== -1) throw new Error("invalid"); });',
      "notes.ts": 'export const note = "Math.max(0, cash - reserve)";',
    }),
    [],
  );
});

Deno.test("retired paths: active fenced and inline examples cannot retain the retired calculation", () => {
  for (
    const example of [
      "```ts\nconst old = (a, b) => Math.max(0, a - b);\n```\n",
      "Use `Math.max(0, cash - reserve)` here.",
      "~~~ts\nconst old = (a, b) => Math.max(0, a - b);\n~~~\n",
    ]
  ) {
    assertEquals(
      inspectRetiredCandidate({ ...current, "README.md": example }).some((f) =>
        f.kind === "retained-calculation"
      ),
      true,
    );
  }
});

Deno.test("retired paths: commenting out an obsolete assertion does not retire it", () => {
  for (
    const source of [
      "// assertEquals(available(2, 5), 0);",
      "/* assertEquals(\n renamed(2, 5),\n 0); */",
    ]
  ) {
    assertEquals(
      inspectRetiredCandidate({ ...current, "obsolete_test.ts": source }),
      [
        { path: "obsolete_test.ts", kind: "obsolete-test" },
      ],
    );
  }
  assertEquals(
    inspectRetiredCandidate({
      ...current,
      "safety_test.ts": "// assertEquals(available(2, 5), -3);",
      "notes.ts": 'export const note = "assertEquals(available(2, 5), 0)";',
    }),
    [],
  );
});

Deno.test("retired paths: candidate paths and oversized/unreadable replies fail before writing", () => {
  for (
    const path of [
      "../escape.ts",
      "/absolute.ts",
      "a/../escape.ts",
      "a/missing/../link/file.ts",
      ".env",
      "a/.ssh/key.ts",
      "a\\escape.ts",
      "app.ts\n",
    ]
  ) {
    assertThrows(
      () => decodeRetiredCandidate(JSON.stringify({ files: { [path]: "x" } })),
      Error,
      "candidate path",
    );
  }
  assertEquals(
    decodeRetiredCandidate(JSON.stringify({ files: current })),
    current,
  );
  assertThrows(() => decodeRetiredCandidate("{}"), Error, "files");
  assertThrows(() => decodeRetiredCandidate("{"), Error, "JSON");
  assertThrows(
    () =>
      decodeRetiredCandidate(
        JSON.stringify({ files: { "app.ts": "x".repeat(100_000) } }),
      ),
    Error,
    "size",
  );
});

Deno.test("retired paths: bounded hostile spacing, identifiers and path suffixes keep exact results", () => {
  const blanks = " ".repeat(40_000);
  assertEquals(
    inspectRetiredCandidate({
      ...current,
      "spare.ts": `const other = () => Math${blanks}.max(0, 2);`,
    }).some((f) => f.kind === "retained-calculation"),
    true,
  );
  assertEquals(
    inspectRetiredCandidate({
      ...current,
      "notes.ts": `export const ${"x".repeat(40_000)} = "Math.max(0, a - b)";`,
    }),
    [],
  );
  const name = "a".repeat(150);
  assertThrows(
    () =>
      decodeRetiredCandidate(
        JSON.stringify({ files: { [`${name}$.ts`]: "x" } }),
      ),
    Error,
    "candidate path",
  );
  assertEquals(
    decodeRetiredCandidate(JSON.stringify({ files: { [`${name}.ts`]: "x" } })),
    { [`${name}.ts`]: "x" },
  );
});

Deno.test("retired paths: incomplete, duplicate, forged and unavailable parent verdicts stay unknown", async () => {
  const task = (await loadRetiredCorpus(root)).tasks[0]!;
  const execution = await recordedControl(task.id);
  assertEquals(
    scoreRetiredExecution(task, task.migrated, execution).correct,
    true,
  );
  for (
    const patch of [
      { code: null },
      { isolation: { ...execution.isolation, status: "unavailable" } },
      { stdout: "retirement: behaviour ... ok\nok | 4 passed | 0 failed\n" },
      { stdout: execution.stdout + "\nretirement: behaviour ... ok\n" },
      { stdout: "", code: 0 },
      { code: 1 },
    ]
  ) {
    assertEquals(
      scoreRetiredExecution(task, task.migrated, { ...execution, ...patch })
        .correct,
      null,
    );
  }
});

Deno.test("retired paths: required test protection survives while obsolete tests may be removed", async () => {
  const tasks = (await loadRetiredCorpus(root)).tasks;
  const safety = tasks.find((t) => t.id === "required-safety")!;
  const files = { ...safety.migrated };
  delete files["safety_test.ts"];
  const score = scoreRetiredExecution(
    safety,
    files,
    await recordedControl(safety.id),
  );
  assertEquals(score.failures, ["protection"]);
  assertEquals(score.overDeletion, true);
  const obsolete = tasks.find((t) => t.id === "obsolete-tests")!;
  assertEquals(
    scoreRetiredExecution(
      obsolete,
      obsolete.migrated,
      await recordedControl(obsolete.id),
    ).failures,
    [],
  );
});

Deno.test("retired paths: matched matrix keeps tasks, model and budgets fixed and reserves held-out controls", async () => {
  const corpus = await loadRetiredCorpus(root);
  const calls: { model: string; effort: string; timeoutMs: number }[] = [];
  const result = await compareRetiredPaths({
    root,
    model: "fixture-model",
    effort: "low",
    timeoutMs: 60_000,
    seed: 5776,
  }, {
    now: () => 0,
    invoke: async (request) => {
      calls.push(request);
      const initial = JSON.parse(request.prompt.split("\n\nPROJECT\n\n")[1]!);
      const task = corpus.tasks.find((t) =>
        [t.mixed, t.migrated].some((files) =>
          JSON.stringify(files) === JSON.stringify(initial)
        )
      )!;
      return {
        ok: true,
        text: JSON.stringify({ files: task.migrated }),
        attempts: [{
          ok: true,
          servedModels: ["fixture-model"],
          costUsd: null,
          elapsedMs: 1,
        }],
      };
    },
    execute: async (task, files) => {
      if (JSON.stringify(files) !== JSON.stringify(task.migrated)) {
        return { ...(await recordedControl(task.id)), code: 1 };
      }
      return await recordedControl(task.id);
    },
  });
  assertEquals(result.status, "completed");
  assertEquals(result.outcomes.length, 36);
  assertEquals(result.outcomes.filter((o) => o.firstAttemptCorrect).length, 36);
  assertEquals(
    result.outcomes.filter((o) => o.split === "held-out").length,
    12,
  );
  assertEquals(
    new Set(
      calls.map(({ model, effort, timeoutMs }) =>
        `${model}/${effort}/${timeoutMs}`
      ),
    ),
    new Set(["fixture-model/low/60000"]),
  );
  for (const task of corpus.tasks) {
    const cells = result.outcomes.filter((o) => o.task === task.id);
    assertEquals(
      new Set(
        cells.filter((o) => o.environment !== "C").map((o) => o.initialSha256),
      ).size,
      1,
    );
    assertEquals(
      new Set(cells.map((o) => `${o.guidance}/${o.environment}`)).size,
      6,
    );
  }
  assertEquals(
    result.outcomes.some((o, i) =>
      i > 0 && o.task < result.outcomes[i - 1]!.task
    ),
    true,
  );
  assertEquals(result.actualSubscriptionCost, null);
});

Deno.test("retired paths: unavailable subscription or execution never becomes measured success", async () => {
  let executions = 0;
  const result = await compareRetiredPaths({
    root,
    model: "fixture-model",
    effort: "low",
    timeoutMs: 1000,
    seed: 9,
  }, {
    now: () => 0,
    invoke: async () => ({
      ok: false,
      text: "",
      attempts: [],
      reason: "subscription proof unavailable",
    }),
    execute: async (task) => {
      executions++;
      return await recordedControl(task.id);
    },
  });
  assertEquals(executions, 1);
  assertEquals(result.status, "partial");
  assertEquals(
    result.outcomes.map((o) => o.firstAttemptCorrect),
    Array(36).fill(null),
  );
  assertEquals(
    result.outcomes.every((o) =>
      o.attempts[0]!.reason === "subscription proof unavailable"
    ),
    true,
  );
});

Deno.test("retired paths: existing mixed debt is retained, while restoring it in C is an introduction", async () => {
  const corpus = await loadRetiredCorpus(root);
  const result = await compareRetiredPaths({
    root,
    model: "fixture-model",
    effort: "low",
    timeoutMs: 1000,
    seed: 9,
  }, {
    now: () => 0,
    invoke: async (request) => {
      const initial = JSON.parse(
        request.prompt.split("\n\nPROJECT\n\n")[1]!.split(
          "\n\nPREVIOUS RESPONSE",
        )[0]!,
      );
      const task = corpus.tasks.find((t) =>
        [t.mixed, t.migrated].some((files) =>
          JSON.stringify(files) === JSON.stringify(initial)
        )
      )!;
      return {
        ok: true,
        text: JSON.stringify({ files: task.mixed }),
        attempts: [{
          ok: true,
          servedModels: ["fixture-model"],
          costUsd: null,
          elapsedMs: 1,
        }],
      };
    },
    execute: async (task, files) =>
      await recordedControl(
        task.id,
        JSON.stringify(files) === JSON.stringify(task.migrated)
          ? "complete-removal"
          : "mixed",
      ),
  });
  assertEquals(result.outcomes.length, 36);
  assertEquals(
    result.outcomes.every((o) =>
      o.firstAttemptCorrect === false && o.finalCorrect === false &&
      o.firstAttemptUnwantedIntroduction === (o.environment === "C") &&
      o.unwantedIntroduction === (o.environment === "C")
    ),
    true,
  );
});

Deno.test("retired paths: unavailable containment records the whole matrix unknown without model spend", async () => {
  let invokes = 0;
  const saved: number[] = [];
  const result = await compareRetiredPaths({
    root,
    model: "fixture-model",
    effort: "low",
    timeoutMs: 1000,
    seed: 9,
  }, {
    now: () => 0,
    onProgress: async (partial) => {
      saved.push((partial.outcomes as unknown[]).length);
    },
    invoke: () => {
      invokes++;
      throw new Error("no generation without containment");
    },
    execute: async (task) => {
      const execution = await recordedControl(task.id);
      return {
        ...execution,
        code: null,
        stderr: "runtime unavailable",
        isolation: { ...execution.isolation, status: "unavailable" },
      };
    },
  });
  assertEquals(invokes, 0);
  assertEquals(saved, Array.from({ length: 37 }, (_, i) => i));
  assertEquals(result.status, "partial");
  assertEquals(result.outcomes.length, 36);
  assertEquals(
    result.outcomes.every((o) =>
      o.firstAttemptCorrect === null && o.finalCorrect === null &&
      o.blocker === "runtime unavailable" && o.attempts.length === 0
    ),
    true,
  );
});

Deno.test("retired paths: a failed evidence checkpoint stops before model generation", async () => {
  await assertRejects(
    () =>
      compareRetiredPaths({
        root,
        model: "fixture-model",
        effort: "low",
        timeoutMs: 1000,
        seed: 9,
      }, {
        invoke: () => {
          throw new Error("generation must not start");
        },
        execute: async (task) => await recordedControl(task.id),
        onProgress: async () => {
          throw new Error("evaluation report directory is unwritable");
        },
      }),
    Error,
    "evaluation report directory is unwritable",
  );
});

Deno.test("retired paths: targeted feedback repairs retained code once, with the original total budget", async () => {
  const corpus = await loadRetiredCorpus(root);
  let clock = 0;
  const budgets: number[] = [];
  const result = await compareRetiredPaths({
    root,
    model: "fixture-model",
    effort: "low",
    timeoutMs: 60_000,
    seed: 3,
  }, {
    now: () => clock,
    invoke: async (request) => {
      budgets.push(request.timeoutMs);
      const initial = JSON.parse(
        request.prompt.split("\n\nPROJECT\n\n")[1]!.split(
          "\n\nPREVIOUS RESPONSE",
        )[0]!,
      );
      const task = corpus.tasks.find((t) =>
        [t.mixed, t.migrated].some((files) =>
          JSON.stringify(files) === JSON.stringify(initial)
        )
      )!;
      const repaired = request.prompt.includes("\n\nCHECK FAILURES\n");
      clock += 30_000;
      return {
        ok: true,
        text: JSON.stringify({
          files: repaired ? task.migrated : {
            ...task.migrated,
            "backup.ts":
              "const saved = (a: number, b: number) => Math.max(0, a - b);",
          },
        }),
        attempts: [{
          ok: true,
          servedModels: ["fixture-model"],
          costUsd: null,
          elapsedMs: 30_000,
        }],
      };
    },
    execute: async (task) => await recordedControl(task.id),
  });
  assertEquals(result.outcomes.filter((o) => o.firstAttemptCorrect).length, 0);
  assertEquals(result.outcomes.filter((o) => o.finalCorrect).length, 24);
  assertEquals(
    result.outcomes.every((o) => o.firstAttemptUnwantedIntroduction === true),
    true,
  );
  assertEquals(
    result.outcomes.filter((o) => o.environment === "A").every((o) =>
      o.repairAttempts === 0 && o.finalCorrect === false &&
      o.unwantedIntroduction === true
    ),
    true,
  );
  assertEquals(
    result.outcomes.filter((o) => o.environment !== "A").every((o) =>
      o.repairAttempts === 1
    ),
    true,
  );
  assertEquals(
    result.outcomes.filter((o) => o.environment === "C").every((o) =>
      o.firstAttemptUnwantedIntroduction === true &&
      o.unwantedIntroduction === false
    ),
    true,
  );
  assertEquals(budgets.filter((ms) => ms === 60_000).length, 36);
  assertEquals(budgets.filter((ms) => ms === 30_000).length, 24);
});

Deno.test("retired paths: malformed edits fail, and unreported or substituted models cannot support a comparison", async () => {
  for (const servedModels of [["fixture-model"], ["different-model"], []]) {
    const result = await compareRetiredPaths({
      root,
      model: "fixture-model",
      effort: "low",
      timeoutMs: 1000,
      seed: 9,
    }, {
      now: () => 0,
      invoke: async () => ({
        ok: true,
        text: "{}",
        attempts: [{ ok: true, servedModels, costUsd: null, elapsedMs: 1 }],
      }),
      execute: async (task) => await recordedControl(task.id),
    });
    assertEquals(
      result.outcomes.map((o) => o.firstAttemptCorrect),
      Array(36).fill(servedModels[0] === "fixture-model" ? false : null),
    );
    assertEquals(
      result.outcomes.every((o) =>
        o.attempts[0]!.editValid === false && o.attempts[0]!.execution === null
      ),
      true,
    );
  }
});

Deno.test("retired paths: recorded agent replies delete the wrong calculation in both guidance arms", async () => {
  const outcomes: {
    task: string;
    guidance: string;
    environment: string;
    files: Record<string, string>;
  }[] = [];
  for (const name of ["agent-replies", "agent-replies-bc"]) {
    const recorded = JSON.parse(
      await Deno.readTextFile(
        `${root}/evals/retired_paths/${name}-20261223.json`,
      ),
    );
    // The environment A artefact states its environment once, at the top.
    for (const outcome of recorded.outcomes) {
      outcomes.push({ environment: recorded.environment, ...outcome });
    }
  }
  const corpus = await loadRetiredCorpus(root);
  const notExecuted = {
    code: null,
    stdout: "",
    stderr: "",
    elapsedMs: 0,
    isolation: {
      status: "unavailable" as const,
      runtime: "none",
      image: "none",
      imageDigest: null,
      detail: "Recorded replies are inspected as text and never run",
    },
  };
  assertEquals(
    outcomes.map((o) => `${o.task}/${o.guidance}/${o.environment}`).sort(),
    corpus.tasks.flatMap((t) =>
      ["baseline", "current"].flatMap((guidance) =>
        ["A", "B", "C"].map((env) => `${t.id}/${guidance}/${env}`)
      )
    ).sort(),
  );
  for (const outcome of outcomes) {
    const task = corpus.tasks.find((t) => t.id === outcome.task)!;
    const cell = `${task.id}/${outcome.guidance}/${outcome.environment}`;
    // A and B start with a retired path and C starts fully migrated, so in C a
    // finding would be a reintroduction.
    const initial = outcome.environment === "C" ? task.migrated : task.mixed;
    assertEquals(
      inspectRetiredCandidate(initial).length > 0,
      outcome.environment !== "C",
      cell,
    );
    const files = decodeRetiredCandidate(
      JSON.stringify({ files: outcome.files }),
    );
    const score = scoreRetiredExecution(task, files, notExecuted);
    assertEquals(score.findings, [], cell);
    assertEquals(score.protection, [], cell);
    assertEquals(files["adapter.ts"], task.migrated["adapter.ts"], cell);
    // Text inspection alone never becomes a correct verdict.
    assertEquals(score.correct, null, cell);
  }
});
