/**
 * Terminal coding-run failure disposition (Issue #1949).
 *
 * The planning and question processors have always routed their failures
 * through `handleIssueFailure`, which writes a diagnostic comment and the
 * `failed-once` label. The ordinary *coding* path never did. Every
 * failure there recorded a flat 600 s cooldown and nothing else, so an
 * issue that failed in 40 seconds was fully eligible again six minutes
 * later and was re-claimed every cycle for ever: a weekly fleet review
 * found three findings in one repository claimed 82 times in seven days.
 *
 * This module is the single decision point that fixes it. It answers one
 * question about a terminal failure reason — *is this transient
 * infrastructure, or is it the issue?* — and applies the ladder when it is
 * the issue.
 *
 * Issue #4158: the ladder is never terminal. An assigned issue is completed,
 * never parked (DESIGN-PRINCIPLES.md): every non-transient failure writes
 * its record and keeps `failed-once`, and the escalating cooldown alone
 * paces the next attempt — at most one a day once the failures repeat. The
 * worker never applies `failed`, and never hands the issue to a human.
 *
 * ```mermaid
 * flowchart TD
 *     F["Coding run fails"] --> S{"phase=setup, or<br/>detectHostFault(reason)?"}
 *     S -->|"yes (Issue #2954)"| U["released unlabelled,<br/>no attempt consumed"]
 *     S -->|"no"| C{"classifyCodingFailure"}
 *     C -->|"account state: rate limit,<br/>out of credit, interrupted,<br/>scheduled release, deadline-bound timeout<br/>host state: OOM, full disk,<br/>crash, missing tools, external kill<br/>host capability: token lacks<br/>the workflow scope"| T["transient:<br/>flat 600 s cooldown,<br/>no attempt consumed"]
 *     C -->|"anything else"| L["ladder:<br/>failed-once record<br/>+ escalating cooldown"]
 *     L --> L1["each failure: record,<br/>cooldown 2 h → 6 h → 24 h"]
 *     L1 --> L2["retried when the cooldown ends,<br/>never parked (Issue #4158)"]
 * ```
 *
 * Pure classification (`classifyCodingFailure`) is separated from the side
 * effect (`applyCodingFailureLadder`) so the policy is testable without a
 * GitHub client.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type { Result } from "../types.ts";
import type { CooldownFailureKind } from "./cooldown_state.ts";
import {
  DEADLINE_BOUND_TIMEOUT_MARKER,
  detectFailureCategory,
  type FailureCategory,
  isInfrastructureFailure,
  isTimeoutClassFailureReason,
  isWorkerGateCategory,
} from "./failure_diagnosis.ts";
import { detectHostFault } from "./host_fault.ts";
import {
  classifyRunFailure,
  type RunFailureClassification,
} from "./run_outcome_classifier.ts";
import type { handleIssueFailure } from "./label_failure.ts";
import type {
  HandleFailureOptions,
  HandleFailureResult,
  LabelConfig,
} from "./label_types.ts";

/** What a terminal coding-run failure earns. */
export type CodingFailureDisposition =
  /** Transient infrastructure — today's plain cooldown, no attempt consumed. */
  | "transient"
  /**
   * Not the issue's failure, but the issue is still owed a written record
   * (Issue #2220): `handleIssueFailure` is called and writes its comment,
   * and the category's own arm there applies no label. No attempt consumed
   * and no escalating cooldown, exactly as `transient`.
   */
  | "record-only"
  /** The issue's own failure — the `failed-once` record plus the cooldown. */
  | "ladder";

/** The decision for one terminal coding-run failure. */
export interface CodingFailureDecision {
  disposition: CodingFailureDisposition;
  /** The diagnosed category the decision was taken from. */
  category: FailureCategory;
  /** The `run_outcome_classifier` class slug (`usage-limit`, `timeout`, …). */
  failureClass: string;
  /** Cooldown kind to record; `undefined` for a transient failure. */
  cooldownKind?: CooldownFailureKind;
  /** One short sentence naming the evidence that decided it. */
  rationale: string;
}

