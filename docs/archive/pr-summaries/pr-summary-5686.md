# PR Summary — Issue #5686

## Summary

The fleet reviewer's test-change policy no longer trusts an issue written by a
fleet service account just because of its `author_association`
(OWNER/MEMBER/COLLABORATOR) or because its login is in `trustedLogins`.
`resolveGoverningIssues` in
`.claude/skills/review-fleet-prs/scripts/test_change_policy.ts` now removes
`fleetWorkerLogins` from both direct author-trust routes. A same-repo issue by
such an account then goes through the existing `workerClaimProblem` rule, so it
needs a pickup label added by a trusted, non-fleet login. Closes #5686.

## Spec

### Intent and Rationale

- `CODING-STANDARDS.md` and the review brief
  (`.claude/skills/review-fleet-prs/SKILL.md`) already say "service accounts
  stay untrusted authors". The code checked that only in the fallback claim
  rule, so a MEMBER service account skipped it.
- The fix is one `fleetAuthor` flag that both `byAssociation` and `byLogin`
  check. Excluded authors fall through to the existing claim rule. No new rule
  was written.

### Essential Design Decisions

- Logins are compared with the module's existing `normaliseLogin` (lower-cased,
  `[bot]` removed), the same comparison `workerClaimProblem` uses for its own
  fleet exclusion. `stservice` and `StService[bot]` therefore both count.
- A cross-repo issue by a fleet account has no claim-rule fallback. It is
  refused with the existing "not by a trusted author" problem.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@5f4ed62114d6 — since
  2026-11-30T21:54:29Z (issue opened) — 5 overlapping, 2 cited by an owner, 0
  delivered by this issue. Classification: **actionable**.
  - The owner-cited commits `f79b4bd71f95` (#5769) and `d2588320e07c` (#5696)
    are the #5692 work that the owner's triage comment said this issue must wait
    for. #5692 is now closed. Neither commit adds a fleet exclusion to the
    direct trust routes: `origin/main`'s `resolveGoverningIssues` still trusts
    by association and login with none, as the issue reports.
  - The other three listed commits touch only `CODING-STANDARDS.md`. None
    contradicts this change.
  - `INTENT.md` has no commits in the window (checked with `gh api`).
  - The record's NOT-checked item, `test-policy.json`, is the reviewer round's
    per-run policy snapshot. It is not a tracked file in this repository
    (`git ls-files` finds none).
- The issue's observation (`stservice` issue #5684 with association MEMBER
  accepted as governing PR #5685) was made by the reviewer against live GitHub
  data. It was not re-run here. The test reproduces the same shape with
  fixtures.

## Evidence

Backend only: no UI files changed.

```mermaid
flowchart TD
    I["linked issue"] --> F{"author in<br/>fleetWorkerLogins?"}
    F -- no --> T{"trusted association (same repo)<br/>or trusted login?"}
    T -- yes --> U["usable"]
    T -- no --> S
    F -- yes --> S{"same repo?"}
    S -- yes --> C["workerClaimProblem:<br/>pickup label by a trusted non-fleet login"]
    S -- no --> R["refused: not by a trusted author"]
    C -- holds --> U
    C -- fails --> R2["refused"]
```

Regression test:
`worker/deno/tests/review_fleet_prs_test_policy_4655_test.ts::claim rule: a fleet service account's issue is not trusted by MEMBER association or a trusted login; it needs a non-fleet approval (Issue #5686)`.

- Against `origin/main`'s `test_change_policy.ts`, with this test, the test
  failed in this run. Case (a), a MEMBER fleet account whose `work-on` was added
  and removed only by that account, came back as a governing issue where `[]`
  was expected.
- At the head the test passes.

## Test Plan

- Added the regression test above. It covers:
  - (a) A same-repo issue by a fleet account with association MEMBER, labelled
    only by that account, is refused with "not by a trusted author".
  - (b) The same issue is still refused when the fleet login is also listed in
    `trustedLogins` (the `byLogin` route).
  - (c) The same fleet account's issue is usable once the trusted human `nleck`
    has added `top-priority`.
  - (d) Control: a non-fleet MEMBER (`alice`) is still trusted by association.
  - (e) Cross-repo: an OWNER issue by a fleet login that is listed as trusted is
    refused, while a non-fleet trusted login in the same position is usable.
- No existing test was edited.
- `deno task test:unit tests/review_fleet_prs_test_policy_4655_test.ts tests/review_fleet_prs_test_policy_wiring_4655_test.ts`
  on the head: 138 passed, 0 failed.
- `deno fmt --check`, `deno lint` and `deno check` on the two changed source
  files: clean.
- `./quality.sh`: not completed. It passed every stage up to "release-tag
  ruleset", including semgrep, gitleaks and markdownlint. It was then still
  running when its 900 s bound ran out (exit 124), with no failure reported. The
  run budget left too little time for a second full run.

<!-- vibe-quality-gate-skipped reason="the full gate hit its 900 s bound after every reported stage passed; budget left no room for a re-run" -->

Not done or not checked:

- The full quality gate did not finish (see above).
- The live #5684/#5685 call was not re-run against GitHub.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
