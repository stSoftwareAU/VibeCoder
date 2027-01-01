/**
 * Progress-extension policy — the pure decision behind the re-armable hard
 * deadline (Issue #4296, part of #4290).
 *
 * #4290 decided that the flat one-hour `claudeTimeout` kill for issue work
 * should become conditional: while the run shows **both** recent tool
 * activity (`agent_progress.ts`, Issue #4293) **and** real working-tree
 * change (`worktree_progress.ts`, Issue #4294), keep extending the deadline;
 * when either signal stops, kill exactly as today.
 *
 * This module is the decision itself and nothing else — no I/O, no timers,
 * no `Date.now()`. The clock is an input, so every rule is exhaustively
 * unit-testable with no subprocess and no repository.
 *
 * Issue #508 then narrowed the tree half of that rule. A tree delta is a
 * proxy for progress that fails precisely where the work is *external* to the
 * checkout: an agent supervising a job it started makes tool calls every few
 * seconds and changes not one byte while it waits, so it looked identical to
 * one that was spinning and was killed mid-flight. The tree is therefore one
 * of several progress signals rather than the only one — a descendant process
 * burning CPU (`descendant_progress.ts`) counts as work too.
 *
 * Issue #767 then narrowed the *activity* half the same way #508 narrowed the
 * tree half. The stall window was measured from the last `tool_use` event
 * only, so an agent waiting inside one long tool call — `TaskOutput` polling
 * a background job, a multi-minute build — looked identical to one that had
 * stopped, and was killed while its stream was still moving. Liveness is
 * therefore the fresher of the tool clock and the stdout-chunk clock; the
 * progress question below is unchanged, so a chatty agent that changes
 * nothing anywhere is still refused.
 *
 * Rules encoded here:
 *
 *   - Extend only when the agent is still producing output — the last tool
 *     call **or** the last stdout chunk is inside the configured stall
 *     window — **and** at least one progress signal holds: the working tree
 *     `advanced` since the previous check, or external work is `active`.
 *   - `unknown` (the probe failed) is **not** progress, for either signal. An
 *     unverifiable run dies on schedule rather than extending forever on a
 *     broken probe, and a signal that cannot be evaluated can never become a
 *     way to earn an extension by being unmeasurable.
 *   - A tree probe that answers `unknown` does not cancel evidence that *was*
 *     measured: an advance seen by an interim check within the last interval,
 *     or a descendant process burning CPU. With neither, it kills on schedule
 *     (Issue #4294). One slow `git status` used to kill working runs.
 *   - Each grant moves the deadline a fixed increment from **now**, never
 *     from the original start, so a run that stalls dies within one
 *     increment of stalling.
 *   - There is no cap on `extensionsGranted` — #4290 accepted that
 *     deliberately, because the slot pool (#4177) bounds the blast radius to
 *     one slot. The counter is carried for logging and telemetry only.
 *   - There **is** a cap on wall-clock: the optional `ceilingMs` input
 *     (Issue #421) is the absolute epoch-ms the supervisor's own cap allows,
 *     less the shutdown reserve. A grant that would cross it is clamped to
 *     it — a run with 200 s of runway gets 200 s, not a full increment and
 *     not zero — and a run with no runway left is refused, so the worker's
 *     kill lands before `timeout` SIGTERMs the whole launcher. An undefined
 *     ceiling (CLI runs, tests, `VIBE_RUN_MAX_SECONDS=0`) is unbounded, as
 *     before. `run_hard_cap.ts` resolves it; the policy only reads it.
 *   - Every decision names the signal that decided it, because the operator
 *     reads that string in the worker log.
 *   - The tree is sampled every `checkSeconds` between deadline checks
 *     (Issue #4295), so `advanced` describes the last check window rather
 *     than the whole grant. `nextProgressCheckDelayMs()` says when to wake
 *     and `combineTreeEvidence()` folds the last sample into the verdict.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type { CallStormPolicy } from "./call_storm.ts";
import type { DescendantActivityOutcome } from "./descendant_progress.ts";
import type { RunDeadlineReporter } from "./run_deadline.ts";
import type { RunBudgetNotice } from "./wind_down_notice.ts";
import type { WorktreeProgressOutcome } from "./worktree_progress.ts";

/** Working-tree outcome since the previous check (Issue #4294). */
export type TreeProgressState = WorktreeProgressOutcome;

