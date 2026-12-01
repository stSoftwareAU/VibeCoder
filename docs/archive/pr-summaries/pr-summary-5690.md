# PR Summary — Issue #5690

## Summary

Every claim of an approved issue now revalidates it against what has been
committed since the issue was opened, and that includes a resumed WIP branch.
The check runs on both the `work-on-issue` command route and the fleet
`processIssue` route. A cheap API overlap filter, `collectIntentRevalidation` in
`worker/deno/lib/intent_revalidation.ts`, lists the commits on the default
branch and, for a milestone sub-issue, on the milestone branch. It keeps those
dated since the issue opened that touch a file the issue names or `INTENT.md`,
and records the branch heads it reviewed. A named file that no such commit
touched is checked only when it is a file at that path on a reviewed branch. A
path the worker cannot locate there, such as `lib/a.ts` written relative to
`worker/deno/`, or a bare name such as `prompt_builder.ts` that is not at the
root, is listed as not checked and is never cleared. A commit that a trusted
owner line names is listed with that line quoted, because the worker cannot tell
whether the commit supersedes the issue or the issue overrides the commit; it is
never a clearance. The worker logs a one-line record and hands the rendered,
fenced record to the agent as an `<intent_revalidation>` prompt block. The agent
classifies the issue as actionable, partially superseded, already satisfied or
unresolved contradiction. A failed or partial read, or a named path the worker
cannot locate, is recorded as unverified or INCOMPLETE and is never a clearance.
The worker logs the record; it reaches the PR only through the agent, which the
prompt tells to copy the record line and its classification into the PR summary.

Part of #5690.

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
  - Only a trusted owner comment line can cite a commit. That line must name the
    commit's `#N` or sha prefix, carry a supersede/authorise word (supersede,
    authorise, approve, override, replace) and contain no negation. A mere
    mention such as "do not undo #N" does not cite it, and the issue body never
    does.
  - A cited commit makes the record `review`, never `clear`, and the record
    quotes the owner's line beside it. "superseded by #N" and "this change is
    authorised over #N" use the same words, so the agent reads the direction:
    superseded scope is recorded as superseded, authorised scope proceeds, and
    an unclear line is an unresolved contradiction.
  - Own delivery requires the `(Issue #N)` title form and is never a revert.
- **Fail loud:**
  - Any read failure gives `unverified`.
  - A capped 100-commit page, named files over the 20-file limit and a named
    path the worker cannot locate go in `incomplete`. A path is located when a
    listed commit touched it or it is a file at that path on a reviewed branch;
    otherwise (a path relative to a subdirectory, or a bare name not at the
    root) it is not. With no overlap the result is `unverified`, and next to an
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
- Observed in this run, `gh api repos/stSoftwareAU/VibeCoder/contents/<missing>`
  answers `gh: Not Found (HTTP 404)`, and
  `--jq 'if type == "array" then "dir"
  else .type end'` answers `file` for
  `quality.sh` and `dir` for `worker`. The file-at-path check uses those
  answers; any other failure is a read failure.
- The earlier attempts on #5690 died on `host-disk` in the execute phase (issue
  comments); this run resumed their WIP commits.

## Evidence

Backend/CLI only, with no UI files.

```mermaid
flowchart LR
    C[Claim: fresh or WIP resume] --> R[collectIntentRevalidation<br/>gh api: created_at, default branch,<br/>branch heads, commits?since&path]
    R -->|read failure / capped / over limit / unlocated named path, nothing to reconcile| U[unverified]
    R -->|overlap or owner-cited commit| V[review + INCOMPLETE if partial]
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

- **partial** — Before implementation or WIP resume, compare current issue
  requirements with trusted current default-branch intent, contracts/invariants
  and relevant merged fixes since its original approval/base; for milestone work
  use both current default and target. Re-read current issue and relevant owner
  decisions, including explicit supersession; record the evidence and reviewed
  SHAs. — evidence:
  `worker/deno/tests/intent_revalidation_5690_test.ts::7b: commits on the milestone branch are listed`,
  `worker/deno/tests/intent_revalidation_5690_test.ts::5h: an owner's supersession of the issue is not a clearance`,
  `worker/deno/tests/intent_revalidation_5690_test.ts::14: a root-level file the issue names is checked`,
  `worker/deno/tests/owner_direction_3205_test.ts::runWorkOnIssueCommand - a milestone sub-issue's record lists commits on the milestone branch (#5690)`,
  `worker/deno/tests/run_core_intent_revalidation_5690_test.ts::run-core processIssue hands the agent a verified intent revalidation record (Issue #5690)`
  — reviewer: partial — reason: the only contract file checked is INTENT.md, so
  a merged fix to another contract or invariant file the issue does not name is
  not seen. The window starts when the issue was opened, not at approval or the
  WIP base, and filters by commit date, so an older commit merged later can be
  missed.
