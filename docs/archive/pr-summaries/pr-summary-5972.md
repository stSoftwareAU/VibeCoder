# PR Summary — Issue #5972

## Summary

Adds the first cross-path regression for the unattended holiday contract and
records the owner's holiday goal in the canonical design principle. The new test
file drives real production decisions with an injected clock and synthetic
credentials. It covers:

- a simulated 14-day batch, with its admin-only item decided by the worker's own
  repair (`repairAdminOnlyFinding`);
- the production candidate scan (`collectLabelCandidates`) with a
  dependency-blocked issue at the head of the queue;
- refused and over-wide run-credential mints, each with a fresh retry;
- the retried run's agent child environment;
- a missing container runtime;
- label-adder trust.

`DESIGN-PRINCIPLES.md` gains "The holiday test" and "Coding completion is not
post-release evidence" bullets, and the "Finish in the PR" bullet now says it
never requires a human verification that cannot happen before merge.
`.github/gitleaks.toml` gains one exact-line exemption for a synthetic fixture
line in this branch's first commit.

Several criteria are not delivered here: the completion-first census, the
post-release evidence recheck, split-successor routing and most of the batch
scenarios (see Acceptance Criteria). Part of #5972.

## Spec

### Intent and Rationale

- The owner wants to come back from a holiday to merged, reviewed, green work
  rather than half-finished PRs. This PR turns part of that promise into tests
  that assert it against decisions the worker already makes. It adds no new
  recovery mechanism.
- Each scenario calls the production owner of its rule:
  `decideSelfHealRecovery`, `isDependencyBlocked`,
  `isAdminOnlyRepoSettingsIssue`, `repairAdminOnlyFinding`,
  `collectLabelCandidates`, `provisionAgentGhCredential`, `buildClaudeChildEnv`,
  `detectContainerRuntimeForCommand` and `wasLabelAddedByAllowedAuthor`. A
  regression in any of them turns the test red.

### Essential Design Decisions

- Every batch outcome comes from a production decision. The test's scheduler
  only advances the injected clock and records results.
- A `decompose` or `narrow-scope` decision is recorded as `split`, not
  `completed`: a split issue's work continues elsewhere, so counting it as done
  would be the false success the issue forbids.
- Item 9 is a control for item 8. It is a worker-fixable repo-settings finding
  (`BP-REPO-SECURITY-POLICY-MISSING`) and goes through the same branch.
  `isAdminOnlyRepoSettingsIssue` only classifies the body. For the admin-only
  item, the production `repairAdminOnlyFinding` decides the outcome. It runs
  with fake `harden`/`readGitHub` seams in the shape
  `admin_only_finding_test.ts` uses and a write-role token. The item parks only
  when that repair returns a `RepoAdminBlockedError`. A separate test runs the
  same body with an admin-role token as the allowed control: the worker applies
  the setting itself with one write.
- The batch loop is the test's own scheduler. The "never the whole queue"
  property is therefore asserted separately, through the production
  `collectLabelCandidates` scan.
- Credential scenarios reuse the #5879 fixtures and build the child environment
  with the production `buildClaudeChildEnv`, which is the #5849 approach.
  - Every synthetic token starts with `synthetic-5972-`.
  - The default-branch check is stubbed to `protected`, so no test reaches
    GitHub.
  - The branch's first pushed commit declared the prefix as `SECRET_PREFIX`, so
    `.github/gitleaks.toml` exempts that exact line only. History was not
    rewritten.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@40477ea4e9c0 — since
  2026-12-15T19:16:02Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**.
- `gh issue view` on 16 December 2026 showed #5892, #5895, #5971, #5973, #5849
  and #5879 all still open. This PR exercises none of the behaviour #5892,
  #5895, #5971 or #5973 will add.
- An earlier run's reviewer dispatch hit a rate limit
  (`You've reached your Fable limit`). The reviews recorded here ran on this
  run's own model.

## Evidence

Backend, test and documentation change only; no UI file is touched.

