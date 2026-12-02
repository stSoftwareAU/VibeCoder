## Summary

The milestone-sync resolution gate could not verify a merged tree with no Deno
or Cargo project. `verifyResolvedTree` returned `skipped` as soon as the Issue
#974 type check found no `deno.json(c)` or `Cargo.toml`. It never reached the
repository's own `quality.sh`, the Issue #2388 fallback, so every resolution of
a Node repository's conflict was refused, uncharged, cycle after cycle. Now such
a tree is verified by its `quality.sh` alone. A tree with neither, or whose
script failed, could not be run or was left to CI, is still refused. Closes
#5731.

## Spec

### Intent and Rationale

- The host log of the refusal (2026-12-02 08:59:12Z) shows the verdict:
  `no deno.json(c) or Cargo.toml under '…' — the merged tree was not
  type-checked — the Issue #974 type check did not run — an automatic conflict
  resolution that cannot be verified is not a resolution (Issue #1559)`.
  The repository has a `package.json` and a committed `quality.sh` and no Deno
  or Cargo manifest, so the refusal could never change.
- The issue says to fix the gate, not the conflict, so the change is confined to
  `verifyResolvedTree`. The existing `quality.sh` step (budget, failure, left to
  CI) is reused rather than a second Node-specific runner being added.

### Essential Design Decisions

- The fallback applies only when the tree has **no** Deno or Cargo project
  (`findProjectManifests` is empty) and carries `quality.sh`. A Deno or Cargo
  project whose type check was skipped (the cargo budget, or left to CI) still
  returns `skipped`. `quality.sh` does not stand in for a check that exists but
  did not run.
- Fail closed: when `quality.sh` is the only verification and it was left to CI
  (the gate account was unavailable), the outcome is `skipped`, never `passed`.
  A script that could not be run, or was not reached or did not finish within
  the budget, is `failed` (`check-could-not-run` or `check-timed-out`). All of
  these are refused.
- The gate's `passed` detail says
  `no Issue #974 type check ran — ./quality.sh is the
  whole verification`.
  That note stays in the outcome's `detail`: `gateThenPushMilestoneBranch`
  builds a sync note only for `skipped`, `checkLeftToCi`, `suiteLeftToCi` and
  `cargoSkipped`, so the sync note, the resolution commit message and the
  conflict comment do not carry it and read like any other verified resolution.
  The docs say so.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@4b93102e90ca — since
  2026-12-02T08:59:15Z (issue opened). The worker's check was unverified because
  the issue names the file without its directory. Run here instead:
  `gh api "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=2026-12-02T08:59:15Z&path=…"`
  for `worker/deno/lib/milestone_resolution_gate.ts` and `INTENT.md` returned no
  commits. Classification: **actionable**.
- The private repository's identity and verdict came from this host's
  `launchagent-stderr.log`, not from the public issue. They are kept out of this
  summary under Issue #4780.
- The existing wedge holds the milestone's issues back until either branch tip
  moves (`gateWedgeTipsMoved`). The fixed gate is first exercised on that
  milestone after the next tip move.

## Evidence

Backend-only change, with no UI files. Evidence is the unit tests below.

```mermaid
flowchart TD
    T[Issue #974 type check] -->|failed| F[failed]
    T -->|passed| P[manifest tasks / unit suite / quality.sh]
    T -->|skipped| N{no Deno or Cargo project<br/>and quality.sh present?}
    N -->|no| S[skipped — refused]
    N -->|yes| Q[run ./quality.sh in the 15-minute budget]
    Q -->|exit 0| OK[passed — notes no type check ran]
    Q -->|non-zero / could not be run / timed out| F
    Q -->|left to CI: gate account unavailable| S
```

## Reproduction

- **symptom** — a resolved milestone-sync conflict in a Node repository (with
  `quality.sh`, and no `deno.json` or `Cargo.toml`) was refused with
  `no
  deno.json(c) or Cargo.toml under '…' — the merged tree was not type-checked —
  the Issue #974 type check did not run`,
  the same verdict every cycle.
- **status** — `verified` — run against the unfixed `verifyResolvedTree`, the
  new pass test got `skipped` where `passed` was expected, the failing-script
  test got `skipped` where `failed` was expected, and the left-to-CI test's
  detail lacked `quality.sh`. All three pass after the fix. The tests use the
  production default type check (`checkMergedTree`), not an injected one.
- **regression test** —
  `worker/deno/tests/milestone_resolution_gate_test.ts::verifyResolvedTree - a Node tree with a quality.sh is verified by it alone (Issue #5731)`

## Test Plan

Added to `worker/deno/tests/milestone_resolution_gate_test.ts`. Each test builds
a temporary tree with a `package.json` and no Deno or Cargo manifest, and leaves
the type check to the production `checkMergedTree`. The fake runner answers by
its input: exit 0 only for `quality.sh` in that tree.

- `verifyResolvedTree - a Node tree with a quality.sh is verified by it alone (Issue #5731)`:
  the result is `passed`, `quality.sh` is the only task run, and the detail says
  no Issue #974 type check ran. It went red on base.
- `verifyResolvedTree - a failing quality.sh on a Node tree refuses the resolution (Issue #5731)`:
  the result is `failed` with cause `tree-check-failed` and the script's output.
  It went red on base.
- `verifyResolvedTree - a quality.sh left to CI on a Node tree is never passed (Issue #5731)`:
  the result is `skipped`, never `passed`. It went red on base, because the
  detail lacked `quality.sh`.
- `verifyResolvedTree - a Node tree with no quality.sh stays skipped (Issue #5731)`:
  this pins the old refusal and was green on base as expected.
- `verifyResolvedTree - quality.sh does not stand in for a project whose type check was skipped (Issue #5731)`:
  this is the negative control. A `deno.json` tree with `quality.sh` and a
  skipped type check stays `skipped`, and the runner is never called. It was
  green on base as expected.
- No existing test was edited. `deno task test:unit` over
  `tests/milestone_resolution_gate_test.ts`,
  `tests/milestone_resolution_gate_cause_5162_test.ts`,
  `tests/milestone_merge_only_4326_test.ts`,
  `tests/milestone_gate_repair_land_unverified_4326_test.ts` and
  `tests/milestone_gate_output_tail_5637_test.ts` reported 104 passed and 0
  failed. Those files cover the production callers
  (`syncMilestoneBranchWithDefaultBody` and `mergeOnlyBindings`).
- `./quality.sh` first failed only on `deno type check`, with TS2532 on two
  `calls[0]` reads in a new test. Those reads were fixed, and the re-run on
  bdc657460 reported `Result: PASSED (with skipped checks)`. Config integration
  and checkov were skipped by the environment.

## Not checked

- The "no Issue #974 type check ran" note is not surfaced in the sync note, the
  resolution commit message or the conflict comment; only the gate's `passed`
  detail carries it. Carrying it through (a field on the outcome and the
  conflict record, as `checkLeftToCi` is carried) is left as a follow-up.

- Whether this repository's `quality.sh` itself passes under the gate's dropped
  account (for example, Node and `node_modules` being available there) was not
  observed. A failing or timed-out script is now a real verdict
  (`tree-check-failed` or `check-timed-out`), not a perpetual `skipped`.
