/** The in-fleet retired-path comparison (Issue #6184): no model, no runtime. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { computePromptHash } from "../lib/prompt_hash.ts";
import {
  compareRetiredPaths,
  type RetiredExecute,
} from "../lib/retired_paths_eval.ts";
import {
  inContainerExecutor,
  recordedReplies,
} from "../lib/retired_paths_fleet.ts";
import { loadRetiredCorpus } from "../lib/retired_paths_fixture.ts";

const root = new URL("../../../", import.meta.url).pathname;
const MODEL = "claude-fixture-1";
const corpus = await loadRetiredCorpus(root);
const selfTest = JSON.parse(
  await Deno.readTextFile(
    `${root}/evals/retired_paths/self-test-20261221.json`,
  ),
);

/** Real parent output for the two project states the tests reply with. */
const execute: RetiredExecute = (task, files) => {
  const control = JSON.stringify(files) === JSON.stringify(task.migrated)
    ? "complete-removal"
    : "mixed";
  return Promise.resolve(
    selfTest.outcomes.find((o: { task: string; control: string }) =>
      o.task === task.id && o.control === control
    ).execution,
  );
};

const compare = (dir: string, run: RetiredExecute = execute) =>
  compareRetiredPaths(
    { root, model: MODEL, effort: "low", timeoutMs: 60_000, seed: 5776 },
    { invoke: recordedReplies(dir), recorded: true, execute: run },
  );

async function withDir(fn: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "retired-replies-" });
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const promptFiles = async (dir: string) =>
  (await Array.fromAsync(Deno.readDir(dir))).map((e) => e.name)
    .filter((name) => name.startsWith("prompt-")).sort();

/** Record a reply to one written prompt: the task's mixed or migrated files. */
async function answer(
  dir: string,
  name: string,
  state: "mixed" | "migrated",
  fields: Record<string, unknown> = { servedModel: MODEL },
) {
  const prompt = await Deno.readTextFile(`${dir}/${name}`);
  const task = corpus.tasks.find((t) => prompt.includes(t.contract))!;
  const promptSha256 = await computePromptHash(prompt);
  await Deno.writeTextFile(
    `${dir}/${promptSha256}.json`,
    JSON.stringify({
      promptSha256,
      text: JSON.stringify({ files: task[state] }),
      ...fields,
    }),
  );
}

Deno.test("in-container executor: without the launch plan's marker nothing runs, no prompt is written and all 36 cells are unknown", async () => {
  for (const runtimeKind of [undefined, "", "true", "Docker"]) {
    await withDir(async (dir) => {
      const result = await compare(
        dir,
        inContainerExecutor({ root, runtimeKind }),
      );
      assertEquals(await promptFiles(dir), []);
      assertEquals(result.preflight.isolation.status, "unavailable");
      assertEquals(result.outcomes.length, 36);
      for (const outcome of result.outcomes) {
        assertEquals(outcome.finalCorrect, null);
        assertEquals(outcome.attempts, []);
        assert(outcome.blocker!.includes("not a fleet worker container"));
      }
    });
  }
});

Deno.test("recorded replies: missing ones write 36 prompts in seeded order and stay pending, and the artefact claims nothing it cannot know", async () => {
  await withDir(async (dir) => {
    const result = await compare(dir);
    const names = await promptFiles(dir);
    assertEquals(
      names.map((name) => name.slice(0, 16)),
      Array.from(
        { length: 36 },
        (_, i) => `prompt-${String(i + 1).padStart(2, "0")}-first-`,
      ),
    );
    for (const [i, outcome] of result.outcomes.entries()) {
      assertEquals([outcome.firstAttemptCorrect, outcome.finalCorrect], [
        null,
        null,
      ]);
      assertEquals(outcome.pending, true);
      assertEquals(outcome.repairAttempts, 0);
      assertEquals(
        names[i],
        `prompt-${String(i + 1).padStart(2, "0")}-first-${
          outcome.attempts[0]!.promptSha256
        }.txt`,
      );
      assertEquals(
        await computePromptHash(await Deno.readTextFile(`${dir}/${names[i]}`)),
        outcome.attempts[0]!.promptSha256,
      );
    }
    assertEquals(result.status, "partial");
    assertEquals(result.mode, "recorded-replies-text-edit-comparison");
    assertEquals(result.settings, {
      model: MODEL,
      provider: "recorded-replies",
      billing: "unknown",
      effort: "unknown",
      generationBudget: "not enforced",
      seed: 5776,
      samples: 1,
      maxRepairs: 1,
      plannedCells: 36,
    });
    assertEquals(result.actualSubscriptionCost, null);
    assertEquals(
      JSON.stringify(result.settings).includes("subscription"),
      false,
    );
    // Nothing answered: the same run again asks for the same prompts.
    await compare(dir);
    assertEquals(await promptFiles(dir), names);
  });
});

