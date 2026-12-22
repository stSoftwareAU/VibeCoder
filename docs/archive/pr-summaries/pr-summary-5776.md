## Summary

Added a versioned retired-path corpus and bounded baseline/current × A/B/C
comparison using the existing subscription provider and containment runner.
Public-handler, compiler and removal checks replace the function-identity
inventory. Commented arithmetic, commented obsolete assertions and deletion of a
required external adapter are rejected while supported controls pass. Business
implementations in test-named modules and retired TypeScript configuration keys
are also rejected. Actual agent outcomes remain unknown because containment
preflight failed, including on the retry.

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
- Evaluation artefacts cover only `vibe-coder-81635`, 21 December 2026. The
  retry found no Docker/Podman, managed daemon socket or delegated cgroup
  controls for the task user. Other hosts and production/fleet telemetry were
  unavailable.
- Independent Spec and Standards reviewer agents reviewed the branch diff and
  retry fixes. Both accepted the two defect fixes; the Spec reviewer kept the
  live-comparison criterion missing because no model was invoked.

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
  negatives or unknowns among these supplied controls. Twenty-two controls
  expose retention and four over-deletion; categories overlap. The artefact
  records elapsed time on a shared host, indicative only. These are evaluator
  controls, not agent success rates.
- `evals/retired_paths/comparison-20261221.json`: command exited **2**;
  preflight reported `No supported container runtime is available on linux.`
  Docker and Podman were absent from PATH. All 36 first/final outcomes are
  unknown; zero model invocations. Served models, tokens, cost, live repairs and
  any guidance effect remain unknown. Both artefacts were regenerated after the
  verifier fixes and pin the same implementation. Authentication was not
  attempted after the containment refusal. The runtime probe and retry limits
  are recorded in `evals/retired_paths/README.md`.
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

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Canonical organisation-wide replacement guidance and concise PR
  execution/review checklist, including issue, CI/review-repair and milestone
  delivery; keep policy concise. — evidence: policy/checklist already delivered
  on base by #6050; this branch verifies delivery in
  `worker/deno/tests/retired_implementation_test.ts::Issue #5776: issue, CI/review repair and milestone builders deliver the same replacement intent`
  — reviewer: met
- **met** — Compatibility, migration and safety rules remain consistent, with
  only documented current-contract exceptions. — evidence: `required-adapter`
  and `required-safety` held-out tasks in `evals/retired_paths/v1/corpus.json`,
  direct `readV1` checks and over-deletion controls; canonical rule already on
  base — reviewer: met
- **met** — Fixed, versioned sanitised corpus covers flags/fallbacks, duplicate
  callers, routes/configuration and obsolete tests, with clean deletion,
  required adapter and safety controls. — evidence:
  `evals/retired_paths/v1/corpus.json` and
  `worker/deno/lib/retired_paths_eval.ts::selfTestRetiredPaths` — reviewer: met
- **met** — Independent current contracts use real public callers, failure and
  retry, module/build/test checks and removal-sensitive inspection; retained and
  renamed copies and over-deletion fail while correct controls pass. — evidence:
  `evals/retired_paths/accept/accept_test.ts` and
  `evals/retired_paths/retired_paths_test.ts`, including the imported
  `replay_test.ts` duplicate/delegation and TypeScript configuration
  regressions; inspection remains scoped to these fixture constraints —
  reviewer: met
- **missing** — Run explicitly invoked, bounded baseline vs existing
  instruction/checklist improvement on identical cases with held-out controls
  and subscription-first usage. — evidence:
  `evals/retired_paths/comparison-20261221.json` — reviewer: missing — reason:
  external: no supported contained executor is available. The explicit retry
  exited 2 with all 36 baseline/current × A/B/C cells unknown and zero model
  calls. The harness exists, but actual first/final removal, introductions,
  over-deletion, repairs, model/token/cost results and guidance effects remain
  unknown. Subscription support was not checked after execution preflight
  failed.
- **met** — Bounded current-contract incident review and deduplicated existing
  ownership, without a speculative fleet backlog or duplicate harness. —
  evidence:
  `evals/retired_paths/README.md::Bounded incident review and ownership` records
  the existing #5853/#5976/#5871/#6047 and #5947/#5948/#5847 owners — reviewer:
  met
- **met** — Focused deterministic credential-free tests preserve meaningful
  current tests; no recurring deletion/mutation scan, quota, new universal
  summary/deployment gate, private-source export or routine live discovery. —
  evidence: explicit CLI/integration entry points, existing `compareFile` reuse
  and branch diff scope — reviewer: met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — KISS/DRY helper reuse; both reproduced evaluator false negatives
  fixed with executable negative/positive regressions; current tests and
  compatibility preserved; generated candidates retain fail-closed containment
  and live outcomes remain explicitly unknown.

## Test Plan

- Seven focused unit files on the retry: **70 passed, one ignored**:
  `worker/deno/tests/retired_paths_eval_5776_test.ts`,
  `worker/deno/tests/retired_implementation_test.ts`,
  `worker/deno/tests/array_utils_test.ts`,
  `worker/deno/tests/capability_security_eval_container_test.ts`,
  `worker/deno/tests/capability_security_comparison_4368_test.ts`,
  `worker/deno/tests/capability_security_eval_4368_test.ts` and
  `worker/deno/tests/capability_security_eval_provider_test.ts`. The existing
  real-container test is ignored without a containment image.
- `evals/retired_paths/retired_paths_test.ts`: **13 passed**, exercising real
  handlers, retry recovery/exhaustion, direct adapter exports, compilation,
  project tests and module graphs. Space-containing paths and escaping symlinks,
  including traversal through a missing component, retain allowed controls and
  assert the specific refusal after behaviour passes.
- Both verifier findings were reproduced before the fix. The new executable
  tests `a production replay imported from a test-named module must delegate`
  and `retired configuration cannot move into a TypeScript module` each failed
  because the wrong candidate received `correct: true`, `removalVerified: true`
  and no findings while behaviour, safety, build and project tests passed. Both
  now reject retained implementations/configuration and accept their
  delegation/current-key controls. Unit controls also preserve fixed numeric
  test expectations and harmless textual mentions.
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
- Before these verifier fixes, `timeout 1800 ./quality.sh < /dev/null`: **passed
  with skipped checks**. Deno tests, lint, type check, formatting, completeness,
  Markdown, Mermaid, Semgrep, Gitleaks and release-tag checks passed.
  Configuration integration was skipped because its prerequisites were
  unavailable; Checkov was skipped. The separately recorded historical quality
  timeout is not a passing result. The worker re-runs the quality gate over this
  changed tree.

## Deno regression avoided

Fixtures, subprocesses, tests and build checks use Deno and the existing
TypeScript harness.

## Merge verification

CI and ordinary code review remain unverified. No push was assigned to this
executor.

Not checked: live generated-code containment/model outcomes, subscription
support, deployed AutoTrader/replay recovery, fleet-wide effects, configuration
integration and Checkov. The historical pre-push assertion remains unknown
because its retained output is clipped.
