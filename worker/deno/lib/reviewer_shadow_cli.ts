/**
 * Run the shadow evaluator by hand (Issue #6048). Nothing schedules it.
 *
 * With no option it replays the committed examples through the rules: no
 * model, network or credential. `--shadow-log` observes findings a review log
 * already holds. `--live-model` asks a subscription model about the committed
 * public examples only, never about a finding from a log.
 */
import { installConsoleRedaction } from "./console_redaction.ts";
import { parseArgs } from "node:util";
import { dirname, resolve } from "node:path";
import { invokeCapabilityModel } from "./capability_security_eval_provider.ts";
import { atomicWrite } from "./file_utils.ts";
import type { Finding } from "./fleet_review_log.ts";
import { parseLog } from "./fleet_review_log.ts";
import { runGitCommandChecked } from "./git_timeout.ts";
import { computePromptHash } from "./prompt_hash.ts";
import { loadReviewCorpus } from "./reviewer_accuracy_eval.ts";
import {
  buildShadowPrompt,
  classifyByRules,
  measuredChurn,
  observationId,
  observationsFromLog,
  parseShadowReply,
  type ShadowEvidence,
  type ShadowLabel,
  type ShadowObservation,
  type ShadowRow,
  type ShadowVerdict,
  summariseShadow,
  validateShadowLabel,
} from "./reviewer_shadow.ts";

/** Bump when the rules change, so old and new classifications never mix. */
export const RULES_VERSION = "rules-1";
const EXAMPLES = "evals/reviewer_shadow/v1/examples.json";
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
/** Stop asking the model after this many failed calls in a row. */
const MAX_CONSECUTIVE_FAILURES = 2;

interface Example {
  id: string;
  /** What the example shows. */
  shows: string;
  finding: Finding;
  before?: Finding[];
  /** A committed corpus case supplying the diff, else `evidence`. */
  corpusCase?: string;
  evidence?: ShadowEvidence | null;
  label: ShadowLabel;
}

export interface ReplayItem {
  observation: ShadowObservation;
  label: ShadowLabel;
}

/**
 * The adjudicated findings: every expected defect of the reviewer-accuracy
 * corpus's held-out cases, then the examples written for this evaluator.
 */
export async function loadReplay(
  root: string,
): Promise<{ items: ReplayItem[]; sha256: string }> {
  const { corpus, corpusSha256, inputs } = await loadReviewCorpus(root);
  const text = await Deno.readTextFile(`${root}/${EXAMPLES}`);
  const examples = JSON.parse(text) as Example[];
  const diffOnly = (id: string): ShadowEvidence => {
    const input = inputs[id];
    if (input === undefined) throw new Error(`no corpus case ${id}`);
    return { diff: input.diff, base: {}, head: {}, earlier: [] };
  };
  const all: Example[] = [
    ...corpus.cases.filter((c) => c.split === "held-out").flatMap((c) =>
      c.findings.map((f): Example => ({
        id: `${c.id}-${f.id}`,
        shows: "an adjudicated defect",
        finding: { file: f.files[0]!, line: 0, problem: f.statement },
        corpusCase: c.id,
        label: {
          class: "material",
          severity: f.critical ? "critical" : "material",
          evidence: c.evidence,
        },
      }))
    ),
    ...examples,
  ];
  const ids = new Set<string>();
  const items = await Promise.all(all.map(async (e): Promise<ReplayItem> => {
    if (ids.has(e.id)) throw new Error(`duplicate shadow example ${e.id}`);
    ids.add(e.id);
    validateShadowLabel(e.id, e.label);
    const headSha = e.id;
    const at = { repo: "example/replay", number: 1, headSha };
    return {
      label: e.label,
      observation: {
        ...at,
        id: e.id,
        liveOutcome: "changes_requested",
        finding: e.finding,
        before: await Promise.all((e.before ?? []).map(async (finding) => ({
          id: await observationId(at, finding),
          finding,
        }))),
        evidence: e.corpusCase === undefined
          ? e.evidence ?? null
          : diffOnly(e.corpusCase),
      },
    };
  }));
  return {
    items,
    sha256: await computePromptHash(`${corpusSha256}\n${text}`),
  };
}

/** Replay the examples through the rules. Deterministic. */
export async function replayRules(root: string) {
  const { items, sha256 } = await loadReplay(root);
  const rows = items.map(({ observation, label }): ShadowRow => ({
    observation,
    label,
    verdict: classifyByRules(observation),
  }));
  return report(RULES_VERSION, sha256, rows, {
    limitations:
      "Hand-written examples and restated labels. They check the rules and the scoring; they do not measure the live reviewer.",
  });
}

