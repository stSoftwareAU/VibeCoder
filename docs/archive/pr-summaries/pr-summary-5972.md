# PR Summary — Issue #5972

## Summary

Adds the first cross-path regression for the unattended holiday contract and
records the owner's holiday goal in the canonical design principle. This re-does
closed PR #5980 on a fresh branch: it keeps that PR's tests, fixes its one
blocking review finding (the candidate-scan test leaked an approval-state
directory into the shared temp directory), and adds two scenarios.

- `worker/deno/tests/unattended_holiday_completion_5972_test.ts` (9 tests)
  drives production decisions with an injected clock and synthetic credentials:
  a 14-day batch, the production candidate scan with a dependency-blocked head
  of queue, admin-only parking, refused and over-wide run-credential mints with
  a fresh retry, the retried run's agent child environment, a missing container
  runtime, label-adder trust, the stalled-restart re-queue label decision and
  the restart comment's wording, and redaction of a refused run's failure
  reason.
- `DESIGN-PRINCIPLES.md` gains "The holiday test" and "Coding completion is not
  post-release evidence", and "Finish in the PR" now says it never requires a
  human verification that cannot happen before merge.
- The admin-repair blocker recheck window moves out of `issue_worker.ts` into
  the exported `adminRepairBlockerIsCurrent` in
  `worker/deno/lib/admin_only_finding.ts`, so the worker and the soak test call
  one owner. Behaviour is unchanged.

Many criteria are still not delivered: the completion-first census, the
post-release evidence recheck, split-successor routing, CI/review/conflict
scenarios and bypass detection (see Acceptance Criteria). Part of #5972.

## Spec

### Intent and Rationale

- The owner wants to come back from a holiday to merged, reviewed, green work.
  This PR turns part of that promise into tests against decisions the worker
  already makes, and adds no new recovery mechanism.
- Each scenario calls the production owner of its rule
  (`decideSelfHealRecovery`, `isDependencyBlocked`, `repairAdminOnlyFinding`,
  `adminRepairBlockerIsCurrent`, `collectLabelCandidates`,
  `provisionAgentGhCredential`, `buildClaudeChildEnv`,
  `detectContainerRuntimeForCommand`, `wasLabelAddedByAllowedAuthor`,
  `planRequeueLabel`, `buildStalledRestartIssueComment`).

### Essential Design Decisions

- The batch loop is the test's own scheduler. It only advances the clock and
  records production decisions; "completed" there means the production gates let
  the item be claimed, not that it merged. Queue independence is therefore also
  asserted through the production `collectLabelCandidates` scan.
- A `decompose` or `narrow-scope` result is recorded as `split`, and a
  `defer-external` result as `deferred`, never as `completed`, so the test
  cannot report false success.
- The recheck window was moved, not copied (DRY: one owner per rule), so the
  soak test's "rechecked at most weekly" assertion goes red if the production
  window changes. The fresh-diagnosis hours `[0, 180]` are worked by hand: hour
  168 is exactly seven days and still current.
- Synthetic credentials are built at run time from fragments or use the
  `synthetic-5972-` prefix, so no line trips gitleaks. PR #5980's
  `.github/gitleaks.toml` exemption was dropped because its exempted line is not
  in this branch's history.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@768a9a924f4c — since
  2026-12-15T19:16:02Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**.
- PR #5980 was closed by the stall watchdog after two failed feedback rounds on
  one finding: `workDir: dir` made production write `${dir}-approval-state`
  beside the test's temp directory.
- On 16 December 2026, #5892, #5895, #5971, #5973, #5849 and #5879 were all
  open. This PR exercises none of the behaviour #5892, #5895, #5971 or #5973
  will add.

## Evidence

Backend, test and documentation change only; no UI file is touched.

```mermaid
flowchart LR
    C[Injected clock<br/>12 h ticks × 14 days] --> D{isDependencyBlocked}
    D -->|blocked| W[dependant waits until hour 72]
    D -->|claimable| S[decideSelfHealRecovery]
    S -->|resume| R[restart resumes with preserved fingerprint]
    S -->|defer-external| DF[deferred, not completed]
    S -->|decompose / narrow-scope| X[split after 2 identical timeouts]
    A[admin-only finding] --> RP{repairAdminOnlyFinding<br/>write-role token}
    RP -->|token-lacks-admin, no write| P[parked; adminRepairBlockerIsCurrent<br/>decides when to re-diagnose]
    Q[collectLabelCandidates] -->|#70 depends on open #100| B[only #70 held]
    Q --> C2[#71, #72 still candidates]
```

