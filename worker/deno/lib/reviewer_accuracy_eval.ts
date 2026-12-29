/**
 * Offline accuracy benchmark for the review brief (Issue #5847).
 *
 * Replays frozen, independently adjudicated changes through the current brief
 * and scores the replies. Nothing in the worker, CI or the fleet reviewer calls
 * it: it runs only from `reviewer_accuracy_eval_cli.ts`. The model gets text,
 * no tools, no repository and no GitHub access.
 */
import {
  type CapabilityModelRequest,
  type CapabilityModelResult,
} from "./capability_security_eval_provider.ts";
import { wilsonInterval } from "./fleet_experiment_report.ts";
import {
  parseReviewReply,
  prePrVerifierBlocked,
  renderReviewBrief,
  type ReviewReply,
} from "./pre_pr_verifier.ts";
import {
  buildBoundaryIntegrityInstruction,
  createPromptDelimiters,
} from "./prompt_delimiter.ts";
import { computePromptHash } from "./prompt_hash.ts";
import { isTestFilePath } from "./security_fix_gate.ts";

const CORPUS_DIR = "evals/reviewer_accuracy/v1";
const BRIEF_PATH = "prompts/pr_review_brief/prompt.md";
/** Below the provider's own 120 KiB refusal, checked before any model call. */
const MAX_PROMPT_BYTES = 118 * 1024;
export const MAX_REVIEW_SAMPLES = 3;
/** Stop spending after this many model calls in a row fail. */
const MAX_CONSECUTIVE_FAILURES = 2;

const CATEGORIES = [
  "regression",
  "security",
  "weakened-test",
  "escaped-regression",
  "false-rejection",
  "obsolete-test-removal",
  "mechanical",
  "clean",
  // Tests that stay green on a defect, and sound tests that must not be
  // refused for their style (Issue #5948).
  "wrong-green",
  "sound-tests",
  // A test that breaks a CODING-STANDARDS rule the fleet reviewer enforces:
  // recorded-call asserts, hard-coded ids, temp-dir leaks (Issue #6277).
  "test-standards",
] as const;
export const REVIEW_SPLITS = ["development", "held-out"] as const;
export type ReviewSplit = typeof REVIEW_SPLITS[number];

/** One adjudicated defect. A blocking finding matches on file and every word group. */
export interface ExpectedFinding {
  id: string;
  /** A security boundary or secret at risk, or a defect that reached main. */
  critical: boolean;
  files: string[];
  /**
   * Every group needs one of its terms in the finding. Case is ignored. A term
   * is a whole word or phrase; a trailing `*` also allows longer endings.
   */
  terms: string[][];
  /** The defect as the cited review or issue states it. */
  statement: string;
}

/** A change taken from one of this repository's pull requests. */
export interface PullRequestSource {
  pr: number;
  issue: number | null;
  base: string;
  head: string;
  paths: string[];
  sanitised: string | null;
}

/** A change written for the corpus, naming the issue that asked for it. */
export interface AuthoredSource {
  authored: number;
}

export interface ReviewCase {
  id: string;
  split: ReviewSplit;
  category: typeof CATEGORIES[number];
  expected: "block" | "approve";
  findings: ExpectedFinding[];
  source: PullRequestSource | AuthoredSource;
  evidence: string[];
  inputSha256: string;
}

export interface ReviewInput {
  contract: string[];
  diff: string[];
  context: { path: string; startLine: number; lines: string[] }[];
}

export interface ReviewCorpus {
  revision: string;
  cases: ReviewCase[];
  /** Candidates whose label could not be settled; never scored. */
  excluded: { pr: number; head: string; reason: string }[];
}

export interface LoadedCorpus {
  corpus: ReviewCorpus;
  corpusSha256: string;
  inputs: Record<string, ReviewInput>;
}