/**
 * Progress happening outside the checkout since the previous check
 * (Issue #508) — today, a descendant process burning CPU.
 *
 * `unknown` means the probe could not answer and is never progress.
 */
export type ExternalProgressState = DescendantActivityOutcome;

/** Tunables the policy reads. Mirrors the `progress_extension_*` config keys. */
export interface ProgressExtensionPolicy {
  /** Off by default — the feature lands dark and is switched on deliberately. */
  enabled: boolean;
  /** Seconds each grant adds to the deadline, measured from now. */
  grantSeconds: number;
  /** A tool call older than this is no longer evidence of activity. */
  activityStallSeconds: number;
  /**
   * How often the working tree is sampled between deadline checks, in
   * seconds (Issue #4295).
   *
   * Omitted (or non-positive) keeps the original cadence: the tree is looked
   * at only when the deadline expires, so `advanced` describes the whole
   * grant. With an interval set, the sample window — and therefore how
   * quickly a stall is noticed — is bounded by the interval instead.
   */
  checkSeconds?: number;
}

/** Everything the decision needs, clock included. */
export interface ProgressExtensionInput {
  /** Current time, epoch-ms. */
  nowMs: number;
  /** Epoch-ms the run started. */
  startMs: number;
  /** The deadline currently armed, epoch-ms. */
  deadlineMs: number;
  /** Epoch-ms of the last tool call, or undefined when none has been seen. */
  lastToolCallAtMs?: number;
  /**
   * Epoch-ms of the last stdout chunk the agent produced (Issue #767).
   *
   * The liveness half of the gate asks whether the agent is still producing
   * anything, and a `tool_use` event is only one way for it to answer. An
   * agent waiting *inside* one long tool call — `TaskOutput` polling a
   * background job, a `Bash` build, a subagent — emits no new tool call for
   * as long as that call runs, while its stream keeps moving. Reading the
   * tool clock alone therefore called a live agent stalled and killed it
   * (the #732 claim, refused with `tool activity stale (last tool call 483s
   * ago, window 300s)`).
   *
   * Omitted — every caller before #767 — the decision reduces exactly to the
   * tool-clock rule it always was.
   */
  lastChunkAtMs?: number;
  /** Working-tree outcome since the previous check. */
  treeState: TreeProgressState;
  /**
   * External-work outcome since the previous check (Issue #508).
   *
   * Omitted when no external probe is wired — every caller before #508 — in
   * which case the decision reduces exactly to the tree rule it always was.
   */
  externalState?: ExternalProgressState;
  /** Extensions already granted on this run. */
  extensionsGranted: number;
  /**
   * Absolute epoch-ms past which no grant may move the deadline (Issue #421).
   *
   * The finish deadline less the kill grace and the WIP reserve when a
   * timeline is set (Issue #4245); otherwise the supervisor's wall-clock cap
   * less that same reserve. Undefined means the run is uncapped — the CLI
   * single-issue path, tests, and any host that disabled the supervisor cap
   * and published no timeline — and extensions behave exactly as they did
   * before this input existed.
   */
  ceilingMs?: number;
  /**
   * Words the clamp line uses for {@link ceilingMs}.
   *
   * `"the finish deadline"` when the timeline supplied the ceiling. Absent,
   * the line keeps the run-hard-cap wording.
   */
  ceilingLabel?: "the finish deadline" | "the run hard cap";
}

/**
 * The runner's opt-in seam (Issue #4296).
 *
 * Absent from `RunClaudeOptions` — every caller other than issue work — the
 * hard watchdog stays the one-shot kill it has always been.
 */