- **partial** — Classify actionable, partially superseded, already satisfied, or
  unresolved contradiction; preserve the still-valid scope. Do not silently
  rewrite approved scope, close an issue merely by age, or treat priority/date
  alone as supersession. Use existing reapproval/dependency/handoff mechanisms
  for genuinely unresolved decisions; automatically handle evidenced
  supersession and already-landed work using existing safeguards. — evidence:
  `worker/deno/lib/prompt_builder.ts` (`buildIntentRevalidationSection`),
  `worker/deno/tests/prompt_builder_intent_revalidation_5690_test.ts::buildIssuePrompt - carries the intent revalidation record, fenced and named untrusted (#5690)`,
  `worker/deno/tests/intent_revalidation_5690_test.ts::2: partially superseded issue keeps independent work`,
  `worker/deno/tests/intent_revalidation_5690_test.ts::5h: an owner's supersession of the issue is not a clearance`
  — reviewer: partial — reason: the agent picks one of the four classes from
  prompt text, with no deterministic routing, and no test asserts that the
  already-resolved marker, `## Blocked:` or Essential Design Decisions are used.
  The worker does not handle evidenced supersession itself: an owner-cited
  commit is listed as `review` with the owner's line for the agent to read.
- **met** — Use cheap diff/history/contract overlap filtering; no whole-repo AI
  review per issue, no new mandatory human queue. A read failure must not
  masquerade as clearance. — evidence:
  `worker/deno/tests/intent_revalidation_5690_test.ts::6: unreadable evidence is not green`,
  `worker/deno/tests/intent_revalidation_5690_test.ts::11: a full commits page is not a clearance`,
  `worker/deno/tests/intent_revalidation_5690_test.ts::13: named files over the limit are not a clearance`,
  `worker/deno/tests/intent_revalidation_5690_test.ts::14b: a bare name that is not a root file is not a clearance`,
  `worker/deno/tests/intent_revalidation_5690_test.ts::14c: a named path the worker cannot locate is not a clearance`
  — reviewer: met
- **partial** — Deterministic tests: old approved issue contradicts a newer
  trusted contract despite clean Git merge; partially superseded issue keeps
  independent work; unrelated new commit does not block; resumed work
  revalidates; explicit authorised contract change proceeds; unreadable evidence
  is not green. — evidence: `worker/deno/tests/intent_revalidation_5690_test.ts`
  tests 1, 2, 3, 4, 5 and 6 (one per scenario) — reviewer: partial — reason: in
  test 5 the authorised change ends as `review` with the owner's line quoted, so
  proceeding is only prompt text; test 1 has no clean-merge setup and shows
  overlap detection, not a contradiction verdict; test 4 re-runs the collector
  rather than driving a real WIP-resume branch.
- **partial** — Reuse existing workflow and content approval machinery; update
  guidance and record exact decisions in existing run/PR evidence. TDD red
  before fix; relevant deterministic suite afterwards. — evidence:
  `worker/deno/lib/intent_revalidation.ts` (`trustedOwnerCommentBodies` reuses
  `selectOwnerDirection`, branch names reuse `createMilestoneBranchName`),
  `prompts/issue/prompt.md`, `docs/INTERNALS.md`,
  `worker/deno/tests/intent_revalidation_5690_test.ts::9: fetchIntentRevalidation logs and returns render`,
  `worker/deno/tests/prompt_builder_intent_revalidation_5690_test.ts::buildIssuePrompt - carries the intent revalidation record, fenced and named untrusted (#5690)`
  (pins the instruction to copy the record line and classification into the PR
  summary) — reviewer: partial — reason: red-before-fix is not visible in
  history, because the first commit added the module and its tests together; and
  nothing checks that the record actually reaches the PR summary, only that the
  prompt asks the agent to copy it.