All tests are in `worker/deno/tests/unattended_holiday_completion_5972_test.ts`:

- **`…::Issue #5972: a 14-day unattended batch: blocked and human-only items park only themselves while independent work completes`**
  — independent items are claimed at hour 0; the dependant is blocked at every
  tick before hour 72 and claimable at 72; two identical no-progress timeouts
  split (`decompose` with a planning hand-off, `narrow-scope` without); a
  restart resumes with the latest fingerprint; a `rate-limit` stall is
  `defer-external` and stays `deferred`; the admin-only item is parked by the
  production repair with a write-role token, its setting is never written, and
  it is re-diagnosed only at hours 0 and 180.
- **`…::Issue #5972: the same admin-only finding is applied by the worker itself when its token has admin (control)`**.
- **`…::Issue #5972: the production candidate scan holds only the dependency-blocked issue; the independent ones behind it stay claimable`**
  — the approval-state store now resolves inside the test's temp directory,
  asserted by a `Deno.stat` positive control.
- **`…::Issue #5972: a retry after a failed or over-wide mint gets a fresh single-repository token and leaks nothing`**
  — each refusal names its production cause (`HTTP 401 Bad credentials`,
  `not exactly`, `which the run's permission ceiling does not include`,
  `above its ceiling`, and `instead of covering the whole installation` for a
  read token narrowed to a repository list); every refused token is revoked; the
  retry is seeded with the earlier token in `GH_TOKEN`/`GITHUB_TOKEN` and still
  carries only fresh tokens.
- **`…::Issue #5972: a retried run's agent child environment holds only the selected provider token and the retry's fresh GH_TOKEN`**.
- **`…::Issue #5972: a missing container runtime fails closed with no host fallback`**.
- **`…::Issue #5972: the most recent work-on adder decides, so an untrusted actor's label is not trusted`**.
- **`…::Issue #5972: the stalled-restart re-queue label decision keeps the pickup label, and the restart comment's wording says the branch is kept and names no needs-human`**
  — `planRequeueLabel` keeps `top-priority` over `needs-human`, canonicalises
  `Work-On`, does not elevate `top-priority-please`, and the restart comment
  says the branch is kept and never names `needs-human`.
- **`…::Issue #5972: a mint refusal whose cause carries a synthetic credential is redacted by the production provisioner, and its cause survives`**.

Issue numbers this diff cites as provenance:

- #2277: Abandon-and-restart keeps the issue's pickup label or applies
  idle-task, never needs-human;
- #5726: Self-heal oversized issues and repeated timeouts using durable progress
  and bounded decomposition;
- #5849: Verify closed credential-isolation acceptance with disposable
  synthetic-credential tests;
- #5879: Isolate each LLM run with a single-repository GitHub App token and
  automatic renewal;
- #5892: Merge partial increments: split dependency-blocked criteria into a
  gated issue instead of holding the PR;
- #5895: Stall repair must not abandon a passing PR that is only waiting on an
  approval gate;
- #5971: Reject mixed coding/post-release human verification tasks at intake;
  split before implementation;
- #5972: this issue.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — "Build a deterministic unattended batch/soak integration fixture
  across existing orchestration paths" — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts::Issue #5972: a 14-day unattended batch: blocked and human-only items park only themselves while independent work completes`
  — reviewer: partial — reason: a test scheduler over production decisions; no
  claim, PR, review or merge path is driven
- **partial** — "multiple trusted-approved issues" — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts::Issue #5972: the production candidate scan holds only the dependency-blocked issue; the independent ones behind it stay claimable`
  — reviewer: partial — reason: approval is modelled only in the candidate scan,
  not in the batch
- **partial** — "worker interruption/restart" — evidence: batch item 6 (`resume`
  with the preserved fingerprint) — reviewer: partial — reason: no worker
  process restart is simulated
- **missing** — "CI failure and recovery" — reviewer: missing — reason: no CI
  state is exercised yet
- **missing** — "review findings (including no-progress repeat)" — reviewer:
  missing — reason: the repeats are execute-phase timeouts, not review findings
- **missing** — "branch conflicts and stale base" — reviewer: missing — reason:
  only the stalled-restart label decision is covered, no conflict or stale base
- **missing** — "partial increment where a genuine dependency prevents later
  scope" — reviewer: missing — reason: blocked: stSoftwareAU/VibeCoder#5892 —
  the partial-increment split it will add does not exist yet
- **met** — "a blocked dependency whose prerequisite lands" — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts::Issue #5972: the production candidate scan holds only the dependency-blocked issue; the independent ones behind it stay claimable`
  — reviewer: met
