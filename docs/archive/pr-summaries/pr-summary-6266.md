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
  command, new workflow, recurring scan, deployment gate or production prompt
  changes.
- Recorded replies live under `<replies>/<candidate>/`. Both candidates share
  the X baseline prompt for a task, so one shared directory would have let a
  single reply score two planned trials.
- The Deno runners do not collect Python, so one step in the existing
  `validate` job of `.github/workflows/validate-scripts.yml` runs the
  credential-free evaluator tests on every pull request. The bridge integration
  tests need the worker container and no CI job runs them.
- The existing `decodeRetiredCandidate` decodes every reply, through the
  adapter's `decode` operation, so a reply wrapped in a single code fence is
  accepted. A reply it refuses (surrounding prose, broken JSON, a disallowed
  path) is incorrect and never executed; its material misses and unnecessary
  edits stay unknown.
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
- The committed comparison was recorded on worker host
  `vibe-babysitter-my7skawn-cc832ee3` on 28 December 2026 and covers that run
  only. No fleet archive was supplied.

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

- `evals/guidance_retirement/test_evaluate.py`: 10 tests passed via
  `python3 -B -m unittest discover -s evals/guidance_retirement -p 'test_*.py' < /dev/null`,
  the command the new `validate` step runs. The original seven were written
  before the evaluator existed and first failed on its missing module.
- Reproduced both reply-scoring defects through the real bridge before fixing
  them: a correct fenced reply scored incorrect, and a refused `notes.txt` path
  reported one missed material defect.
  `test_evaluate.py::EvaluationTests.test_real_decoder_accepts_a_fence_and_refuses_before_execution`
  now covers both with the real decoder, so it needs Deno but not the worker
  container. `test_decoder_bridge_failure_stays_unknown`, in the same class,
  checks that a failed decode call leaves the cell unknown.
- `evals/guidance_retirement/bridge_integration_test.py`: 4 tests passed via
  `timeout 90 python3 -B evals/guidance_retirement/bridge_integration_test.py < /dev/null`.
  The real parent rejects the signed-result bug and accepts its reviewed fix;
  the real recorded provider preserves pending, malformed and reported replies.
  A failed real preflight leaves the recorded-reply directory empty; a passing
  one writes each candidate's pending prompts. These fixture records are
  synthetic controls, not model observations.
- Reproduced the shared-reply defect before fixing it:
  `test_evaluate.py::EvaluationTests.test_candidates_with_one_baseline_prompt_keep_separate_replies`
  and
  `bridge_integration_test.py::BridgeIntegrationTests.test_each_candidate_is_scored_from_its_own_baseline_reply`
  both failed against the single directory and pass with per-candidate ones.
  Each records one candidate's baseline reply, checks the other stays pending,
  then checks each is scored from its own reply.
- `deno task test:unit` over the two retired-path suites
  (`retired_paths_fleet_6184_test.ts`, `retired_paths_eval_5776_test.ts`) and 14
  files that name `validate-scripts.yml`: 580 passed, 0 failed. No test or
  assertion that exists on the base branch was changed.
- Ruff lint and format checks, `deno fmt --check`, `deno lint` and `deno check`
  on `bridge.ts`, `actionlint` on the changed workflow, markdownlint and
  `git diff --check` passed. `deno task pr-summary-ci` reported
  zero blocked gates and three not checked (no issue body or labels supplied);
  those are not passes.
- Existing `evals/retired_paths/retired_paths_test.ts`, filtered to
  `worker container:`: 14 controls passed before the comparison was regenerated.
- The regenerated comparison exited 2 as designed for pending replies, with 12
  separate prompt files. Its report totals and implementation hashes are
  verified by the evaluator tests.
- In the implementation run, `timeout 600 ./quality.sh < /dev/null` exited 124
  after reaching its bound, so the full gate is not a pass; it was not rerun
  after the review fixes. Reported passes
  included completeness, source targets, Mermaid, markdownlint, Semgrep,
  gitleaks and release-tag ruleset checks; config integration and Checkov
  reported skipped.

## Merge verification

The full quality gate remains unverified after the local timeout. CI on the
pushed head, including the evaluator-test step, and independent code review are
pending.

Not performed: fresh model trials, live billing measurements, production prompt
rollout or fleet-wide comparison. Remaining risk: the small curated context and
unknown model outcomes support no causal retirement conclusion.
