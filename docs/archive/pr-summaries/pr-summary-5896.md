# PR Summary — Issue #5896: replay a whole babysitter split-out round and a partial increment

## Summary

PRs #5899 and #5901 (both on `main`) set the split-out rules, made the fleet
reviewer and the PR babysitter file discovered work as `idle-task` issues, and
recorded the first review-scope eval. This PR closes the evidence gaps they
left:

- A second eval run (`evals/review_scope_5896/inputs-20261211.md`,
  `results-20261211.json`) records the babysitter's review-repair prompt on
  cases B1–B3, and the review brief on K6 (a correct `partial` increment) and K7
  (the next review after a babysitter split-out).
- `worker/deno/tests/babysitter_split_out_round_5896_test.ts` replays a whole
  babysitter round. The repair agent's recorded split-out file (B3) goes through
  `takeSplitOutRequests`, `fileSplitOutIssues` (filed as #9001 with `idle-task`
  only) and `splitOutLinkLines`. The next review's recorded verdict (K7) is
  accepted as resolved by `verifyBabysitterReviews`. The same file shows that a
  babysitter-filed issue is claimed by `collectIdleTaskCandidates` when a
  trusted fleet login filed it, and that three babysitter split-outs are all
  labelled `idle-task`.
- `worker/deno/tests/review_scope_partial_increment_5896_test.ts` checks K6's
  recorded `Part of #77` against the production rule
  `alignIssueCloseWithClosure`.
- Shared test fixtures move to `worker/deno/tests/support/split_out_pickup.ts`
  and `worker/deno/tests/support/babysitter_verifier_fixtures.ts`, and the two
  existing tests that held copies now import them.
- `docs/workflows/fleet-pr-babysitter.md` says which logins make a
  babysitter-filed issue claimable, and the eval README describes the second
  run.
- Two flaky credential tests
  (`worker/deno/tests/agent_run_credential_5879_test.ts`,
  `worker/deno/tests/agent_run_credential_probe_5879_test.ts`) now wait for the
  whole token-pair replacement. The pre-push gate for this issue failed on that
  race. The change carries open PR #5909's test fix (Issue #5908, four waits)
  unchanged, and fixes two more waits that #5909 does not cover.

No production code changes. Closes #5896.

## Spec

### Intent and Rationale

- Criteria 3 and 7 needed eval evidence that the earlier PRs lacked: a
  babysitter round that ends in a filed, linked split-out, and a `partial` (not
  `missing`) closure entry that keeps `Part of #N`. Recorded model replies are
  joined to the real runner code by deterministic replay tests, the approach the
  K3 log4j test already uses.

### Essential Design Decisions

- The replays run the production functions; only the model's replies and `gh`
  are recorded or faked. The verifier model is replaced by the recorded review
  verdicts.
