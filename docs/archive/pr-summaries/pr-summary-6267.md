## Summary

Added a bounded, manual reviewer-context comparison using the existing caller
map, accuracy corpus/scorer, subscription provider and shadow diagnostics. Eight
frozen cases exercise read-only retrieval and fallback. The live attempt could
not prove subscription access: the supported conclusion is inconclusive.
Production review behaviour is unchanged. The harness's unit tests run in the
`validate` CI job.

Part of #6267

This increment delivers the bounded protocol experiment and its inconclusive
evidence. The acceptance requirement to compare unchanged existing reviewer
retrieval with a minimal candidate remains outstanding: both arms use the new
JSON read/search protocol in `evals/reviewer_context/run.py`, rather than the
native reviewer's tool sessions. Subscription access would enable live evidence
for this protocol only; it would not complete the unchanged-retrieval
comparison.

## Spec

### Intent and Rationale

- Compare ordinary source retrieval with the same retrieval plus existing caller
  navigation, without building another index or changing live reviews.
- Keep scripted harness evidence separate from model evidence and from the
  existing implementation-context trial.

### Essential Design Decisions

- Python orchestrates the experiment; a thin Deno adapter calls existing owners,
  following #6235 without porting or copying their implementations.
- The provider disables native tools. JSON read/search mediation preserves full
  relevant base/head source access, but cannot establish native fleet-tool
  savings or semantic caller coverage. Maps remain incomplete navigation.
- Block-case labels accept the expected finding on the changed file or on a
  labelled consumer, because the shared brief asks for a file and line from the
  diff.
- Both arms are asked for `callers` verdicts and given the rule for what counts
  as a caller; only the candidate receives mapped locations. Gaps are a
  diagnostic outside the accuracy scores and the decision, and a malformed array
  is recorded without discarding the review.
- A reply wholly wrapped in one JSON code fence is unwrapped by the existing
  `unwrapJsonFence` helper. Broken JSON, surrounding prose and forbidden actions
  still end the arm as unknown.
- The Deno runners do not collect Python, so `validate-scripts.yml` runs the
  harness tests as a step of the existing `validate` job, following #6266. This
  is test wiring, not a deployment gate.
- Retention requires complete evidence against the initial savings, duration and
  accuracy bar, with zero critical misses. Public labels, fixed baseline-first
  order, caching and the small sample limit inference even after a live run.

### Undiscoverable Facts

```text
Intent revalidation: unverified — reviewed main@500fc5266cd7 — since 2026-12-27T20:23:06Z (issue opened) — NOT verified: `pre_pr_verifier.ts` is named without a directory and is not a file at the root of main, so it was not checked
```

- Classification: **actionable**. GitHub commit APIs checked the fully qualified
  verifier, shared brief, implementation-context protocol and INTENT.md paths.
  The verifier change `fd25e7efef9f44f9ee5c8885bce228e9810e9f31` (PR #6285,
  patch and PR read) strengthens floors and model parity; nothing supersedes
  this offline experiment. Root INTENT.md returned HTTP 404.
- Graft tools were not exposed. The existing mapper recognises Rust/Deno forms
  but misses deleted definitions, caps results and can list Rust imports.
- Both attempted subscription arms returned “Claude subscription proof
  unavailable in the isolated invocation environment”; remaining arms were not
  invoked. No paid API fallback was used.
- That attempt was recorded before the block-case labels accepted the changed
  file and before the protocol asked for caller verdicts. Its hashes identify
  the earlier input; it scored no review and was not re-recorded.
- Evidence is one bounded attempt on `vibe-coder-65511`, timestamped in the
  artefact. No fleet archive or other-host evidence was supplied.

## Evidence

- `evals/reviewer_context/README.md` documents reproduction, safety, input
  provenance, metrics, limitations and the inconclusive result.
- `evals/reviewer_context/observation.json`: eight unknown reviews per arm, zero
  scored reviews. Live recall, precision, critical misses, caller coverage,
  token savings and successful-review elapsed time remain unknown.
- `evals/reviewer_context/self-test.json`: scripted paired reviews only; five
  expected findings and three clean cases. Its scores demonstrate harness
  behaviour, not reviewer accuracy or savings. Its scripted replies report no
  caller verdicts, so every mapped caller is listed as a gap.