- **missing** — "a released implementation awaiting actual post-release
  verification" — reviewer: missing — reason: blocked:
  stSoftwareAU/VibeCoder#5971 — the coding/post-release split it will add does
  not exist yet
- **met** — "a genuinely human-only protected action" — evidence: batch item 8
  via `repairAdminOnlyFinding` with a write-role token; the setting is never
  written — reviewer: met
- **met** — "No live services, credentials or unattended real-money actions.
  Inject events and clock advances so normal CI can run it quickly; no new
  downstream deployment gate." — evidence: `FakeClock`, fakes and synthetic
  tokens throughout the test file — reviewer: met
- **partial** — "Assert the fleet converges to merged, reviewed, green work and
  completed issues whenever possible" — evidence: batch test — reviewer: partial
  — reason: no merge, review or CI is asserted
- **partial** — "automatically restores/resumes independent eligible work" —
  evidence: dependency release and the `resume` decision — reviewer: partial —
  reason: only those two paths
- **missing** — "keeps correct PRs armed" — reviewer: missing — reason: no
  auto-merge arming assertion
- **partial** — "preserves useful work/retries instead of abandoning a branch" —
  evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts::Issue #5972: the stalled-restart re-queue label decision keeps the pickup label, and the restart comment's wording says the branch is kept and names no needs-human`
  — reviewer: partial — reason: only the re-queue label decision and the restart
  comment's wording are asserted; the abandon path's branch state is not driven
  here
- **partial** — "A repeated failure or duplicate review request triggers a
  supported alternative/repair, or a bounded automatic cooldown/recheck with
  precise reason; not a routine `needs-human` handoff" — evidence: batch items 4
  and 5 split on the second identical timeout — reviewer: partial — reason: no
  duplicate review request; the cooldown is not exercised
- **partial** — "Genuine external/authority blockers park only the affected
  action, never the whole queue" — evidence: batch item 8 (the admin-only write
  is never sent) and the candidate-scan test (a dependency-blocked head of queue
  does not hold the independent issues) — reviewer: partial — reason: the batch
  test's own loop handles each item in its own arm, so no production queue or
  claim path is driven with an authority-blocked or externally deferred item
- **missing** — "Approved work split by #5971/#5892 must have durable, narrowly
  scoped routing inherited from the original trusted approval or equivalent
  secure existing continuation" — reviewer: missing — reason: blocked:
  stSoftwareAU/VibeCoder#5892 — the split routing is not built yet
- **partial** — "No worker-created approval, new operational authority or
  automatic elevation of arbitrary labels/body edits" — evidence: label-adder
  test and `planRequeueLabel` not elevating `top-priority-please` — reviewer:
  partial — reason: body edits and comments are not exercised
- **partial** — "Prove an attacker/untrusted actor cannot turn a split child,
  comment or previously authorised issue into new privileged work" — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts::Issue #5972: the most recent work-on adder decides, so an untrusted actor's label is not trusted`
  — reviewer: partial — reason: split child and comment cases are not covered
- **partial** — "preserve a secure automatically resumed approved continuation
  rather than letting it silently wait for a human to reapply a label" —
  evidence: `planRequeueLabel` keeps the pickup label on restart — reviewer:
  partial — reason: checked through the decision function only
- **missing** — "Every successor remains bounded by original scope and actual
  dependencies" — reviewer: missing — reason: no successor is created in the
  fixture
- **partial** — "Prefer existing authorised read-only/disposable evidence checks
  automatically after release. If evidence is unavailable, mark unknown and
  recheck on the relevant release/data event without code PR blockage or
  repetitive requests." — evidence: `DESIGN-PRINCIPLES.md` "Coding completion is
  not post-release evidence" — reviewer: partial — reason: stated as principle;
  no test
- **partial** — "Only genuine missing human-owned access, explicit
  approval/authority or policy decision can require a person; surface it once
  with concrete action, keep all unrelated work progressing, and never
  misrepresent completion or circumvent credential boundaries" — evidence: batch
  item 8 re-diagnosed only at hours 0 and 180 — reviewer: partial — reason: the
  concrete action text is not asserted; post-release completion claims are not
  covered
- **missing** — "Expose a completion-first census using existing telemetry (not
  another dashboard)" — reviewer: missing — reason: no telemetry change in this
  diff
- **missing** — "Make an unattended run's outstanding items auditable,
  distinguishing real external blockers from fleet defects" — reviewer: missing
  — reason: depends on the census
