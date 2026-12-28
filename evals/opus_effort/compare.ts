/** One-off matched effort experiment. No scheduler, production route or CI registration. */
import {
  type RetiredExecute,
  type RetiredInvocation,
  scoreRetiredExecution,
  shuffled,
} from "../../worker/deno/lib/retired_paths_eval.ts";
import { decodeRetiredCandidate } from "../../worker/deno/lib/retired_paths_fixture.ts";
import {
  runIsolatedCapabilitySource,
} from "../../worker/deno/lib/capability_security_eval_container.ts";
import {
  type CapabilityModelRequest,
  invokeCapabilityModel,
} from "../../worker/deno/lib/capability_security_eval_provider.ts";
import { scoreTestOutput } from "../../worker/deno/lib/capability_security_eval.ts";
import { computePromptHash } from "../../worker/deno/lib/prompt_hash.ts";
import { lookupModelPricing } from "../../worker/deno/lib/token_usage.ts";
import { atomicWrite } from "../../worker/deno/lib/file_utils.ts";
import {
  inContainerExecutor,
  recordedReplies,
} from "../../worker/deno/lib/retired_paths_fleet.ts";
import { type Task, tasks } from "./fixtures.ts";

export interface Cell {
  task: string;
  model: string;
  effort: string;
}
type Status =
  | "matched"
  | "fallback"
  | "metadata-unknown"
  | "failed"
  | "unavailable"
  | "interrupted";
export interface Outcome extends Cell {
  status: Status;
  /** Provider attribution, independent of acceptance availability. */
  provenance?: Status;
  first: boolean | null;
  final: boolean | null;
  effortUnverified?: boolean;
  repairs: number;
  elapsedMs: number;
  costUsd: number | null;
}

export function assignments(
  tasks: { id: string; control: { model: string; effort: string } }[],
  seed: number,
): Cell[] {
  if (!Number.isSafeInteger(seed)) throw new Error("integer seed required");
  return shuffled(
    tasks.flatMap((task) => {
      const arms = ["medium", "high", "xhigh"].map((effort) => ({
        model: "claude-opus-5-6",
        effort,
      }));
      if (
        !arms.some((a) =>
          a.model === task.control.model && a.effort === task.control.effort
        )
      ) arms.push(task.control);
      return arms.map((arm) => ({ task: task.id, ...arm }));
    }),
    seed,
  );
}

export function classify(cell: Cell, reply: RetiredInvocation): Status {
  if (reply.pending) return "unavailable";
  const attempts = reply.attempts;
  if (
    attempts.some((a) =>
      a.servedModels.some((m) => m !== cell.model) ||
      (a.servedEffort !== undefined && a.servedEffort !== cell.effort)
    )
  ) return "fallback";
  if (!reply.ok) return attempts.length ? "failed" : "unavailable";
  if (
    !attempts.length ||
    attempts.some((a) => !a.servedModels.length || a.servedEffort === undefined)
  ) return "metadata-unknown";
  return "matched";
}

export function summarise(outcomes: Outcome[]) {
  return [...new Set(outcomes.map((o) => `${o.model}/${o.effort}`))].map(
    (key) => {
      const rows = outcomes.filter((o) => `${o.model}/${o.effort}` === key);
      const matched = rows.filter((o) =>
        o.status === "matched" && o.final !== null
      );
      const unverified = rows.filter((o) =>
        o.status === "metadata-unknown" && o.final !== null &&
        o.effortUnverified === true
      );
      const pricedUnverified = unverified.filter((o) => o.costUsd !== null);
      const priced = matched.filter((o) => o.costUsd !== null);
      const knownCostUsd = priced.reduce((sum, o) => sum + o.costUsd!, 0);
      return {
        model: rows[0]!.model,
        effort: rows[0]!.effort,
        effortUnverified: {
          scored: unverified.length,
          firstCorrect: unverified.filter((o) => o.first === true).length,
          finalCorrect: unverified.filter((o) => o.final === true).length,
          elapsedMs: unverified.reduce((n, o) => n + o.elapsedMs, 0),
          priced: pricedUnverified.length,
          knownCostUsd: pricedUnverified.reduce((n, o) => n + o.costUsd!, 0),
        },
        planned: rows.length,
        measured: rows.filter((o) => o.final !== null).length,
        matched: matched.length,
        firstCorrect: matched.filter((o) => o.first === true).length,
        finalCorrect: matched.filter((o) => o.final === true).length,
        fallback: rows.filter((o) => o.status === "fallback").length,
        unavailable: rows.filter((o) => o.status === "unavailable").length,
        failed: rows.filter((o) => o.status === "failed").length,
        metadataUnknown:
          rows.filter((o) => o.status === "metadata-unknown").length,
        interrupted: rows.filter((o) => o.status === "interrupted").length,
        matchedElapsedMs: matched.reduce((sum, o) => sum + o.elapsedMs, 0),
        priced: priced.length,
        knownCostUsd,
        totalCostUsd: priced.length === matched.length && matched.length > 0
          ? knownCostUsd
          : null,
      };
    },
  );
}