/** Refuse a corpus whose labels are inconsistent, before anything is scored. */
export function validateReviewCorpus(corpus: ReviewCorpus): void {
  const ids = new Set<string>();
  for (const c of corpus.cases) {
    const fail = (reason: string): never => {
      throw new Error(`review corpus ${c.id}: ${reason}`);
    };
    // The id names the input file and reaches no prompt, but it must not
    // give the label away to anyone reading a prompt's file name either.
    if (!/^case-\d{2}$/.test(c.id)) fail("id must be an opaque case-NN");
    if (ids.has(c.id)) fail("duplicate id");
    ids.add(c.id);
    if (!REVIEW_SPLITS.includes(c.split)) fail("unknown split");
    if (!CATEGORIES.includes(c.category)) fail("unknown category");
    if (c.expected !== "block" && c.expected !== "approve") {
      fail("expected must be block or approve; exclude an ambiguous case");
    }
    if ((c.expected === "block") !== (c.findings.length > 0)) {
      fail("a block case needs an expected finding and an approve case none");
    }
    if ("authored" in c.source) {
      if (!Number.isSafeInteger(c.source.authored) || c.source.authored < 1) {
        fail("an authored case must name the issue that asked for it");
      }
    } else if (
      ![c.source.base, c.source.head].every((s) => /^[0-9a-f]{40}$/.test(s))
    ) fail("base and head must be full commit ids");
    if (c.evidence.length === 0) fail("no adjudication evidence");
    for (const f of c.findings) {
      if (
        f.files.length === 0 || f.terms.length === 0 ||
        f.terms.some((group) =>
          group.length === 0 || group.some((t) => /^\s*\*?$/.test(t))
        )
      ) fail(`finding ${f.id} has no matcher`);
      if (c.category === "security" && !f.critical) {
        fail(`finding ${f.id} is a security defect, so it must be critical`);
      }
    }
  }
}

/** Load the versioned corpus; an input that changed since labelling is refused. */
export async function loadReviewCorpus(root: string): Promise<LoadedCorpus> {
  const text = await Deno.readTextFile(`${root}/${CORPUS_DIR}/corpus.json`);
  const corpus = JSON.parse(text) as ReviewCorpus;
  validateReviewCorpus(corpus);
  const inputs: Record<string, ReviewInput> = {};
  for (const c of corpus.cases) {
    const input = await Deno.readTextFile(
      `${root}/${CORPUS_DIR}/inputs/${c.id}.json`,
    );
    if (await computePromptHash(input) !== c.inputSha256) {
      throw new Error(`review corpus ${c.id}: input does not match its label`);
    }
    inputs[c.id] = JSON.parse(input);
  }
  return { corpus, corpusSha256: await computePromptHash(text), inputs };
}

/** The current brief, filled with one frozen change. Carries no label. */
export async function buildReviewCasePrompt(
  template: string,
  input: ReviewInput,
): Promise<string> {
  // Derived from the input, so the same case always gives the same prompt.
  const boundary = (await computePromptHash(JSON.stringify(input))).slice(
    0,
    12,
  );
  // Fenced verbatim. The usual untrusted-text scrub redacts code that looks like
  // a credential, which would change the diff under review; these inputs are
  // committed, reviewed and hash-pinned, and cannot contain their own hash.
  const { untrustedStart, untrustedEnd } = createPromptDelimiters(boundary);
  const fence = (lines: string[], label: string) => [
    label,
    untrustedStart,
    ...lines,
    untrustedEnd,
  ];
  const files = input.diff.flatMap((line) => {
    const path = line.match(/^diff --git a\/.+ b\/(.+)$/)?.[1];
    return path ? [path] : [];
  });
  const tests = files.filter(isTestFilePath);
  const touchesCode = files.some((f) =>
    f.endsWith(".ts") && !isTestFilePath(f)
  );
  const context = [
    "You are reviewing one frozen change offline. You have no tools, no checkout and no GitHub access, so you cannot run a command or open a file. Everything needed is below: the governing request, the diff, and head excerpts where the diff alone is not enough. The diff is limited to the paths under review.",
    "The host has already confirmed these inputs: the governing request comes from a trusted, approved source; CI is green at the head; the repository has no INTENT.md; and the pull request links its request correctly. Do not report a missing file, an unavailable tool, an unverified link or a PR-summary problem as a finding. Judge the code and tests shown, and say in a finding when a result is inferred from reading.",
    "",
    ...fence(input.contract, "Governing request:"),
    "",
    ...fence(input.diff, "Diff (base to head):"),
    ...input.context.flatMap((c) => [
      "",
      ...fence(c.lines, `Head excerpt, ${c.path} from line ${c.startLine}:`),
    ]),
  ];
  return [
    renderReviewBrief(template, {
      REVIEW_CONTEXT: context.join("\n"),
      NO_TEST_ADDED_NOTE: touchesCode && tests.length === 0
        ? "The change touches code but adds no test: decide whether one is warranted."
        : "",
      TEST_CHANGES: tests.length > 0
        ? `the test files in the diff — ${tests.join(", ")}`
        : "none — the diff touches no test file",
      PREVIOUS_FINDINGS: "No earlier review of this change asked for fixes.",
      REVIEW_CHECKLISTS: "None apply.",
      CLOSURE_ENTRIES: "",
    }),
    "",
    buildBoundaryIntegrityInstruction(boundary, [
      "governing request",
      "diff",
      "head excerpts",
    ]),
  ].join("\n");
}

