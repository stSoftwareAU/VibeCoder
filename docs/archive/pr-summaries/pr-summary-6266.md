## Summary

Added a frozen, paired offline evaluation of two overlapping prose preferences,
with Python orchestration and reuse of the existing recorded-response and
isolated-execution interfaces. The recorded comparison is inconclusive: 12
pending cells, no model trials and no production guidance deletion.

Closes #6266

## Spec

### Intent and Rationale

- Evaluate the broad Boy Scout sentence and smaller-files preference using
  observable textual overlap, rather than treating recurrence as causal
  evidence.
- Preserve explicit unknowns under the issue's provider-unavailable allowance.
  Deterministic fixture success does not establish model or fleet outcomes.

### Essential Design Decisions

- Frozen source text, protected rules, task inputs and prompt identities define
  two candidates × three tasks × two arms, with zero repairs. The context is a
  curated standards excerpt, not the full fleet prompt.
- Follow the issue's requirement to respect the migration: Python owns the
  orchestration; a thin TypeScript adapter calls existing interfaces. No worker
  command, workflow, recurring scan, deployment gate or production prompt
  changes.
- The independent parent judges code behaviour; exact wording applies only to
  the typo task. Unnecessary edits count changed files outside the permitted
  edit set. Material misses count attempts failing independent execution checks.
- No reviewer agents were dispatched, following this executor's explicit
  no-delegation instruction. The issue uses `## Acceptance`, rather than an
  Acceptance Criteria or Definition of done heading; no review verdict is
  claimed.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@500fc5266cd7 — since
  2026-12-27T20:23:04Z (issue opened) — NOT verified: `guidance.ts` is named
  without a directory and is not a file at the root of main, so it was not
  checked; `references/guidance-ledger.md` is not a file at that path on main
  and no commit since the issue was opened touched it, so it was not checked.
  Classification: **actionable**. Manual GitHub API checks found no subsequent
  commits to either resolved ledger path or `INTENT.md`; the latter returns 404
  on main. Main's current API head matched the checkout's base revision.
- No previous delivery for this issue was found. PR #6190, merge
  `2fa41eb78d281e47c552fc854ce70391f9bf7643`, delivered the reusable executor
  and recorded provider. Closed issue #6185 has no executed replacement artefact
  in this checkout; this change preserves the retired-path experiment.
- Fresh sessions cannot be dispatched under this run's no-delegation constraint;
  no fresh-session model tool is available. No subscription credentials were
  inspected and no provider was invoked. Requested `gpt-6`/medium settings are
  not observations; actual model, effort, tokens, latency and cost are unknown.
- Results cover worker host `vibe-coder-65679` on 28 December 2026 only. No
  fleet archive was supplied. The worker checkpointed the implementation; this
  run removed its scratch bytecode without rewriting history.

## Evidence

- `evals/guidance_retirement/experiment.json` freezes exact passages, original
  source revision/hashes, shared protected text and three independent tasks.
- `evals/guidance_retirement/comparison-20261228.json` records three successful
  expected-project preflights and 12 unknown model cells. Each candidate has
  three planned pairs and zero matched model pairs. Both recommendations retain
  production text. Measurable passage savings are 67 and 120 UTF-8 bytes, not
  measured token or cost savings.
- `evals/guidance_retirement/README.md` documents the scoring units, per-arm
  results, replay procedure, context limitations and the existing executor's
  weaker worker-container boundary. This is backend/offline work; no visual
  surface changed.
- Provenance checked: #6266: Evaluate retirement of ineffective non-security
  guidance with matched offline tasks; #6235: Move VibeCoder off Deno; #6184:
  Let the retired-path comparison execute and score inside a fleet worker run;
  #6185: Run the A/B/C retired-path comparison in a fleet run and record the
  executed results.

```mermaid
flowchart LR
    M[Frozen paired inputs] --> P[Existing executor preflight]
    P --> R[Recorded replies or pending]
    R --> E[Independent isolated execution]
    E --> T[Paired totals and explicit unknowns]
```