- **unrequested** — `docs/audits/lib-sweep-coverage/top-up-5690.json` ledger
  entry — reviewer: unrequested — reason:
  `worker/deno/tests/lib_sweep_coverage_test.ts` fails on a new lib module the
  ledger does not claim.
- **unrequested** — `worker/deno/tests/work_on_issue_idle_task_routing_test.ts`
  tests E and F relax "no gh call" to "no write (`-X`) gh call" — reviewer:
  unrequested — reason: the per-claim revalidation now makes read-only `gh api`
  reads. The idle-task close is a `-X POST` then `-X PATCH`, so the guard still
  goes red if the close runs.
- **unrequested** — the reviewer flagged a whole-file re-wrap of
  `docs/INTERNALS.md` in `1b0b566fc` — reviewer: unrequested — reason: fixed in
  this diff. Commit `c7080991d` restores the file, so it differs from main only
  by the #5690 lines.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — A failure-reason test asserts the cause: test 14b's
  contents-read failure used a made-up message and checked only the prefix —
  evidence: `worker/deno/tests/intent_revalidation_5690_test.ts:683` — reason:
  fixed in this diff (real `gh: Server Error (HTTP 502)` text, and the whole
  reason is asserted)
- **violation** — A changed behaviour needs a test that can fail: no test
  checked the new owner-cited-commit instruction in the prompt — evidence:
  `worker/deno/lib/prompt_builder.ts:501` — reason: fixed in this diff
  (`worker/deno/tests/prompt_builder_intent_revalidation_5690_test.ts` asserts
  the three-way rule and the absence of "so the work proceeds over it"; it fails
  against the old wording)
- **violation** — Avoid unrelated churn: `deno fmt` re-wrapped all of
  `docs/INTERNALS.md` — evidence: `docs/INTERNALS.md` — reason: fixed in this
  diff (the file is restored and only the #5690 lines differ from main)
- **violation** — Never fail silently: a named path containing a slash was never
  checked for existence, so `lib/a.ts` (meaning `worker/deno/lib/a.ts`) with no
  commit at that literal path was reported `clear` — evidence:
  `worker/deno/lib/intent_revalidation.ts:300` — reason: fixed in this diff
  (every named path no commit touched must be a file at that path on a reviewed
  branch, else it is listed as not checked; test 14c)
- **violation** — A changed behaviour needs a test that can fail: no test pinned
  the instruction that copies the record line and the classification into the PR
  summary — evidence: `worker/deno/lib/prompt_builder.ts:501` — reason: fixed in
  this diff
  (`worker/deno/tests/prompt_builder_intent_revalidation_5690_test.ts:46`
  asserts the sentence, outside the fence; deleting it fails the test)
- **violation** — Fakes answer by endpoint and query values: the contents fake
  ignored `ref`, so a check of the default branch alone would pass every test —
  evidence: `worker/deno/tests/intent_revalidation_5690_test.ts` (`makeFake`) —
  reason: fixed in this diff (the fake reads `ref` and `branchFiles`; test 14c
  locates a file present only on the milestone branch)
- **violation** — An edited expectation must still go red without its guard:
  test 14's `quality.sh` was found through its commit, so the contents read
  never ran — evidence: `worker/deno/tests/intent_revalidation_5690_test.ts`
  (test 14) — reason: fixed in this diff (test 14 also checks a root file no
  commit touched, found only by the contents read)
- **clean** — Australian English (the `authoriz` stem deliberately matches US
  input), `SIMPLE-ON-PURPOSE` markers, never fail silently (`isFileAt` treats
  only `HTTP 404` as not a file and rethrows anything else; a partial read never
  gives `clear`), fakes answer by endpoint and query values, no dummy tests
  (tests 5, 5b, 5h, 7b, 14, 14b and the milestone command-route test assert
  exact values), every changed call site tested, nothing exists only for tests,
  DRY.

## Test Plan

- Added:
  - `worker/deno/tests/intent_revalidation_5690_test.ts`: the six issue
    scenarios (tests 1–6) plus own delivery (4b), line-scoped owner citation
    (5–5g), an owner's supersession is not a clearance (5h: "superseded by
    #5700" and "#5700 replaced …; keep that"), milestone (7, 7b listing
    milestone-branch commits, 10, 10b), path extraction and hostile input
    (8–8c), logging (9), incomplete reads (11, 11b, 13, 13b), the
    trusted-comment filter (12), bare file names (14 root-level `quality.sh` is
    checked, 14b a non-root bare name and a failed contents read are unverified)
    and unlocated paths (14c: the issue names `lib/a.ts`, the only touching
    commit is on `worker/deno/lib/a.ts`, and the result is `unverified`, or
    `review` with INCOMPLETE next to an overlap; a path deleted since the issue
    opened is located by its commit; on milestone work both branches are
    searched and named, and a file present only on the milestone branch is
    located there). Test 14 also covers a root file that no commit touched,
    found only by the contents read.
  - `worker/deno/tests/run_core_intent_revalidation_5690_test.ts`: the fleet
    `processIssue` route hands the agent a `review` record, and an `unverified`
    one when the read fails.
  - `worker/deno/tests/execute_phase_intent_revalidation_5690_test.ts`: the real
    prompt carries the section, or omits it with no record.
  - `worker/deno/tests/prompt_builder_intent_revalidation_5690_test.ts`, which
    also pins the instruction to copy the record's first line (the reviewed
    branch heads) and the classification into the PR summary.
  - Two #5690 command-route cases in
    `worker/deno/tests/owner_direction_3205_test.ts`: the per-claim record, and
    a milestone sub-issue whose only touching commit is on the milestone branch.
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
  - `worker/deno/tests/owner_direction_3205_test.ts` "a sub-issue run's context
    carries the parent's trusted comment" gets an offline `ghCommandFn` that
    rejects every call, so it no longer spawns the real `gh`. No expectation
    changed.
