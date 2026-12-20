# PR Summary — Issue #6032: the no-output watchdog suspends while an agent activity is in flight

## Summary

Closes #6032

The no-output watchdog (600 s) kills the agent process tree when Claude Code
produces no stdout. But an agent that is actively working can be legitimately
silent for far longer than that: a multi-minute `cargo build` bash step produces
no stdout until it finishes, and a long API turn is silence on the wire. Two
observed fleet runs died this way (`interrupted`, no changes) — a 9-minute final
API turn on GRQ-3 and a 30-minute build step on Mac-Ultra-M2 — burning a full
agent hour and its cost each time.

`agent_progress.ts` now tracks whether an activity is in flight — a `tool_use`
without its `tool_result` (or a Codex `item.started` without its
`item.completed`), and an assistant `message_start` without a `message_stop` or
`stop_reason` delta — and exposes `activityInFlight()`. The silence watchdog in
`claude_runner.ts` suspends while that is true: it re-arms for another full
period instead of firing, for at most `IN_FLIGHT_SILENCE_PERIODS` (4) periods in
a row — 40 minutes at the default 600 s. That outlasts the 30-minute build and
the 9-minute API turn, yet a tool that never returns (the Issue #5062 wedge,
silent for ~49 minutes) is still killed in-container by the silence watchdog
rather than left to the launcher deadline — and a stream the tracker cannot
parse leaves the flag unset, so the watchdog behaves exactly as before the flag
existed (the fail-safe direction).

## Spec

### Intent and Rationale

- A watchdog that measures only stdout cannot tell a working agent from a hung
  one during a long silent step; the stream itself says which is which (the tool
  started, its result has not arrived), and the tracker already parses those
  events.
- Suspending (re-arming) rather than disarming keeps the watchdog meaningful
  between activities: a stub that goes silent with nothing in flight still dies
  on schedule.

### Essential Design Decisions

- The in-flight flag lives in `agent_progress.ts`, the module that already
  parses the stream's tool events, not in the runner's pump.
- `tool_result`, `message_stop` and any `stop_reason` delta clear the flags; a
  `message_start` sets the message flag even before any content arrives.
- The runner's suspension re-arms via the existing `resetSilenceWatchdog()`, so
  one in-flight activity extends the watchdog one period at a time and a
  completed activity restores the ordinary 600 s clock.

### Undiscoverable Facts

- A server-side API stall before the first streamed byte emits no event at all,
  so it is indistinguishable from a hung agent and still trips the watchdog —
  the issue's retry path re-claims such runs. The observed GRQ-3 turn had
  already streamed its `message_start`, which is the covered shape.

## Evidence

Backend run-control change; no workflow or UI files.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — An in-flight tool step counts as activity for the no-output
  watchdog, so a long silent build does not kill a working run — evidence:
  `worker/deno/tests/claude_runner_test.ts::runClaudeWithTimeout - a silent in-flight tool step suspends the no-output watchdog (Issue #6032)`
  — reviewer: met
- **met** — Regression tests replay both observed shapes and assert the run
  survives past today's cut points — evidence: the tool-step test above and
  `worker/deno/tests/claude_runner_test.ts::runClaudeWithTimeout - a silent in-flight assistant message suspends the no-output watchdog (Issue #6032)`;
  `worker/deno/tests/agent_progress_test.ts` pins every flag transition
  (tool_use/tool_result, message boundaries, Codex started/completed) —
  reviewer: met
- **met** — The runs are not replayed verbatim; fixtures only — evidence: the
  tests use synthetic stub agents and a fake clock; no real issue text or
  credentials appear — reviewer: met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — no workflow files touched; no shared label caches; no "how"
  assertions on internal mocks (the new tests assert the run's public outcome,
  `timedOut`/`timeoutReason`, and the tracker's public `activityInFlight`);
  Australian English; single-purpose commit. Review-enforced rules checked: the
  pre-existing silence-watchdog tests still kill a silent stub exactly as before
  (fail-safe unchanged).

## Test Plan

- `deno task test:unit` over `agent_progress_test.ts` (24 passed),
  `claude_runner_test.ts` (62 passed, three consecutive runs),
  `claude_runner_call_storm_2230_test.ts` and
  `claude_runner_check_interval_4295_test.ts`: all green.
- The two new runner tests drive the real spawn + pump with a fake clock and a
  gate instead of sleeps, so the watchdog point is crossed before the gate is
  released, in that order and no other.
- `deno task check`, `deno fmt --check` and `deno lint` clean on the changed
  files.
- CI runs the wide suites.

### CI hang repair

- CI job `156044193380` reached its 20-minute limit while the existing
  progress-extension silence test waited for a kill. The same suite timed out
  locally at 60 seconds before this repair.
- The old fixture emitted a tool start and never its result. Issue #6032 says
  "An in-flight tool step counts as activity for the no-output watchdog and the
  progress-extension rule (or the watchdog is suspended while any tool step is
  running), so a long silent build does not kill a working run." The
  idle-timeout control now completes the tool before becoming silent. Its exact
  `timedOut: true` and `timeoutReason: no-output` assertions remain, and it
  still proves a hard-budget extension does not exempt an idle run.
- The in-flight survival and bounded-wedge tests remain separate controls. The
  two survival tests now wait for the runner's activity notification instead of
  sleeping 300 ms before advancing their fake clock.
- After repair, all 103 tests in the five affected suites passed. The combined
  command still reported the pre-existing check-interval file above its timing
  budget under local load. Both tests passed within budget when run separately.
  No budget or CI timeout was increased.

## Merge verification

- Current-head CI and independent review: pending.
