## Summary

The reviewer-context comparison now uses the unchanged production reviewer as
its baseline. Both arms run the pre-PR verifier in its existing read-only mode;
the candidate adds one section, a bundle from the existing Graft collector. This
replaces the home-made JSON read/search protocol from the first increment
(PR #6313), which could not say anything about the real reviewer's retrieval.

The live attempt was refused because this host could not prove a Claude
subscription login, so the recorded result is **inconclusive**. No retain or
drop recommendation is made, and production review behaviour is unchanged.

Part of #6267

## Spec

### Intent and Rationale

- The earlier trial left "unchanged existing reviewer retrieval" outstanding.
  `runPrePrVerifier` already has a read-only mode and an injectable `ask`
  dependency, so the real reviewer can be the baseline with no production hook.
- The baseline already carries the deterministic caller list, so the candidate
  had to be something else. Graft is in the worker image and needs no model call
  to index.

### Essential Design Decisions

- The candidate's text is appended after the prompt the verifier built, and says
  it is neither a scope limit nor an exclusion list. A missing, partial, stale or
  empty index appends nothing.
- The old protocol is deleted, not kept beside the new path. Its two recorded
  artefacts go with it; `observation.json` is a fresh attempt.
- Scores come from the model's own reply. The findings production adds itself,
  and whether production would block, are recorded separately and do not feed the
  decision.
- No API fallback: only the subscription's environment reaches the login check
  and the reviewer. Assumption: a login that `claude auth status` does not report
  as `claude.ai` counts as unproven, as in the existing evaluation provider.

### Undiscoverable Facts

```text
Intent revalidation: unverified — reviewed main@d69b7e3a374d — since 2026-12-27T20:23:06Z (issue opened) — NOT verified: `pre_pr_verifier.ts` is named without a directory and is not a file at the root of main, so it was not checked
```

- Classification: **actionable**. The commits API was queried for
  `worker/deno/lib/pre_pr_verifier.ts`, `prompts/pr_review_brief/prompt.md`,
  `docs/REPO-CONTEXT-TRIAL.md`, `worker/deno/lib/graft_context.ts` and
  `INTENT.md`. Only `fd25e7efef9f` (PR #6285) was listed. It aligns the
  verifier's model with the reviewer's and adds checklist items; nothing in it
  conflicts. `INTENT.md` returns HTTP 404.
- Graft names the labelled consumer in the deleted-file fixture, where the
  deterministic caller list is empty.

## Evidence

- `evals/reviewer_context/observation.json`: one attempt on `vibe-coder-78925`,
  2026-12-29. Graft indexed all eight fixtures in about 0.85–1.4 s each,
  including adapter start-up, on a shared, parallel host. Both attempted reviews
  were refused with "Claude subscription proof unavailable in the isolated
  invocation environment"; the other fourteen were not invoked. Recall,
  precision, false blocks, critical misses, caller coverage, tokens, tool calls,
  cost and elapsed time are unknown.
- Scripted run over all eight cases: every arm scored, recommendation
  `inconclusive`. It shows harness behaviour, not reviewer accuracy.
- No visual surface changed. `deno.lock` is unchanged.
- Issue numbers cited in the changed files: #6267: Evaluate targeted PR reviewer
  context using existing caller and repository-context tools; #6235: Move
  VibeCoder off Deno.

```mermaid
flowchart LR
    F[Frozen contract, base and head] --> B[Production read-only verifier]
    F --> G[Existing Graft bundle]
    G --> C[Same verifier plus bundle]
    G -->|degraded index| P[Unaltered prompt, candidate arm]
    B --> S[Existing scorer]
    C --> S
    P --> S
    S --> R[Offline report only]
```

## Acceptance Criteria

- **missing** — Measure recall of material/security/regression findings, precision/false blocks, affected caller coverage, tokens, tool calls, indexing cost/time and elapsed time, including failed/incomplete retrieval — reason: external: only the live figures are left; an operator logged in to the `claude` CLI with a claude.ai subscription must run `timeout 10800 python3 -B evals/reviewer_context/run.py --live --split all --out evals/reviewer_context/observation.json < /dev/null` in a disposable environment with `graft`; the harness, index timings and failure records are delivered

## Test Plan

- `evals/reviewer_context/test_run.py`: **19 passed** with the container's
  Graft. In a cleared environment with no Graft, no Claude and no worker
  variables, as in CI, 18 passed and the real-Graft test was skipped. That run
  first failed because the worker's audit journal was written to `WORK_DIR`; the
  test now switches the journal off itself.
- What those tests cover: Graft bundles naming the consumers for Deno, Rust and
  deleted-file cases; a missing binary and a failed build; partial and stale
  indexes; a moved head; hostile text kept inside the advisory fence; the
  caller-gap and removed-test floors blocking both arms alike; correct findings
  for cases 42 to 45; clean cases approving; an unusable reply staying unknown;
  and the real runner spawning a stub `claude` with the read-only denials, no API
  key, recorded telemetry, a refused login and a wrong served model.
- `worker/deno/tests/capability_security_eval_provider_test.ts`: two tests added,
  for the shared login proof and the shared price estimate. No existing test
  there changed.
- The 81 Deno unit test files that mention a touched module or evaluation:
  **1865 passed**, 0 failed, 1 ignored. Formatting, lint and type checks passed.
- `./quality.sh` did **not** finish: two runs were stopped at 1700 s and 1780 s
  on this shared host while the full Deno unit suite was running. Every stage
  that completed passed, including semgrep, gitleaks and markdownlint; config
  integration and Checkov were skipped. Lint, type check and formatting were run
  separately. The full unit suite is not confirmed here.
- The new tests were first seen failing only at load, because the functions they
  call did not exist yet.
- No rule was duplicated: the login proof and price estimate were extracted from
  `capability_security_eval_provider.ts` and are called from both places.

Existing tests changed in `evals/reviewer_context/test_run.py`:

- **Removed with the protocol they tested:** ranged and paged reads, literal
  search, read-budget exhaustion, fenced-reply unwrapping and refused protocol
  actions. The only caller was the deleted code. The reviewer now reads with its
  own tools, and tests assert that both arms are denied `Bash`, `Edit`, `Write`
  and `NotebookEdit`.
- **Fallback:** each degraded index is still tested; the expectation is now that
  nothing is added to the prompt and the review is still scored.
- **Deterministic caller map:** its fixtures now run through the production
  verifier, whose caller-gap finding is asserted in both arms. The mapper itself
  stays covered by `worker/deno/tests/caller_checks_3779_test.ts`.
- **Malformed caller verdicts:** these used to be recorded while the review was
  still scored. The production verifier treats such a reply as unusable, so the
  arm is now unknown.
- **Time budget:** the per-arm budget is now the verifier's own timeout, covered
  by `worker/deno/tests/pre_pr_verifier_3395_test.ts`.
- **Kept:** the decision bar, stable revisions, unknown metrics, wrong served
  model and changed-file findings.

### Deno regression avoided

The adapter uses the existing Deno modules and lockfile; orchestration stays in
Python's standard library, with no Node tooling.

<!-- vibe-quality-gate-skipped reason="run budget: the full gate was stopped twice while the Deno unit suite was still running" -->
