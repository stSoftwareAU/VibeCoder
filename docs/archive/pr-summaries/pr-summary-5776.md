## Summary

Added a fixed retired-path corpus and a bounded baseline/current guidance
comparison using the existing evaluation harness. Replaced the function-identity
inventory with public-handler, build and removal-sensitive controls. Malformed
candidate JSON now fails scoring even when public behaviour passes; the reported
Markdown lint errors are fixed. Actual agent outcomes remain unknown because
execution preflight failed. Part of #5776.

## Spec

### Intent and Rationale

- PR #6050 already delivered shared removal guidance. This delivery evaluates
  removal while preserving supported compatibility and safety.
- Reuse the capability-security provider, containment supervisor, parent
  protection, source masker, Markdown splitter and test-protection scan.

### Essential Design Decisions

- Six sanitised tasks have independently worked literal outcomes; signed
  arithmetic is synthetic, not AutoTrader's current margin policy.
  Compatibility and safety are held-out tasks.
- Public behaviour, compilation/module graphs and bounded structural checks
  provide separate evidence; they do not prove arbitrary program equivalence.
  Wrong programs and baseline excerpts are evaluation inputs.
- Reviewed fixtures run without credentials on the host. Generated candidates
  require the existing isolated runner. One repair shares each cell's original
  budget; completed cells are checkpointed atomically.
- Existing canonical guidance and incident owners remain authoritative. This
  change adds no universal summary field, recurring scan or CI/deployment gate.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@684ce0443fd4 — since 2026-12-04T04:22:16Z (issue opened) — 11 overlapping, 0 cited by an owner, 0 delivered by this issue.
  Classification: **partially superseded**.
- Re-read all 11 listed patches and associated PRs through `gh`.
  `139524257b6d` and #6050 delivered removal guidance; #5790 delivered the shared
  result/oracle rule. Changes in #6018, #6025, #6005, #5941, #5936, #5930,
  #5921 and #5899 remain intact. No root `INTENT.md` is present.
- The committed evaluation artefacts are single-host, `vibe-coder-56582`,
  21 December 2026, 06:51–06:54 UTC. Other hosts and production/fleet telemetry
  were unavailable.
- This executor prohibited delegation. No independent reviewer was dispatched;
  no reviewer verdict or provenance marker is claimed.

## Evidence

Backend/CLI evaluation; no UI files changed.

| Requirement | Evidence |
| --- | --- |
| Canonical guidance, checklist and compatibility exceptions | Already delivered by #6050; `worker/deno/tests/retired_implementation_test.ts` exercises issue, milestone, CI repair, review repair and conflict builders for three providers |
| Physical removal with supported behaviour preserved | `evals/retired_paths/v1/corpus.json` covers flags, fallback/retry, callers, routes/configuration, obsolete tests, hidden copies, required adapters and safety |
| Matched baseline/current × A/B/C comparison | Same six tasks, requested model, effort and budgets; seed 5776 permutes 36 cells. Both pinned guidance excerpts match their source commits |
| Bounded incident review | `evals/retired_paths/README.md` records current contracts, concrete paths and existing owners; AutoTrader #8802/#8808 and VibeCoder #5976/#5871 remain responsible |

```mermaid
flowchart LR
    C[Fixed contract and corpus] --> P[Independent parent oracle]
    F[Reviewed fixtures or isolated candidates] --> P
    P --> R[Behaviour, build and retirement results]
    R --> E[Recorded controls and unknown live cells]
```

- `evals/retired_paths/self-test-20261221.json`: **32/32** expected
  classifications; nine accepted, 23 rejected, zero false positives, false
  negatives or unknowns. Nineteen controls expose retention and three
  over-deletion; categories overlap. Elapsed: 132.570 seconds on a shared,
  parallel host, indicative only. These are evaluator controls, not agent
  success rates.
- `evals/retired_paths/comparison-20261221.json`: preflight exited 2,
  `No supported container runtime is available on linux.` Docker and Podman
  are absent. All 36 first/final outcomes are unknown; zero model invocations.
  Served models, tokens, cost and live repair rates are unknown.
  Preflight/report elapsed: 293 ms. Both artefacts pin the same implementation.
