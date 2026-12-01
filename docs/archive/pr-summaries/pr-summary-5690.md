# PR Summary — Issue #5690

## Summary

Every claim of an approved issue now revalidates it against what has been
committed since the issue was opened, and that includes a resumed WIP branch.
The check runs on both the `work-on-issue` command route and the fleet
`processIssue` route. A cheap API overlap filter, `collectIntentRevalidation` in
`worker/deno/lib/intent_revalidation.ts`, lists the commits on the default
branch and, for a milestone sub-issue, on the milestone branch. It keeps those
dated since the issue opened that touch a file the issue names or `INTENT.md`,
and records the branch heads it reviewed. The worker logs a one-line record and
hands the rendered, fenced record to the agent as an `<intent_revalidation>`
prompt block. The agent classifies the issue as actionable, partially
superseded, already satisfied or unresolved contradiction. A failed or partial
read is recorded as unverified or INCOMPLETE and is never a clearance.

Closes #5690.

## Spec

### Intent and Rationale

- A clean Git merge does not reconcile an old issue's criteria with later
  behaviour. The worker therefore compares the issue with recent commits that
  touch its named files and `INTENT.md` before the agent starts. This extends
  #5675 (INTENT.md at the trusted base) and #3205 (owner direction) rather than
  adding a new review.
- The filter is deterministic and uses `gh api` only. The worker's checkout is
  shallow, so `git log` could not answer. There is no whole-repo AI review and
  no new human queue: the agent already running the issue does the
  classification.

### Essential Design Decisions

- **Window:** the window starts at the issue's `created_at`, which is never
  later than its approval, so the window is if anything wider than "since
  approval". GitHub's `since` filter is by commit date; a GitHub squash merge
  carries the merge time.
- **Trust:**
  - Only a trusted owner comment line can acknowledge a commit. That line must
    name the commit's `#N` or sha prefix, carry an authorising word (supersede,
    authorise, approve, override, replace) and contain no negation. A mere
    mention such as "do not undo #N" does not acknowledge, and the issue body
    never acknowledges.
  - Own delivery requires the `(Issue #N)` title form and is never a revert.
- **Fail loud:**
  - Any read failure gives `unverified`.
  - A capped 100-commit page and named files over the 20-file limit go in
    `incomplete`: with no overlap the result is `unverified`, and next to an
    overlap the record carries `INCOMPLETE`.
  - A missing milestone branch is "not created yet" only on GitHub's observed
    422 `No commit found for SHA` answer; any other failure stays `unverified`.
- **Unresolved contradictions:** an issue run is never handed back (owner rule,
  Issue #4298 in the guidelines), so an unresolved contradiction keeps the newer
  change, implements the non-conflicting parts and records the conflict under
  Essential Design Decisions. It uses `## Blocked:` (the existing dependency
  deferral) when it waits on an open issue, and `vibe-already-resolved` when
  everything has already landed. No new reapproval queue is added.

### Undiscoverable Facts

- Observed in this run,
  `gh api repos/stSoftwareAU/VibeCoder/commits/milestone/no-such-branch-5690`
  answers
  `gh: No commit found for SHA: milestone/no-such-branch-5690 (HTTP 422)`, not
  a 404. The milestone-branch tests use that text.
- The earlier attempts on #5690 died on `host-disk` in the execute phase (issue
  comments); this run resumed their WIP commits.

## Evidence

Backend/CLI only, with no UI files.

```mermaid
flowchart LR
    C[Claim: fresh or WIP resume] --> R[collectIntentRevalidation<br/>gh api: created_at, default branch,<br/>branch heads, commits?since&path]
    R -->|read failure / capped / over limit, no overlap| U[unverified]
    R -->|overlap| V[review + INCOMPLETE if partial]
    R -->|none| K[clear]
    U & V & K --> L[log record line]
    L --> P["&lt;intent_revalidation&gt; prompt block (fenced)"]
    P --> A[agent classifies: actionable / partially superseded /<br/>already satisfied / unresolved contradiction]
```