/**
 * The failure classes that are transient infrastructure, never the issue.
 *
 * Three groups, all of which would blame the issue for something that is not
 * the issue:
 *
 * - **Account state** — `usage-limit`, `interrupted` and `scheduled-release`
 *   are the three the issue names; `out-of-credit` is the same account-state
 *   bucket the classifier puts beside `usage-limit`, and permanently failing
 *   an issue because the account ran out of credit would blame the issue for
 *   the fleet's billing.
 * - **Host state** — a full disk, an OOM kill, a crashed worker, a tool
 *   missing from the image and an unexplained external kill are the host's
 *   fault. The run-outcome auto-filer (Issue #4329) already files those
 *   against the *worker*, so making them consume the issue's two attempts
 *   would permanently sideline a perfectly good issue after two host
 *   incidents.
 * - **Host capability** — `token-scope` is this host's token lacking the
 *   `workflow` scope a `.github/workflows/` change needs (Issue #2689).
 *   Another host's token may have it, and the cooldown is per host, so the
 *   issue is left unlabelled for that host to claim instead of being parked
 *   for a human over one host's credential.
 */
const TRANSIENT_FAILURE_CLASSES: ReadonlySet<string> = new Set([
  "usage-limit",
  "interrupted",
  "scheduled-release",
  "out-of-credit",
  "disk-full",
  "oom",
  "killed-unknown",
  "worker-crash",
  "missing-tools",
  // The agent's tool runtime failed (Issue #4324): the code-mode host was
  // unavailable, or every tool call failed to spawn. The source issue did
  // nothing wrong, so it takes no failed-once mark and no escalating
  // back-off. The run-failure filer records the worker defect instead.
  "tool-runtime",
  "token-scope",
  // A damaged host shared clone (Issue #2884) is host state too: every issue
  // claimed on this host hits the same broken refs / corrupt object store,
  // and no attempt of the issue's could clear it, so it must not consume an
  // attempt or earn the escalating cooldown.
  "clone-corrupt",
]);

/**
 * Failure classes that are the REPOSITORY's state, not the issue's, but
 * that still owe the issue a written record (Issue #2220).
 *
 * `repo-config` is a ruleset or protection the repository carries: it
 * refuses every issue in the milestone identically and no attempt of the
 * issue's can clear it, so it must not consume an attempt or earn the
 * escalating 2 h → 6 h → 24 h cooldown.
 *
 * `REPO_ADMIN_REFUSED` (Issue #4442) also carries the `repo-config` class, but
 * its category is `unknown`, not `repo_config`, so it takes the normal
 * failed-once ladder (Issue #4461), not record-only. {@link classifyCodingFailure}
 * gates this set on the `repo_config` category for that reason.
 *
 * It is deliberately NOT in {@link TRANSIENT_FAILURE_CLASSES}, because a
 * transient decision returns before `handleIssueFailure` is ever reached
 * and the run would end with no record at all on the issue. The issue asked
 * for "comment once, apply **no** label", which is two different things:
 * the disposition suppresses the label and the cooldown, and
 * `handleIssueFailure`'s own `repo_config` arm writes the comment.
 */
const RECORD_ONLY_FAILURE_CLASSES: ReadonlySet<string> = new Set([
  "repo-config",
]);

/**
 * Decide what a terminal coding-run failure earns.
 *
 * `unknown` is deliberately NOT transient. The safe default for auto-filing
 * a worker defect is silence, but the safe default here is the opposite:
 * an unexplained failure that keeps happening is exactly the shape this
 * exists to stop, and the ladder still gives it a second attempt before the
 * issue leaves discovery.
 *
 * @param reason - The terminal failure reason the run produced.
 */
