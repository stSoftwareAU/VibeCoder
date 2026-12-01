# PR Summary — Issue #5690

## Summary

Before every implementation run, fresh or a resumed WIP branch, the worker now
revalidates the approved issue against what has landed since it was opened.
`worker/deno/lib/intent_revalidation.ts` lists the commits dated since the
issue's creation that touch a file the issue names or `INTENT.md`. It reads
them through the GitHub API, on the default branch and, for a milestone
sub-issue, the milestone branch. It records the branch heads it reviewed. Each
commit is classified as acknowledged (named by a trusted owner comment),
delivered by this issue's own earlier PR, or an overlap to review. A read
failure, or a commit list that may be incomplete, is reported as **unverified**
and never as clear.

The record reaches the agent as a fenced `<intent_revalidation>` prompt
section. That section tells the agent to classify the issue as actionable,
partially superseded, already satisfied or an unresolved contradiction. Each
class uses existing machinery: the `vibe-already-resolved` marker, the
`## Blocked:` deferral, and the Essential Design Decisions record.

Part of #5690.

## Spec

### Intent and Rationale

- The #2809 sync points reconcile Git ancestry only. A clean merge can still
  let a weeks-old issue undo a newer approved fix. A cheap path-overlap filter
  (one GitHub API read per named file and branch) picks out the commits worth
  reading, with no AI review of the whole repository and no new human queue.
- `INTENT.md` is the trusted contract from #5675, so every run checks it,
  whether or not the issue names it.

### Essential Design Decisions

- **Window:** the window starts at the issue's `created_at`, not its approval
  time. Creation comes before approval, so the window is a superset: it can
  list a commit the owner approved knowingly, but it never misses one. Reading
  the approval time would need a timeline read on every claim.
- **Authorisation:** only a trusted owner comment acknowledges a newer change,
  by naming its `#N` or SHA. A reference in the issue body ("Related: #N") is
  not authorisation, and neither is age, priority or date. Trusted comments are
  chosen by `selectOwnerDirection` (`worker/deno/lib/owner_direction.ts`), the
  existing owner-direction rule that excludes the worker's own comments.
- **Contradictions:** an unresolved contradiction is not handed to a human.
  The owner's rule (#4298) is that an approved issue is never handed back. The
  agent keeps the newer change, implements the parts that do not conflict, and
  records the conflict under Essential Design Decisions for review, as it does
  for a coding standard that outranks the issue. It uses `## Blocked:` when
  the conflict waits on an open issue.
- **Fail closed:** a failed read gives `unverified`, with the cause line
  quoted. So does a 100-commit page (`COMMITS_PER_PATH`) when the result would
  otherwise be clear. A milestone branch that answers 404 has not been created
  yet, so it is recorded as `not created yet` and is not treated as a read
  failure.

### Undiscoverable Facts

- GitHub's `commits?since=` filter is by commit date. A commit authored before
  the issue but merged after it is not listed.
- The worker's checkout is `--depth=1`, so the prompt tells the agent to read
  commits with `gh api` rather than `git show` or `git log`.

## Evidence

Backend/CLI change; no UI file touched.

```mermaid
flowchart LR
    C[Claim: fresh or WIP resume] --> R[fetchIntentRevalidation]
    R -->|gh api: created_at, default branch, heads, commits?path=| K{classify}
    K -->|read failure or full page| U[unverified: never clear]
    K -->|no unacknowledged overlap| A[clear]
    K -->|overlap| V[review]
    U --> P[fenced intent_revalidation prompt section]
    A --> P
    V --> P
    P --> G[agent: actionable / partially superseded / already satisfied / unresolved contradiction]
```

Wiring:

- `worker/deno/lib/run_core_production_deps.ts` (fleet loop) and
  `worker/deno/commands/work_on_issue.ts` (CLI) compute the record on every
  claim and put it on `IssueContext.intentRevalidation`.
- `worker/deno/lib/phases/execute_phase.ts` forwards the record to
  `buildIssuePrompt` (`worker/deno/lib/prompt_builder.ts`).