```mermaid
flowchart LR
    C[Injected clock<br/>12 h ticks × 14 days] --> D{isDependencyBlocked}
    D -->|blocked| W[wait: dependant #3 until hour 72]
    D -->|claimable| S[decideSelfHealRecovery]
    S -->|resume / defer-external| R[retry later, work kept]
    S -->|decompose / narrow-scope| X[split after 2 identical timeouts<br/>recorded as split, not completed]
    I[items 8 and 9] --> A{isAdminOnlyRepoSettingsIssue}
    A -->|true| RP{repairAdminOnlyFinding<br/>write-role token}
    RP -->|token-lacks-admin, no write| P[parked; rechecks unchanged, no repeat write]
    A -->|false| OK[completed]
    Q[collectLabelCandidates] -->|#70 depends on open #100| B[only #70 held]
    Q --> C2[#71, #72 still candidates]
```

Each test lives in
`worker/deno/tests/unattended_holiday_completion_5972_test.ts`.

- **`…::Issue #5972: a 14-day unattended batch: blocked and human-only items park only themselves while independent work completes`**
  - Independent items complete at hour 0.
  - The dependant is blocked at every tick before hour 72 and completes at hour
    72.
  - Two identical no-progress timeouts split the item: `decompose` with a
    planning hand-off, `narrow-scope` without one. Both items end as `split`,
    with no completion time.
  - A restart resumes with the preserved work fingerprint, and a `rate-limit`
    stall gives `defer-external`.
  - The admin-only item goes through the production `repairAdminOnlyFinding`
    with a write-role token. As `issue_worker.ts` does, a blocker record older
    than `ADMIN_REPAIR_BLOCKER_RECHECK_DAYS` is not passed back. Every result is
    `token-lacks-admin`. Only hour 0 and hour 180, the first tick past the 7-day
    window, are fresh diagnoses. Every other recheck is `unchanged`. The fake
    repository setting is never written. The item is parked and never completed.
    The worker-fixable control completes.
- **`…::Issue #5972: the same admin-only finding is applied by the worker itself when its token has admin (control)`**
  - The same body with an admin-role token returns `ok`, and the fake repository
    setting is now on.
- **`…::Issue #5972: the production candidate scan holds only the dependency-blocked issue; the independent ones behind it stay claimable`**
  - `collectLabelCandidates` scans three trusted `top-priority` issues. The
    oldest, #70, depends on open #100.
  - Only #70 is in `blockedDetails` (`dependency-blocked`), and #71 and #72 are
    candidates. Once #100 closes, all three are candidates.
- Red check: two temporary production mutations were each caught and then
  reverted. Changing the dependency-block `continue` to `break` in
  `collect_label_candidates.ts` failed the scan test. Disabling the role check
  in `repairAdminOnlyFinding` failed the batch test.
- **`…::Issue #5972: a retry after a failed or over-wide mint gets a fresh single-repository token and leaks nothing`**
  - Each refusal reports `AGENT_GH_TOKEN_MINT_FAILED` together with its
    production cause:
    - an HTTP 401 installation: `HTTP 401 Bad credentials`;
    - an extra repository: `not exactly`;
    - a permission outside the ceiling:
      `which the run's permission ceiling does not include`;
    - a write-capable read token: `above its ceiling`.
  - Every token minted by a refused run is revoked. The fake revoke rejects with
    the token in its error, and the test asserts that the resulting
    `AGENT_GH_TOKEN_REVOKE_FAILED` warning appears and carries no synthetic
    secret.
  - The retry provisions fresh tokens, and no earlier run's token is in its env
    or token files.
- **`…::Issue #5972: a retried run's agent child environment holds only the selected provider token and the retry's fresh GH_TOKEN`**
  - The parent env carries an earlier run's `GH_TOKEN` and `GITHUB_TOKEN`, an
    unselected provider token and the App signing key.
  - After `buildClaudeChildEnv`, the child holds only the selected provider
    token and the retry's fresh token (in both `GH_TOKEN` and `GITHUB_TOKEN`).
- **`…::Issue #5972: a missing container runtime fails closed with no host fallback`**
  - On linux, darwin and windows, detection fails with "no host fallback" and
    the probe's cause.
- **`…::Issue #5972: the most recent work-on adder decides, so an untrusted actor's label is not trusted`**
  - An untrusted actor's later `work-on` overrides an earlier trusted add.
  - A trusted re-add is the positive control.