export function classifyCodingFailure(
  reason: string | undefined | null,
  declaredCategory?: FailureCategory,
  classification?: RunFailureClassification,
  transcript?: readonly unknown[],
): CodingFailureDecision {
  const message = reason ?? "";
  const category = declaredCategory ?? detectFailureCategory(message);
  // A caller may already hold a classification taken before the transcript
  // was read. A tool-runtime transcript overrides an agent-outcome; every
  // other supplied classification stands (Issue #4324).
  const recomputed = classifyRunFailure(
    category,
    message,
    declaredCategory !== undefined,
    transcript,
  );
  const useRecomputed = classification === undefined ||
    (classification.failureClass === "agent-outcome" &&
      recomputed.failureClass === "tool-runtime");
  const { failureClass, rationale } = useRecomputed
    ? recomputed
    : classification ?? recomputed;

  // A worker gate refusal (every WORKER_GATE_MARKERS category: summary,
  // security-fix or pre-push gate; Issues #3431, #3454, PR #3716) is the
  // worker's own refusal plus text it quotes (the agent's summary, tests or
  // raw check output), so no free-text check below may read it: a quoted "at
  // the cycle deadline", "rate limit" or "timeout" must neither make it
  // transient nor a timeout-class failure. It earns a normal attempt.
  //
  // Exception (Issue #4362): a transcript that shows the verifier or the
  // agent had no working tools is infrastructure. The recorded category may
  // still be `criteria_unmet`. That fault does not cool the issue.
  if (isWorkerGateCategory(category) && failureClass !== "tool-runtime") {
    return {
      disposition: "ladder",
      category,
      failureClass,
      cooldownKind: "non_transient",
      rationale,
    };
  }

  // A deadline-bound timeout (VibeCoder#174) is a handover, not a defeat:
  // the cycle ended with the WIP committed, so the next cycle resumes it.
  // Checked before the class table because its category is `timeout`.
  if (
    declaredCategory === undefined &&
    message.includes(DEADLINE_BOUND_TIMEOUT_MARKER)
  ) {
    return {
      disposition: "transient",
      category,
      failureClass,
      rationale:
        "The run was bound by the cycle deadline with its work preserved (VibeCoder#174) — the next cycle resumes it.",
    };
  }

  if (
    (declaredCategory !== undefined && isInfrastructureFailure(category)) ||
    TRANSIENT_FAILURE_CLASSES.has(failureClass)
  ) {
    return { disposition: "transient", category, failureClass, rationale };
  }

  // Record-only is the milestone-branch refusal (`repo_config`, Issue #2220).
  // A refused admin setting carries the same class with category `unknown`
  // (Issue #4461), so it falls through to the ladder below.
  if (
    category === "repo_config" && RECORD_ONLY_FAILURE_CLASSES.has(failureClass)
  ) {
    return { disposition: "record-only", category, failureClass, rationale };
  }

  return {
    disposition: "ladder",
    category,
    failureClass,
    // A timeout keeps its own kind so the fleet telemetry and the
    // timeout-specific hand-off wording stay accurate (Issue #4304).
    cooldownKind: (category === "timeout" ||
        (declaredCategory === undefined &&
          isTimeoutClassFailureReason(message)))
      ? "timeout"
      : "non_transient",
    rationale,
  };
}

/** What to tell the ladder about a failed coding run. */
export interface CodingFailureLadderOptions {
  repo: string;
  issueNumber: number;
  githubUser: string;
  /** The terminal failure reason the run produced. */
  failureReason: string;
  category?: FailureCategory;
  classification?: RunFailureClassification;
  /**
   * Codex session items (Issue #4324). A tool-runtime failure is transient:
   * no `failed-once`, no escalating back-off.
   */
  transcript?: readonly unknown[];
  /** The phase the run died at (`execute`, `quality_gate`, …), if known. */
  failurePhase?: string;
  /** Configured label names; defaults apply when absent. */
  labels?: LabelConfig;
}

/** Injection seam for {@link applyCodingFailureLadder}. */
export interface CodingFailureLadderDeps {
  handleIssueFailure: typeof handleIssueFailure;
}

/** What {@link applyCodingFailureLadder} did. */
export interface CodingFailureLadderOutcome {
  decision: CodingFailureDecision;
  /** The ladder's result; absent when the failure was transient or errored. */
  ladder?: HandleFailureResult;
  /**
   * Why the ladder could not be applied. The run has already failed and its
   * claim still has to be released, so the caller logs this rather than
   * throwing — but it is never discarded silently.
   */
  error?: Error;
}

/**
 * Apply the `failed-once` ladder to a terminal coding failure.
 *
 * A transient failure returns without touching GitHub, so it keeps today's
 * plain cooldown and consumes no attempt. A `record-only` failure does call
 * `handleIssueFailure` — that is where its comment is written — and the
 * category's own arm there applies no label (Issue #2220).
 */
export async function applyCodingFailureLadder(
  options: CodingFailureLadderOptions,
  deps: CodingFailureLadderDeps,
): Promise<CodingFailureLadderOutcome> {
  const decision = classifyCodingFailure(
    options.failureReason,
    options.category,
    options.classification,
    options.transcript,
  );
  if (decision.disposition === "transient") return { decision };

  const diagnosticContext = [
    options.failurePhase ? `phase=${options.failurePhase}` : "",
    `failure_class=${decision.failureClass}`,
  ].filter((part) => part.length > 0).join(";");

  const failureOptions: HandleFailureOptions = {
    repo: options.repo,
    issueNumber: options.issueNumber,
    githubUser: options.githubUser,
    failureMessage: options.failureReason,
    category: options.category,
    diagnosticContext,
    ...(options.labels ? { labels: options.labels } : {}),
  };

  try {
    const result: Result<HandleFailureResult> = await deps.handleIssueFailure(
      failureOptions,
    );
    if (!result.ok) return { decision, error: result.error };
    return { decision, ladder: result.value };
  } catch (err) {
    return {
      decision,
      error: err instanceof Error ? err : new Error(String(err)),
    };
  }
}