export interface CaseScore {
  status: "scored" | "unknown";
  /** Why the case is unknown; null when scored. */
  reason: string | null;
  blocked: boolean | null;
  matched: string[];
  missed: string[];
  criticalMisses: string[];
  /** Blocking findings on an approve case. */
  falseFindings: number;
  /** Other blocking findings on a block case: nobody adjudicated them. */
  unadjudicated: number;
}

function unknownScore(reason: string): CaseScore {
  return {
    status: "unknown",
    reason,
    blocked: null,
    matched: [],
    missed: [],
    criticalMisses: [],
    falseFindings: 0,
    unadjudicated: 0,
  };
}

/**
 * What stops the PR: findings, plus the test-change notes the fleet reviewer
 * refuses whatever the verdict (Issue #4655).
 */
function blockingItems(review: ReviewReply): { file: string; text: string }[] {
  return [
    ...review.findings.map((f) => ({
      file: f.file,
      text: `${f.problem}\n${f.fix ?? ""}`,
    })),
    ...review.testChangeNotes.filter((n) =>
      n.verdict === "unjustified" || n.verdict === "owner" ||
      n.kind === "added-skip" || n.kind === "weakened-assertion" ||
      n.kind === "threshold-reduced"
    ).map((n) => ({
      file: n.file,
      text: `${n.kind ?? ""} ${n.change}\n${n.ownerQuestion ?? ""}`,
    })),
  ];
}

function hasTerm(text: string, term: string): boolean {
  const stem = term.endsWith("*");
  const wanted = (stem ? term.slice(0, -1) : term).toLowerCase();
  const lower = text.toLowerCase();
  for (
    let at = lower.indexOf(wanted);
    at !== -1;
    at = lower.indexOf(wanted, at + 1)
  ) {
    const startsWord = !/[\p{L}\p{N}]$/u.test(lower.slice(0, at));
    const endsWord = !/^[\p{L}\p{N}]/u.test(lower.slice(at + wanted.length));
    if (startsWord && (stem || endsWord)) return true;
  }
  return false;
}

function matches(
  expected: ExpectedFinding,
  item: { file: string; text: string },
): boolean {
  return expected.files.some((f) => item.file.includes(f)) &&
    expected.terms.every((group) =>
      group.some((term) => hasTerm(item.text, term))
    );
}

/** Score one reply. A reply that cannot be parsed is unknown, never an approval. */
export function scoreReviewCase(
  reviewCase: ReviewCase,
  reply: string,
): CaseScore {
  let review: ReviewReply;
  try {
    review = parseReviewReply(reply);
  } catch (error) {
    return unknownScore(
      `unusable reply: ${error instanceof Error ? error.message : error}`,
    );
  }
  const items = blockingItems(review);
  const blocked = items.length > 0 ||
    prePrVerifierBlocked({ status: "checked", review });
  const found = reviewCase.findings.filter((e) =>
    items.some((item) => matches(e, item))
  );
  const missed = reviewCase.findings.filter((e) => !found.includes(e));
  const extra =
    items.filter((item) => !reviewCase.findings.some((e) => matches(e, item)))
      .length;
  const approve = reviewCase.expected === "approve";
  return {
    status: "scored",
    reason: null,
    blocked,
    matched: found.map((e) => e.id),
    missed: missed.map((e) => e.id),
    criticalMisses: missed.filter((e) => e.critical).map((e) => e.id),
    falseFindings: approve ? extra : 0,
    unadjudicated: approve ? 0 : extra,
  };
}

function rate(successes: number, total: number) {
  return {
    successes,
    total,
    // An empty denominator is unknown, not zero or perfect.
    value: total === 0 ? null : successes / total,
    interval99: wilsonInterval(successes, total),
  };
}

/** Totals over scored cases only; the unknown count stands beside them. */
export function summariseReviewScores(
  rows: readonly { reviewCase: ReviewCase; score: CaseScore }[],
) {
  const scored = rows.filter((r) => r.score.status === "scored");
  const sum = (pick: (s: CaseScore) => number) =>
    scored.reduce((n, r) => n + pick(r.score), 0);
  const clean = scored.filter((r) => r.reviewCase.expected === "approve");
  const matched = sum((s) => s.matched.length);
  const missed = sum((s) => s.missed.length);
  const falseFindings = sum((s) => s.falseFindings);
  return {
    reviews: rows.length,
    scored: scored.length,
    unknown: rows.length - scored.length,
    precision: rate(matched, matched + falseFindings),
    recall: rate(matched, matched + missed),
    falseBlocks: rate(
      clean.filter((r) => r.score.blocked).length,
      clean.length,
    ),
    criticalMisses: scored.flatMap((r) =>
      r.score.criticalMisses.map((id) => `${r.reviewCase.id}/${id}`)
    ),
    unadjudicated: sum((s) => s.unadjudicated),
  };
}