- The record is fenced as untrusted data, because commit subjects are written
  by their authors.

Issue numbers cited:

- #5690: Revalidate approved issue intent against current default branch
  before implementation
- #5675: PR reviewer never reads the repo INTENT.md
- #2809: Test the three branch sync points and fix any gap
- #3205: milestone owner direction (cited from existing code)
- #4298: never hand back an approved issue (cited from existing prompt text)

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Before implementation or WIP resume, compare current issue requirements with trusted current default-branch intent, contracts/invariants and relevant merged fixes since its original approval/base; for milestone work use both current default and target. Re-read current issue and relevant owner decisions, including explicit supersession; record the evidence and reviewed SHAs. — evidence: `worker/deno/tests/intent_revalidation_5690_test.ts`, `worker/deno/tests/owner_direction_3205_test.ts` — reviewer: partial — reason: the comparison covers only files the issue names plus INTENT.md, over a window from issue creation rather than approval. Merged fixes to files the issue does not name are not compared.
- **met** — Classify actionable, partially superseded, already satisfied, or unresolved contradiction; preserve the still-valid scope. Do not silently rewrite approved scope, close an issue merely by age, or treat priority/date alone as supersession. Use existing reapproval/dependency/handoff mechanisms for genuinely unresolved decisions; automatically handle evidenced supersession and already-landed work using existing safeguards. — evidence: `worker/deno/tests/prompt_builder_intent_revalidation_5690_test.ts`, `worker/deno/tests/intent_revalidation_5690_test.ts::5c` — reviewer: partial — reason: the reviewer's loose-acknowledgement finding was fixed after review (only a trusted owner comment acknowledges; test 5c). Unresolved decisions use the existing `## Blocked:` deferral and the Essential Design Decisions record, because the owner's rule (#4298) forbids handing an approved issue back.
- **met** — Use cheap diff/history/contract overlap filtering; no whole-repo AI review per issue, no new mandatory human queue. A read failure must not masquerade as clearance. — evidence: `worker/deno/tests/intent_revalidation_5690_test.ts` tests 6, 10 and 11 — reviewer: met
- **met** — Deterministic tests: old approved issue contradicts a newer trusted contract despite clean Git merge; partially superseded issue keeps independent work; unrelated new commit does not block; resumed work revalidates; explicit authorised contract change proceeds; unreadable evidence is not green. — evidence: `worker/deno/tests/intent_revalidation_5690_test.ts` tests 1–6 — reviewer: met
- **partial** — Reuse existing workflow and content approval machinery; update guidance and record exact decisions in existing run/PR evidence. TDD red before fix; relevant deterministic suite afterwards. — evidence: `prompts/issue/prompt.md`, `docs/INTERNALS.md`, `worker/deno/lib/prompt_builder.ts` — reviewer: partial — reason: the worker records the decision only in its run log (the record line), and the agent copies it into the PR summary. A red run before the fix was not observed for every new test. The full `./quality.sh` gate did not finish in this run.
- **unrequested** — `docs/audits/lib-sweep-coverage/top-up-5690.json` claims the new lib module in the sweep ledger — reviewer: unrequested — reason: the repository's lib-sweep convention requires an entry for every new `worker/deno/lib/` module.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — unit tests could reach the real `gh`: no `ghCommandFn` in command test deps — evidence: `worker/deno/commands/work_on_issue.ts:396` — reason: fixed in this diff (offline `ghCommandFn` fakes injected in every `runWorkOnIssueCommand` test deps; the command uses its local `ghCommandFn`)
- **violation** — trusted-comment rule rebuilt by hand without the worker exclusion — evidence: `worker/deno/lib/run_core_production_deps.ts:5440` — reason: fixed in this diff (both routes call `trustedOwnerCommentBodies`, which uses `selectOwnerDirection`)
- **violation** — prompt assumed history the shallow checkout lacks — evidence: `worker/deno/lib/prompt_builder.ts:501` — reason: fixed in this diff (the agent reads commits through `gh api`)
- **violation** — commit list capped at 100 with no not-checked report — evidence: `worker/deno/lib/intent_revalidation.ts:171` — reason: fixed in this diff (a full page turns a clear result into unverified; both caps carry `SIMPLE-ON-PURPOSE` markers; test 11)
- **violation** — wiring had no test that goes red without it — evidence: `worker/deno/lib/phases/execute_phase.ts:1029` — reason: fixed in this diff (`worker/deno/tests/execute_phase_intent_revalidation_5690_test.ts` and the command-route case in `worker/deno/tests/owner_direction_3205_test.ts`; the run-core route has no direct test, as for its sibling `parentOwnerDirection` line)
- **violation** — the fake asserted the request and test 3 asserted the paths queried — evidence: `worker/deno/tests/intent_revalidation_5690_test.ts:50` — reason: fixed in this diff (the fake now applies `since` by commit date; test 3 asserts the outcome)
- **clean** — Untrusted commit subjects are fenced and named among the untrusted blocks. A read failure becomes unverified, with the cause quoted. Logs are WARN for unverified and INFO otherwise. `TOKEN_RE` and the issue-reference pattern have hostile-input cases. No test-only members, no persisted data, no workflow change, Australian English. The edited idle-task routing assertions still go red if the idle-task close runs.

## Test Plan

- New `worker/deno/tests/intent_revalidation_5690_test.ts` (16 tests):
  - the six scenarios the issue lists;
  - body-only reference is not authorisation (5c);
  - milestone branches, including one not created yet (7, 10);
  - page cap, at 100 versus 99 commits (11);
  - `trustedOwnerCommentBodies` (12);
  - path extraction, including hostile inputs (8, 8b, 8c);
  - logger levels (9).

  8c is an output-only check. The old trailing-punctuation regex took about 1 s
  on it, so that test did not go red against the old code. The length cap
  bounds the cost.
- New `worker/deno/tests/prompt_builder_intent_revalidation_5690_test.ts`: the
  section is fenced, names `gh api` and not `git show`, and is absent when no
  record is given.
- New `worker/deno/tests/execute_phase_intent_revalidation_5690_test.ts`: the
  execute phase forwards the record to `buildPrompt`, and leaves it undefined
  when the context has none.
- `worker/deno/tests/owner_direction_3205_test.ts`: a new command-route case
  asserts `IssueContext.intentRevalidation` carries the record and the commit's
  SHA.
- Edited `worker/deno/tests/work_on_issue_idle_task_routing_test.ts` Tests E
  and F:
  - The old assertion was "no gh call at all". It is obsolete because the
    per-claim revalidation now makes read-only gh calls.
  - The behaviour it guarded is that the idle-task close (a POST comment, then
    a PATCH) never ran. The new assertion still guards it: no `-X` call is
    made, and every call is a read-only `api` call.
- `worker/deno/tests/work_on_issue_command_test.ts`,
  `worker/deno/tests/clarity_comment_forgery_test.ts` and
  `worker/deno/tests/pickup_content_integrity_test.ts`: each now injects an
  offline `ghCommandFn`. No assertion changed.
- On `335826f6f` plus the new execute-phase test:
  - `deno fmt --check`, `deno lint` and `deno check` on all 13 changed
    TypeScript files passed.
  - `deno test` on the changed tests plus the fence-coverage, prompt-builder
    and lib-sweep tests passed: 229 passed, 0 failed.
  - The new execute-phase test passed: 2 passed.
- `./quality.sh` ran on `335826f6f`. Every stage that reported passed. The run
  hit the 1500 s bound during the unit-test stage, so it is recorded as not
  finished.
  <!-- vibe-quality-gate-skipped reason="the full gate hit its 1500 s bound in the unit-test stage after every earlier stage passed; not enough run budget remained to re-run it" -->

Not checked:

- A live run against GitHub.
- The run-core route's direct wiring.
- A red run before the fix for every new test.