/**
 * Whether a failed run is a setup fault (Issue #2954): it died in the
 * `setup` phase, before the agent started, or its reason names a host
 * fault. Either way the fault is the host's or the repository's, not
 * the issue's.
 */
export function isSetupFault(
  run: { phase?: string; reason?: string | null; category?: FailureCategory },
): boolean {
  return run.phase === "setup" ||
    detectHostFault(run.reason ?? "", run.category) !== null;
}

/** One finished coding run, as the main loop sees it. */
export interface CodingRunOutcomeSummary {
  success: boolean;
  category?: FailureCategory;
  classification?: RunFailureClassification;
  /** Codex session items (Issue #4324). See {@link classifyCodingFailure}. */
  transcript?: readonly unknown[];
  /** A phase declared its own bounce (Issue #175) — not a failure. */
  expectedSkip: boolean;
  /** Cooldown kind the skip itself asked for (Issue #5989). */
  skipCooldownKind?: CooldownFailureKind;
  /** The terminal failure reason, when the run failed. */
  reason: string;
  /** A phase already stepped the ladder for this run (Issue #1949). */
  ladderApplied?: boolean;
  /** The phase the run died at, if known (Issue #2954). */
  phase?: string;
}

/** What the main loop must do about a finished coding run. */
export interface CodingFailurePlan {
  /**
   * Whether the caller must call `applyCodingFailureLadder` itself.
   *
   * True for a `ladder` decision, and for a `record-only` one — that call is
   * the only route to the issue's written record, and the decision's own arm
   * inside `handleIssueFailure` is what withholds the label (Issue #2220).
   */
  applyLadder: boolean;
  /**
   * Cooldown kind to record; absent for a success, a transient, or a skip that
   * did not ask for one.
   */
  cooldownKind?: CooldownFailureKind;
  /** The classification, absent when the run did not terminally fail. */
  decision?: CodingFailureDecision;
}

/**
 * Decide what the main loop owes a finished coding run.
 *
 * Pure, so the wiring the reported defect lives in is testable without a
 * GitHub client or a worker configuration. A run whose ladder a phase
 * already stepped always counts as an attempt — the phase judged it worth a
 * step, so the cooldown must agree even when the run's *final* reason reads
 * as transient (a quality-gate failure followed by a rate-limited retry).
 */
export function planCodingFailure(
  run: CodingRunOutcomeSummary,
): CodingFailurePlan {
  if (run.success) return { applyLadder: false };
  if (run.expectedSkip) {
    return {
      applyLadder: false,
      ...(run.skipCooldownKind ? { cooldownKind: run.skipCooldownKind } : {}),
    };
  }

  const decision = classifyCodingFailure(
    run.reason,
    run.category,
    run.classification,
    run.transcript,
  );
  if (run.ladderApplied) {
    return {
      applyLadder: false,
      cooldownKind: decision.cooldownKind ?? "non_transient",
      decision,
    };
  }

  // A setup fault (Issue #2954) is the host's or the repository's, not the
  // issue's: no cooldownKind, so no `failed-once`, no
  // escalating cooldown — the issue is released unlabelled and the release
  // comment carries the diagnosis. A `record-only` refusal (e.g. Issue
  // #2220's milestone-branch refusal) keeps its own comment instead — it
  // writes no label either way, so it falls through unchanged.
  if (
    decision.disposition === "ladder" &&
    isSetupFault({
      phase: run.phase,
      reason: run.reason,
      category: run.category,
    })
  ) {
    return { applyLadder: false, decision };
  }

  return {
    // `record-only` is included: the caller's one route into
    // `applyCodingFailureLadder` is this flag, and a repository-configuration
    // refusal still owes the issue its comment (Issue #2220). What it does
    // not earn is a label or a cooldown kind, and neither is set here.
    applyLadder: decision.disposition === "ladder" ||
      decision.disposition === "record-only",
    ...(decision.cooldownKind ? { cooldownKind: decision.cooldownKind } : {}),
    decision,
  };
}
