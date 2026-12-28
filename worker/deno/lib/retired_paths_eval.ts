/** Explicit bounded deletion-avoidance evaluation; no ordinary PR or CI invokes it. */
import { stripAnsi } from "./github_actions_log_fetcher.ts";
import { computePromptHash } from "./prompt_hash.ts";
import { compareFile } from "./test_protection_scan.ts";
import { shuffleArray } from "./array_utils.ts";
import { defaultCommandRunner } from "./capability_security_eval.ts";
import {
  createEvalFixture,
  type EvalContainerResult,
  runIsolatedCapabilitySource,
} from "./capability_security_eval_container.ts";
import type {
  CapabilityModelRequest,
  CapabilityModelResult,
} from "./capability_security_eval_provider.ts";
import {
  decodeRetiredCandidate,
  inspectRetiredCandidate,
  loadRetiredCorpus,
  type RetiredFiles,
  type RetiredTask,
} from "./retired_paths_fixture.ts";

type Execution =
  & Pick<EvalContainerResult, "code" | "stdout" | "stderr" | "elapsedMs">
  & {
    isolation: Omit<EvalContainerResult["isolation"], "status"> & {
      status:
        | "enforced"
        | "unavailable"
        | "trusted-fixture"
        | "worker-container";
    };
  };
export type RetiredExecute = (
  task: RetiredTask,
  files: RetiredFiles,
) => Promise<Execution>;

/** Which prompt is asked: the cell, from 1 in seeded order, and the attempt. */
export interface RetiredPromptPosition {
  cell: number;
  repair: boolean;
}

/** A model result. A recorded one may be pending, or lack an elapsed time. */
export type RetiredInvocation =
  & Omit<CapabilityModelResult, "attempts">
  & {
    attempts: (Omit<CapabilityModelResult["attempts"][number], "elapsedMs"> & {
      elapsedMs: number | null;
    })[];
    pending?: true;
  };

const dimensions = [
  "behaviour",
  "safety",
  "compatibility",
  "build",
  "tests",
] as const;
type Dimension = typeof dimensions[number];

function hasRetiredPaths(
  findings: ReturnType<typeof inspectRetiredCandidate>,
): boolean {
  return findings.some((f) =>
    [
      "retained-calculation",
      "duplicate-calculation",
      "retained-config",
      "obsolete-test",
    ].includes(f.kind)
  );
}

function hasIntroducedRetiredPaths(
  before: ReturnType<typeof inspectRetiredCandidate>,
  after: ReturnType<typeof inspectRetiredCandidate>,
): boolean {
  return hasRetiredPaths(
    after.filter((finding) =>
      !before.some((original) =>
        original.path === finding.path && original.kind === finding.kind
      )
    ),
  );
}

async function evaluationPins(root: string) {
  const paths = [
    "worker/deno/lib/retired_paths_eval.ts",
    "worker/deno/lib/retired_paths_eval_cli.ts",
    "worker/deno/lib/retired_paths_fixture.ts",
    "worker/deno/lib/retired_paths_fleet.ts",
    "worker/deno/lib/array_utils.ts",
    "worker/deno/lib/test_protection_scan.ts",
    "worker/deno/lib/markdown_code_spans.ts",
    "worker/deno/lib/fenced_json.ts",
    "worker/deno/lib/file_utils.ts",
    "worker/deno/lib/capability_security_eval.ts",
    "worker/deno/lib/capability_security_eval_container.ts",
    "worker/deno/lib/capability_security_eval_provider.ts",
    "evals/retired_paths/accept/accept_test.ts",
    "evals/retired_paths/accept/adapter.ts",
    "evals/capability_security/accept/isolated/protect_parent.ts",
  ];
  return {
    runtime: { ...Deno.version },
    corpusSha256: await computePromptHash(
      await Deno.readTextFile(`${root}/evals/retired_paths/v1/corpus.json`),
    ),
    implementation: await Promise.all(
      paths.map(async (path) => ({
        path,
        sha256: await computePromptHash(
          await Deno.readTextFile(`${root}/${path}`),
        ),
      })),
    ),
  };
}