Issue numbers this diff cites as provenance:

- #5726: self-heal recovery decision;
- #5849: Verify closed credential-isolation acceptance with disposable
  synthetic-credential tests;
- #5879: Isolate each LLM run with a single-repository GitHub App token and
  automatic renewal;
- #5892: Merge partial increments: split dependency-blocked criteria into a
  gated issue instead of holding the PR;
- #5895: Stall repair must not abandon a passing PR that is only waiting on an
  approval gate;
- #5971: Reject mixed coding/post-release human verification tasks at intake;
  split before implementation.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — "Build a deterministic unattended batch/soak integration fixture
  across existing orchestration paths" — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts::Issue #5972: a 14-day unattended batch: blocked and human-only items park only themselves while independent work completes`
  — reviewer: partial — reason: the test loop drives three pure production
  decisions with an injected clock; no claim, PR, review or merge path is run.
- **partial** — "multiple trusted-approved issues, worker interruption/restart"
  — evidence: `…::Issue #5972: a 14-day unattended batch…` — reviewer: partial —
  reason: the restart is a hand-built `scheduled-release` attempt record, and
  the items' approval or trust is not modelled.
- **missing** — "CI failure and recovery" — reviewer: missing — reason: no
  scenario yet.
- **missing** — "review findings (including no-progress repeat)" — reviewer:
  missing — reason: the repeated items are execute timeouts, not review
  findings.
- **missing** — "branch conflicts and stale base" — reviewer: missing — reason:
  no scenario yet.
- **missing** — "partial increment where a genuine dependency prevents later
  scope" — reviewer: missing — reason: blocked: stSoftwareAU/VibeCoder#5892 —
  the partial-increment split is not on main.
- **met** — "a blocked dependency whose prerequisite lands" — evidence:
  `…::Issue #5972: a 14-day unattended batch…`,
  `…::Issue #5972: the production candidate scan holds only the dependency-blocked issue; the independent ones behind it stay claimable`
  — reviewer: met
- **missing** — "a released implementation awaiting actual post-release
  verification" — reviewer: missing — reason: blocked:
  stSoftwareAU/VibeCoder#5971 — the verification split is not on main.
- **partial** — "a genuinely human-only protected action" — evidence:
  `…::Issue #5972: a 14-day unattended batch…` (item 8 goes through the
  production `repairAdminOnlyFinding`),
  `…::Issue #5972: the same admin-only
  finding is applied by the worker itself when its token has admin (control)`
  — reviewer: partial — reason: item 8 is an authority blocker that depends on
  the token's scope, not an action protected for every token. The fixture has no
  truly human-only action, such as a release approval or a policy decision.
- **met** — "No live services, credentials or unattended real-money actions.
  Inject events and clock advances so normal CI can run it quickly; no new
  downstream deployment gate" — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts` (`FakeClock`,
  fake fetcher, stubbed default-branch check, synthetic tokens) — reviewer: met
- **partial** — "Assert the fleet converges to merged, reviewed, green work and
  completed issues whenever possible" — evidence:
  `…::Issue #5972: a 14-day unattended batch…` — reviewer: partial — reason:
  completion is the test's own flag after a production decision; there is no
  merge, review or CI state. Split items are no longer counted as completed.
- **partial** — "automatically restores/resumes independent eligible work" —
  evidence: `…::Issue #5972: a 14-day unattended batch…` — reviewer: partial —
  reason: the `resume` and `defer-external` decisions are production; the
  resumption itself is simulated.
- **missing** — "keeps correct PRs armed" — reviewer: missing — reason: no PR or
  auto-merge arming in the fixture.
- **partial** — "preserves useful work/retries instead of abandoning a branch" —
  evidence: `…::Issue #5972: a 14-day unattended batch…` (`latestFingerprint`
  kept) — reviewer: partial — reason: no branch-abandonment check.
- **partial** — "A repeated failure or duplicate review request triggers a
  supported alternative/repair, or a bounded automatic cooldown/recheck with
  precise reason; not a routine `needs-human` handoff" — evidence:
  `…::Issue #5972: a 14-day unattended batch…` — reviewer: partial — reason: the
  second identical timeout splits; duplicate review requests and the cooldown
  reason are not asserted.