## Acceptance record

- Selected two current prose preferences with exact passages, source revision
  and duplication evidence. Safety, testing, intent, review and CI requirements
  remain protected; the ledger is unchanged.
- Ran the bounded offline comparison using existing interfaces. All 12 model
  cells remain unknown under the issue's provider-unavailable allowance; no
  model win or fresh-context evidence is invented.
- Published per-candidate sample sizes, correctness/unknown counts, material
  misses, unnecessary edits, repair limits, tokens, time and cost with explicit
  unknowns. Neither candidate supports a production deletion recommendation.
- Added deterministic pairing, identity, protected-text, response, execution and
  report tests. Python owns new substantial logic; existing TypeScript machinery
  and the retired-path experiment remain intact.

## Test Plan

- Added `evals/guidance_retirement/test_evaluate.py`: 7 tests passed via
  `python3 -B -m unittest discover -s evals/guidance_retirement -p 'test_*.py' < /dev/null`.
  Tests were written before the evaluator existed; the initial run failed on its
  missing module. This is new evaluation functionality, not a reproduced
  production bug.
- Added `evals/guidance_retirement/bridge_integration_test.py`: 3 tests passed
  via `timeout 90 python3 -B evals/guidance_retirement/bridge_integration_test.py < /dev/null`.
  The real parent rejects the signed-result bug and accepts its reviewed fix;
  the real recorded provider preserves pending, malformed and reported replies.
  A failed real preflight leaves the recorded-reply directory empty; a passing
  preflight writes both pending prompts through the same real bridge.
  These fixture records are synthetic controls, not model observations.
- Pre-PR verifier item 1: confirmed the added tests asserted mock call order
  and interactions, contrary to the base testing standard. Removed all such
  assertions from `test_evaluate.py`. The successful comparison now checks
  both arms' scores and metrics; preflight/provider failures check complete
  paired unknown outcomes and causes. Re-ran all seven evaluator tests and
  three bridge integration tests with stdin from `/dev/null`; all passed.
  The evaluator, bridge and frozen comparison records are unchanged. Ruff
  lint/format checks and `git diff --check` also passed for this correction.
  The summary checker with `--base origin/main` reported zero blocked gates
  and three not checked (no issue-body file or labels supplied in this pass);
  those unchecked gates are not passes.
- Existing `worker/deno/tests/retired_paths_fleet_6184_test.ts` and
  `worker/deno/tests/retired_paths_eval_5776_test.ts`: 26 tests passed through
  `deno task test:unit`. No existing test or assertion was changed.
- Existing `evals/retired_paths/retired_paths_test.ts`, filtered to
  `worker container:`: 14 controls passed before candidate execution.
- Ruff lint/format, Deno lint, type-check, format check and `git diff --check`
  passed for the changed surfaces. No dependency or lockfile edit was needed for
  this implementation. The temporary Ruff tool was selected with a seven-day
  minimum age.
- The comparison exited 2 as designed for pending replies. Its committed report
  totals and implementation hashes are verified by the evaluator tests.

- `timeout 600 ./quality.sh < /dev/null` exited 124 after reaching its bound.
  Reported passes included completeness, source targets, Mermaid, markdownlint,
  Semgrep, gitleaks and release-tag ruleset checks. Config integration and
  Checkov reported skipped. The remaining stages produced no final verdict; the
  full gate is not a pass. No individual failing test was reported, and the
  timed-out command was not retried blindly.
- In the earlier implementation run, `deno task pr-summary-check` passed
  with zero blocked and zero unchecked
  gates; acceptance-criteria closure, two-axis review and reproduction were
  correctly reported as not applicable.

## Merge verification

The full quality gate remains unverified after the local timeout. CI and
independent code review are pending. No pull request was created by this
executor.

Not performed: fresh model trials, live billing measurements, production prompt
rollout or fleet-wide comparison. Remaining risk: the small curated context and
unknown model outcomes support no causal retirement conclusion.