- Production wiring:
  - `worker/deno/commands/work_on_issue.ts` (command route).
  - `worker/deno/lib/run_core_production_deps.ts` (fleet route).
  - Both set `IssueContext.intentRevalidation`
    (`worker/deno/lib/issue_worker_types.ts`).
  - `worker/deno/lib/phases/execute_phase.ts` forwards it to
    `buildIntentRevalidationSection` in `worker/deno/lib/prompt_builder.ts`.
- Guidance: `prompts/issue/prompt.md` and `docs/INTERNALS.md`.
- `docs/audits/lib-sweep-coverage/top-up-5690.json` claims the new lib module in
  the sweep ledger, which `worker/deno/tests/lib_sweep_coverage_test.ts`
  requires.
- Issue numbers the diff cites:
  - #3205: Fleet runs keep building a design the owner replaced on the issue or
    its milestone parent after work began (private-repo-A#2368, #2464).
  - #5018: Content snapshot capturedAt is stamped at write time on the worker
    clock, so an edit made between the content read and the capture is later
    re-baselined by SNAPSHOT_SELF_MISMATCH. Copied provenance in the run-core
    test fixture.
  - #5675: PR reviewer never reads the repo INTENT.md: approves PRs that go
    against the owner's design intent.
  - #5690: Revalidate approved issue intent against current default branch
    before implementation.
  - `#4000`, `#5700`, `#5800` and `#420` appear only as fixture commit refs in
    tests, not as provenance.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Before implementation or WIP resume, compare current issue
  requirements with trusted current default-branch intent, contracts/invariants
  and relevant merged fixes since its original approval/base; for milestone work
  use both current default and target. Re-read current issue and relevant owner
  decisions, including explicit supersession; record the evidence and reviewed
  SHAs. — evidence:
  `worker/deno/tests/intent_revalidation_5690_test.ts::4: resumed work revalidates, no cached clearance`,
  `worker/deno/tests/intent_revalidation_5690_test.ts::7: milestone branch is reviewed too`,
  `worker/deno/tests/run_core_intent_revalidation_5690_test.ts::run-core processIssue hands the agent a verified intent revalidation record (Issue #5690)`,
  `worker/deno/tests/owner_direction_3205_test.ts::runWorkOnIssueCommand - the context carries the per-claim intent revalidation record (#5690)`
  — reviewer: partial — reason: the reviewer's gap that the fleet route was
  untested is fixed in this diff by the new run-core test. Contract scope
  (INTENT.md plus the files the issue names) and the `created_at` window are the
  deliberate cheap filter this issue asks for, recorded under Essential Design
  Decisions; the prompt also has the agent read the current INTENT.md.
- **met** — Classify actionable, partially superseded, already satisfied, or
  unresolved contradiction; preserve the still-valid scope. Do not silently
  rewrite approved scope, close an issue merely by age, or treat priority/date
  alone as supersession. Use existing reapproval/dependency/handoff mechanisms
  for genuinely unresolved decisions; automatically handle evidenced
  supersession and already-landed work using existing safeguards. — evidence:
  `worker/deno/lib/prompt_builder.ts` (`buildIntentRevalidationSection`),
  `worker/deno/tests/prompt_builder_intent_revalidation_5690_test.ts::buildIssuePrompt - carries the intent revalidation record, fenced and named untrusted (#5690)`,
  `worker/deno/tests/intent_revalidation_5690_test.ts::5e: lines that do not authorise the commit leave it an overlap`,
  `worker/deno/tests/intent_revalidation_5690_test.ts::4b: own delivery needs the (Issue #N) title form and is not a revert`
  — reviewer: partial — reason: the reviewer's "any mention authorises" and
  "Revert #N counts as own delivery" findings are fixed in this diff (tests
  5d–5g and 4b). The agent does the four-way classification on purpose, since
  there is no extra AI review. Unresolved decisions use the existing
  `## Blocked:` dependency deferral and `vibe-already-resolved`. A human handoff
  is not used, because the owner rule says an issue run is never handed back.
- **met** — Use cheap diff/history/contract overlap filtering; no whole-repo AI
  review per issue, no new mandatory human queue. A read failure must not
  masquerade as clearance. — evidence:
  `worker/deno/tests/intent_revalidation_5690_test.ts::6: unreadable evidence is not green`,
  `worker/deno/tests/intent_revalidation_5690_test.ts::11b: a capped path next to an overlap is review with INCOMPLETE`,
  `worker/deno/tests/intent_revalidation_5690_test.ts::13: named files over the limit are not a clearance`,
  `worker/deno/tests/intent_revalidation_5690_test.ts::10b: other milestone read failures are not treated as not created yet`
  — reviewer: partial — reason: both of the reviewer's gaps are fixed in this
  diff. Over-limit files and capped pages are now `incomplete`, which makes a
  no-overlap result `unverified` and adds INCOMPLETE beside overlaps.
- **met** — Deterministic tests: old approved issue contradicts a newer trusted
  contract despite clean Git merge; partially superseded issue keeps independent
  work; unrelated new commit does not block; resumed work revalidates; explicit
  authorised contract change proceeds; unreadable evidence is not green. —
  evidence: `worker/deno/tests/intent_revalidation_5690_test.ts` tests 1, 2, 3,
  4, 5 and 6 (one per scenario) — reviewer: met
- **met** — Reuse existing workflow and content approval machinery; update
  guidance and record exact decisions in existing run/PR evidence. TDD red
  before fix; relevant deterministic suite afterwards. — evidence:
  `worker/deno/lib/intent_revalidation.ts` (`trustedOwnerCommentBodies` reuses
  `selectOwnerDirection`, branch names reuse `createMilestoneBranchName`),
  `prompts/issue/prompt.md`, `docs/INTERNALS.md`,
  `worker/deno/tests/intent_revalidation_5690_test.ts::9: fetchIntentRevalidation logs and returns render`
  — reviewer: partial — reason: the record line is logged as run evidence. The
  prompt has the agent copy it and its classification into the PR summary's
  Undiscoverable Facts. Owner decisions come through the existing
  trusted-comment rule (#3205), and no new approval machinery is added. The red
  stage for this round's new tests was observed (13 passed, 12 failed before the
  module fix), and the deterministic suite and full gate pass at head.
- **unrequested** — `docs/audits/lib-sweep-coverage/top-up-5690.json` ledger
  entry — reviewer: unrequested — reason:
  `worker/deno/tests/lib_sweep_coverage_test.ts` fails on a new lib module the
  ledger does not claim.
- **unrequested** — `worker/deno/tests/work_on_issue_idle_task_routing_test.ts`
  tests E and F relax "no gh call" to "no write (`-X`) gh call" — reviewer:
  unrequested — reason: the per-claim revalidation now makes read-only `gh api`
  reads. The idle-task close is a `-X POST` then `-X PATCH`, so the guard still
  goes red if the close runs; the Standards reviewer confirmed this.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Never Fail Silently: capped-page reasons were dropped when an
  overlap existed — evidence: `worker/deno/lib/intent_revalidation.ts:247` —
  reason: fixed in this diff (`incomplete` carried on review and recorded as
  INCOMPLETE; test 11b)
- **violation** — Observe the real tool: the missing-milestone branch keyed on a
  guessed 404 — evidence: `worker/deno/lib/intent_revalidation.ts:188` — reason:
  fixed in this diff (matches the observed 422 `No commit found for SHA`; tests
  10 and 10b)
- **violation** — Every changed call site needs a test: the fleet-route wiring
  had none — evidence: `worker/deno/lib/run_core_production_deps.ts:5433` —
  reason: fixed in this diff
  (`worker/deno/tests/run_core_intent_revalidation_5690_test.ts`)
- **violation** — Dummy/"how" test: the execute-phase test asserted only the
  mock's argument — evidence:
  `worker/deno/tests/execute_phase_intent_revalidation_5690_test.ts:73` —
  reason: fixed in this diff (the real `buildIssuePrompt` runs and the test
  asserts the prompt the agent receives)
- **violation** — Prose about the PR's own change said "merged since" for a
  commit-date filter — evidence: `docs/INTERNALS.md:7044` — reason: fixed in
  this diff (also `worker/deno/lib/issue_worker_types.ts` and
  `worker/deno/lib/prompt_builder.ts`)
- **clean** — Review-enforced rules checked:
  - Dummy-test rule 1.
  - A test must be able to fail on the wrong input.
  - A failure-reason test asserts the cause (test 6 asserts `HTTP 404` cause
    text; the run-core test asserts `HTTP 500`).
  - Fake the external service by its input.
  - Nothing exists only for a test to read.
  - A named test must exist.

  Other areas compliant: `SIMPLE-ON-PURPOSE` markers, log levels, the record
  fenced as untrusted, shallow-checkout guidance, no persisted-shape or workflow
  change, Australian English. Optional notes not chased: regex hostile cases
  beyond 8b/8c (all patterns linear), and a hand-rolled not-found check beside
  `github_not_found.ts`, which does not cover GitHub's 422 answer.

## Test Plan

- Added:
  - `worker/deno/tests/intent_revalidation_5690_test.ts`: the six issue
    scenarios (tests 1–6) plus own delivery (4b), line-scoped acknowledgement
    (5–5g), milestone (7, 10, 10b), path extraction and hostile input (8–8c),
    logging (9), incomplete reads (11, 11b, 13, 13b) and the trusted-comment
    filter (12).
  - `worker/deno/tests/run_core_intent_revalidation_5690_test.ts`: the fleet
    `processIssue` route hands the agent a `review` record, and an `unverified`
    one when the read fails.
  - `worker/deno/tests/execute_phase_intent_revalidation_5690_test.ts`: the real
    prompt carries the section, or omits it with no record.
  - `worker/deno/tests/prompt_builder_intent_revalidation_5690_test.ts`.
  - The #5690 case in `worker/deno/tests/owner_direction_3205_test.ts`.
- Existing tests edited:
  - `worker/deno/tests/work_on_issue_idle_task_routing_test.ts` tests E and F.
    The obsolete assertion is "no gh call at all": the revalidation now reads
    through `gh api`. Still protected: no write call (`-X`) and every call a
    read-only `api` call. The idle-task close uses `-X POST`/`-X PATCH`, so
    these assertions fail if it runs.
  - `worker/deno/tests/work_on_issue_command_test.ts`,
    `worker/deno/tests/clarity_comment_forgery_test.ts` and
    `worker/deno/tests/pickup_content_integrity_test.ts` only add an offline
    `ghCommandFn` fake so the new reads do not reach the network. No expectation
    changed.
- TDD: this round's new tests were run against the old module and 12 of 25
  failed before the fix. On the base branch the module does not exist, so every
  new test fails at import.
- `deno task test:unit` over the eleven files below gave 133 passed, 0 failed at
  head `33380624f`: the four #5690 test files, `owner_direction_3205_test.ts`,
  `pickup_content_integrity_test.ts`, `work_on_issue_command_test.ts`,
  `work_on_issue_idle_task_routing_test.ts`, `clarity_comment_forgery_test.ts`,
  `fence_coverage_prompt_builder_test.ts` and
  `token_economizer_production_deps_test.ts`.
- `./quality.sh < /dev/null` at head `33380624f` exited 0:
  `Result: PASSED (with skipped checks)`. Config integration and checkov skipped
  themselves; every other stage passed.
- Not done: no live end-to-end claim against GitHub, so the record was not
  observed in a real fleet run. The `since` commit-date semantics come from
  GitHub's documentation, not from an observed run.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