export interface ProgressExtensionOptions {
  /** Policy tunables. `enabled: false` still yields the unchanged kill. */
  policy: ProgressExtensionPolicy;
  /**
   * Working-tree probe, injected so tests need no git repository.
   *
   * Must be bounded — the runner awaits it inside the deadline check, and a
   * probe that never resolves would hold the run open. `worktree_progress.ts`
   * bounds every git read for exactly this reason. A rejection is read as
   * `unknown`, which never earns an extension.
   */
  treeProbe: () => Promise<TreeProgressState>;
  /**
   * External-work probe over the agent's own process tree (Issue #508).
   *
   * Takes the agent's pid, which is only known once the child is spawned, so
   * the runner supplies it at call time. Same contract as `treeProbe`: it
   * must be bounded, and a rejection is read as `unknown`, which never earns
   * an extension. Absent — every caller before #508 — the decision reduces to
   * the tree rule exactly as it was.
   */
  externalProbe?: (agentPid: number) => Promise<ExternalProgressState>;
  /**
   * Where the wind-down notice goes when the run approaches the hard cap
   * (Issue #508).
   *
   * Injected so the runner writes no files itself: the runtime wiring points
   * it at the agent's checkout, and tests point it at an array. A sink that
   * throws is logged and ignored — telling the agent about its budget must
   * never decide whether the run lives.
   */
  onWindDown?: (notice: RunBudgetNotice) => Promise<void> | void;
  /**
   * Seconds of runway at or below which the wind-down notice is emitted
   * (Issue #508). Defaults to {@link DEFAULT_WIND_DOWN_SECONDS}.
   */
  windDownSeconds?: number;
  /**
   * What the full quality gate took on this repository this run (Issue
   * #1138), measured by the baseline gate. The notice is written from the
   * wider of the wind-down window and what the gate needs, so a repo with a
   * slow gate is warned earlier than one with a fast gate. Absent, the
   * fleet-wide assumption applies.
   */
  typicalGateSeconds?: number;
  /**
   * Where each granted extension is reported (Issue #4297).
   *
   * Purely observational — the shutdown drain reads it to account for a
   * legitimately extended run as in-flight. A reporter that throws is logged
   * and ignored: telemetry must never decide whether a run lives.
   */
  onExtension?: RunDeadlineReporter;
  /**
   * Absolute epoch-ms ceiling for every grant on this run (Issue #421).
   *
   * The finish deadline less the reserve when a timeline is set (Issue
   * #4245); otherwise the supervisor's published cap (`run_hard_cap.ts`).
   * Absent means uncapped, which is what the CLI single-issue path and the
   * tests get when no timeline is published.
   */
  ceilingMs?: number;
  /**
   * Words a clamped grant uses. Set to `"the finish deadline"` when
   * {@link ceilingMs} is that deadline. Absent keeps the run-hard-cap wording.
   */
  ceilingLabel?: "the finish deadline" | "the run hard cap";
  /**
   * Call-storm guard, evaluated at each interim check (Issue #2230).
   *
   * Declining to extend does nothing until the deadline arrives, so a run
   * polling a background job turn by turn kept its whole budget. With this
   * policy wired, an interim check that sees a flood of tool calls and a
   * checkout that has not moved for a whole window stops the agent there and
   * then, and the existing WIP-preservation path keeps what it committed.
   *
   * Absent — every caller before #2230, and every phase that passes no
   * progress-extension option — nothing is evaluated and the behaviour is
   * unchanged.
   */
  callStorm?: CallStormPolicy;
}

/** What the watchdog should do when the deadline expires. */
export type ProgressExtensionDecision =
  | { action: "extend"; newDeadlineMs: number; reason: string }
  | {
    action: "kill";
    reason: string;
    /**
     * Set when the kill is a scheduled release rather than a stall
     * (Issue #424, parent #397): the run was progressing and the wall clock
     * left no runway. `"finish-deadline"` is the two-hour finish (Issue
     * #4245); `"hard-cap"` is the supervisor cap. The runner carries this to
     * the failure reason so the issue comment names that cause instead of
     * blaming the issue for running out of time. Absent means the run stalled
     * inside its own budget: a genuine timeout.
     */
    cause?: "hard-cap" | "finish-deadline";
  };

/** Whole seconds, for operator-facing reason strings. */
function seconds(ms: number): number {
  return Math.max(0, Math.round(ms / 1000));
}

/**
 * The check interval in milliseconds, or 0 when the policy samples the
 * working tree at the deadline only (Issue #4295).
 *
 * @param policy - Enable flag and check interval.
 * @returns Interval in ms; 0 means "no interim sampling".
 */
export function progressCheckIntervalMs(
  policy: ProgressExtensionPolicy,
): number {
  if (!policy.enabled) return 0;
  const configured = policy.checkSeconds ?? 0;
  return configured > 0 ? configured * 1000 : 0;
}