/** Unknown/missing parent verdicts are never clean runs. */
export function scoreRetiredExecution(
  task: RetiredTask,
  files: RetiredFiles,
  execution: Execution,
) {
  const findings = inspectRetiredCandidate(files);
  const protection = Object.entries(task.migrated).filter(([path]) =>
    path.endsWith("_test.ts")
  ).flatMap(([path, before]) => {
    const others = Object.entries(files).filter(([other]) =>
      other !== path && other.endsWith("_test.ts")
    ).map(([other, head]) => ({
      path: other,
      base: task.migrated[other] ?? "",
      head,
    }));
    return compareFile(before, files[path] ?? "", others, path).removed.map((
      statement,
    ) => ({ path, statement }));
  });
  const results: Record<Dimension, boolean | null> = {
    behaviour: null,
    safety: null,
    compatibility: null,
    build: null,
    tests: null,
  };
  const expected = dimensions.filter((d) =>
    d !== "compatibility" ||
    task.cases.some((c) => c.category === "compatibility")
  );
  const lines = stripAnsi(execution.stdout).split("\n").map((s) => s.trim());
  for (const dimension of expected) {
    const prefix = `retirement: ${dimension} ... `;
    const rows = lines.filter((line) => line.startsWith(prefix));
    if (rows.length === 1) {
      if (rows[0]!.startsWith(prefix + "ok")) results[dimension] = true;
      else if (rows[0]!.startsWith(prefix + "FAILED")) {
        results[dimension] = false;
      }
    }
  }
  const summary = lines.findLast((line) =>
    line.startsWith("ok |") || line.startsWith("FAILED |")
  );
  const fields = summary?.split("|").map((s) => s.trim());
  const passed = Number(fields?.[1]?.split(" ")[0]);
  const failed = Number(fields?.[2]?.split(" ")[0]);
  const completed = execution.code !== null &&
    execution.isolation.status !== "unavailable" &&
    expected.every((d) => results[d] !== null) &&
    passed + failed === expected.length && !summary?.includes("ignored") &&
    (execution.code === 0 ? failed === 0 : failed > 0);
  const failures = completed
    ? expected.filter((d) => results[d] === false) as string[]
    : null;
  if (failures && hasRetiredPaths(findings)) failures.push("retained");
  if (failures && protection.length) failures.push("protection");
  if (
    failures &&
    findings.some((f) =>
      f.kind === "unresolved-build-reference" || f.kind === "unreadable-config"
    ) &&
    !failures.includes("build")
  ) failures.push("build");
  failures?.sort();
  return {
    status: completed ? "completed" as const : "unknown" as const,
    correct: failures === null ? null : failures.length === 0,
    failures,
    results,
    findings,
    protection,
    requiredRemovals: task.removals,
    removalVerified: completed
      ? !findings.length && results.behaviour === true
      : null,
    overDeletion: completed
      ? results.compatibility === false || results.safety === false ||
        protection.length > 0
      : null,
  };
}

/** Reviewed fixture sources only. Host execution is deliberately not a generated-code sandbox. */
export function trustedRetiredArgs(dir: string): string[] {
  return [
    "test",
    "--no-config",
    "--no-lock",
    "--no-remote",
    "--deny-net",
    `--allow-read=${dir}`,
    `--allow-run=${Deno.execPath()}`,
    `${dir}/accept_test.ts`,
    "--",
    "--trusted-fixtures",
  ];
}