- A separate authentication-only probe used the existing provider's filtered
  environment and isolation flags. Authentication exited 1; the provider
  reported `Claude subscription proof unavailable in the isolated invocation environment`.
  No generation request was made and no account metadata was retained.
- Re-read AutoTrader's intent and affected readers at Develop
  `dd1578a4217c516b459bb2244928952df899c751`. The IBKR cushion contract
  supersedes the historical buying-power rule; broker constraints remain
  required. Historical PR #8014 records actual CI repair, not an effect of this
  corpus. No offline merge-time or fleet-saving estimate is claimed.
- Provenance: #5776 — Organisation-wide KISS rule: delete superseded logic and
  tests; enforce one current intent; #4368 — Measure useful-and-secure code
  generation: functional acceptance plus CodeGuard comparison; #5692 — Preserve
  meaningful regression assertions across implementation, CI repairs and
  milestone merges. Coordination issues #5947/#5948/#5847 and existing owners
  #5853/#6047/#5976/#5871 were re-read through `gh`.

## Acceptance Criteria

- **missing** — Run explicitly invoked, bounded baseline vs existing
  instruction/checklist improvement on identical cases with held-out controls
  and subscription-first usage. — reason: external: this executor has no
  supported container runtime and cannot prove the required subscription.
  The attempted A/B/C comparison records unknowns before generation. The
  opt-in command in `evals/retired_paths/README.md` reruns the bounded matrix
  when the existing runtime, worker image and subscription are available.

## Test Plan

- Seven focused unit files: **67 passed, one ignored**:
  `worker/deno/tests/retired_paths_eval_5776_test.ts`,
  `worker/deno/tests/retired_implementation_test.ts`,
  `worker/deno/tests/array_utils_test.ts`,
  `worker/deno/tests/capability_security_eval_container_test.ts`,
  `worker/deno/tests/capability_security_comparison_4368_test.ts`,
  `worker/deno/tests/capability_security_eval_4368_test.ts` and
  `worker/deno/tests/capability_security_eval_provider_test.ts`.
  The real-container test remains ignored without a containment image.
- `evals/retired_paths/retired_paths_test.ts`: **nine passed**, driving real
  public handlers, compilation, project tests and module graphs. The five
  original outcomes remain; space-containing paths and both escaping-symlink
  forms include allowed controls.
- New `unreadable candidate configuration cannot receive a clean verdict`
  failed against the checkpointed evaluator: `extra.json` held `{`, yet the
  score was `correct: true` with an `unreadable-config` finding. It passes
  after `scoreRetiredExecution` includes that finding in build failures;
  valid extra JSON passes. This reproduces a defect in this new evaluator,
  not a claimed production defect on `main`.
- Replaced the function-identity inventory with its five outcomes through real
  projects. Prompt drift checks retain the same removal/compatibility phrases
  in their owning sections. Array and containment cases are additive; no
  still-valid assertion was removed. No active policy rule or twinned gate
  changed.
- Credential-free CLI: all 32 controls matched. Focused formatting, lint and
  type checks passed. Changed-file Markdown lint passed after reproducing
  both MD018 errors. The manual updated is `evals/retired_paths/README.md`;
  its new-module security review covers bounds, confined names, containment,
  explicit failures and cleanup of owned directories.
- Full gate: `timeout 1800 ./quality.sh < /dev/null` exited **124** before
  reporting a final Deno result. Initial static checks, completeness, source
  targets, Mermaid, Markdown lint, Semgrep, Gitleaks and the release-tag ruleset
  passed. Configuration integration and Checkov were skipped by the gate.
  The full gate is **not verified**; no test assertion failure was reported
  before the timeout. It was not blindly retried.
- `deno task pr-summary-check`: passed with zero blocked or unchecked gates.
  Acceptance closure, independent review and reproduction were reported as not
  applicable; no delegated review is claimed.

## Deno regression avoided

Fixtures, subprocesses, tests and build checks use Deno and the existing
TypeScript harness.

## Merge verification

The full quality gate, CI and ordinary code review remain unverified for this
delivery. No push was assigned to this executor.

Not checked: completed full quality gate, generated-code containment/model
execution, deployed AutoTrader/replay recovery and fleet-wide effects.
Independent reviewer agents were not run under the no-delegation instruction.