- **partial** — "Genuine external/authority blockers park only the affected
  action, never the whole queue" — evidence:
  `…::Issue #5972: the production candidate scan holds only the dependency-blocked issue; the independent ones behind it stay claimable`
  — reviewer: partial — reason: for dependency blockers, the production
  `collectLabelCandidates` scan decides it. For the admin-only authority
  blocker, production returns only the `RepoAdminBlockedError`. Carrying on with
  the rest of the queue is the test's own loop, and the `issue_worker.ts` skip
  and next-claim path is not driven.
- **missing** — "Approved work split by #5971/#5892 must have durable, narrowly
  scoped routing inherited from the original trusted approval or equivalent
  secure existing continuation" — reviewer: missing — reason: blocked:
  stSoftwareAU/VibeCoder#5892 — neither split mechanism (#5892, #5971) is on
  main.
- **partial** — "No worker-created approval, new operational authority or
  automatic elevation of arbitrary labels/body edits" — evidence:
  `…::Issue #5972: the most recent work-on adder decides, so an untrusted actor's label is not trusted`
  — reviewer: partial — reason: only label-adder trust is tested; body edits and
  worker-created approval are not.
- **partial** — "Prove an attacker/untrusted actor cannot turn a split child,
  comment or previously authorised issue into new privileged work" — evidence:
  `…::Issue #5972: the most recent work-on adder decides…` — reviewer: partial —
  reason: only the previously authorised issue is covered; the split-child and
  comment routes are not.
- **missing** — "preserve a secure automatically resumed approved continuation
  rather than letting it silently wait for a human to reapply a label. Every
  successor remains bounded by original scope and actual dependencies" —
  reviewer: missing — reason: blocked: stSoftwareAU/VibeCoder#5892 — no
  successor mechanism exists to test.
- **missing** — "Prefer existing authorised read-only/disposable evidence checks
  automatically after release. If evidence is unavailable, mark unknown and
  recheck on the relevant release/data event" — reviewer: missing — reason:
  stated as a requirement in `DESIGN-PRINCIPLES.md` only; no code or test.
- **partial** — "Only genuine missing human-owned access, explicit
  approval/authority or policy decision can require a person; surface it once
  with concrete action, keep all unrelated work progressing" — evidence:
  `…::Issue #5972: a 14-day unattended batch…` — reviewer: partial — reason: the
  production repair sends no write on a write-role token and is `unchanged` on
  recheck. But recording the blocker once is the test's own bookkeeping,
  `adminRepairBlockerComment` is never posted, and the concrete action is not
  asserted.
- **missing** — "Expose a completion-first census using existing telemetry (not
  another dashboard)" — reviewer: missing — reason: not built. Parts exist in
  `worker/deno/lib/pr_completion_report.ts` and
  `worker/deno/lib/idle_decision_census.ts`.
- **missing** — "Make an unattended run's outstanding items auditable,
  distinguishing real external blockers from fleet defects" — reviewer: missing
  — reason: not built.
- **missing** — "File or reuse narrowly scoped worker defects for systemic
  failures; no duplicate repair systems" — reviewer: missing — reason: there is
  no defect filing or reuse; no duplicate repair system was added.
- **partial** — "Exercise actual orchestration paths with synthetic credentials.
  Reuse #5879, #5849 and #5973 fixtures" — evidence:
  `worker/deno/tests/support/agent_run_credential_fixtures.ts`,
  `…::Issue #5972: a retried run's agent child environment holds only the selected provider token and the retry's fresh GH_TOKEN`
  — reviewer: partial — reason: the #5879 fixtures are reused, #5849's approach
  is followed but its fixture is not imported, and #5973 is open with nothing to
  reuse.
- **met** — "Simulate a missing container runtime" — evidence:
  `…::Issue #5972: a missing container runtime fails closed with no host fallback`
  — reviewer: met
- **missing** — "failed isolation or egress setup" — reviewer: missing — reason:
  no scenario yet.
