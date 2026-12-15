# PR Summary — Issue #5972

## Summary

Adds the first cross-path regression for the unattended holiday contract and
records the owner's holiday goal in the canonical design principle. The new test
drives real production decisions through a simulated 14-day batch with an
injected clock and synthetic credentials. `DESIGN-PRINCIPLES.md` gains "The
holiday test" and "Coding completion is not post-release evidence" bullets, and
the "Finish in the PR" bullet now says it never requires a human verification
that cannot happen before merge. `.github/gitleaks.toml` gains one exact-line
exemption for a synthetic fixture line in this branch's first commit. The
completion-first census, the post-release evidence recheck and several of the
issue's scenarios are not delivered here (see Acceptance Criteria). Part of
#5972.

## Spec

### Intent and Rationale

- The owner wants to return from a holiday to merged, reviewed, green work
  rather than half-finished PRs. This PR makes part of that promise executable
  by asserting it against the decisions the worker already makes. It reuses
  those decisions and adds no new recovery mechanism.
- Each scenario calls the production owner of its rule
  (`decideSelfHealRecovery`, `isDependencyBlocked`,
  `isAdminOnlyRepoSettingsIssue`, `provisionAgentGhCredential`,
  `detectContainerRuntimeForCommand`, `wasLabelAddedByAllowedAuthor`), so a
  regression in any of them turns the test red.

### Essential Design Decisions

- The batch outcome of every item comes from a production decision. The test's
  scheduler only advances the injected clock and records results. Item 9 is a
  control: a worker-fixable repo-settings finding
  (`BP-REPO-SECURITY-POLICY-MISSING`) goes through the same `case 8: case 9:`
  branch as the admin-only item 8, where `isAdminOnlyRepoSettingsIssue` on the
  item's own body alone decides park or complete. Item 8 parks and item 9
  completes.
- The credential scenario reuses the #5879 fixtures
  (`worker/deno/tests/support/agent_run_credential_fixtures.ts`). Every
  synthetic token starts with `synthetic-5972-`, and the constant is named
  `SYNTHETIC_PREFIX` so gitleaks' `generic-api-key` rule does not fire on it.
  The branch's first pushed commit declared it as `SECRET_PREFIX`, and the range
  scan still sees that commit, so `.github/gitleaks.toml` exempts that exact
  line only, following the #4705 and #4767 entries. History was not rewritten.