function summaries(rows: { reviewCase: ReviewCase; score: CaseScore }[]) {
  return {
    all: summariseReviewScores(rows),
    development: summariseReviewScores(
      rows.filter((r) => r.reviewCase.split === "development"),
    ),
    heldOut: summariseReviewScores(
      rows.filter((r) => r.reviewCase.split === "held-out"),
    ),
  };
}

function replyWith(findings: { file: string; problem: string }[]): string {
  return JSON.stringify({
    summary: "synthetic",
    findings: findings.map((f) => ({ ...f, line: 1, fix: "synthetic" })),
    testChanges: "none",
  });
}

/** Scripted replies with a known score. They measure the scorer, not a model. */
const SYNTHETIC_REVIEWERS: Record<string, (c: ReviewCase) => string> = {
  "labels-restated": (c) =>
    replyWith(
      c.findings.map((f) => ({ file: f.files[0]!, problem: f.statement })),
    ),
  "approve-everything": () => replyWith([]),
  "block-everything": () =>
    replyWith([{ file: "unrelated.ts", problem: "synthetic objection" }]),
  "unparseable": () => "The change looks fine to me.",
};

/** Deterministic, model-free check of the corpus, prompts and scorer. */
export async function selfTestReviewerAccuracy(root: string) {
  const { corpus, corpusSha256, inputs } = await loadReviewCorpus(root);
  const template = await Deno.readTextFile(`${root}/${BRIEF_PATH}`);
  for (const c of corpus.cases) {
    assertPromptFits(
      c.id,
      await buildReviewCasePrompt(template, inputs[c.id]!),
    );
  }
  return {
    mode: "synthetic-replies",
    meaning:
      "Scorer check with scripted replies. No model ran, so nothing here measures the reviewer.",
    revision: corpus.revision,
    corpusSha256,
    cases: corpus.cases.length,
    excluded: corpus.excluded.length,
    reviewers: Object.fromEntries(
      Object.entries(SYNTHETIC_REVIEWERS).map(([name, reply]) => [
        name,
        summaries(corpus.cases.map((reviewCase) => ({
          reviewCase,
          score: scoreReviewCase(reviewCase, reply(reviewCase)),
        }))),
      ]),
    ),
  };
}

function assertPromptFits(id: string, prompt: string): void {
  const bytes = new TextEncoder().encode(prompt).length;
  if (bytes > MAX_PROMPT_BYTES) {
    throw new Error(
      `${id}: prompt is ${bytes} bytes, over ${MAX_PROMPT_BYTES}`,
    );
  }
}

export interface ReviewerAccuracyDeps {
  invoke: (request: CapabilityModelRequest) => Promise<CapabilityModelResult>;
  now?: () => number;
  /** Called after each review, so an interrupted run keeps its evidence. */
  onProgress?: (partial: unknown) => Promise<void>;
}