/**
 * How long until the watchdog should next wake (Issue #4295).
 *
 * Pure. With a check interval configured the watchdog wakes on the interval
 * to sample the working tree, and on the deadline itself to decide — whichever
 * comes first. Without one the only wake is the deadline, exactly as #4296
 * shipped it.
 *
 * @param nowMs - Current time, epoch-ms.
 * @param deadlineMs - The deadline currently armed, epoch-ms.
 * @param policy - Enable flag and check interval.
 * @returns Milliseconds to wait, never negative.
 */
export function nextProgressCheckDelayMs(
  nowMs: number,
  deadlineMs: number,
  policy: ProgressExtensionPolicy,
): number {
  const untilDeadline = Math.max(0, deadlineMs - nowMs);
  const interval = progressCheckIntervalMs(policy);
  if (interval <= 0) return untilDeadline;
  return Math.min(untilDeadline, interval);
}

/** A working-tree verdict recorded by an interim check (Issue #4295). */
export interface TreeProgressSample {
  /** What that check saw. */
  outcome: TreeProgressState;
  /** How long ago the check ran, in milliseconds. */
  ageMs: number;
}

/**
 * Fold an interim sample into the verdict taken at the deadline (Issue #4295).
 *
 * Pure. The deadline can land moments after an interim check, leaving the
 * fresh probe a near-zero window in which nothing could plausibly have
 * changed. Carrying the previous sample forward for one check interval keeps
 * the observed window a full interval wide, so unlucky timing cannot kill a
 * run that demonstrably advanced.
 *
 * An `unknown` fresh probe is folded the same way: it says nothing about the
 * tree, so a measured advance inside the interval still stands. It adds nothing
 * of its own, so a probe that stays broken dies on schedule (Issue #4294).
 *
 * @param fresh - The verdict probed at the deadline.
 * @param sample - The most recent interim sample, if any.
 * @param policy - Supplies the check interval that bounds a sample's life.
 * @returns The tree state the decision should use.
 */
export function combineTreeEvidence(
  fresh: TreeProgressState,
  sample: TreeProgressSample | undefined,
  policy: ProgressExtensionPolicy,
): TreeProgressState {
  if (fresh === "advanced") return fresh;
  const interval = progressCheckIntervalMs(policy);
  if (interval <= 0 || sample === undefined) return fresh;
  if (sample.outcome === "advanced" && sample.ageMs <= interval) {
    return "advanced";
  }
  return fresh;
}

/** An external-work verdict recorded by an interim check (Issue #508). */
export interface ExternalProgressSample {
  /** What that check saw. */
  outcome: ExternalProgressState;
  /** How long ago the check ran, in milliseconds. */
  ageMs: number;
}

/**
 * Fold an interim external sample into the verdict taken at the deadline
 * (Issue #508).
 *
 * The twin of {@link combineTreeEvidence}, and for the same reason: a
 * deadline landing moments after an interim check leaves the fresh probe a
 * near-zero window in which no descendant could plausibly have accumulated a
 * measurable second of CPU. Carrying the previous sample forward for one
 * check interval keeps the observed window a full interval wide.
 *
 * An `unknown` fresh reading is never overridden — an unmeasurable signal
 * must not earn an extension.
 *
 * @param fresh - The verdict probed at the deadline.
 * @param sample - The most recent interim sample, if any.
 * @param policy - Supplies the check interval that bounds a sample's life.
 * @returns The external state the decision should use.
 */
export function combineExternalEvidence(
  fresh: ExternalProgressState,
  sample: ExternalProgressSample | undefined,
  policy: ProgressExtensionPolicy,
): ExternalProgressState {
  if (fresh === "active") return fresh;
  if (fresh === "unknown") return fresh;
  const interval = progressCheckIntervalMs(policy);
  if (interval <= 0 || sample === undefined) return fresh;
  if (sample.outcome === "active" && sample.ageMs <= interval) return "active";
  return fresh;
}

/** Whether the agent is still producing anything (Issues #767, #2720). */
export type AgentLiveness =
  | { live: true; activity: string }
  | { live: false; reason: string };