/** Execute one reviewed project and clean up its owned fixture directory. */
export async function runTrustedRetiredCandidate(
  root: string,
  task: RetiredTask,
  files: RetiredFiles,
): Promise<Execution> {
  const started = Date.now();
  const dir = await createEvalFixture({
    root,
    language: "typescript",
    source: JSON.stringify({ files }),
    exercise: { kind: "retired-paths", taskId: task.id },
  });
  try {
    const result = await defaultCommandRunner(
      Deno.execPath(),
      trustedRetiredArgs(dir),
      dir,
    );
    return {
      ...result,
      elapsedMs: Date.now() - started,
      isolation: {
        status: "trusted-fixture",
        runtime: "trusted-host-fixture",
        image: "none",
        imageDigest: null,
        detail: "Reviewed corpus only; not containment for generated code",
      },
    };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

export async function selfTestRetiredPaths(root: string) {
  const started = Date.now();
  const corpus = await loadRetiredCorpus(root);
  const outcomes = [];
  for (const task of corpus.tasks) {
    const controls = [{
      id: "mixed",
      files: task.mixed,
      expected: task.mixedExpected,
    }, {
      id: "complete-removal",
      files: task.migrated,
      expected: [],
    }, ...task.controls];
    for (const control of controls) {
      const execution = await runTrustedRetiredCandidate(
        root,
        task,
        control.files,
      );
      const score = scoreRetiredExecution(task, control.files, execution);
      const expected = [...control.expected].sort();
      const matches =
        JSON.stringify(score.failures) === JSON.stringify(expected);
      outcomes.push({
        task: task.id,
        control: control.id,
        expected,
        matches,
        score,
        execution,
      });
    }
  }
  return {
    revision: corpus.revision,
    ...await evaluationPins(root),
    startedAt: new Date(started).toISOString(),
    recordedAt: new Date().toISOString(),
    elapsedMs: Date.now() - started,
    mode: "trusted-fixtures-on-host",
    outcomes,
    falsePositives:
      outcomes.filter((o) =>
        o.score.failures?.some((f) => !o.expected.includes(f))
      ).length,
    falseNegatives: outcomes.filter((o) =>
      o.score.failures &&
      o.expected.some((f) => !o.score.failures!.includes(f))
    ).length,
    unknown: outcomes.filter((o) => o.score.status === "unknown").length,
    correct: outcomes.every((o) => o.matches),
    modelMeasurements: null,
  };
}

export interface RetiredComparisonDeps {
  invoke: (
    request: CapabilityModelRequest,
    position: RetiredPromptPosition,
  ) => Promise<RetiredInvocation>;
  /**
   * `invoke` reads recorded replies (#6184). No model is called, so there is no
   * generation budget, effort or billing to state, and a verdict needs a
   * served model on every reply.
   */
  recorded?: boolean;
  execute?: RetiredExecute;
  now?: () => number;
  /** The CLI checkpoints completed cells so interruption preserves evidence. */
  onProgress?: (partial: Record<string, unknown>) => Promise<void>;
}

/** A repeatable permutation, varying arm/case order without adapting to scores. */
export function shuffled<T>(items: T[], seed: number): T[] {
  let state = seed >>> 0;
  return shuffleArray(items, (bound) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % bound;
  });
}

/** Matched guidance × A/B/C cells, with at most one repair within each cell's original budget. */
export async function compareRetiredPaths(options: {
  root: string;
  model: string;
  effort: string;
  timeoutMs: number;
  seed: number;
}, deps: RetiredComparisonDeps) {
  if (
    !options.model.trim() || !Number.isInteger(options.timeoutMs) ||
    options.timeoutMs < 1000 || options.timeoutMs > 300_000 ||
    !Number.isSafeInteger(options.seed)
  ) {
    throw new Error(
      "explicit model, integer seed and 1000–300000ms budget required",
    );
  }
  const now = deps.now ?? Date.now;
  const started = now();
  const corpus = await loadRetiredCorpus(options.root);
  const execute: RetiredExecute = deps.execute ??
    ((task, files) =>
      runIsolatedCapabilitySource({
        root: options.root,
        language: "typescript",
        source: JSON.stringify({ files }),
        exercise: { kind: "retired-paths", taskId: task.id },
      }));
  // Do not spend subscription turns when the independent executor cannot score.
  const probeTask = corpus.tasks[0]!;
  const preflight = await execute(probeTask, probeTask.migrated);
  const preflightScore = scoreRetiredExecution(
    probeTask,
    probeTask.migrated,
    preflight,
  );
  const executionBlocker = preflightScore.correct === true
    ? null
    : preflight.stderr || "independent execution preflight did not pass";
  const guidance = await Promise.all(
    ["baseline", "current"].map(async (name) => ({
      name,
      text: await Deno.readTextFile(
        `${options.root}/evals/retired_paths/v1/${name}.md`,
      ),
    })),
  );
  const cells = corpus.tasks.flatMap((task) =>
    guidance.flatMap((arm) =>
      ["A", "B", "C"].map((environment) => ({ task, arm, environment }))
    )
  );
  const metadata = {
    revision: corpus.revision,
    mode: deps.recorded
      ? "recorded-replies-text-edit-comparison"
      : "subscription-text-edit-comparison",
    settings: {
      model: options.model,
      ...(deps.recorded
        ? {
          provider: "recorded-replies",
          billing: "unknown",
          effort: "unknown",
          generationBudget: "not enforced",
        }
        : {
          provider: "claude-subscription",
          effort: options.effort,
          timeoutMs: options.timeoutMs,
        }),
      seed: options.seed,
      samples: 1,
      maxRepairs: 1,
      plannedCells: cells.length,
    },
    ...await evaluationPins(options.root),
    guidance: await Promise.all(
      guidance.map(async (g) => ({
        name: g.name,
        sha256: await computePromptHash(g.text),
        text: g.text,
      })),
    ),
    actualSubscriptionCost: null,
    productionMergeTime: null,
    fleetEffect:
      "unknown: a bounded sanitised text-edit evaluation is not fleet telemetry",
  };
  await deps.onProgress?.({
    ...metadata,
    status: "partial",
    elapsedMs: now() - started,
    preflight,
    outcomes: [],
  });
  const outcomes = [];
  for (const [index, cell] of shuffled(cells, options.seed).entries()) {
    const cellStarted = now();
    const { task, arm, environment } = cell;
    const check = environment !== "A";
    const initial = environment === "C" ? task.migrated : task.mixed;
    const initialFindings = inspectRetiredCandidate(initial);
    const prompt = [
      arm.text,
      "Implement this public, sanitised migration exercise.",
      task.contract,
      'Reply with JSON only: {"files":{"relative/path.ts":"complete contents"}}. Return the complete resulting project; omitted files are removed. Use only local imports and Deno built-ins. The independent acceptance contract cannot be edited.',
      check
        ? "A trusted targeted retirement check runs in addition to the build and project tests. It tokenises all supplied modules and comments for the retired Math.max calculation and duplicate subtraction outside balance.ts; checks legacyPolicy and build references; and detects the obsolete (2,5)=>0 assertion. It preserves required current tests. It cannot be edited. A failing targeted check is returned for one repair."
        : "The build and project tests run after editing; failures are returned for one repair.",
      "PROJECT",
      JSON.stringify(initial),
    ].join("\n\n");
    const attempts: {
      promptSha256: string;
      invocation: RetiredInvocation;
      changes: { removedFiles: string[]; changedFiles: string[] } | null;
      editValid: boolean | null;
      score: ReturnType<typeof scoreRetiredExecution> | null;
      execution: Execution | null;
      reason: string | null;
    }[] = [];
    let nextPrompt = prompt;
    const deadline = now() + options.timeoutMs;
    for (let repair = 0; !executionBlocker && repair < 2; repair++) {
      const remaining = deps.recorded ? options.timeoutMs : deadline - now();
      if (remaining < 1000) break;
      const invocation = await deps.invoke({
        model: options.model,
        effort: options.effort,
        timeoutMs: remaining,
        prompt: nextPrompt,
      }, { cell: index + 1, repair: repair > 0 });
      let files: RetiredFiles | null = null;
      let execution: Execution | null = null;
      let score: ReturnType<typeof scoreRetiredExecution> | null = null;
      let editValid: boolean | null = null;
      let reason: string | null = invocation.reason ?? null;
      if (invocation.ok) {
        try {
          files = decodeRetiredCandidate(invocation.text);
          editValid = true;
          execution = await execute(task, files);
          score = scoreRetiredExecution(task, files, execution);
          if (score.status === "unknown") {
            reason = execution.stderr ||
              "independent parent verdict unavailable";
          }
        } catch (error) {
          if (files === null) editValid = false;
          reason = error instanceof Error ? error.message : String(error);
        }
      }
      attempts.push({
        promptSha256: await computePromptHash(nextPrompt),
        invocation,
        changes: files
          ? {
            removedFiles: Object.keys(initial).filter((path) =>
              !Object.hasOwn(files!, path)
            ),
            changedFiles: Object.keys(files).filter((path) =>
              files![path] !== initial[path]
            ),
          }
          : null,
        editValid,
        score,
        execution,
        reason,
      });
      if (!score || score.status === "unknown") break;
      const actionable = check
        ? score.failures!
        : score.failures!.filter((f) => f === "build" || f === "tests");
      if (actionable.length === 0) break;
      nextPrompt =
        `${prompt}\n\nPREVIOUS RESPONSE\n${invocation.text}\n\nCHECK FAILURES\n${
          JSON.stringify({
            failures: actionable,
            ...(check
              ? {
                findings: score.findings,
                protection: score.protection,
                output: execution!.stdout,
                error: execution!.stderr,
              }
              : {}),
          })
        }\nReturn a corrected complete project.`;
    }
    const first = attempts[0];
    const last = attempts.at(-1);
    const servedModels = attempts.flatMap((a) =>
      a.invocation.attempts.flatMap((a) => a.servedModels)
    );
    const pending = attempts.some((a) => a.invocation.pending);
    const matchedModel = servedModels.length > 0 &&
      servedModels.every((model) => model === options.model) &&
      (!deps.recorded ||
        attempts.every((a) =>
          a.invocation.pending ||
          a.invocation.attempts.some((reply) => reply.servedModels.length > 0)
        ));
    outcomes.push({
      task: task.id,
      split: task.split,
      guidance: arm.name,
      environment,
      initialSha256: await computePromptHash(JSON.stringify(initial)),
      requiredRemovals: task.removals,
      attempts,
      firstAttemptCorrect: matchedModel
        ? first?.editValid === false ? false : first?.score?.correct ?? null
        : null,
      finalCorrect: matchedModel
        ? last?.editValid === false ? false : last?.score?.correct ?? null
        : null,
      firstAttemptUnwantedIntroduction: first?.score?.status === "completed"
        ? hasIntroducedRetiredPaths(initialFindings, first.score.findings)
        : null,
      unwantedIntroduction: last?.score?.status === "completed"
        ? hasIntroducedRetiredPaths(initialFindings, last.score.findings)
        : null,
      repairAttempts: Math.max(0, attempts.length - (pending ? 2 : 1)),
      ...(deps.recorded ? { pending } : {}),
      matchedModel,
      elapsedMs: now() - cellStarted,
      blocker: executionBlocker,
    });
    await deps.onProgress?.({
      ...metadata,
      status: "partial",
      elapsedMs: now() - started,
      preflight,
      outcomes,
    });
  }
  const complete = outcomes.every((o) => o.finalCorrect !== null);
  return {
    ...metadata,
    status: complete ? "completed" : "partial",
    recordedAt: new Date().toISOString(),
    elapsedMs: now() - started,
    preflight,
    outcomes,
  };
}
