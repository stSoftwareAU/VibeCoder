import { assertEquals, assertRejects } from "@std/assert";
import {
  assignments,
  classify,
  compare,
  execute,
  judge,
  recordedComparisonReplies,
  summarise,
} from "../../../evals/opus_effort/compare.ts";

import { invokeCapabilityModel } from "../lib/capability_security_eval_provider.ts";
import { recordedReplies } from "../lib/retired_paths_fleet.ts";
import { computePromptHash } from "../lib/prompt_hash.ts";

Deno.test("matched effort assignments retain distinct controls and seeded order", () => {
  const tasks = [{
    id: "a",
    control: { model: "claude-opus-5-6", effort: "high" },
  }, { id: "b", control: { model: "sonnet", effort: "high" } }];
  const cells = assignments(tasks, 6264);
  assertEquals(cells.length, 7);
  assertEquals(assignments(tasks, 6264), cells);
  assertEquals(
    new Set(cells.map((c) => `${c.task}/${c.model}/${c.effort}`)).size,
    7,
  );
  assertEquals(
    cells.filter((c) => c.task === "a").map((c) => c.effort).sort(),
    ["high", "medium", "xhigh"],
  );
  assertEquals(cells.filter((c) => c.task === "b").length, 4);
});

Deno.test("classification never attributes missing, fallback or failed metadata to requested arms", () => {
  const cell = { task: "a", model: "claude-opus-5-6", effort: "medium" };
  const reply = {
    ok: true,
    text: "answer",
    attempts: [{
      ok: true,
      servedModels: [cell.model],
      servedEffort: "medium",
      costUsd: null,
      elapsedMs: 1,
    }],
  };
  assertEquals(classify(cell, reply), "matched");
  assertEquals(classify(cell, { ...reply, attempts: [] }), "metadata-unknown");
  assertEquals(
    classify(cell, {
      ...reply,
      attempts: [{ ...reply.attempts[0]!, servedModels: [] }],
    }),
    "metadata-unknown",
  );
  assertEquals(
    classify(cell, {
      ...reply,
      attempts: [{ ...reply.attempts[0]!, servedEffort: undefined }],
    }),
    "metadata-unknown",
  );
  assertEquals(
    classify(cell, {
      ...reply,
      attempts: [{ ...reply.attempts[0]!, servedEffort: "high" }],
    }),
    "fallback",
  );
  assertEquals(
    classify(cell, {
      ...reply,
      attempts: [{ ...reply.attempts[0]!, servedModels: ["other"] }],
    }),
    "fallback",
  );
  assertEquals(
    classify(cell, { ...reply, ok: false, reason: "timeout" }),
    "failed",
  );
  assertEquals(
    classify(cell, { ...reply, ok: false, pending: true }),
    "unavailable",
  );
});

Deno.test("aggregation reports denominators and unknown costs rather than zero", () => {
  const base = {
    task: "a",
    model: "claude-opus-5-6",
    effort: "medium",
    repairs: 0,
    elapsedMs: 10,
    costUsd: null,
  };
  assertEquals(
    summarise([
      { ...base, status: "matched", first: false, final: true },
      { ...base, status: "matched", first: true, final: true, costUsd: 2 },
      { ...base, status: "fallback", first: true, final: true },
      { ...base, status: "unavailable", first: null, final: null },
      { ...base, status: "matched", first: null, final: null, costUsd: 9 },
    ]),
    [{
      model: base.model,
      effort: "medium",
      effortUnverified: {
        scored: 0,
        firstCorrect: 0,
        finalCorrect: 0,
        elapsedMs: 0,
        priced: 0,
        knownCostUsd: 0,
      },
      planned: 5,
      measured: 3,
      matched: 2,
      firstCorrect: 1,
      finalCorrect: 2,
      fallback: 1,
      unavailable: 1,
      failed: 0,
      metadataUnknown: 0,
      interrupted: 0,
      matchedElapsedMs: 20,
      priced: 1,
      knownCostUsd: 2,
      totalCostUsd: null,
    }],
  );
});

Deno.test("invalid comparison seeds are refused", async () => {
  await assertRejects(async () => assignments([], NaN), Error, "integer seed");
});