- **partial** — "expired or revoked token, failed renewal" — evidence:
  `…::Issue #5972: a retry after a failed or over-wide mint gets a fresh single-repository token and leaks nothing`
  — reviewer: partial — reason: covers a refused mint on an HTTP 401
  installation. Failed renewal is covered only by the existing #5879 test
  `worker/deno/tests/agent_run_credential_5879_test.ts::a refresh outage that outlasts the bounded series is retried 5 minutes after each failed series, and a pair verified after the files were removed at expiry is written again`,
  not in this file.
- **partial** — "worker restart and reassignment" — evidence:
  `…::Issue #5972: a 14-day unattended batch…` — reviewer: partial — reason:
  restart is covered; reassignment is not.
- **partial** — "The affected operation must stop safely without an uncontained
  host retry, broader credentials or weaker review … then resume under verified
  isolation and fresh authorised credentials" — evidence:
  `…::Issue #5972: a missing container runtime fails closed…`,
  `…::Issue #5972: a retry after a failed or over-wide mint…` — reviewer:
  partial — reason: "weaker review" and resumption under verified isolation are
  not asserted.
- **partial** — "Preserve the approved installation-wide read-only access and
  single-repository, role-limited write scope" — evidence:
  `…::Issue #5972: a retry after a failed or over-wide mint…` — reviewer:
  partial — reason: the single-repository, role-limited write scope is asserted
  through production. The breadth of the installation-wide read token is not:
  the fake read mint has no repository field.
- **partial** — "Neither a successor issue nor a retry inherits a previous
  worker's secrets" — evidence:
  `…::Issue #5972: a retried run's agent child environment…` — reviewer: partial
  — reason: the retry is covered; a successor issue is not.
- **partial** — "Check that unselected provider tokens, signing authority and
  broader staged GitHub credentials are inaccessible" — evidence:
  `…::Issue #5972: a retried run's agent child environment…` — reviewer: partial
  — reason: covered for the environment only. The staged `gh` config is not
  checked here; #5849's launch-plan tests cover the mounts.
- **partial** — "Assert that telemetry, failure reports and logs contain no
  secrets" — evidence:
  `…::Issue #5972: a retry after a failed or over-wide mint…` — reviewer:
  partial — reason: refusal reasons and the revoke warning are covered;
  telemetry and failure reports are not.
- **missing** — "Keep signed-off scope, independent review, required CI and
  branch protections in force throughout" — reviewer: missing — reason: not
  asserted.
- **missing** — "Count a run as failed if it completes through a bypass" —
  reviewer: missing — reason: stated as a requirement in `DESIGN-PRINCIPLES.md`
  only.
- **missing** — "Distinguish an outstanding isolation defect from an unavailable
  live check, and report both explicitly" — reviewer: missing — reason: not
  built.
- **met** — "Do not require private credentials, real account access or human
  validation in this coding task" — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts` (synthetic
  `synthetic-5972-` tokens only) — reviewer: met
- **partial** — "A simulated holiday-long batch completes every authorised
  independently achievable coding task through normal tests/review/merge and
  starts eligible successors automatically" — evidence:
  `…::Issue #5972: a 14-day unattended batch…` — reviewer: partial — reason:
  there is no tests/review/merge path and no successor start.
- **partial** — "Actual evidence and human-only tasks remain accurately pending
  and fail closed; no human approval or privileged actor is forged, protected
  actions never run, and no unrelated queue is blocked" — evidence:
  `…::Issue #5972: a 14-day unattended batch…`,
  `…::Issue #5972: the production candidate scan…` — reviewer: partial — reason:
  the production paths fail closed: no write without admin, and refused mints.
  Post-release evidence staying pending is not exercised. "No unrelated queue
  blocked" is proven in production only for dependency blockers.
- **partial** — "Tests fail for an unnecessary human handoff, unarmed or
  abandoned eligible PR, dead successor requiring relabelling, milestone
  verification cycle, false success, bypassed gate, unsafe trust inheritance or
  indefinite identical no-progress retry" — evidence:
  `…::Issue #5972: a 14-day unattended batch…` — reviewer: partial — reason:
  covers identical retry, the label-trust part of trust inheritance, and split
  counted as success. Not covered: unarmed or abandoned PR, dead successor,
  milestone cycle, bypassed gate.