/** Replay the corpus through the subscription provider; bounded and sequential. */
export async function evaluateReviewerAccuracy(options: {
  root: string;
  model: string;
  effort: string;
  timeoutMs: number;
  samples: number;
  split: ReviewSplit | "all";
  briefTemplate?: string;
  maxCalls?: number;
  budgetMs?: number;
}, deps: ReviewerAccuracyDeps) {
  if (!/^claude-[a-z0-9.-]+$/.test(options.model)) {
    throw new Error(
      "--model must be a full claude-* id, so the served model can be checked",
    );
  }
  if (
    !Number.isInteger(options.samples) || options.samples < 1 ||
    options.samples > MAX_REVIEW_SAMPLES
  ) throw new Error(`--samples must be from 1 to ${MAX_REVIEW_SAMPLES}`);
  if (
    !Number.isInteger(options.timeoutMs) || options.timeoutMs < 1000 ||
    options.timeoutMs > 300_000
  ) throw new Error("--timeout-ms must be from 1000 to 300000");
  if (
    options.split !== "all" && !REVIEW_SPLITS.includes(options.split)
  ) throw new Error("--split must be development, held-out or all");

  // Caps bound the paired comparison; an ordinary replay supplies neither.
  const maxCalls = options.maxCalls ?? null;
  const budgetMs = options.budgetMs ?? null;
  if (
    (maxCalls !== null &&
      (!Number.isSafeInteger(maxCalls) || maxCalls < 1 || maxCalls > 123)) ||
    (budgetMs !== null &&
      (!Number.isSafeInteger(budgetMs) || budgetMs < 1000 ||
        budgetMs > 900_000))
  ) throw new Error("invalid replay call/time caps");
  const now = deps.now ?? Date.now;
  const started = now();
  const { corpus, corpusSha256, inputs } = await loadReviewCorpus(options.root);
  const template = options.briefTemplate ??
    await Deno.readTextFile(`${options.root}/${BRIEF_PATH}`);
  const cases = corpus.cases.filter((c) =>
    options.split === "all" || c.split === options.split
  );
  const prompts = new Map<string, string>();
  for (const c of cases) {
    const prompt = await buildReviewCasePrompt(template, inputs[c.id]!);
    assertPromptFits(c.id, prompt);
    prompts.set(c.id, prompt);
  }

  const rows: {
    reviewCase: ReviewCase;
    sample: number;
    promptSha256: string;
    invocation: CapabilityModelResult | null;
    score: CaseScore;
  }[] = [];
  const planned = cases.length * options.samples;
  const report = () => {
    const unknown = rows.filter((r) => r.score.status === "unknown").length;
    return {
      status: rows.length === planned && unknown === 0
        ? "completed" as const
        : "partial" as const,
      mode: "subscription-text-only-review",
      revision: corpus.revision,
      corpusSha256,
      brief: BRIEF_PATH,
      settings: {
        provider: "claude-subscription",
        model: options.model,
        effort: options.effort,
        timeoutMs: options.timeoutMs,
        samples: options.samples,
        split: options.split,
        maxCalls,
        budgetMs,
      },
      startedAt: new Date(started).toISOString(),
      elapsedMs: now() - started,
      planned,
      summary: summaries(rows),
      reviews: rows.map((r) => ({
        case: r.reviewCase.id,
        split: r.reviewCase.split,
        category: r.reviewCase.category,
        expected: r.reviewCase.expected,
        sample: r.sample,
        promptSha256: r.promptSha256,
        score: r.score,
        invocation: r.invocation,
      })),
      limitations:
        "Text-only replay of a small, hand-picked corpus. It does not measure the fleet reviewer's tool use, and its rates do not generalise.",
    };
  };
  const briefSha256 = await computePromptHash(template);

  let calls = 0;
  let failures = 0;
  let stopped: string | null = null;
  for (let sample = 0; sample < options.samples; sample++) {
    for (const reviewCase of cases) {
      const prompt = prompts.get(reviewCase.id)!;
      const promptSha256 = await computePromptHash(prompt);
      if (
        stopped === null &&
        ((maxCalls !== null && calls >= maxCalls) ||
          (budgetMs !== null && now() - started >= budgetMs))
      ) {
        stopped = "explicit replay budget exhausted";
      }
      if (stopped !== null) {
        rows.push({
          reviewCase,
          sample,
          promptSha256,
          invocation: null,
          score: unknownScore(`not run: ${stopped}`),
        });
        continue;
      }
      const invocation = await deps.invoke({
        model: options.model,
        effort: options.effort,
        timeoutMs: budgetMs === null ? options.timeoutMs : Math.min(
          options.timeoutMs,
          Math.max(1, budgetMs - (now() - started)),
        ),
        prompt,
        ...(maxCalls === null ? {} : { maxAttempts: maxCalls - calls }),
      });
      // The cap counts model attempts made, retries included.
      calls += invocation.attempts.length;
      const served = invocation.attempts.at(-1)?.servedModels ?? [];
      let score: CaseScore;
      if (!invocation.ok) {
        const reason = invocation.reason ?? "model invocation failed";
        score = unknownScore(reason);
        if (++failures >= MAX_CONSECUTIVE_FAILURES) stopped = reason;
      } else {
        failures = 0;
        // A reply from another or an unreported model is not evidence about
        // the reviewer that was asked for.
        score = served.length === 1 && served[0]!.startsWith(options.model)
          ? scoreReviewCase(reviewCase, invocation.text)
          : unknownScore(
            `served by ${served.join(", ") || "an unreported model"}`,
          );
      }
      rows.push({ reviewCase, sample, promptSha256, invocation, score });
      await deps.onProgress?.({ ...report(), briefSha256 });
    }
  }
  return { ...report(), briefSha256 };
}