- The design principle states post-release evidence as a requirement ("must
  prefer … must be recorded as unknown"), not as present behaviour. It names
  #5971 and #5892 as still open.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@9437d101e5c0 — since
  2026-12-15T19:16:02Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**.
- #5892, #5895, #5971, #5973 and #5849 were all still open when this PR was
  written (checked with `gh api repos/stSoftwareAU/VibeCoder/issues/N`), so this
  PR exercises none of their behaviour.
- The default-model reviewer dispatch hit a rate limit
  (`You've reached your Fable limit`), so both reviewers were re-run on another
  model.

## Evidence

Backend/test and documentation change only. No UI file is touched.

```mermaid
flowchart LR
    C[Injected clock<br/>12 h ticks × 14 days] --> D{isDependencyBlocked}
    D -->|blocked| W[wait: dependant #3 until day 3]
    D -->|claimable| S[decideSelfHealRecovery]
    S -->|resume / defer-external| R[retry later, work kept]
    S -->|decompose / narrow-scope| X[split after 2 identical timeouts]
    I[items 8 and 9] --> A{isAdminOnlyRepoSettingsIssue}
    A -->|true| P[parked, rechecked]
    A -->|false| OK[completed]
```

- `worker/deno/tests/unattended_holiday_completion_5972_test.ts::Issue #5972: a 14-day unattended batch: blocked and human-only items park only themselves while independent work completes`.
  Independent items complete at hour 0. The dependant is blocked at every tick
  before day 3 and completes at hour 72. Two identical no-progress timeouts
  split, to `decompose` with a planning hand-off and to `narrow-scope` without
  one. A restart resumes with the preserved work fingerprint, and a `rate-limit`
  stall gives `defer-external`. The admin-only item is parked and never
  completed. The worker-fixable control goes through the same branch, and the
  production check completes it.
- `…::Issue #5972: a retry after a failed or over-wide mint gets a fresh single-repository token and leaks nothing`.
  A failed mint (an HTTP 401 installation), an extra repository, a permission
  above the ceiling and a write-capable read token are each refused with
  `AGENT_GH_TOKEN_MINT_FAILED`. Every token those refused runs minted is
  revoked. The retry provisions a fresh token whose env and token files carry no
  earlier run's token, and no warning or refusal reason contains a synthetic
  secret.
- `…::Issue #5972: a missing container runtime fails closed with no host fallback`.
  On linux, darwin and windows, detection fails with "no host fallback" and the
  probe's cause, and never offers a native run.
- `…::Issue #5972: the most recent work-on adder decides, so an untrusted actor's label is not trusted`.
  An untrusted actor's later `work-on` overrides an earlier trusted add. A
  trusted re-add is the positive control.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — "Build a deterministic unattended batch/soak integration fixture
  across existing orchestration paths" — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts::Issue #5972: a 14-day unattended batch: blocked and human-only items park only themselves while independent work completes`
  — reviewer: partial — reason: the loop drives three production decisions with
  an injected clock, but not real orchestration; CI failure and recovery, review
  findings, branch conflicts or stale base, partial increment and post-release
  verification are not simulated.
- **partial** — "Assert the fleet converges to merged, reviewed, green work …
  keeps correct PRs armed" — evidence:
  `…::Issue #5972: a 14-day unattended batch…` — reviewer: partial — reason:
  issue-level completion and preserved work fingerprint are asserted; there is
  no PR merge, review, CI or auto-merge-arming assertion, and no
  abandoned-branch check.
- **partial** — "A repeated failure or duplicate review request triggers a
  supported alternative or repair, or a bounded cooldown, not a routine
  needs-human" — evidence: `…::Issue #5972: a 14-day unattended batch…` —
  reviewer: partial — reason: the second identical timeout splits and a
  rate-limit stall defers; duplicate review requests and the cooldown's precise
  reason are not asserted.
- **met** — "Genuine external or authority blockers park only the affected
  action, never the whole queue" — evidence:
  `…::Issue #5972: a 14-day unattended batch…` — reviewer: met
- **missing** — "Approved work split by #5971/#5892 must have durable, narrowly
  scoped routing inherited from the original trusted approval" — reviewer:
  missing — reason: blocked: stSoftwareAU/VibeCoder#5892 — the split mechanism
  is not on main; only label-adder trust is tested, with no split child, comment
  or body-edit escalation.
- **missing** — "Prefer existing authorised read-only/disposable evidence checks
  automatically after release. If evidence is unavailable, mark unknown and
  recheck" — reviewer: missing — reason: stated as a requirement in
  `DESIGN-PRINCIPLES.md` only; no code or test.
- **missing** — "Expose a completion-first census using existing telemetry" —
  reviewer: missing — reason: not built; parts exist in
  `worker/deno/lib/pr_completion_report.ts` and
  `worker/deno/lib/idle_decision_census.ts` but there is no single view.
- **missing** — "File or reuse narrowly scoped worker defects for systemic
  failures" — reviewer: missing — reason: no defect filing or reuse in this PR.
- **partial** — "Simulate a missing container runtime, failed isolation or
  egress setup, expired or revoked token, failed renewal, worker restart and
  reassignment" — evidence:
  `…::Issue #5972: a missing container runtime fails closed with no host fallback`,
  `…::Issue #5972: a retry after a failed or over-wide mint gets a fresh single-repository token and leaks nothing`
  — reviewer: partial — reason: missing runtime, refused mint with fresh-token
  retry and restart are covered; failed isolation or egress, failed renewal and
  reassignment are not.
- **missing** — "Check that unselected provider tokens, signing authority and
  broader staged GitHub credentials are inaccessible" — reviewer: missing —
  reason: not asserted; the #5849 and #5973 fixtures are not reused.
- **partial** — "Assert that telemetry, failure reports and logs contain no
  secrets" — evidence:
  `…::Issue #5972: a retry after a failed or over-wide mint…` — reviewer:
  partial — reason: refusal reasons, warnings, env and token files are checked;
  telemetry and failure-report content are not.
- **missing** — "Count a run as failed if it completes through a bypass.
  Distinguish an outstanding isolation defect from an unavailable live check" —
  reviewer: missing — reason: no bypass or isolation-defect classification is
  tested.
- **partial** — "Tests fail for an unnecessary human handoff, unarmed or
  abandoned eligible PR, dead successor requiring relabelling, milestone
  verification cycle, false success, bypassed gate, unsafe trust inheritance" —
  evidence: `…::Issue #5972: a 14-day unattended batch…` — reviewer: partial —
  reason: only the identical no-progress retry cap and, weakly, the human
  handoff are detected; the other failure modes have no test.
- **partial** — "Link existing #5895/#5892/#5971/#5879 rather than duplicate" —
  evidence: `worker/deno/tests/support/agent_run_credential_fixtures.ts` —
  reviewer: partial — reason: #5879 fixtures are reused; #5892/#5971 are named
  as open and not exercised, #5895 is named only in the test header.
- **met** — "Update the single canonical design principle with the owner's
  holiday goal and the coding-completion versus post-release-evidence
  distinction" — evidence: `DESIGN-PRINCIPLES.md` ("The holiday test", "Coding
  completion is not post-release evidence", "Finish in the PR") — reviewer: met
- **unrequested** — `.github/gitleaks.toml` exact-line exemption for the first
  commit's synthetic `SECRET_PREFIX` line — reviewer: unrequested — reason:
  needed so the commit-range gitleaks scan passes without rewriting history.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Behaviour another issue delivers is not described as present
  (the header called #5892 and #5971 existing guarantees) — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts:8` — reason:
  fixed in this diff
- **violation** — Dummy tests and "how" tests are refused (batch assertions
  checked state the test wrote itself) — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts:244` — reason:
  fixed in this diff
- **violation** — A test must be able to fail on the wrong input
  (action-vocabulary and `needs-human` checks could not fail) — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts:255` — reason:
  fixed in this diff
- **clean** — named test exists at the root-relative path; real production calls
  with correct signatures; refusal tests pair with an allowed retry and assert
  the cause; no host state, no `/tmp`, no sleeps; Australian English; "Check
  where you insert" for both DESIGN-PRINCIPLES insertions; forward references to
  #5971/#5892 worded as planned; no workflow change

## Test Plan

- Added `worker/deno/tests/unattended_holiday_completion_5972_test.ts` (4
  tests). No existing test was edited.
- `deno task test:unit tests/unattended_holiday_completion_5972_test.ts` (from
  `worker/deno`) passed, 4 passed and 0 failed, on the final head, after item 9
  was moved into the `case 8: case 9:` branch. `deno fmt --check` and
  `deno lint` are clean on the test file.
- `deno test -A tests/markdown_anchors_test.ts tests/design_principles_template_count_test.ts`
  passed (9 passed) after the final DESIGN-PRINCIPLES edit.
- `./quality.sh < /dev/null` passed on the final code head ("Result: PASSED
  (with skipped checks)": config integration and checkov skipped). The deno
  tests stage ran 39302 tests in the parallel pass and 1019 in the serial pass,
  with 0 failures, and gitleaks' commit-range scan passed with the new
  exemption. Before the exemption, the same scan failed on the first commit's
  `SECRET_PREFIX` line (`generic-api-key`).
- `gitleaks_check_test.ts` and `gitleaks_template_conformance_test.ts` (under
  `worker/deno/tests/`) passed (51 passed) after the `.github/gitleaks.toml`
  edit.
- Not checked: none of the open issues' (#5892, #5895, #5971, #5973) behaviour
  is exercised, and no live service was contacted.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
