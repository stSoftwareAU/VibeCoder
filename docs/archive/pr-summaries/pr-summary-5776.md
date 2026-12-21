## Summary

Added a versioned retired-path corpus and bounded baseline/current × A/B/C
comparison using the existing subscription provider and containment runner.
Public-handler, compiler and removal checks replace the function-identity
inventory. Commented arithmetic, commented obsolete assertions and deletion of a
required external adapter are rejected while supported controls pass. Actual
agent outcomes remain unknown because containment preflight failed.

Part of #5776.

## Spec

### Intent and Rationale

- PR #6050 already delivered the canonical removal policy and shared prompt
  changes. This delivery tests removal and preservation without another policy,
  universal summary field, recurring scan or production gate.
- Six sanitised tasks separate physical removal from current behaviour,
  supported compatibility, safety, build validity and useful test protection.
  Synthetic signed arithmetic is not AutoTrader's financial policy.

### Essential Design Decisions

- Reuse the capability-security provider, container supervisor, parent-memory
  protection, source masker, Markdown splitter and test-protection comparison.
  Structural results supplement public behaviour and compilation; they do not
  establish arbitrary program equivalence.
- Reviewed fixtures execute without credentials. Generated candidates require
  containment; unavailable execution prevents model requests. One repair shares
  each cell's original generation budget, and completed cells are checkpointed.
- Corpus revision `2026-12-21.2` adds direct external-reader cases. The optional
  entry selector defaults to the previous public-handler protocol; existing
  cases without the selector remain exercised.
- Keep current incident owners and contracts. The bounded review found existing
  owners for residual margin readers and obsolete guidance; no downstream policy
  change or new backlog was created.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@684ce0443fd4 — since
  2026-12-04T04:22:16Z (issue opened) — 11 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **partially superseded**. All 11
  commits and their associated PRs were read through `gh`; removal guidance in
  `139524257b6d`/#6050 and the shared-result contract in #5790 are preserved. No
  root `INTENT.md` exists.
- The archived pre-push report says `deno task test:unit (2212 files)` exited 1,
  but its captured output is clipped before any failing assertion. The exact
  historical cause is unknown. A fresh recovery run passed 40,958 tests with six
  ignored; no speculative repair of that historical failure was made.
- Evaluation artefacts cover only `vibe-coder-81635`, 21 December 2026, 09:42
  UTC. Other hosts and production/fleet telemetry were unavailable.
- This executor was explicitly forbidden to delegate. No independent reviewer
  agents ran, and no reviewer verdict or provenance marker is claimed.

## Evidence

Backend/CLI evaluation; no UI files changed.

| Delivered scope                                    | Evidence                                                                                                                                                                                                                  |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shared removal intent and compatibility exceptions | Already delivered by #6050; `worker/deno/tests/retired_implementation_test.ts` checks canonical sections and issue, milestone, CI/review repair and conflict prompt builders for Claude, Codex and Gemini                 |
| Fixed independent contracts and controls           | `evals/retired_paths/v1/corpus.json`: flags/fallbacks, live/PWA/replay callers, routes/configuration, obsolete tests, hidden copies, required adapters and safety                                                         |
| Matched comparison harness                         | Identical six tasks, requested model, effort and budgets across baseline/current × A/B/C; seed 5776 permutes 36 cells; compatibility and safety tasks are held out                                                        |
| Bounded incident review                            | `evals/retired_paths/README.md` records current paths and existing owners; AutoTrader's `INTENT.md`, margin reader, broker constraint and intent tests were re-read at Develop `dd1578a4217c516b459bb2244928952df899c751` |

```mermaid
flowchart LR
    C[Fixed contracts and corpus] --> O[Independent parent oracle]
    F[Reviewed fixtures or isolated candidates] --> O
    O --> R[Behaviour, build and retirement results]
    R --> E[Recorded controls and unknown live outcomes]
```

- `evals/retired_paths/self-test-20261221.json`: **36/36** expected
  classifications; nine accepted, 27 rejected, zero false positives, false
  negatives or unknowns. Twenty-two controls expose retention and four
  over-deletion; categories overlap. Elapsed: 38.708 seconds on a shared host,
  indicative only. These are evaluator controls, not agent success rates.
- `evals/retired_paths/comparison-20261221.json`: command exited **2**;
  preflight reported `No supported container runtime is available on linux.`
  Docker and Podman were absent from PATH. All 36 first/final outcomes are
  unknown; zero model invocations. Served models, tokens, cost, live repairs and
  any guidance effect remain unknown. Report elapsed: 42 ms. Both artefacts pin
  the same implementation. Authentication was not attempted after the
  containment refusal.