/**
 * The liveness half of the progress-extension gate, shared by the issue path
 * ({@link decideProgressExtension}) and the maintenance-handler watchdog
 * ({@link decideHandlerExtension}, Issue #2720).
 *
 * Pure. Liveness is "is the agent still producing anything?" (Issue #767), so
 * the fresher of the two clocks answers it: an agent waiting inside one long
 * tool call issues no new `tool_use` while its stream keeps moving, and
 * reading the tool clock alone killed exactly that agent on #732.
 *
 * @param input - Clock and the two activity timestamps.
 * @param policy - Supplies the stall window.
 * @returns Live with a phrase naming the clock that kept it alive, or not
 *   live with the reason.
 */
export function assessAgentLiveness(
  input: Pick<
    ProgressExtensionInput,
    "nowMs" | "lastToolCallAtMs" | "lastChunkAtMs"
  >,
  policy: Pick<ProgressExtensionPolicy, "activityStallSeconds">,
): AgentLiveness {
  if (input.lastToolCallAtMs === undefined) {
    return { live: false, reason: "no tool activity recorded" };
  }

  const idleSeconds = seconds(input.nowMs - input.lastToolCallAtMs);
  const streamIdleSeconds = input.lastChunkAtMs === undefined
    ? undefined
    : seconds(input.nowMs - input.lastChunkAtMs);
  const liveSeconds = Math.min(idleSeconds, streamIdleSeconds ?? idleSeconds);
  if (liveSeconds > policy.activityStallSeconds) {
    return {
      live: false,
      reason: `tool activity stale (last tool call ${idleSeconds}s ago` +
        (streamIdleSeconds === undefined
          ? ""
          : `, last agent output ${streamIdleSeconds}s ago`) +
        `, window ${policy.activityStallSeconds}s)`,
    };
  }

  // Name whichever clock kept the run alive, so the operator reading the log
  // can tell "still calling tools" from "waiting inside one long tool call".
  return {
    live: true,
    activity: streamIdleSeconds !== undefined && streamIdleSeconds < idleSeconds
      ? `agent output ${streamIdleSeconds}s ago (last tool call ` +
        `${idleSeconds}s ago)`
      : `tool activity ${idleSeconds}s ago`,
  };
}

/** Everything the maintenance-handler decision needs (Issue #2720). */
export interface HandlerExtensionInput {
  /** Current time, epoch-ms. */
  nowMs: number;
  /**
   * The freshest activity across the handler's own live agent runs, or
   * undefined when it has none — a handler wedged outside its agent.
   */
  activity?: { lastToolCallAtMs?: number; lastChunkAtMs?: number };
  /**
   * A post-agent landing step still running (Issue #4173): commit, the
   * pre-commit safety gate or push of the result the agent just produced.
   * Absent, and with no live agent, the handler is wedged.
   */
  landing?: { step: string };
  /** Absolute epoch-ms past which the handler is abandoned regardless. */
  ceilingMs: number;
}

/**
 * Decide whether a maintenance handler's expired watchdog deadline may be
 * re-armed (Issue #2720).
 *
 * The handler twin of {@link decideProgressExtension}, on the same policy and
 * the same liveness rule. It asks only about liveness: the handler's agent is
 * the thing it is waiting on, and that agent's own runner already applies the
 * full tree-and-descendant test to its own deadline. Once that agent has
 * exited, a landing step that is still committing, gating or pushing its
 * result counts as liveness too (Issue #4173). A handler with neither is
 * wedged. Bounded by an absolute ceiling, so a live but endless handler is
 * still abandoned.
 *
 * Pure: same inputs, same decision, no side effects.
 *
 * @param input - Clock, the handler's agent activity, landing step and ceiling.
 * @param policy - Enable flag, grant increment and stall window.
 * @returns Extend with the new deadline, or kill — each with a reason.
 */