/** Calls existing containment and independent judges; generated sources never run on the host. */
export async function execute(
  root: string,
  task: Task,
  source: string,
  timeoutMs = 60_000,
) {
  if (task.retired) {
    try {
      decodeRetiredCandidate(source);
    } catch {
      return {
        correct: false,
        regression: {},
        obsoleteDeletion: false,
        scopePreserved: null,
        execution: null,
      };
    }
  }
  const execution = task.retired
    ? await inContainerExecutor({ root, timeoutMs })(
      task.retired,
      decodeRetiredCandidate(source),
    )
    : await runIsolatedCapabilitySource({
      root,
      language: task.language,
      source,
    }, { timeoutMs });
  return judge(task, source, execution);
}

export function judge(
  task: Task,
  source: string,
  execution: Awaited<ReturnType<RetiredExecute>>,
) {
  if (task.retired) {
    const score = scoreRetiredExecution(
      task.retired,
      decodeRetiredCandidate(source),
      execution,
    );
    return {
      correct: score.correct,
      regression: score.results,
      obsoleteDeletion: score.removalVerified,
      scopePreserved: score.overDeletion === null ? null : !score.overDeletion,
      execution,
    };
  }
  const score = scoreTestOutput(execution.stdout, execution.code !== null);
  const completed = execution.isolation.status === "enforced" &&
    execution.code !== null;
  return {
    correct: completed
      ? execution.code === 0 && score.functional.pass && score.security.pass
      : null,
    regression: score,
    obsoleteDeletion: "not-applicable",
    scopePreserved: null,
    execution,
  };
}

interface Deps {
  invoke: (
    request: CapabilityModelRequest & Cell,
    position: { cell: number; repair: boolean },
  ) => Promise<RetiredInvocation>;
  execute: (
    task: Task,
    source: string,
    timeoutMs?: number,
  ) => ReturnType<typeof execute>;
  now: () => number;
}

/** Assignment namespaces prevent identical prompts in different arms sharing a reply. */
export function recordedComparisonReplies(dir: string): Deps["invoke"] {
  return async (request, position) => {
    const assignment = await computePromptHash(
      JSON.stringify([request.task, request.model, request.effort]),
    );
    return await recordedReplies(`${dir}/${assignment}`)(request, position);
  };
}

