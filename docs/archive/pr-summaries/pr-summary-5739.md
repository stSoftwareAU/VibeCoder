## Summary

A completion-phase quality gate threw away finished, pushed work on GRQ-25
(`GRQ-AutoTrader#7718`). The host was above its disk floor and short only of the
cargo headroom. The gate now runs in that case, records the cargo builds as left
to CI, and the PR is raised. Below the floor, a quality-gate park, or a
quality-fix agent stopped by the guard, is released as `host_disk` through the
execute phase's protective stop, which keeps the work on the issue branch. The
cargo budget also no longer turns "skip cargo" into "refuse" because a trivial
prune freed a few bytes. Closes #5739.

## Spec

### Intent and Rationale

- The GRQ-25 run passed its pre-push gate (cargo included), and the PR-summary
  recovery committed and pushed. The recovery's quality-gate re-run was then
  parked. The park said `cargo builds wait for CI`, yet the gate turned it into
  an `internal_error` failure: `no_pr:internal_error:completion`, class
  `disk-full`, and the host went red.
- The issue-run quality gate (`quality_gate.ts` `runQualityGate`) runs no cargo
  stage at all. Its stages are the worker's static checks, Mermaid,
  markdownlint, semgrep, Checkov, gitleaks and (only with a Deno worker
  directory, which the phase never passes) Deno checks. Cargo runs in the
  pre-push gate and in CI. "Skip the cargo stages" therefore reduces to "do not
  refuse the gate for the cargo headroom". That is the smallest sound behaviour,
  and it is what this change does.

### Essential Design Decisions

- **Reuse, not a parallel mechanism.** The park reason a headroom-only shortfall
  produces is `heavyBuildAdmission`'s `merge-only` reason, which always carries
  `CARGO_BUILD_SKIPPED_FOR_MERGE`. `runQualityGateBody` tells it from a
  below-floor park with the existing `deferralSkipsCargoForMerge`. A
  `merge-only` admission is reached only after `judgeHostDiskForBuild` found the
  host above its floor.