- Input, corpus, requirements and brief hashes, fixture base/head commits,
  requested model/effort/budgets, provider attempts and indexing overhead are
  recorded. Timings are indicative measurements on a shared, parallel host;
  observed subscription billing and indexing compute price remain unknown.
- Offline CLI work: no visual surface changed. Source and fixture instructions
  cannot dispatch shell commands through the retrieval protocol. The shared
  provider owns subscription containment and credential filtering.

```mermaid
flowchart LR
    F[Frozen contract and sources] --> B[Ordinary read/search]
    F --> M[Existing caller map]
    M --> C[Same read/search plus navigation]
    C -->|degraded map or exhausted retrieval| B
    B --> S[Existing scorers and diagnostics]
    C --> S
    S --> R[Offline report only]
```

Provenance checked in this run:

- #6267: Evaluate targeted PR reviewer context using existing caller and
  repository-context tools
- #5847: Build a bounded offline reviewer accuracy benchmark from confirmed
  historical PR outcomes
- #6048: Measure review-finding filtering in bounded shadow mode without
  altering live reviews
- #5948: Make existing fleet review independently challenge behavioural test
  assumptions
- #6235: Move VibeCoder off Deno

## Test Plan

- Added `evals/reviewer_context/test_run.py`: **19 passed**. Covers fenced and
  broken replies through the real decoder, changed-file
  findings for cases 42 to 45, complete, partial and malformed caller verdicts,
  real Rust/Deno mapping, deleted and unsupported definitions,
  absent/partial/stale maps, ordinary-read fallback, exhausted retrieval and
  total budgets, hostile source text, forbidden tools, wrong served models,
  scoring and unknown metrics. Initial new-harness tests failed with
  `ModuleNotFoundError: No module named
  'run'` before implementation; no
  pre-existing product bug is claimed.
- Existing regression coverage: **98 passed** across
  `worker/deno/tests/caller_checks_3779_test.ts`,
  `worker/deno/tests/reviewer_accuracy_eval_5847_test.ts`,
  `worker/deno/tests/reviewer_shadow_6048_test.ts` and
  `worker/deno/tests/pre_pr_verifier_test_protection_5692_test.ts`.
- `worker/deno/tests/token_economizer_trial_docs_test.ts`: **31 passed** after
  removing an optional historical inventory fixture that triggered its purge
  rules. No existing tests or assertions were changed or removed.
- The review-fix tests failed before the fix: the four changed-file labels
  scored as misses (case-45 as a critical miss), no prompt asked for `callers`,
  and a malformed array discarded the whole review. The fenced-reply test also
  failed before its fix, ending as a malformed retrieval request.
- The new `validate` step runs
  `python3 -B -m unittest discover -s evals/reviewer_context -p 'test_*.py'`,
  so a failing test fails the check. `actionlint` passed on the workflow.
- Unit tests for every Deno test file that names `validate-scripts`, together
  with the five regression files listed here: **781 passed**, 0 failed. The unit
  runner left out the `empty_array_expansion_check_test.ts` and
  `shellcheck_gate_integration_test.ts` integration suites.
- Scripted CLI comparison passed; its output matches the committed
  `self-test.json` apart from timings and host. The subscription CLI comparison
  exited **2** for unknown evidence, as designed, on the earlier labels and
  protocol; it was not re-run. Adapter formatting, lint and type check passed,
  as did markdownlint.
- `timeout 900 ./quality.sh < /dev/null` last ran before the review fixes and
  **passed with skipped checks**: config integration lacked its input; Checkov
  lacked a usable binary/image. It was not re-run for the review fixes, which
  touch `evals/reviewer_context/`, one workflow step and this summary; the
  targeted checks above cover them. `quality.sh` does not run the Python tests:
  the `validate` CI step does.
- No shared production rule was changed; no twinned rule required updating. No
  production caller, test-protection check or review prompt was replaced.

### Deno regression avoided

The adapter uses existing Deno tooling and its lockfile; orchestration uses
Python's standard library rather than adding a Node runner.

## Merge verification

CI and the worker's independent pre-PR verification remain pending.

Skipped/unverified: config integration, Checkov, zizmor, live model results, native
retrieval savings, semantic caller coverage, subscription billing and fleet-wide
generalisability. No deployment was performed.