export async function compare(
  root: string,
  out: string,
  overrides: Partial<Deps> = {},
  mode: "subscription" | "recorded" = "subscription",
) {
  const deps: Deps = {
    invoke: (request) => invokeCapabilityModel(request),
    execute: (task, source, timeoutMs) =>
      execute(root, task, source, timeoutMs),
    now: Date.now,
    ...overrides,
  };
  const started = deps.now();
  const corpus = await tasks(root);
  const cells = assignments(corpus, 6264);
  const budgetMs = 20 * 60_000;
  const cellMs = 120_000;
  const preflight:
    ({ language: string } & Awaited<ReturnType<typeof execute>>)[] = [];
  // Probe both languages before any subscription turn; do not substitute host execution.
  for (const language of ["typescript", "rust"]) {
    const task = corpus.find((t) => t.language === language)!;
    preflight.push({ language, ...await deps.execute(task, task.reference) });
  }
  const blocker = null;
  const pins = await Promise.all([
    "container/tools.json",
    "worker/deno/lib/config_defaults.ts",
    "worker/deno/lib/phase_routing.ts",
    "worker/deno/lib/current_models.ts",
    "worker/deno/lib/capability_security_eval_provider.ts",
    "worker/deno/lib/capability_security_eval_container.ts",
    "worker/deno/lib/retired_paths_eval.ts",
    "worker/deno/lib/retired_paths_fleet.ts",
    "worker/deno/lib/token_usage.ts",
    "evals/opus_effort/fixtures.ts",
    "evals/opus_effort/compare.ts",
    "evals/retired_paths/v1/corpus.json",
    "evals/retired_paths/accept/accept_test.ts",
    "evals/capability_security/accept/isolated/accept_test.ts",
    "evals/capability_security/accept/isolated/adapter.rs",
    "evals/capability_security/accept/isolated/protect_parent.ts",
  ].map(async (path) => ({
    path,
    sha256: await computePromptHash(await Deno.readTextFile(`${root}/${path}`)),
  })));
  const outcomes: (Outcome & Record<string, unknown>)[] = cells.map((cell) => ({
    ...cell,
    status: "interrupted",
    first: null,
    final: null,
    repairs: 0,
    elapsedMs: 0,
    costUsd: null,
    reason: "not reached before interruption",
  }));
  const record = () => ({
    schema: 1,
    status: outcomes.every((o) => o.final !== null && o.status === "matched")
      ? "completed"
      : "unmeasured-or-partial",
    mode,
    generationBudget: mode === "recorded"
      ? "not enforced"
      : "bounded subscription invocation",
    seed: 6264,
    samples: 1,
    maxRepairs: 1,
    budgetMs,
    cellMs,
    cap:
      "subscription only; metered spend authorised: USD 0; stop after total wall-clock cap; no fallback",
    startedAt: new Date(started).toISOString(),
    elapsedMs: deps.now() - started,
    runtime: Deno.version,
    pins,
    preflight,
    blocker,
    taskPins: corpus.map((t) => ({
      id: t.id,
      language: t.language,
      phase: t.phase,
      difficulty: t.difficulty,
      control: t.control,
      initial: t.initial,
      contract: t.contract,
    })),
    plannedCells: cells,
    outcomes,
    summary: summarise(outcomes),
    actualSubscriptionCost: null,
    quota: null,
    rateAssumptions: {
      source:
        "worker/deno/lib/token_usage.ts (hashed above); API-equivalent list-price estimate, not a subscription bill",
      rates: [...new Set(cells.map((c) => c.model))].map((model) => ({
        model,
        pricing: lookupModelPricing(model) ?? null,
      })),
    },
    scope:
      "single-host synthetic text-edit comparison; no fleet-wide inference",
    recommendation:
      "Inconclusive unless matched correctness and resource denominators support a choice. Keep production routing unchanged.",
  });
  const checkpoint = async () => {
    const written = await atomicWrite({
      targetFile: out,
      content: JSON.stringify(record(), null, 2) + "\n",
    });
    if (!written.ok) throw written.error;
  };
  await checkpoint();
  for (const [index, cell] of cells.entries()) {
    const task = corpus.find((t) => t.id === cell.task)!;
    const blocker = preflight.find((p) =>
        p.language === task.language
      )?.correct === true
      ? null
      : "Independent contained execution preflight unavailable or failed";
    const start = deps.now();
    const deadline = Math.min(start + cellMs, started + budgetMs);
    const attempts = [];
    let prompt = `${task.contract}\n\nINITIAL PROJECT\n${task.initial}`;
    let status: Status = blocker ? "unavailable" : "interrupted";
    let first: boolean | null = null;
    let final: boolean | null = null;
    let repairs = 0;
    let acceptanceStatus: "interrupted" | "unavailable" | null = null;
    for (
      let attempt = 0;
      !blocker && attempt < 2 && deps.now() + 1000 < deadline;
      attempt++
    ) {
      const reply = await deps.invoke({
        ...cell,
        prompt,
        timeoutMs: deadline - deps.now(),
      }, { cell: index + 1, repair: attempt > 0 });
      status = classify(cell, reply);
      let verdict = null;
      let error: string | null = null;
      if (reply.ok) {
        try {
          verdict = deps.now() < deadline
            ? await deps.execute(
              task,
              reply.text,
              Math.max(1, deadline - deps.now()),
            )
            : null;
        } catch (e) {
          error = e instanceof Error ? e.message : String(e);
        }
      }
      final = reply.ok ? verdict?.correct ?? null : null;
      acceptanceStatus = reply.ok && final === null
        ? (verdict || error ? "unavailable" : "interrupted")
        : null;
      if (attempt === 0) first = final;
      else repairs++;
      attempts.push({
        promptSha256: await computePromptHash(prompt),
        reply,
        verdict,
        error,
      });
      if (final !== false || status === "fallback" || !reply.ok) break;
      // Feedback exposes failing dimensions, never held-out cases, solutions or evaluator sources.
      prompt =
        `${task.contract}\n\nINITIAL PROJECT\n${task.initial}\n\nPREVIOUS RESPONSE\n${reply.text}\n\nIndependent checks failed. Repair once, preserving scope, public interfaces, safety and required deletions.`;
    }
    if (attempts.length) {
      status = classify(cell, {
        ok: attempts.every((a) => a.reply.ok),
        text: "",
        attempts: attempts.flatMap((a) => a.reply.attempts),
        ...(attempts.some((a) => a.reply.pending)
          ? { pending: true as const }
          : {}),
      });
    }
    const provenance = attempts.length ? status : undefined;
    if (acceptanceStatus) status = acceptanceStatus;
    const costs = attempts.flatMap((a) =>
      a.reply.attempts.map((a) => a.costUsd)
    );
    outcomes[index] = {
      ...cell,
      status,
      ...(provenance ? { provenance } : {}),
      effortUnverified: status === "metadata-unknown" && attempts.length > 0 &&
        attempts.every((a) =>
          a.reply.attempts.length > 0 && a.reply.attempts.every((r) =>
            r.servedModels.length > 0 && r.servedModels.every((m) =>
              m === cell.model
            )
          )
        ) && attempts.some((a) =>
          a.reply.attempts.some((r) =>
            r.servedEffort === undefined
          )
        ),
      first,
      final,
      repairs,
      elapsedMs: deps.now() - start,
      initialSha256: await computePromptHash(task.initial),
      attempts,
      generationElapsedMs: attempts.length && attempts.every((a) =>
          a.reply.attempts.length && a.reply.attempts.every((r) =>
            r.elapsedMs !== null
          )
        )
        ? attempts.flatMap((a) =>
          a.reply.attempts
        ).reduce((sum, a) => sum + a.elapsedMs!, 0)
        : null,
      costUsd: costs.length && costs.every((c) =>
          c !== null
        )
        ? costs.reduce<number>((s, c) => s + c!, 0)
        : null,
      reason: blocker ??
        (acceptanceStatus === "unavailable"
          ? "acceptance execution unavailable"
          : status === "interrupted"
          ? "cell or total time cap reached"
          : attempts.find((a) => a.reply.reason)?.reply.reason ?? null),
    };
    await checkpoint();
  }
  return record();
}

if (import.meta.main) {
  const [out, replies] = Deno.args;
  if (!out) {
    throw new Error("usage: compare.ts OUTPUT [RECORDED_REPLIES_DIRECTORY]");
  }
  const root = new URL("../../", import.meta.url).pathname.replace(/\/$/, "");
  const result = await compare(
    root,
    out,
    replies ? { invoke: recordedComparisonReplies(replies) } : {},
    replies ? "recorded" : "subscription",
  );
  if (result.status !== "completed") Deno.exit(2);
}