- **missing** — "File or reuse narrowly scoped worker defects for systemic
  failures; no duplicate repair systems" — reviewer: missing — reason: not
  exercised
- **partial** — "Exercise actual orchestration paths with synthetic credentials.
  Reuse #5879, #5849 and #5973 fixtures." — evidence: #5879 fixtures from
  `worker/deno/tests/support/agent_run_credential_fixtures.ts`;
  `buildClaudeChildEnv` as #5849 does — reviewer: partial — reason: #5973 has
  delivered no fixture yet; nothing above the provisioner is driven
- **met** — "Simulate a missing container runtime" — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts::Issue #5972: a missing container runtime fails closed with no host fallback`
  — reviewer: met
- **missing** — "failed isolation or egress setup" — reviewer: missing — reason:
  not exercised
- **partial** — "expired or revoked token, failed renewal" — evidence: the 401
  mint refusal in the retry test — reviewer: partial — reason: no mid-run expiry
  or renewal failure
- **missing** — "worker restart and reassignment" — reviewer: missing — reason:
  not simulated on the credential path
- **partial** — "The affected operation must stop safely without an uncontained
  host retry, broader credentials or weaker review" — evidence: refusal causes
  asserted in the retry test — reviewer: partial — reason: no
  orchestration-level host-retry check
- **met** — "Preserve the approved installation-wide read-only access and
  single-repository, role-limited write scope" — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts::Issue #5972: a retry after a failed or over-wide mint gets a fresh single-repository token and leaks nothing`
  (over-wide write tokens, a write-carrying read token and a read token narrowed
  to a repository list are all refused) — reviewer: met
- **partial** — "Neither a successor issue nor a retry inherits a previous
  worker's secrets" — evidence: the retry test seeds the earlier token and
  asserts only fresh tokens — reviewer: partial — reason: the successor-issue
  case is not covered
- **partial** — "Check that unselected provider tokens, signing authority and
  broader staged GitHub credentials are inaccessible" — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts::Issue #5972: a retried run's agent child environment holds only the selected provider token and the retry's fresh GH_TOKEN`
  — reviewer: partial — reason: blocked: stSoftwareAU/VibeCoder#5973 — only
  environment names and values are asserted; file-level readability of
  unselected provider token files, the App signing key and the staged
  `hosts.yml` is not checked, and the fixture stages no `GH_CONFIG_DIR`
- **partial** — "Assert that telemetry, failure reports and logs contain no
  secrets" — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts::Issue #5972: a mint refusal whose cause carries a synthetic credential is redacted by the production provisioner, and its cause survives`
  — reviewer: partial — reason: the refusal reason and revoke warnings only; no
  telemetry sink
- **missing** — "Keep signed-off scope, independent review, required CI and
  branch protections in force throughout" — reviewer: missing — reason: the
  default-branch check is stubbed `protected`; nothing is asserted
- **missing** — "Count a run as failed if it completes through a bypass" —
  reviewer: missing — reason: stated in `DESIGN-PRINCIPLES.md` only
- **missing** — "Distinguish an outstanding isolation defect from an unavailable
  live check, and report both explicitly" — reviewer: missing — reason: not
  exercised
- **met** — "Do not require private credentials, real account access or human
  validation in this coding task" — evidence: all synthetic — reviewer: met
- **partial** — "A simulated holiday-long batch completes every authorised
  independently achievable coding task through normal tests/review/merge and
  starts eligible successors automatically" — evidence: batch test — reviewer:
  partial — reason: no successor starts and no merge path is driven
- **partial** — "Actual evidence and human-only tasks remain accurately pending
  and fail closed; no human approval or privileged actor is forged, protected
  actions never run, and no unrelated queue is blocked" — evidence: batch item 8
  and the candidate-scan test — reviewer: partial — reason: the evidence task is
  absent
- **partial** — "Tests fail for an unnecessary human handoff, unarmed or
  abandoned eligible PR, dead successor requiring relabelling, milestone
  verification cycle, false success, bypassed gate, unsafe trust inheritance or
  indefinite identical no-progress retry" — evidence: identical no-progress
  retry splits after two (batch test); relabelling via `planRequeueLabel` —
  reviewer: partial — reason: unarmed PR, milestone cycle and bypassed gate are
  not covered
- **partial** — "Link existing #5895, #5892, #5971 and security isolation #5879
  rather than implementing duplicate mechanisms" — evidence:
  `DESIGN-PRINCIPLES.md` links #5971 and #5892; the test header names #5895 and
  #5879 — reviewer: partial — reason: #5895 and #5879 are not linked from the
  design principle