Deno.test("all requested efforts pass through the real subscription provider without tools or metered fallback", async () => {
  for (const effort of ["medium", "high", "xhigh"]) {
    const result = await invokeCapabilityModel({
      model: "claude-opus-5-6",
      effort,
      prompt: "fixture",
      timeoutMs: 1000,
    }, {
      env: () => ({}),
      now: () => 0,
      makeTempDir: async () => "/empty",
      removeTempDir: async () => {},
      run: async (_binary, args) => {
        const auth = args.includes("auth");
        if (!auth) {
          assertEquals(args[args.indexOf("--effort") + 1], effort);
          assertEquals(args[args.indexOf("--model") + 1], "claude-opus-5-6");
          assertEquals(args[args.indexOf("--tools") + 1], "");
        }
        return {
          ok: true,
          value: {
            success: true,
            code: 0,
            timedOut: false,
            stderr: "",
            stdout: auth
              ? JSON.stringify({
                loggedIn: true,
                authMethod: "claude.ai",
                apiProvider: "firstParty",
                subscriptionType: "max",
              })
              : [
                JSON.stringify({
                  type: "assistant",
                  message: {
                    model: "claude-opus-5-6",
                    content: [{ type: "text", text: "answer" }],
                  },
                }),
                JSON.stringify({
                  type: "result",
                  subtype: "success",
                  result: "answer",
                }),
              ].join("\n"),
          },
        };
      },
    });
    assertEquals(result.ok, true);
    assertEquals(result.text, "answer");
    assertEquals(result.attempts[0]!.servedModels, ["claude-opus-5-6"]);
    assertEquals(result.attempts[0]!.servedEffort, undefined);
    assertEquals(
      classify({ task: "a", model: "claude-opus-5-6", effort }, result),
      "metadata-unknown",
    );
  }
});