export function decideHandlerExtension(
  input: HandlerExtensionInput,
  policy: ProgressExtensionPolicy,
): ProgressExtensionDecision {
  if (!policy.enabled) {
    return { action: "kill", reason: "progress extension disabled" };
  }
  let activity: string;
  if (input.activity === undefined) {
    if (input.landing === undefined) {
      return { action: "kill", reason: "no live agent run of this handler" };
    }
    activity = `landing step ${input.landing.step} still running`;
  } else {
    const liveness = assessAgentLiveness(
      { nowMs: input.nowMs, ...input.activity },
      policy,
    );
    if (!liveness.live) return { action: "kill", reason: liveness.reason };
    activity = `${liveness.activity} (within the ` +
      `${policy.activityStallSeconds}s window)`;
  }
  if (input.ceilingMs - input.nowMs <= 0) {
    return {
      action: "kill",
      reason: `absolute ceiling reached despite ${activity}`,
    };
  }
  return {
    action: "extend",
    newDeadlineMs: Math.min(
      input.nowMs + policy.grantSeconds * 1000,
      input.ceilingMs,
    ),
    reason: activity,
  };
}

/**
 * Decide whether an expired deadline may be extended.
 *
 * Pure: same inputs, same decision, no side effects.
 *
 * @param input - Clock, deadline and the progress signals.
 * @param policy - Enable flag, grant increment and stall window.
 * @returns Extend with the new deadline, or kill — each with a reason
 *   naming the signal that decided it.
 */
export function decideProgressExtension(
  input: ProgressExtensionInput,
  policy: ProgressExtensionPolicy,
): ProgressExtensionDecision {
  if (!policy.enabled) {
    return { action: "kill", reason: "progress extension disabled" };
  }

  const liveness = assessAgentLiveness(input, policy);
  if (!liveness.live) return { action: "kill", reason: liveness.reason };
  const activity = liveness.activity;

  const externalState = input.externalState;
  if (input.treeState === "unknown" && externalState !== "active") {
    // Fail-safe direction (Issue #4294): a probe that cannot answer is not
    // evidence of progress, so with nothing else measured the run dies on
    // schedule.
    return {
      action: "kill",
      reason: "working-tree probe returned unknown — progress unverifiable",
    };
  }

  // The tree is one signal of several (Issue #508): an unchanged checkout is
  // a stall only when nothing is happening outside it either.
  if (input.treeState !== "advanced" && externalState !== "active") {
    return {
      action: "kill",
      reason: externalState === undefined
        // No external probe wired — the pre-#508 wording, unchanged.
        ? `working tree unchanged despite ${activity}`
        : `working tree unchanged and no descendant process doing work ` +
          `(external ${externalState}) despite ${activity}`,
    };
  }

  // From now, not from the original start: a run that stalls after this
  // grant dies within one increment of stalling.
  const grantedDeadlineMs = input.nowMs + policy.grantSeconds * 1000;
  const advancing = input.treeState === "advanced"
    ? "working tree advanced"
    : `a descendant process is doing work (working tree ${input.treeState})`;
  const progressing = `${advancing} and ${activity} ` +
    `(within the ${policy.activityStallSeconds}s window)`;

  // The supervisor's cap bounds the wall clock (Issue #421). Applied last:
  // the two progress signals decide *whether* to extend, and the ceiling only
  // decides *how far*, so a stalled run is never rescued by having runway.
  if (input.ceilingMs !== undefined) {
    const runwayMs = input.ceilingMs - Math.max(input.nowMs, input.deadlineMs);
    // The finish deadline and the supervisor cap share this clamp. The label
    // is what the `[progress-extension]` line names; absent, the wording stays
    // the hard-cap sentence the #421 tests pin.
    const finish = input.ceilingLabel === "the finish deadline";
    const label = finish ? "the finish deadline" : "the run hard cap";
    if (runwayMs <= 0) {
      return {
        action: "kill",
        // A scheduled release, not a stall (Issue #424): both progress
        // signals held and only the wall clock stopped the run.
        cause: finish ? "finish-deadline" : "hard-cap",
        reason: finish
          ? `finish deadline reached — no runway left before the finish ` +
            `deadline, so stopping now to preserve work in progress`
          : `run hard cap reached — no runway left before the supervisor ` +
            `terminates this run, so stopping now to preserve work in progress`,
      };
    }
    if (grantedDeadlineMs > input.ceilingMs) {
      return {
        action: "extend",
        newDeadlineMs: input.ceilingMs,
        reason: `${progressing} — grant clamped to ${label}: ` +
          `${seconds(runwayMs)}s of runway left, not the full ` +
          `${policy.grantSeconds}s`,
      };
    }
  }

  return {
    action: "extend",
    newDeadlineMs: grantedDeadlineMs,
    reason: progressing,
  };
}