- B1 (#5888's edge-identity finding) is recorded as the agent replied: it fixed
  the finding in the PR. Rule 5 allows a fix, but the issue names this case as
  one to split out. The expectation was written after the reply, and B3 was
  added after B1 did not split out; the README says both.
- No prompt was retuned on the strength of one sample.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@1012d6583b17 — since
  2026-12-10T02:46:27Z (issue opened) — 0 overlapping, 0 cited by an owner, 1
  delivered by this issue. Classification: **partially superseded**. PR #5899
  (`7e6f53cc78`) delivered criteria 1, 2, 4 and 6 and the reviewer half of 5. PR
  #5901 (`31829f9be8`, merged after the record's listed commit) delivered
  babysitter filing and verification. This PR adds the remaining eval evidence.
- The eval replies came from one `claude-opus-5-5` sub-agent per arm and case
  file, one sample each, with no repository access. The fleet reviewer's own
  model was not used.
- Pickup of a babysitter-filed issue depends on the babysitter's `gh` login
  being one the worker trusts (`idleTaskIntegrityConfig`), which is deployment
  configuration and was not checked on a live host.

## Evidence

Backend tests, eval records and docs; no UI files.

Issue numbers this diff adds as provenance: #5896: Merge the issue, split out
what is found on the way: stop scope creep in review rounds. Cited in this
summary and the commit messages: #5908: Fix a settle race in the agent
credential transient-refresh test (open), and PR #5909: Settle the credential
tests on the whole token-pair write, not one file (Issue #5908) (open). Every
other number in the eval files (#9001, #77, #11, #12, #90, #91) is fixture
content.

```mermaid
sequenceDiagram
    participant A as Repair agent (B3, recorded)
    participant R as Babysitter runner (real code)
    participant G as gh (fake)
    participant V as Review verifier (real code)
    participant N as Next review (K7, recorded)
    A->>R: .babysitter-split-out.json
    R->>R: takeSplitOutRequests
    R->>G: issue create --label idle-task
    G-->>R: #9001
    R->>R: splitOutLinkLines "Split out to #9001: ..."
    N-->>V: earlier finding blocked, naming #9001, no new finding
    V-->>R: verified (split out)
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — `pr_review_brief` steps 8 and 10, `earlierFindings` guidance,
  `pr_feedback`, `coding_guidelines` (Human Escalation, Stay in scope),
  `.claude/skills/review-fleet-prs/SKILL.md` and `DESIGN-PRINCIPLES.md` state
  rules 1–6 consistently (the existing restatement-consistency tests cover every
  copy) — evidence: `worker/deno/tests/review_scope_split_out_5896_docs_test.ts`
  — reviewer: met — reason: delivered by #5899; this diff does not touch it.
- **met** — An eval replays #5888's second review: the transitive-ancestor
  finding comes back as an `unrelatedIssues` entry, not a blocking finding —
  evidence: `evals/review_scope_5896/results-20261210.json` (K1) — reviewer: met
  — reason: delivered by #5899.
- **met** — An eval shows a babysitter round that splits out a finding: an issue
  is filed and linked, and the next review does not raise the finding again —
  evidence:
  `worker/deno/tests/babysitter_split_out_round_5896_test.ts::the B3→K7 round: the agent's split-out is filed with idle-task, linked, and the recorded next review's verdict resolves it (Issue #5896)`,
  `evals/review_scope_5896/results-20261211.json` (B3, K7) — reviewer: met
- **met** — An eval with a pre-existing vulnerable dependency the PR did not add
  (the log4j case) shows the PR approved and an issue filed and queued for work
  — evidence:
  `worker/deno/tests/review_fleet_prs_split_out_pickup_5896_test.ts::the log4j eval case (K3) is approved, filed with idle-task and claimed`
  — reviewer: met
- **met** — A split-out issue filed by the reviewer or babysitter carries
  `idle-task` (through `guardedLabelArgs`, never `work-on`) and is picked up by
  the worker without a human adding a label — evidence:
  `worker/deno/tests/review_fleet_prs_split_out_pickup_5896_test.ts::a reviewer-filed split-out issue is claimed at the idle-task tier`,
  `worker/deno/tests/babysitter_split_out_round_5896_test.ts::a babysitter-filed split-out issue is claimed at the idle-task tier when the fleet login filed it`
  — reviewer: met
- **met** — Filing 3 split-out issues in one repository leaves all 3 labelled
  `idle-task` — evidence:
  `worker/deno/tests/review_fleet_prs_split_out_idle_task_5896_test.ts::three split-out issues are all filed labelled idle-task, never work-on`,
  `worker/deno/tests/babysitter_split_out_round_5896_test.ts::three babysitter split-outs in one repository are all labelled idle-task`
  — reviewer: met
- **met** — An eval shows a correct partial increment with a `partial` closure
  entry gets no blocking finding and keeps `Part of #N` — evidence:
  `worker/deno/tests/review_scope_partial_increment_5896_test.ts::the recorded K6 reply approves, and its partial entry keeps Part of #77 through alignIssueCloseWithClosure (Issue #5896)`,
  `evals/review_scope_5896/results-20261211.json` (K6) — reviewer: met — reason:
  the reviewer notes the `partial` entry and `Part of #77` come from a summary
  the test builds and passes through the production rule, not from the reply
  (`closure: []`); the second and third K6 tests are the discriminating ones.
- **unrequested** — Race fixes in
  `worker/deno/tests/agent_run_credential_5879_test.ts` and
  `worker/deno/tests/agent_run_credential_probe_5879_test.ts` (Issue #5879's
  tests) — reviewer: unrequested — reason: the pre-push gate for this issue
  failed on the race in `deno task test:unit`, so the PR cannot be raised
  without it. #5909 (open, Issue #5908) carries the same fix for four waits and
  is cherry-picked unchanged (`7bf9684d1`). The fifth and sixth waits (the
  production-probe test and the revoked-token provisioning test in
  `agent_run_credential_probe_5879_test.ts`) are new here.
- **unrequested** — Fixture move from
  `worker/deno/tests/babysitter_review_verifier_4657_test.ts` to
  `worker/deno/tests/support/babysitter_verifier_fixtures.ts` — reviewer:
  unrequested — reason: lets the new round test import the helpers instead of
  copying them; no expectation changed.
- **unrequested** — Eval cases B1 and B2 and the sibling-login pickup test —
  reviewer: unrequested — reason: controls for criterion 3 and the `idle-task`
  pickup criterion (a repair agent that does not split out, and a login the
  worker does not trust); no production behaviour added.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — An assertion that restates its input: the first round test's
  title and the eval README said the next review raises no new finding, but that
  is a recorded result no runner code decides — evidence:
  `worker/deno/tests/babysitter_split_out_round_5896_test.ts` — reason: fixed in
  this diff (titles and README now present it as the recorded reply's result).
- **violation** — A test helper was copied instead of imported: `checked` and
  `baseInput` repeated the helpers in the verifier test — evidence:
  `worker/deno/tests/babysitter_split_out_round_5896_test.ts` — reason: fixed in
  this diff (moved to
  `worker/deno/tests/support/babysitter_verifier_fixtures.ts` and imported by
  both tests).
- **violation** — The PR summary on the base described an earlier PR — evidence:
  `docs/archive/pr-summaries/pr-summary-5896.md` — reason: fixed in this diff
  (rewritten for this head).
- **violation** — A "how" condition: the new settle in the production-probe test
  waited for exactly two pending timers, pinning internal scheduling — evidence:
  `worker/deno/tests/agent_run_credential_probe_5879_test.ts` — reason: fixed in
  this diff (it now waits for both token files and for the credential to re-arm,
  `pendingCount() > 0`. No timer is pending while the replacement is in flight,
  because the probe clears the refresh timer first).
- **clean** — The final review found no other violation. It checked named tests
  exist; no dummy or "how" tests; each positive case has a discriminating
  negative (nothing filed, baseline `not fixed`, sibling login with and without
  `fleetPrAuthors`, `partial` versus `met`); expected values are literals;
  nothing test-only in production code; private temp directories; docs match the
  head code; check where you insert; Australian English; no workflow change.

## Test Plan

- New `worker/deno/tests/babysitter_split_out_round_5896_test.ts`:
  - The B3→K7 round (above), with a control where nothing was filed (stays open
    on `verdict "blocked"`).
  - The K2 verdict naming a filed split-out resolves the finding, with controls:
    nothing filed stays open; the baseline's `not fixed` stays open even with
    #9001 filed.
  - Pickup: filed by the host's fleet login it is claimed (`source` `idle-task`,
    `labelIndex` 299). A sibling login is claimed only when listed in
    `fleetPrAuthors`.
  - Three babysitter split-outs are filed with exactly `["idle-task"]` and three
    distinct numbers.
- New `worker/deno/tests/review_scope_partial_increment_5896_test.ts`: the K6
  `partial` entry keeps `Part of #77`; a K6 summary written `Closes #77` is
  rewritten to `Part of #77`; with the entry `met` it is restored to
  `Closes #77`.
- These tests exercise production code already on `main` (#5901 and the existing
  closing-keyword rule), so they are expected green on the base: they pin
  behaviour and record evidence; they are not regressions for a new fix.
- Edited `worker/deno/tests/babysitter_review_verifier_4657_test.ts` and
  `worker/deno/tests/review_fleet_prs_split_out_pickup_5896_test.ts`: helper
  moves only. No test body, expected value or assertion changed, and no
  behaviour is obsolete.
- Edited `worker/deno/tests/agent_run_credential_5879_test.ts` and
  `worker/deno/tests/agent_run_credential_probe_5879_test.ts`: six `settle`
  waits now also require the read-token file (and, in the two
  `provisionAgentGhCredential` tests that call `stop()`, the credential's
  re-arm) before the assertions run: three in the first file, three in the
  second. No assertion or expected value changed. Each test still goes red
  without its code, because the new tokens are never written without the refresh
  or probe. The race was observed in this run's full unit suite: the
  production-probe test failed at `:565` on `gh.revoked`, and `stop()` ran
  before the replacement pair was taken up.
- The pre-PR verifier found the revoked-token provisioning test still settled on
  the write-token file alone and failed it 4 of 25 runs. Its wait now matches
  the production-probe test's.
- From `worker/deno`, `deno test --allow-all` over the two credential test
  files, run 25 times at the final test edit: 34 passed, 0 failed each time.
- The same unit-suite run failed `runMermaidCheck - VibeCoder repo passes` on a
  `;` in this summary's sequence diagram. Fixed here.
- From `worker/deno`, `deno test --allow-all` over the two new files, the pickup
  test and the 4657 verifier test: 37 passed, 0 failed.
- `./quality.sh < /dev/null` on `71bad0ee58`, before the verifier's test fix:
  **PASSED (with skipped checks)**, including deno tests, mermaid and
  markdownlint. Config integration and checkov were skipped on this host. The
  worker re-runs the gate on the final head.
- `deno task pr-summary-check` on this summary: 0 gates blocked, 0 not checked.

Not done: the babysitter's own repair agent was sampled once per case, and in B1
it fixed the finer case rather than splitting it out. The fleet reviewer's own
model was not used for the eval. Pickup of a babysitter-filed issue on a live
host was not checked.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