- The prompt test fails against the previous `prompt_builder.ts` wording ("so
  the work proceeds over it").
- TDD: against the previous head's module, tests 5, 5b, 5h, 8, 14 and 14b fail.
  Test 7b and the milestone command-route case pass there (the listing already
  worked) and fail when the branch loop is mutated to read only the default
  branch (`for (const branch of [def])`). An earlier round's tests were run
  against the old module and 12 of 25 failed before that fix. On the base branch
  the module does not exist, so every new test fails at import.
- `deno test -A` over the twelve files below gave 177 passed, 0 failed at
  `c7080991d` plus this pass's test fixes (the commit after it): the four #5690
  test files, `lib_sweep_coverage_test.ts`, `owner_direction_3205_test.ts`,
  `pickup_content_integrity_test.ts`, `work_on_issue_command_test.ts`,
  `work_on_issue_idle_task_routing_test.ts`, `clarity_comment_forgery_test.ts`,
  `fence_coverage_prompt_builder_test.ts` and
  `token_economizer_production_deps_test.ts`.
- At head `6a8bd6101`: `deno task test:unit` over the four #5690 test files,
  `owner_direction_3205_test.ts`, `clarity_comment_forgery_test.ts`,
  `pickup_content_integrity_test.ts`, `work_on_issue_command_test.ts` and
  `work_on_issue_idle_task_routing_test.ts` gave 118 passed, 0 failed, and
  `./quality.sh < /dev/null` exited 0 ("Result: PASSED (with skipped checks)";
  config integration and checkov skipped).
- This pass: test 14c fails when the fix is mutated back to the old rule (a path
  with a slash counts as located) and when the file check reads only the default
  branch; 13 tests fail when the contents read is removed; and the prompt test
  fails when the copy-to-PR sentence is deleted from `prompt_builder.ts`. Tests
  13 and 13b now declare their 25 named files as present, the fake's default
  lists the two files the other tests name, and 14b asserts the renamed read
  label (`file quality.sh on main read failed: …`); no expectation was loosened.
  `deno test -A` over the twelve files above plus `prompt_builder_test.ts` gave
  248 passed, 0 failed.
- Not done: no live end-to-end claim against GitHub, so the record was not
  observed in a real fleet run. The `since` commit-date semantics come from
  GitHub's documentation, not from an observed run.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
