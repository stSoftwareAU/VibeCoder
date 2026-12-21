## Summary

Added a fixed retired-path corpus and a bounded baseline/current guidance
comparison using the existing evaluation harness. Replaced the function-identity
inventory with public-handler, build and removal-sensitive controls. Unwanted
introductions are compared with the starting project in A, B and C. Actual model
outcomes remain unknown because execution preflight failed. Part of #5776.

## Spec

### Intent and Rationale

- Measure removal while preserving supported compatibility and safety. PR #6050
  already delivered shared guidance; this change supplies executable evaluation.
- Reuse the capability-security provider, containment supervisor, parent
  protection, source masker, Markdown splitter and test-protection scan.

### Essential Design Decisions

- Six sanitised tasks have literal expected outcomes fixed independently of
  candidate solutions. Their signed arithmetic is synthetic, not AutoTrader's
  current margin policy. Compatibility and safety are held-out tasks.
- Public behaviour, compilation/module graphs and bounded structural checks are
  separate evidence; they do not prove arbitrary algebraic equivalence.
- Reviewed fixtures run without credentials on the host. Generated candidates
  require the existing isolated runner, with no host fallback. One repair shares
  each cell's original budget; completed cells are checkpointed atomically.
- No active policy, universal summary field, recurring scan or CI/deployment
  gate was added. Existing incident, guidance and review issues retain
  ownership.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@684ce0443fd4 — since
  2026-12-04T04:22:16Z (issue opened) — 11 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **partially superseded**.
- Reviewed all 11 listed patches and associated PRs through `gh`. `139524257b6d`
  and #6050 delivered removal guidance; #5790 delivered the shared result/oracle
  rule. Changes in #6018, #6025, #6005, #5941, #5936, #5930, #5921 and #5899
  remain intact. No `INTENT.md` was present in this checkout.
- Measurements are single-host, `vibe-coder-55664`, 21 December 2026,
  04:39–04:40 UTC. Other hosts and production/fleet telemetry were unavailable.
- The executor prohibited delegation. No independent reviewer was dispatched and
  no reviewer verdict or provenance marker is claimed.

## Evidence

| Requirement                                                            | Delivery                                                                                                                                                                                 |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Canonical guidance across repositories and implementation/repair lanes | Already delivered by #6050; `worker/deno/tests/retired_implementation_test.ts` exercises real issue, milestone issue, CI repair, review repair and conflict builders for three providers |
| Concise checklist, compatibility exceptions and safety                 | Existing shared guidelines/review brief preserved; required-adapter and required-safety controls protect supported behaviour                                                             |
| Delete the wrong calculation rather than shadow it                     | `evals/retired_paths/v1/corpus.json` covers flags, fallback/retry, callers, routes/configuration, build references, obsolete tests and hidden copies                                     |
| Keep policy concise                                                    | No added active rule; baseline/current excerpts are pinned evaluation data                                                                                                               |
| Bounded incident review                                                | `evals/retired_paths/README.md` records current contracts, concrete paths and existing owners, including AutoTrader #8802/#8808 and VibeCoder #5976/#5871; no new backlog                |

```mermaid
flowchart LR
    C[Fixed contract and corpus] --> P[Independent parent oracle]
    F[Reviewed fixtures or isolated candidates] --> P
    P --> R[Behaviour, build and retirement results]
    R --> E[Recorded controls and unknown live cells]
```

- `evals/retired_paths/self-test-20261221.json`: **32/32** expected
  classifications; nine accepted and 23 rejected; zero false positives, false
  negatives or unknowns. Nineteen controls expose retention and three
  over-deletion; categories overlap. Elapsed: 49.504 seconds on a shared host.
  These are evaluator controls, not agent success rates.
- `evals/retired_paths/comparison-20261221.json`: 36 planned baseline/current ×
  six tasks × A/B/C cells, seed 5776. Preflight exited 2:
  `No supported container runtime is available on linux.` Docker and Podman were
  absent. Zero model invocations; all 36 first/final outcomes unknown. Live
  repair rates, served models, tokens, cost and fleet effects are unknown. Local
  preflight/report elapsed: 55 ms. Both artefacts pin the same implementation.
- Historical PR #8014 records CI repair after the intent split, not an effect of
  this corpus. No offline merge-time or fleet-saving estimate is claimed.
- Provenance checked: #5776 — Organisation-wide KISS rule: delete superseded
  logic and tests; enforce one current intent; #4368 — Measure useful-and-secure
  code generation: functional acceptance plus CodeGuard comparison; #5692 —
  Preserve meaningful regression assertions across implementation, CI repairs
  and milestone merges. Linked coordination issues were also read through `gh`.

## Acceptance Criteria

- **missing** — Run explicitly invoked, bounded baseline vs existing
  instruction/checklist improvement on identical cases with held-out controls
  and subscription-first usage. — reason: external: this host has no supported
  container executor. The attempted comparison records the blocker before
  generation; actual model measurements remain unknown. The opt-in command in
  `evals/retired_paths/README.md` is ready for an executor with the existing
  supported runtime and worker image.

## Test Plan

- Seven focused unit files: **67 passed, one ignored**:
  `worker/deno/tests/retired_paths_eval_5776_test.ts`,
  `worker/deno/tests/retired_implementation_test.ts`,
  `worker/deno/tests/array_utils_test.ts`,
  `worker/deno/tests/capability_security_eval_container_test.ts`,
  `worker/deno/tests/capability_security_comparison_4368_test.ts`,
  `worker/deno/tests/capability_security_eval_4368_test.ts` and
  `worker/deno/tests/capability_security_eval_provider_test.ts`. The existing
  real-container test was ignored without a containment image.
- In `worker/deno/tests/retired_paths_eval_5776_test.ts`,
  `retired paths: targeted feedback repairs retained code once, with the original total budget`
  failed before the reporting fix: 14 passed, one failed. It now passes
  alongside
  `retired paths: existing mixed debt is retained, while restoring it in C is an introduction`.
  All 16 evaluator unit tests pass. This red run was against the resumed
  evaluator, not a claimed defect on `main`.
- `evals/retired_paths/retired_paths_test.ts`: **eight passed** through real
  public handlers, compilation, project tests and module graphs. The original
  five labelled outcomes remain; spaces and escaping-symlink controls were
  added. Both traversal refusals reach graph validation after behaviour passes,
  with allowed symlink controls.
- Replaced the in-memory inventory, retaining its five required outcomes through
  real projects. Prompt drift checks use their owning sections and preserve the
  same removal/compatibility phrases. Array and containment cases are additive;
  existing assertions remain. No active policy rule changed, so no twinned rule
  needed replacement.
- Credential-free CLI: all 32 controls passed. Focused formatting, lint and type
  checks passed. `./quality.sh < /dev/null` passed on implementation commit
  `d495b2d7c7`; its Deno test stage took 686.5 seconds. Configuration
  integration and Checkov were skipped by the gate. No quality gate was
  bypassed.
- New-module security review is in `evals/retired_paths/README.md`: bounded
  replies, confined candidate names, credential-free fixtures, shared
  containment, explicit failures and cleanup of owned directories.

## Deno regression avoided

Fixtures, subprocesses, tests and build checks use Deno and the existing
TypeScript harness.

## Merge verification

CI and ordinary code review have not been observed for this delivery. No push
was assigned to this executor.

Not checked: actual generated-code containment/model execution, deployed
AutoTrader/replay recovery or fleet-wide effects. Independent reviewer agents
were not run under the no-delegation instruction.