function report<T extends Record<string, unknown>>(
  candidate: string,
  examplesSha256: string,
  rows: readonly ShadowRow[],
  extra: T,
) {
  return {
    candidate,
    examplesSha256,
    summary: summariseShadow(rows),
    findings: rows.map((r) => ({
      id: r.observation.id,
      label: r.label?.class ?? null,
      severity: r.label?.severity ?? null,
      ...r.verdict,
    })),
    ...extra,
  };
}

/** Ask a subscription model about the public examples; bounded, sequential. */
export async function replayModel(
  root: string,
  options: { model: string; effort: string; timeoutMs: number; limit: number },
  invoke: typeof invokeCapabilityModel,
) {
  if (!/^claude-[a-z0-9.-]+$/.test(options.model)) {
    throw new Error("--live-model must be a full claude-* id");
  }
  const { items, sha256 } = await loadReplay(root);
  const rows: ShadowRow[] = [];
  const attempts: unknown[] = [];
  let failures = 0;
  for (const { observation, label } of items.slice(0, options.limit)) {
    let verdict: ShadowVerdict;
    if (failures >= MAX_CONSECUTIVE_FAILURES) {
      verdict = { class: "unknown", reason: "not run: earlier calls failed" };
    } else {
      const boundary = (await computePromptHash(observation.id)).slice(0, 12);
      const result = await invoke({
        model: options.model,
        effort: options.effort,
        timeoutMs: options.timeoutMs,
        prompt: buildShadowPrompt(observation, boundary),
      });
      attempts.push({ id: observation.id, attempts: result.attempts });
      failures = result.ok ? 0 : failures + 1;
      const served = result.attempts.at(-1)?.servedModels ?? [];
      verdict = !result.ok
        ? {
          class: "unknown",
          reason: `no reply: ${result.reason ?? "call failed"}`,
        }
        : served.length === 1 && served[0]!.startsWith(options.model)
        ? parseShadowReply(observation, result.text)
        : {
          class: "unknown",
          reason: `served by ${served.join(", ") || "an unreported model"}`,
        };
    }
    rows.push({ observation, label, verdict });
  }
  return report(options.model, sha256, rows, {
    notAsked: items.length - rows.length,
    attempts,
  });
}

/** One line of the shadow log. It holds no finding text and no source. */
interface ShadowLine {
  candidate: string;
  id: string;
  repo: string;
  number: number;
  headSha: string;
  liveOutcome: string;
  class: ShadowVerdict["class"];
  reason: string;
  duplicateOf?: string;
}

function parseShadowLines(text: string): ShadowLine[] {
  return text.split("\n").flatMap((line) => {
    try {
      return line.trim() === "" ? [] : [JSON.parse(line) as ShadowLine];
    } catch {
      return []; // a torn last line from an interrupted run
    }
  });
}

/** Read a change's evidence from a local clone. Never fetches. */
export async function evidenceFromClone(
  clone: string,
  headSha: string,
  baseRef: string,
  file: string,
  earlierHeads: readonly string[],
): Promise<ShadowEvidence | null> {
  const git = async (...args: string[]): Promise<string | null> => {
    const out = await runGitCommandChecked(args, { cwd: clone });
    return out.ok ? out.value : null;
  };
  const isSha = (s: string) => /^[0-9a-f]{40}$/.test(s);
  if (!isSha(headSha)) return null;
  const base = (await git("merge-base", headSha, baseRef))?.trim();
  if (base === undefined || !isSha(base)) return null;
  const diff = await git("diff", "--no-ext-diff", "--no-color", base, headSha);
  // A head merged by a merge commit is its own base, and shows no change.
  if (diff === null || diff === "") return null;
  // `ls-tree` tells a missing file from one that could not be read.
  const read = async (sha: string): Promise<string | null | undefined> => {
    const listed = await git("ls-tree", "--name-only", sha, "--", file);
    if (listed === null) return undefined;
    if (listed.trim() === "") return null;
    return await git("show", `${sha}:${file}`) ?? undefined;
  };
  const texts = async (sha: string) => {
    const text = await read(sha);
    return text === undefined ? {} : { [file]: text };
  };
  return {
    diff: diff.split("\n"),
    base: await texts(base),
    head: await texts(headSha),
    earlier: await Promise.all(earlierHeads.filter(isSha).map(texts)),
  };
}

/**
 * Classify findings a review log holds and append the new ones to `out`. The
 * log is only read. A finding already classified by these rules is skipped,
 * so running it again neither repeats nor recounts one.
 */