- **met** — "Update the single canonical design principle with the owner's
  holiday goal and the precise distinction between autonomous coding completion
  and post-release evidence (existing 'finish in PR' rule does not require
  impossible human verification)" — evidence: `DESIGN-PRINCIPLES.md` "The
  holiday test" and "Coding completion is not post-release evidence" bullets —
  reviewer: met
- **unrequested** — `adminRepairBlockerIsCurrent` extracted from
  `worker/deno/lib/issue_worker.ts` — reviewer: unrequested — reason: the
  Standards review found the soak test copying the inline window rule; moving it
  gives the rule one owner
- **unrequested** — the admin-token control test and the `Work-On`
  canonicalisation assertion — reviewer: unrequested — reason: positive controls
  for the human-only and re-queue scenarios

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Dummy tests rule 1 / one owner per rule: the soak test
  re-implemented the weekly recheck window — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts:310` — reason:
  fixed in this diff (moved to `adminRepairBlockerIsCurrent`, called by both)
- **violation** — Dummy tests rule 1: test-owned claim counter and an invented
  24-hour cooldown asserted — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts:363` — reason:
  fixed in this diff (counter and cooldown removed; item 7 stays `deferred`)
- **violation** — A test must be able to fail on the wrong input: a log-sink
  redaction check ran on already-redacted text — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts:885` — reason:
  fixed in this diff (assertions now on the producer's reason, which carries the
  tokens in its input)
- **violation** — A test must be able to fail on the wrong input: the
  `needs-human` absence check had no `needs-human` in its fixture — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts:826` — reason:
  fixed in this diff (label planned from `["top-priority", "needs-human"]`)
- **violation** — A named test is named relative to the repository root —
  evidence: `worker/deno/tests/unattended_holiday_completion_5972_test.ts:114` —
  reason: fixed in this diff
- **violation** — An absolute in a doc needs head code ("surfaced once") —
  evidence: `DESIGN-PRINCIPLES.md:115` — reason: fixed in this diff (reworded as
  a "must" requirement)
- **violation** — A test must be able to fail on the wrong input: the retry leak
  loop had no earlier token in its input — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts:518` — reason:
  fixed in this diff (retry seeded with the earlier token in
  `GH_TOKEN`/`GITHUB_TOKEN`)
- **violation** — Dummy tests rule 1: item 7 marked completed unconditionally —
  evidence: `worker/deno/tests/unattended_holiday_completion_5972_test.ts:382` —
  reason: fixed in this diff (item 7 recorded as `deferred`, dropped from the
  completed list)
- **clean** — moved rule keeps identical behaviour; one owner for the window;
  host state and temp directories (all writes inside the test's own directory);
  fakes match production; refusal tests assert the specific rule with accepted
  controls; the failure-reason test asserts the cause; nothing exists only for a
  test; named tests exist; other issues worded as planned; Australian English.
  Review-enforced rules checked: dummy and "how" tests, a test must be able to
  fail on the wrong input, prose about the PR's own change, named test paths.

## Test Plan

- Added `worker/deno/tests/unattended_holiday_completion_5972_test.ts` (9
  tests). `deno task test:unit tests/unattended_holiday_completion_5972_test.ts`
  on the final head: `ok | 9 passed | 0 failed`.
- These tests pin current production behaviour and are expected green on the
  base branch, apart from the new `adminRepairBlockerIsCurrent` import. No
  production defect was diagnosed, so no red run is claimed.
- `worker/deno/lib/issue_worker.ts` changed call site: covered by the existing
  `worker/deno/tests/issue_worker_test.ts` (dated blocker comments through
  `workOnIssue`), `ok | 132 passed | 0 failed`;
  `worker/deno/tests/admin_only_finding_test.ts`, `ok | 47 passed | 0 failed`.
- The narrowed read-token case was red-checked: with `repositories: [REPO]`
  removed from its fixture the run provisions and the test fails
  (`FAILED | 8 passed | 1 failed`); restored, `ok | 9 passed | 0 failed`.
- No existing test was edited.
- `gitleaks detect --no-git` on the new test file: no leaks found.
- `./quality.sh < /dev/null` ran once at commit `1af309dd8` and passed (config
  integration and checkov skipped by the gate itself). The final commit changed
  only the new test file and `DESIGN-PRINCIPLES.md` sentences; the targeted
  test, lint, fmt and check runs passed on the final head.

## Merge verification

- CI on the PR head: pending until observed.
- Fleet code review: pending.

Not checked: no container runtime is installed here, so no live launch was
exercised; the full gate was not re-run after the last test-only commit.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
