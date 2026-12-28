import { assertEquals, assertRejects } from "@std/assert";
import {
  assignments,
  classify,
  compare,
  judge,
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
    ]),
    [{
      model: base.model,
      effort: "medium",
      planned: 4,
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
  assertEquals(summarise(report.outcomes), report.summary);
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