- **Recording the deferral.** The gate appends a `SKIPPED` stage `cargo builds`
  whose reason begins `cargo builds wait for CI (Issue
  #4326)`. The run-stats
  comment already renders stage outcomes (Issue #3726), so the reviewer sees
  that cargo was left to CI. The full budget verdict is logged at WARNING
  (degraded, continuing).
- **One protective-stop path.** The execute phase's `releaseInterrupted` closure
  is now `releaseInterruptedRun` in `phases/run_wip_preservation.ts`, beside
  `preserveRunWip` and `releaseRunAtFinishDeadline`. The execute phase calls it
  as before. The quality gate calls it for a below-floor park and for a fix
  agent that returns a typed `HostDiskParkError`. The only behaviour difference
  in the extraction is that the elapsed time reads 0 instead of the epoch when
  `executeStartTime` is unset, as `releaseRunAtFinishDeadline` already does. The
  execute phase always sets that field.
- **The budget judges the remaining shortfall.** `enforceEphemeralCargoBudget`
  returns `skipCargoBuild: true` whenever the host is at or above its floor and
  the headroom is still short, whatever was pruned. `proceed` stays false, so a
  partial prune still cannot start a build. `shouldSkipEphemeralCargoBuild` (the
  milestone merge and resolution gates) inherits this.
- **The pre-push gate does not have this shape.** `pre_push_gate.ts` and
  `git_push.ts` never call `parkInFlightBuild`. They only classify a real
  disk-full output as infrastructure, so they are unchanged. The `#7522` park in
  the issue was the run's own cache taking the host below the floor, which is
  working as designed.
- **Test seam.** `QualityDeps.parkBuild` is optional. Production leaves it unset
  and gets `parkInFlightBuild`. The new tests pass the real `parkInFlightBuild`
  over an in-memory ephemeral root, so no test prunes a real cargo cache.
  `security_fix_discrimination.ts` and `merge_fast_checks.ts` take their park
  the same way.

### Undiscoverable Facts

- GRQ-25 figures from the issue: 46.9 GB free, floor 46.0 GB plus headroom 25.0
  GB, own cache 18.1 GB, recent sibling caches 20.0 GB, 0.1 GB pruned, 5.9 GB
  still short. The composition test uses these figures, and the red run
  reproduced the incident's park message word for word.

## Evidence

Backend-only change, with no UI files. The evidence is the unit tests below.

```mermaid
flowchart TD
    P[parkInFlightBuild before the quality gate] -->|null| G[run the gate]
    P -->|merge-only: above floor, cargo headroom short| D[log WARNING and record a SKIPPED cargo builds stage]
    D --> G
    G -->|passed| PR[completion re-runs and the PR is raised]
    P -->|defer: below the floor| R[releaseInterruptedRun: wip commit and handover on the issue branch]
    R --> H[failure, category host_disk, no PR this run]
```

## Reproduction

- **symptom** — the summary recovery's quality-gate re-run on a cargo checkout
  with 46.9 GB free (floor 46.0 GB, headroom 25.0 GB) returned `internal_error`
  with the park reason, so no PR was raised.
- **status** — `verified` — against the unfixed code, the composition test
  failed with `category: "internal_error"` and the reason
  `… 5.9 GB is still short, so the build is refused (Issue #3178); cargo
  builds wait for CI; … Parked as infrastructure (Issue #4360).`.
  The below-floor and fix-agent tests failed with `internal_error` where
  `host_disk` was expected. The partial-prune budget test failed with
  `skipCargoBuild: false`. All five tests pass after the fix.
- **regression test** —
  `worker/deno/tests/quality_gate_cargo_headroom_5739_test.ts::Issue #5739 - above the floor, a cargo-headroom park in the summary recovery's quality gate raises the PR with cargo deferred to CI`

## Test Plan

New file `worker/deno/tests/quality_gate_cargo_headroom_5739_test.ts`:

- `enforceEphemeralCargoBudget skips cargo above the floor even after a partial
  prune`:
  50 GB free, a 0.1 GB idle directory pruned, `skipCargoBuild` true and
  `proceed` false. It was red on base.
- `enforceEphemeralCargoBudget below the floor does not skip cargo after a
  partial prune`:
  the negative control. It was green on base, as expected.
- `above the floor, a cargo-headroom park in the summary recovery's quality
  gate raises the PR with cargo deferred to CI`:
  drives `recoverFromSummaryRuleBlock`, then `workOnIssueQualityGate`, with a
  registered probe reading 46.9 GB free. The completion re-run is called once
  and its result returned. The gate ran once and a `SKIPPED` `cargo builds`
  stage carries `cargo builds wait for CI`. It was red on base.
- `below the floor, the summary recovery's quality gate releases the run as
  host_disk with the work preserved`:
  38.7 GB free. No completion re-run and no gate run. The result is `host_disk`,
  the reason carries the park note and `WIP preserved`, a `wip:` commit is
  pushed and nothing is pruned. It was red on base.
- `a quality-fix agent parked for the host disk releases the run as host_disk
  with the work preserved`:
  it was red on base.

No existing test was changed. No test pinned the `pruned === 0` rule: the
existing partial-prune test asserts only `proceed: false`, which still holds.
The untyped-message fix-agent test in `host_disk_inflight_4360_test.ts` still
gets `internal_error`, because only a typed `HostDiskParkError` takes the new
path.

Targeted run: `deno test -A --parallel` over every `heavy_build_gate*`,
`quality_gate*` and `summary_rule*` test file, plus
`completion_phase_summary_rule_retry`, `completion_undelivered_note_5659`,
`execute_phase_host_disk_park_5077`, `execute_phase_turn_limit_4949`,
`execute_phase_guest_memory_floor_4815`, `host_disk_inflight_4360`,
`cargo_claim_deferral_4540`, `orchestration_protective_stop_5618`,
`gate_retry_finish_deadline_4245` and `milestone_merge_gate_test`: 494 passed, 1
failed. The one failure is
`checkMergedTree - the repository's own check sees only the allowlisted
environment (Issue #4659)`.
On this macOS host the child process inherits `__CF_USER_TEXT_ENCODING`. The
failure is host-specific, does not touch this diff, and is left to CI on Linux.
`deno check`, `deno lint` and `deno fmt --check` are clean on the changed `.ts`
files.

**Docs sweep** — grep: `4326`, `4360`, `5077`, `freed nothing`; updated
`docs/CONTAINER.md` (in-flight floor, execute-phase park, the root budget),
`docs/TROUBLESHOOTING.md` (host-disk park), and the `heavy_build_gate.ts` and
`milestone_merge_gate.ts` comments. `DESIGN-PRINCIPLES.md` has no quality-gate
park text to change.