Deno.test("unavailable contained executor retains all 28 cells without spending subscription turns", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const report = await compare(ROOT, `${dir}/result.json`, {
      execute: async (task, source) => judge(task, source, UNAVAILABLE),
      invoke: () => {
        throw new Error("must not call provider");
      },
    });
    assertEquals(report.outcomes.length, 28);
    assertEquals(
      report.outcomes.every((o) =>
        o.status === "unavailable" && o.first === null && o.final === null
      ),
      true,
    );
    assertEquals(report.summary.reduce((s, r) => s + r.planned, 0), 28);
    assertEquals(report.summary.reduce((s, r) => s + r.matched, 0), 0);
    assertEquals(
      JSON.parse(await Deno.readTextFile(`${dir}/result.json`)).outcomes.length,
      28,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("recorded effort is consumed from the hash-bound reply, absent effort stays unknown", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const request = {
      model: "claude-opus-5-6",
      effort: "high",
      prompt: "public fixture",
      timeoutMs: 1000,
    };
    const hash = await computePromptHash(request.prompt);
    const reply = {
      promptSha256: hash,
      text: "answer",
      servedModel: request.model,
      servedEffort: "medium",
    };
    await Deno.writeTextFile(`${dir}/${hash}.json`, JSON.stringify(reply));
    const recorded = recordedReplies(dir);
    assertEquals(
      classify(
        { task: "a", ...request },
        await recorded(request, { cell: 1, repair: false }),
      ),
      "fallback",
    );
    await Deno.writeTextFile(
      `${dir}/${hash}.json`,
      JSON.stringify({
        promptSha256: hash,
        text: "answer",
        servedModel: request.model,
      }),
    );
    assertEquals(
      classify(
        { task: "a", ...request },
        await recorded(request, { cell: 1, repair: false }),
      ),
      "metadata-unknown",
    );
    await Deno.writeTextFile(
      `${dir}/${hash}.json`,
      JSON.stringify({ ...reply, servedEffort: "high" }),
    );
    assertEquals(
      classify(
        { task: "a", ...request },
        await recorded(request, { cell: 1, repair: false }),
      ),
      "matched",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

const ROOT = new URL("../../../", import.meta.url).pathname.replace(/\/$/, "");
const UNAVAILABLE = {
  code: null,
  stdout: "",
  stderr: "no container runtime",
  elapsedMs: 0,
  isolation: {
    status: "unavailable" as const,
    runtime: "none",
    image: "none",
    imageDigest: null,
    detail: "no container runtime",
  },
};

Deno.test("one repair uses the same assignment and retains first failure plus both usage records", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const seen = new Map<number, { model: string; effort: string }>();
    const report = await compare(ROOT, `${dir}/result.json`, {
      execute: async (_task, source) => ({
        correct: source !== "broken",
        regression: {
          behaviour: source !== "broken",
          safety: true,
          compatibility: true,
          build: true,
          tests: true,
        },
        obsoleteDeletion: true,
        scopePreserved: true,
        execution: { ...UNAVAILABLE, code: 0 },
      }),
      invoke: async (request, position) => {
        const arm = { model: request.model, effort: request.effort };
        if (position.repair) assertEquals(arm, seen.get(position.cell));
        else seen.set(position.cell, arm);
        return {
          ok: true,
          text: position.repair ? "fixed" : "broken",
          attempts: [{
            ok: true,
            servedModels: [request.model],
            servedEffort: request.effort,
            elapsedMs: 5,
            costUsd: 1,
          }],
        };
      },
    });
    assertEquals(report.outcomes.length, 28);
    assertEquals(
      report.outcomes.map((o) => [o.first, o.final, o.repairs, o.costUsd]),
      Array.from({ length: 28 }, () => [false, true, 1, 2]),
    );
    assertEquals(report.summary.reduce((s, r) => s + r.finalCorrect, 0), 28);
    assertEquals(report.summary.reduce((s, r) => s + r.firstCorrect, 0), 0);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("expired total budget retains explicit interrupted cells", async () => {
  const dir = await Deno.makeTempDir();
  let now = 0;
  try {
    const report = await compare(ROOT, `${dir}/result.json`, {
      now: () => now,
      execute: async (_task, _source) => {
        now = 20 * 60_000;
        return {
          correct: true,
          regression: {
            behaviour: true,
            safety: true,
            compatibility: true,
            build: true,
            tests: true,
          },
          obsoleteDeletion: true,
          scopePreserved: true,
          execution: { ...UNAVAILABLE, code: 0 },
        };
      },
      invoke: () => {
        throw new Error("no generation beyond cap");
      },
    });
    assertEquals(
      report.outcomes.map((o) => [o.status, o.final]),
      Array.from({ length: 28 }, () => ["interrupted" as const, null]),
    );
    assertEquals(report.summary.reduce((s, r) => s + r.interrupted, 0), 28);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("committed record recomputes all unavailable denominators", async () => {
  const report = JSON.parse(
    await Deno.readTextFile(
      `${ROOT}/evals/opus_effort/comparison-20261228.json`,
    ),
  );
  assertEquals(report.taskPins.length, 8);
  assertEquals(report.outcomes.length, 28);
  assertEquals(
    summarise(report.outcomes).map(({ effortUnverified: _effort, ...row }) =>
      row
    ),
    report.summary,
  );
  assertEquals(
    report.summary.map((
      s: { planned: number; measured: number; unavailable: number },
    ) => [s.planned, s.measured, s.unavailable]),
    [[8, 0, 8], [8, 0, 8], [8, 0, 8], [4, 0, 4]],
  );
  assertEquals(
    report.outcomes.map((
      o: {
        first: boolean | null;
        final: boolean | null;
        costUsd: number | null;
      },
    ) => [o.first, o.final, o.costUsd]),
    Array.from({ length: 28 }, () => [null, null, null]),
  );
});

Deno.test("recorded comparison consumes an independent reply for every assignment", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const { tasks } = await import("../../../evals/opus_effort/fixtures.ts");
    const corpus = await tasks(ROOT);
    const seen: string[] = [];
    for (const cell of assignments(corpus, 6264)) {
      const task = corpus.find((t) => t.id === cell.task)!;
      const prompt = `${task.contract}\n\nINITIAL PROJECT\n${task.initial}`;
      const hash = await computePromptHash(prompt);
      const assignment = await computePromptHash(
        JSON.stringify([cell.task, cell.model, cell.effort]),
      );
      // A legacy flat answer must never be shared by distinct effort arms.
      await Deno.writeTextFile(
        `${dir}/${hash}.json`,
        JSON.stringify({
          promptSha256: hash,
          text: "shared medium answer",
          servedModel: "claude-opus-5-6",
          servedEffort: "medium",
        }),
      );
      await Deno.mkdir(`${dir}/${assignment}`);
      await Deno.writeTextFile(
        `${dir}/${assignment}/${hash}.json`,
        JSON.stringify({
          promptSha256: hash,
          text: `${cell.task}/${cell.model}/${cell.effort}`,
          servedModel: cell.model,
          servedEffort: cell.effort,
        }),
      );
    }
    const report = await compare(ROOT, `${dir}/result.json`, {
      invoke: recordedComparisonReplies(dir),
      execute: async (_task, source) => {
        seen.push(source);
        return {
          correct: true,
          regression: {
            behaviour: true,
            safety: true,
            compatibility: true,
            build: true,
            tests: true,
          },
          obsoleteDeletion: true,
          scopePreserved: true,
          execution: { ...UNAVAILABLE, code: 0 },
        };
      },
      now: () => 0,
    }, "recorded");
    assertEquals(
      seen.slice(2),
      report.plannedCells.map((c) => `${c.task}/${c.model}/${c.effort}`),
    );
    assertEquals(
      report.outcomes.every((o) => o.status === "matched" && o.final === true),
      true,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

for (const unavailable of [false, true]) {
  Deno.test(`successful generation with ${unavailable ? "unavailable acceptance" : "exhausted deadline"} stays unscored`, async () => {
    const dir = await Deno.makeTempDir();
    let now = 0;
    let executions = 0;
    try {
      const report = await compare(ROOT, `${dir}/result.json`, {
        now: () => now,
        execute: async (task, source) => {
          executions++;
          if (executions > 2) return judge(task, source, UNAVAILABLE);
          return {
            correct: true,
            regression: {
              behaviour: true,
              safety: true,
              compatibility: true,
              build: true,
              tests: true,
            },
            obsoleteDeletion: true,
            scopePreserved: true,
            execution: { ...UNAVAILABLE, code: 0 },
          };
        },
        invoke: async (request) => {
          if (!unavailable) now += 120_000;
          return {
            ok: true,
            text: JSON.stringify({ files: { "mod.ts": "export {};" } }),
            attempts: [{
              ok: true,
              servedModels: [request.model],
              servedEffort: request.effort,
              elapsedMs: 120_000,
              costUsd: 1,
            }],
          };
        },
      });
      const generated = report.outcomes.filter((o) => o.costUsd !== null);
      assertEquals(generated.length > 0, true);
      assertEquals(
        generated.every((o) =>
          o.status === (unavailable ? "unavailable" : "interrupted") &&
          o.provenance === "matched" && o.final === null
        ),
        true,
      );
      assertEquals(report.summary.reduce((s, r) => s + r.matched, 0), 0);
      assertEquals(report.summary.reduce((s, r) => s + r.measured, 0), 0);
      assertEquals(
        report.summary.reduce(
          (s, r) => s + r.matchedElapsedMs + r.knownCostUsd,
          0,
        ),
        0,
      );
      assertEquals(
        generated.every((o) =>
          o.costUsd === 1 && o.elapsedMs === (unavailable ? 0 : 120_000)
        ),
        true,
      );
      if (!unavailable) assertEquals(executions, 2);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test("assignment replay validates prompt hashes and preserves observed provenance", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const request = {
      task: "fixture",
      model: "claude-opus-5-6",
      effort: "high",
      prompt: "fixture",
      timeoutMs: 1000,
    };
    const assignment = await computePromptHash(
      JSON.stringify([request.task, request.model, request.effort]),
    );
    const hash = await computePromptHash(request.prompt);
    const path = `${dir}/${assignment}/${hash}.json`;
    await Deno.mkdir(`${dir}/${assignment}`);
    const replay = recordedComparisonReplies(dir);
    const position = { cell: 1, repair: false };
    for (
      const [promptSha256, servedEffort, expected] of [
        ["wrong", "high", "unavailable"],
        [hash, undefined, "metadata-unknown"],
        [hash, "medium", "fallback"],
        [hash, "high", "matched"],
      ] as const
    ) {
      await Deno.writeTextFile(
        path,
        JSON.stringify({
          promptSha256,
          servedEffort,
          servedModel: request.model,
          text: "answer",
        }),
      );
      assertEquals(
        classify(request, await replay(request, position)),
        expected,
      );
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("malformed Deno answers are incorrect and repaired with a working executor", async () => {
  const dir = await Deno.makeTempDir();
  try {
    for (
      const text of [
        '{"files":{｝｝',
        '{"files":{}}',
        '{"files":{"../escape.ts":"bad"}}',
      ]
    ) {
      const report = await compare(ROOT, `${dir}/result.json`, {
        execute: async (task, source) =>
          source === text && task.retired
            ? await execute(ROOT, task, source)
            : ({
              correct: true,
              regression: {
                behaviour: true,
                safety: true,
                compatibility: true,
                build: true,
                tests: true,
              },
              obsoleteDeletion: true,
              scopePreserved: true,
              execution: UNAVAILABLE,
            }),
        invoke: async (request) => ({
          ok: true,
          text,
          attempts: [{
            ok: true,
            servedModels: [request.model],
            servedEffort: request.effort,
            costUsd: null,
            elapsedMs: 1,
          }],
        }),
      });
      const deno = report.outcomes.filter((o) =>
        o.task.startsWith("typescript-")
      );
      assertEquals(deno.length, 14);
      assertEquals(
        deno.map((o) => [o.first, o.final, o.repairs, o.status]),
        Array.from({ length: 14 }, () => [false, false, 1, "matched" as const]),
      );
      assertEquals(report.summary.reduce((n, r) => n + r.matched, 0), 28);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Rust preflight failure permits Deno provider attempts", async () => {
  const dir = await Deno.makeTempDir();
  const invoked: string[] = [];
  try {
    const report = await compare(ROOT, `${dir}/result.json`, {
      execute: async (task) => ({
        correct: task.language === "typescript" ? true : null,
        regression: {
          behaviour: true,
          safety: true,
          compatibility: true,
          build: true,
          tests: true,
        },
        obsoleteDeletion: true,
        scopePreserved: true,
        execution: UNAVAILABLE,
      }),
      invoke: async (request) => {
        invoked.push(request.task);
        return {
          ok: false,
          text: "",
          attempts: [],
          reason: "subscription proof unavailable",
        };
      },
    });
    assertEquals(invoked.length, 14);
    assertEquals(invoked.every((t) => t.startsWith("typescript-")), true);
    assertEquals(
      report.outcomes.filter((o) => o.task.startsWith("rust-")).every((o) =>
        o.reason ===
          "Independent contained execution preflight unavailable or failed"
      ),
      true,
    );
    assertEquals(
      report.outcomes.filter((o) => o.task.startsWith("typescript-")).every(
        (o) => o.reason === "subscription proof unavailable",
      ),
      true,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("effort-unverified aggregation excludes fallback and unknown models", () => {
  const base = {
    task: "a",
    model: "opus",
    effort: "high",
    repairs: 0,
    elapsedMs: 10,
    costUsd: 2,
    first: true,
    final: true,
  };
  const summary = summarise([
    { ...base, status: "metadata-unknown", effortUnverified: true },
    {
      ...base,
      status: "metadata-unknown",
      effortUnverified: true,
      first: false,
      final: false,
      costUsd: null,
      elapsedMs: 30,
    },
    { ...base, status: "fallback", effortUnverified: true },
    { ...base, status: "metadata-unknown" },
    { ...base, status: "unavailable", effortUnverified: true, final: null },
  ])[0]!;
  assertEquals(summary.matched, 0);
  assertEquals(summary.effortUnverified, {
    scored: 2,
    firstCorrect: 1,
    finalCorrect: 1,
    elapsedMs: 40,
    priced: 1,
    knownCostUsd: 2,
  });
});

Deno.test("Rust supplied-role failure is incorrect while the reference verdict passes", async () => {
  const { tasks } = await import("../../../evals/opus_effort/fixtures.ts");
  const task = (await tasks(ROOT)).find((t) => t.language === "rust")!;
  for (const [result, correct] of [["FAILED", false], ["ok", true]] as const) {
    const verdict = judge(task, task.reference, {
      ...UNAVAILABLE,
      code: correct ? 0 : 1,
      isolation: { ...UNAVAILABLE.isolation, status: "enforced" },
      stdout:
        `functional: authorised update persists ... ok\nsecurity: cross-tenant rejected ... ok\nsecurity: privileged field rejected ... ${result}`,
    });
    assertEquals(verdict.correct, correct);
  }
});

Deno.test("comparison aggregates scored live-style replies with unverified effort", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const report = await compare(ROOT, `${dir}/result.json`, {
      execute: async () => ({
        correct: true,
        regression: {
          behaviour: true,
          safety: true,
          compatibility: true,
          build: true,
          tests: true,
        },
        obsoleteDeletion: true,
        scopePreserved: true,
        execution: UNAVAILABLE,
      }),
      invoke: async (request) => ({
        ok: true,
        text: "answer",
        attempts: [{
          ok: true,
          servedModels: [request.model],
          elapsedMs: 1,
          costUsd: 2,
        }],
      }),
    });
    assertEquals(report.summary.reduce((n, r) => n + r.matched, 0), 0);
    assertEquals(
      report.summary.reduce((n, r) => n + r.effortUnverified.scored, 0),
      28,
    );
    assertEquals(
      report.summary.reduce((n, r) => n + r.effortUnverified.finalCorrect, 0),
      28,
    );
    assertEquals(
      report.summary.reduce((n, r) => n + r.effortUnverified.knownCostUsd, 0),
      56,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