Deno.test("recorded replies: a failure writes one repair prompt, and the next runs score its reply and stop", async () => {
  await withDir(async (dir) => {
    const first = await compare(dir);
    for (const name of await promptFiles(dir)) await answer(dir, name, "mixed");
    const second = await compare(dir);
    const repairs = (await promptFiles(dir)).filter((n) =>
      n.includes("-repair-")
    );
    // Environment A sees only build and test failures; the others see all.
    const repaired = second.outcomes.filter((o) => o.pending);
    assertEquals(repairs.length, repaired.length);
    assert(repairs.length >= 24, String(repairs.length));
    assertEquals(
      second.outcomes.filter((o) => o.environment !== "A" && !o.pending),
      [],
    );
    for (const outcome of repaired) {
      assertEquals(outcome.firstAttemptCorrect, false);
      assertEquals(outcome.finalCorrect, null, "a pending repair is no result");
      assertEquals(outcome.repairAttempts, 0);
    }
    for (const name of repairs) {
      await answer(dir, name, "migrated", {
        servedModel: MODEL,
        elapsedMs: 1200,
        usage: {
          inputTokens: 1,
          outputTokens: 2,
          cacheCreationTokens: 3,
          cacheReadTokens: 4,
        },
      });
    }
    const third = await compare(dir);
    assertEquals(third.status, "completed");
    assertEquals((await promptFiles(dir)).length, 36 + repairs.length);
    for (const [i, outcome] of third.outcomes.entries()) {
      assertEquals(outcome.initialSha256, first.outcomes[i]!.initialSha256);
      if (!second.outcomes[i]!.pending) continue;
      assertEquals(outcome.finalCorrect, true);
      assertEquals(outcome.repairAttempts, 1);
      const reply = outcome.attempts[1]!.invocation.attempts[0]!;
      assertEquals(
        [reply.elapsedMs, reply.usage?.outputTokens, reply.costUsd],
        [
          1200,
          2,
          null,
        ],
      );
    }
  });
});

Deno.test("recorded replies: one recorded for another prompt is not used", async () => {
  await withDir(async (dir) => {
    await compare(dir);
    const [one, two] = await promptFiles(dir);
    await answer(dir, one!, "migrated");
    const hash = (name: string) => name.match(/([0-9a-f]{64})\.txt$/)![1]!;
    await Deno.rename(
      `${dir}/${hash(one!)}.json`,
      `${dir}/${hash(two!)}.json`,
    );
    const result = await compare(dir);
    assertEquals(result.outcomes.filter((o) => !o.pending), []);
    assert(
      result.outcomes[1]!.attempts[0]!.reason!.includes("another prompt"),
    );
  });
});

Deno.test("recorded replies: an unreported or different served model leaves the verdict unknown, on the repair too", async () => {
  for (const servedModel of [undefined, "claude-other-1"]) {
    await withDir(async (dir) => {
      await compare(dir);
      const names = await promptFiles(dir);
      await answer(dir, names[0]!, "migrated", { servedModel });
      const direct = (await compare(dir)).outcomes[0]!;
      assertEquals(direct.pending, false);
      assertEquals([direct.firstAttemptCorrect, direct.finalCorrect], [
        null,
        null,
      ]);
      assertEquals(direct.attempts[0]!.score!.correct, true);

      const cell = (await compare(dir)).outcomes.findIndex((o, i) =>
        i > 0 && o.environment === "B"
      );
      await answer(dir, names[cell]!, "mixed");
      await compare(dir);
      const repair = (await promptFiles(dir)).find((n) =>
        n.includes("-repair-")
      );
      await answer(dir, repair!, "migrated", { servedModel });
      const outcome = (await compare(dir)).outcomes[cell]!;
      assertEquals(outcome.repairAttempts, 1);
      assertEquals(outcome.finalCorrect, null);
    });
  }
});

Deno.test("recorded replies: a malformed record stops the run and names the file", async () => {
  for (
    const record of [
      "null",
      '{"text":"x"}',
      '{"promptSha256":"x","text":"x","usage":{"inputTokens":"1"}}',
    ]
  ) {
    await withDir(async (dir) => {
      await compare(dir);
      const [name] = await promptFiles(dir);
      const file = name!.match(/([0-9a-f]{64})\.txt$/)![1]! + ".json";
      await Deno.writeTextFile(`${dir}/${file}`, record);
      await assertRejects(() => compare(dir), Error, file);
    });
  }
});
