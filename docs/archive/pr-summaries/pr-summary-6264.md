## Summary

Added a fixed eight-task, 28-cell Opus medium/high/xhigh comparison with
distinct production controls, existing containment/providers, recorded replies
and truthful provenance/usage reporting. The bounded run is inconclusive: Rust
containment is unavailable, so all candidate cells remain explicitly unmeasured.
Production routing and reviewer defaults are unchanged. Closes #6264 under its
explicit unavailable-run reporting allowance.

## Spec

### Intent and Rationale

- Reuse the retired-path and capability-security evaluators rather than
  introduce a service, workflow, gate or recurring scan.
- Report an inconclusive result instead of choosing an effort without measured
  correctness and comparable resource use.

### Essential Design Decisions

- Frozen seed 6264; eight public synthetic tasks cross Rust/Deno,
  implementation/CI repair and simple/harder inputs. Opus/high implementation
  already matches a requested arm; Sonnet/high adds four CI controls.
- Each candidate receives only the contract and starting project in a fresh,
  tool-free subscription invocation. Both language reference preflights must
  pass before generation. One repair maximum; 120-second cell lease, 20-minute
  experiment lease and documented 1260-second supervisor cap; metered budget
  USD 0.
- Observed effort is never inferred from requested effort. Missing provenance,
  fallbacks, failures and interrupted/unavailable cells remain explicit.
- Rust scope preservation remains unknown; its existing functional/security
  checks do not prove arbitrary scope or every contract boundary. Deno reuses
  retirement, behaviour, safety, compatibility, build and test-protection
  checks.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@34ae778b1ab2 — since
  2026-12-27T20:23:00Z (issue opened) — NOT verified: `phase_routing.ts` is
  named without a directory and is not a file at the root of main, so it was not
  checked. Classification: actionable after manual verification. GitHub
  commit-list API queries found no subsequent commits to `container/tools.json`,
  `worker/deno/lib/config_defaults.ts`, `worker/deno/lib/phase_routing.ts` or
  `INTENT.md`; no tracked INTENT.md exists.
- On `vibe-coder-36588`, Deno's reference passed worker-container execution;
  Rust refused because Docker and Podman were absent. No candidate session or
  live subscription-proof probe ran. The record is single-host evidence.
- The gate passed with Checkov and config integration skipped. It took much
  longer than the supplied 12-second estimate, but completed within its
  900-second command bound. Final reporting changes were checked by the affected
  unit, lint, type and formatting commands afterwards.

## Evidence

- #6264: Compare Opus 5.6 Medium, High and Xhigh on matched implementation and
  CI repairs.
- `evals/opus_effort/comparison-20261228.json`: 28 planned, 28 unavailable, zero
  measured/matched; first/final correctness and costs null. Source hashes, tool
  manifest, requested arms, initial projects, contracts and preflight causes are
  retained. `evals/opus_effort/README.md` records provenance, coverage, price
  assumptions, limitations and reproduction commands.
- Existing mechanisms called: `shuffled`, `scoreRetiredExecution`,
  `inContainerExecutor`, `recordedReplies`, `runIsolatedCapabilitySource`,
  `scoreTestOutput`, `invokeCapabilityModel` and existing telemetry/pricing.
- CLI/backend-only change; no visual surface or screenshot requirement.

```mermaid
flowchart LR
    T[Frozen tasks and arms] --> P[Independent preflights]
    P -->|available| S[Fresh subscription session]
    S --> E[Contained acceptance and one repair]
    P -->|unavailable| U[Explicit unmeasured cells]
    E --> R[Checkpoint evidence and summary]
    U --> R
```

## Test Plan

- `worker/deno/tests/opus_effort_test.ts`: 14 credential-free tests cover
  matched assignments, deterministic ordering, provenance classification,
  independent aggregate expectations, real-provider effort forwarding,
  missing/old-shape recorded effort, all-cell preflight refusal, one repair,
  interrupted budgets and recomputation of the committed record. Initial
  test-first run failed because the new comparison module did not yet exist.
- Targeted `deno task test:unit` passed 50 tests across that file and
  `worker/deno/tests/capability_security_eval_provider_test.ts`,
  `worker/deno/tests/retired_paths_fleet_6184_test.ts` and
  `worker/deno/tests/retired_paths_eval_5776_test.ts`.
- `evals/retired_paths/retired_paths_test.ts`: 27 integration controls passed,
  including permission escapes, resource bounds and timeout refusal.
- Targeted Deno lint, type check, formatter check and `git diff --check` passed.
  The bounded comparison CLI returned the expected exit status 2 for its
  unmeasured matrix; no failure was counted as a successful comparison.
- `./quality.sh < /dev/null`: passed with skipped Checkov/config integration.
  Existing tests and assertions were preserved. No twinned rule was changed; the
  shared seeded ordering implementation is reused. Old recorded replies remain
  readable without the optional effort field.

## Pre-PR verifier corrections (required item 1)

- Reproduced both findings before the fix: the original ten tests passed and
  three new regressions failed (assignment replay, deadline exhaustion after
  successful generation, and unavailable acceptance after successful preflight).
  A direct check of the former shared-directory wiring returned the medium
  answer for medium/high/xhigh, classifying high and xhigh as fallbacks.
- Recorded comparison now namespaces replies by the SHA-256 of
  `JSON.stringify([task, requested model, requested effort])`, retaining the
  existing prompt-hash validation and independently observed provenance. A
  deterministic 28-cell replay consumes distinct answers for every assignment,
  including all three efforts and each distinct control. Conflicting flat
  replies are ignored; the shared recorder's other callers keep their layout.
- Provider `provenance` is separate from acceptance completion. Deadline-skipped
  acceptance is interrupted; unavailable or throwing acceptance is unavailable.
  Unscored cells retain raw resource observations but are excluded from matched
  correctness, elapsed-time and cost denominators. The optional provenance field
  permits old records without it; the committed historical record still
  recomputes unchanged. The README documents the layout and scoring semantics.
- All 50 focused tests passed with stdin from `/dev/null`, including prompt-hash
  rejection, missing observed effort and fallback provenance. The original full
  quality-gate pass above predates these corrections; the worker will rerun it.
  Targeted type, lint and formatting checks passed. Markdown lint passed, and
  `check:manifests` passed 975 tests with one ignored.

## Deno regression avoided

Reused Deno evaluation/provider tooling without introducing Node tooling.

## Merge verification

CI and independent fleet review remain pending. No independent reviewer was
launched in this executor run, as explicitly instructed; no review verdict or
provenance marker is claimed.

Skipped/unmeasured: live candidate generation/acceptance, subscription proof,
observed effort, tokens, quota and comparable cost. Checkov/config integration
were skipped by the gate. Remaining risk: this synthetic single-host record
cannot establish the cheapest reliable effort or a fleet-wide effect.