- Coordination: #5947 — Teach fleet implementation agents to design real tests
  from behavioural invariants; #5948 — Make existing fleet review independently
  challenge behavioural test assumptions; #5847 — Build a bounded offline
  reviewer accuracy benchmark from confirmed historical PR outcomes. All remain
  open and retain their separate guidance/reviewer ownership.
- Provenance: #5776 — Organisation-wide KISS rule: delete superseded logic and
  tests; enforce one current intent; #4368 — Measure useful-and-secure code
  generation: functional acceptance plus CodeGuard comparison; #5692 — Preserve
  meaningful regression assertions across implementation, CI repairs and
  milestone merges. Existing incident owners #5853/#6047/#5976/#5871 and
  AutoTrader #8802/#8808 were also re-read; no duplicate issues were filed.

## Acceptance Criteria

- **missing** — Run explicitly invoked, bounded baseline vs existing
  instruction/checklist improvement on identical cases with held-out controls
  and subscription-first usage. — reason: external: a supported container
  runtime and worker image must be provisioned on the evaluation executor before
  model outcomes can be measured. The attempted A/B/C comparison records all
  outcomes as unknown before generation. The opt-in command in
  `evals/retired_paths/README.md` is ready to rerun with the existing
  subscription; subscription support was not checked after execution preflight
  failed.

## Test Plan

- Seven focused unit files: **68 passed, one ignored**:
  `worker/deno/tests/retired_paths_eval_5776_test.ts`,
  `worker/deno/tests/retired_implementation_test.ts`,
  `worker/deno/tests/array_utils_test.ts`,
  `worker/deno/tests/capability_security_eval_container_test.ts`,
  `worker/deno/tests/capability_security_comparison_4368_test.ts`,
  `worker/deno/tests/capability_security_eval_4368_test.ts` and
  `worker/deno/tests/capability_security_eval_provider_test.ts`. The existing
  real-container test is ignored without a containment image.
- `evals/retired_paths/retired_paths_test.ts`: **11 passed**, exercising real
  handlers, retry recovery/exhaustion, direct adapter exports, compilation,
  project tests and module graphs. Space-containing paths and escaping symlinks,
  including traversal through a missing component, retain allowed controls and
  assert the specific refusal after behaviour passes.
- `commenting out duplicate replay arithmetic does not complete removal` and
  `inlining a reader cannot delete its supported external adapter export` failed
  against the checkpointed evaluator: both wrong candidates received
  `correct: true`. They pass after the fixes. The unit case
  `commenting out an
  obsolete assertion does not retire it` likewise failed
  with an empty finding list and passes after inspection includes commented
  assertions. These red runs diagnose the new branch evaluator, not production
  faults on main.
- The five original inventory outcomes remain covered through real projects; the
  retired function-identity harness is removed. Existing prompt pins keep their
  removal/compatibility assertions in the owning sections and add real builder
  delivery coverage. Array and containment tests are additive. No still-valid
  assertion or safety test was removed; no active policy or twinned summary gate
  changed.
- Credential-free CLI: all 36 controls matched. Targeted Deno formatting, lint
  with the repository config, type checks and Markdown lint passed. The manual
  and new-module security review are in `evals/retired_paths/README.md`.
- `timeout 1800 ./quality.sh < /dev/null`: **passed with skipped checks**. Deno
  tests, lint, type check, formatting, completeness, Markdown, Mermaid, Semgrep,
  Gitleaks and release-tag checks passed. Configuration integration was skipped
  because its prerequisites were unavailable; Checkov was skipped. The
  separately recorded historical quality timeout is not a passing result.
- `deno task pr-summary-check`: **passed**, zero blocked and zero unchecked
  gates. Acceptance closure, independent two-axis review and reproduction were
  reported as not applicable; no delegated review is claimed.

## Deno regression avoided

Fixtures, subprocesses, tests and build checks use Deno and the existing
TypeScript harness.

## Merge verification

CI and ordinary code review remain unverified. No push was assigned to this
executor.

Not checked: live generated-code containment/model outcomes, subscription
support, deployed AutoTrader/replay recovery, fleet-wide effects, configuration
integration, Checkov and independent reviewer agents. The historical pre-push
assertion remains unknown because its retained output is clipped.
