## Summary

The fleet PR reviewer, and the worker's pre-PR verifier that shares its brief, now judge every change against the target repository's `INTENT.md`, read at the trusted base ref. The base copy is rendered into the brief as checklist items, so the reviewer owes each one a verdict. A contradiction is reported as `missing`, which sends the PR back even when CI is green and the tests are thorough. An `INTENT.md` that exists but cannot be read is never reviewed, so it can never be approved: the gate skips the PR as `intent-unreadable` and retries it next pass. Closes #5675.

## Spec

### Intent and Rationale

- The reviewer had no input that asked whether a change should be made at all. A downstream PR that contradicted the owner's written intent was approved and silently cut a production figure by about 95%.
- The intent is delivered as a checklist section (`worker/deno/lib/repo_intent.ts::intentReview`), merged through the existing `mergeCapabilityReview`. The code then enforces it like the capability and dummy-test sections. An item left without a verdict becomes a blocking gap finding (`checklistGapFindings`), and a `missing` verdict requests changes (`decideOutcome`). A prompt-only rule would have depended on the model remembering to apply it.

### Essential Design Decisions

- Base ref only. The gate reads `INTENT.md` with `?ref=<baseRefName>` and the verifier with `git show <baseSha>:INTENT.md`. A PR's own edit to `INTENT.md` never changes what it is judged against, unlike `review-checklists.json`, whose head copy can govern when the base copy is broken.
- Fail closed without blaming the PR. A gh error other than not-found, content that cannot be decoded, or a `git show` failure sets `retry`. The gate records `intent-unreadable` (no review, retried) and the verifier records not-checked. Neither is a finding charged to the change, which matches `capability-unreadable`. A blank or absent `INTENT.md` changes nothing.
- The shared contents-API read moved into one helper, `fetchRepoTextAtRef` in `gate.ts`. `loadChecklistsAtRef`, `loadCapabilityBundleAtRef` and the new `loadIntentAtRef` all use it, and the first two return the same values and messages as before.
- Assumption: the issue's point 4 ("a production behaviour change the PR does not call out is itself a finding") is a general brief rule (step 2), not limited to repos with an `INTENT.md`. Any intent or design-directive file named in `AGENTS.md`/`CLAUDE.md` is handled by the model under brief step 1, at the base ref. Only `INTENT.md` itself is read deterministically.

### Undiscoverable Facts

- The downstream incident (three review rounds about tests and standards, then an approval) is described generically in the issue. Its repository is not named.

## Evidence

Purely backend and prompt change; there is no UI. The behaviour is shown by the tests below.

```mermaid
flowchart LR
    G[gate.ts / pre_pr_verifier.ts] -->|base ref only| I{INTENT.md}
    I -->|not found / blank| N[no intent section]
    I -->|read| C[checklist 'Repo intent (INTENT.md)' + quoted text]
    I -->|gh/git error or undecodable| S[intent-unreadable / not checked: never approved]
    C --> R[reviewer verdict per item]
    R -->|missing or no verdict| X[request changes]
    R -->|met / not applicable| A[approve if nothing else blocks]
```

## Test Plan

- `worker/deno/tests/repo_intent_5675_test.ts` (new):
  - covers loading and git-show parsing, including the stderr cause asserted for an unreadable file;
  - checks that the rendered section quotes the rule and owes both items;
  - checks that the fence outlasts any backticks in the text;
  - checks that an unanswered intent checklist is a blocking gap;
  - "a missing intent verdict sends the PR back; no INTENT.md approves the same reply", which runs through `reviewForPost` and `decideOutcome`.
- `worker/deno/tests/review_fleet_prs_intent_5675_test.ts` (new) drives the real gate with a fake gh:
  - the base rule reaches the entry;
  - a PR that edits `INTENT.md` is judged on the base copy, and the only read is at the base ref;
  - no `INTENT.md` leaves the PR ready with no intent section;
  - an HTTP 502 fetch, or undecodable content, skips the PR as `intent-unreadable` with the cause in the upkeep line.
- `worker/deno/tests/pre_pr_verifier_intent_5675_test.ts` (new) runs against real git:
  - the base rule is in the prompt and the head copy is not;
  - no `INTENT.md` still checks;
  - a `git show` failure gives not-checked, and the model is never asked.
- Red then green: once the module existed but before the gate was wired, the four gate tests that need the wiring failed. After wiring, all 15 new tests pass.
- Existing gate tests edited, fixture only, no assertion changed: `review_fleet_prs_backlog_3225_test.ts`, `review_fleet_prs_checklists_3594_test.ts`, `review_fleet_prs_dependabot_test.ts`, `review_fleet_prs_gate_claim_4398_test.ts`, `review_fleet_prs_gate_forbidden_app_test.ts` and `review_fleet_prs_upkeep_failure_2891_test.ts`, all under `worker/deno/tests/`.
  - Why: their fake gh answered every `/contents/` path with the checklist JSON or `""`. The new `INTENT.md` read would then have been bogus intent, or undecodable and skipped, which stops the tests before the logic they pin.
  - Fix: each fake now answers not-found for `INTENT.md`, so every test still reaches what it asserts. All six pass.
- Every existing test file that imports `gate.ts` or `pre_pr_verifier.ts`, every test that reads `pr_review_brief`, and every `review_fleet_prs_*` test passed after the change. The brief/skill/docs executor ran 722 tests with 0 failed.
- New module registered in the sweep ledger as `docs/audits/lib-sweep-coverage/top-up-5675.json`; `worker/deno/tests/lib_sweep_coverage_test.ts` passes.
- `./quality.sh` ran once on the head before the ledger entry was added. Every stage passed except the completeness checks and deno tests. Both stages failed on one test only: the lib-sweep coverage check flagged `worker/deno/lib/repo_intent.ts` as unclaimed (parallel pass: 37108 passed, 1 failed). The ledger entry fixes it, and both the test and `deno task check:manifests` were re-run afterwards.
- Not checked: there was not enough runway to re-run the whole gate after that fix. No live model review of a fixture PR was run; the tests cover the code's side of the contract, and the model's judgement of a contradiction rests on the brief.

<!-- vibe-quality-gate-skipped reason="full gate (about 14 minutes here) ran once and failed only lib_sweep_coverage_test for the new module; fixed with a ledger top-up and that test plus check:manifests re-run, but too little runway was left for a second full run" -->

🤖 Generated with [Claude Code](https://claude.com/claude-code)