export async function shadowLog(options: {
  log: string;
  out: string;
  /** Local clones by `owner/name`; a repository without one stays unknown. */
  clones: ReadonlyMap<string, string>;
  baseRef: string;
  percent: number;
  limit: number;
  labels: Readonly<Record<string, ShadowLabel>>;
}) {
  if (resolve(options.log) === resolve(options.out)) {
    throw new Error("--out must not be the review log");
  }
  for (const [id, label] of Object.entries(options.labels)) {
    validateShadowLabel(id, label);
  }
  const records = parseLog(await Deno.readTextFile(options.log));
  const previous = parseShadowLines(
    await Deno.readTextFile(options.out).catch((error: unknown) => {
      if (error instanceof Deno.errors.NotFound) return "";
      throw error;
    }),
  ).filter((l) => l.candidate === RULES_VERSION);
  const { observations, eligible } = await observationsFromLog(
    records,
    { ...options, skip: new Set(previous.map((l) => l.id)) },
    (record, file, earlierHeads) => {
      const clone = options.clones.get(record.repo);
      return clone === undefined ? Promise.resolve(null) : evidenceFromClone(
        clone,
        record.headSha,
        options.baseRef,
        file,
        earlierHeads,
      );
    },
  );
  const added = observations.map((o): ShadowLine => ({
    candidate: RULES_VERSION,
    id: o.id,
    repo: o.repo,
    number: o.number,
    headSha: o.headSha,
    liveOutcome: o.liveOutcome,
    ...classifyByRules(o),
  }));
  if (added.length > 0) {
    await Deno.writeTextFile(
      options.out,
      added.map((l) => JSON.stringify(l) + "\n").join(""),
      { append: true, mode: 0o600 },
    );
  }
  return {
    candidate: RULES_VERSION,
    added: added.length,
    findingsInLog: eligible,
    summary: summariseShadow([...previous, ...added].map((l) => ({
      observation: l,
      verdict: l,
      label: options.labels[l.id] ?? null,
    }))),
    measured: measuredChurn(records),
  };
}

function wholeNumber(name: string, text: string, max: number): number {
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw new Error(`--${name} must be a whole number from 1 to ${max}`);
  }
  return n;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: Deno.args,
    options: {
      "shadow-log": { type: "string" },
      clone: { type: "string", multiple: true, default: [] },
      "base-ref": { type: "string", default: "origin/main" },
      labels: { type: "string" },
      "sample-percent": { type: "string", default: "100" },
      "live-model": { type: "string" },
      effort: { type: "string", default: "high" },
      "timeout-ms": { type: "string", default: "120000" },
      "max-findings": { type: "string", default: String(DEFAULT_LIMIT) },
      out: { type: "string" },
    },
  });
  const root = decodeURIComponent(
    new URL("../../../", import.meta.url).pathname,
  );
  const limit = wholeNumber("max-findings", values["max-findings"], MAX_LIMIT);
  const log = values["shadow-log"];
  const model = values["live-model"];
  if (log !== undefined && model !== undefined) {
    throw new Error(
      "--live-model reads the committed examples only, never a review log",
    );
  }
  if ((log !== undefined || model !== undefined) && values.out === undefined) {
    throw new Error("--shadow-log and --live-model require --out");
  }
  if (log !== undefined) {
    const clones = new Map(values.clone.map((entry): [string, string] => {
      const at = entry.indexOf("=");
      if (at < 1) throw new Error("--clone must be owner/name=/path");
      return [entry.slice(0, at), entry.slice(at + 1)];
    }));
    const result = await shadowLog({
      log,
      out: values.out!,
      clones,
      baseRef: values["base-ref"],
      percent: wholeNumber("sample-percent", values["sample-percent"], 100),
      limit,
      labels: values.labels === undefined
        ? {}
        : JSON.parse(await Deno.readTextFile(values.labels)),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const result = model === undefined
    ? await replayRules(root)
    : await replayModel(root, {
      model,
      effort: values.effort,
      timeoutMs: wholeNumber("timeout-ms", values["timeout-ms"], 300_000),
      limit,
    }, invokeCapabilityModel);
  const out = resolve(
    values.out ?? `${root}/evals/reviewer_shadow/self-test.json`,
  );
  await Deno.mkdir(dirname(out), { recursive: true });
  const written = await atomicWrite({
    targetFile: out,
    content: JSON.stringify(result, null, 2) + "\n",
    mode: 0o644,
  });
  if (!written.ok) throw written.error;
  console.log(
    `reviewer-shadow: ${result.summary.recommendation}; wrote ${out}`,
  );
}

if (import.meta.main) {
  installConsoleRedaction();
  await main();
}