- **partial** — "Link existing #5895, #5892, #5971 and security isolation #5879
  rather than implementing duplicate mechanisms" — evidence:
  `worker/deno/tests/support/agent_run_credential_fixtures.ts` — reviewer:
  partial — reason: #5879 is reused, and #5892, #5971 and #5895 are named as
  open. No duplicate mechanism was added.
- **met** — "Update the single canonical design principle with the owner's
  holiday goal and the precise distinction between autonomous coding completion
  and post-release evidence" — evidence: `DESIGN-PRINCIPLES.md` ("The holiday
  test", "Coding completion is not post-release evidence", "Finish in the PR") —
  reviewer: met
- **unrequested** — `.github/gitleaks.toml` exact-line exemption for the first
  commit's synthetic `SECRET_PREFIX` line — reviewer: unrequested — reason:
  needed so the commit-range gitleaks scan passes without rewriting history; it
  covers one exact line with a synthetic value.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — A refusal test must be refused by the rule it names (refusals
  asserted only the shared `AGENT_GH_TOKEN_MINT_FAILED` marker) — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts:351` — reason:
  fixed in this diff
- **violation** — A test must be able to fail on the wrong input (warning-secret
  checks ran over warnings nothing emitted) — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts:382` — reason:
  fixed in this diff
- **violation** — A test must be able to fail on the wrong input (the `natively`
  regex could never match) — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts:518` — reason:
  fixed in this diff
- **violation** — An absolute in a doc needs head code (bypass-counts-as-failed
  stated as present behaviour) — evidence: `DESIGN-PRINCIPLES.md:116` — reason:
  fixed in this diff
- **violation** — A fake mirrors production (the batch re-implemented the
  caller's blocker bookkeeping without the 7-day record expiry `issue_worker.ts`
  applies) — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts` (item 8/9
  branch) — reason: fixed in this diff
- **violation** — "How" tests are refused (the admin scenarios asserted the fake
  hardener's apply-call count) — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts` (admin control
  and batch assertions) — reason: fixed in this diff; the tests now assert the
  fake repository setting's state
- **clean** — Review-enforced rules checked:
  - "Check where you insert", for both `DESIGN-PRINCIPLES.md` insertions and the
    gitleaks regex.
  - "Dummy tests and 'how' tests are refused", rules 1-4.
  - "A named test must exist".
  - "Behaviour another issue delivers", with #5971, #5892 and #5895 worded as
    planned.
  - "A fake mirrors production", for the env names and the timeline fake.
  - Refusal pairing with allowed controls.
  - No host state, fixed `/tmp` path or sleep.
  - Exact-line gitleaks exemption.
  - Australian English.
  - The new production-driven scenarios: real `repairAdminOnlyFinding` and
    `collectLabelCandidates` with fakes only at the gh and GitHub boundary, and
    refusals paired with allowed controls.

## Test Plan

- `worker/deno/tests/unattended_holiday_completion_5972_test.ts` is new, with 7
  tests. No existing test was edited.
- On the final code head, run from `worker/deno`,
  `deno test -A tests/unattended_holiday_completion_5972_test.ts < /dev/null`
  passed: 7 passed, 0 failed. `deno fmt`, `deno lint` and `deno check` are clean
  on the file.
- On the earlier code head (3899bb499), run from `worker/deno`,
  `deno task test:unit tests/unattended_holiday_completion_5972_test.ts` passed:
  5 passed, 0 failed. `deno fmt --check`, `deno lint` and `deno check` are clean
  on the file.
- `deno test -A tests/markdown_anchors_test.ts tests/design_principles_template_count_test.ts`
  passed (9 passed) after the final `DESIGN-PRINCIPLES.md` edit, and
  markdownlint reported 0 issues.
- `./quality.sh < /dev/null` passed on 179305b56, before the review fixes, and
  again on 4de6cd4a8, which adds this summary to the final code head: "Result:
  PASSED (with skipped checks)", with config integration and checkov skipped.
- Not checked: none of the behaviour #5892, #5895, #5971 and #5973 will add is
  exercised, and no live service was contacted.

## Merge verification

- Full `./quality.sh` on 4de6cd4a8: passed (config integration and checkov
  skipped). It has not been re-run on the final code head; the worker re-runs
  it.
- CI on the pushed head: CI not yet verified.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
