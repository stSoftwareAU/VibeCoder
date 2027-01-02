# 🎯 Workflow: Milestones

This page is part of the **user manual** for the Vibe Coder. It describes how milestones work: grouping issues into a shared branch, **one PR per target branch**, and the final PR from the milestone branch to default when all milestone issues are done. For internal details, see **Further reading** at the end.

---

## Why milestones? (Productivity + safety)

**Milestones unlock the potential** of the Vibe Coder: it can **safely** work on many issues in the background overnight or over the weekend. Each milestone-issue PR targets the **milestone branch**, and the worker **enables auto-merge at PR creation** for those PRs like any other (Issue #1136). The Priority 1.65 catch-up scan — and the post-scan sweep that repeats it once the issue slots drain — are the backstop when arming is refused or fails. You still get **one final PR** to default with many issues completed and quality checks already exercised on the milestone line.

**Safety is unchanged.** Every PR (including every milestone-issue PR) runs the full quality gate (e.g. `./quality.sh`). Milestone work reaches the default branch through the **final PR**, subject to the required CI and code-review gates. The operating intent is automated review, repair and recovery without a person supervising or signing off each run; see [unattended self-healing](../../DESIGN-PRINCIPLES.md#fully-unattended-operation-and-self-healing). This does not authorise bypassing a required check or a repository's access controls.

**Without a milestone:** Each PR targets the default branch. Work is bounded by the configured fleet PR slots, not by waiting for a person to review or merge. While one PR's checks and automated review are pending, independent eligible work continues within those slots. A routine failure needs an automated recovery path rather than a permanent human hand-off.

---

## ⚡ TL;DR

**One branch per milestone; one PR (Pull Request) at a time per branch.** Put issues in a GitHub milestone → the worker creates a `milestone/<name>` branch and implements issues one by one, each with a PR **to the milestone branch** (not default). Those PRs enable auto-merge at create, exactly as non-milestone PRs do (Issue #1136). If the milestone branch fell behind the default branch during the run, the worker syncs it inline and arms in the same cycle when the merge is clean (Issue #2005); a conflicting sync posts its reason and arms the child anyway — the milestone ruleset holds the merge until its required checks pass (Issue #2460; the ruleset does not require an up-to-date branch, Issue #2623) — with the Priority 1.65 / post-scan sweeps plus the 1.72 milestone sync as the backstop — see [Label Flows](label-flows.md) and [PR feedback](pr-feedback.md). When **all** milestone issues are done, the worker creates a **tracking issue**, then opens **one final PR** from the milestone branch to default — the automated review and CI gate for the whole stream. The worker **monitors the final PR for CI failures** (including integration tests that may only run against the default branch) and automatically fixes them. Milestone issues **branch off the milestone branch** so the integration line stays clean. Spelling/quality/merge fixes run automatically on worker-authored PRs.

```mermaid
flowchart TD
  D["default"] --> M["milestone/name"]
  M --> PR1["PR #1"]
  M --> PR2["PR #2"]
  PR1 --> M
  PR2 --> M
  M --> TI["📋 Tracking issue created"]
  TI --> Final["✅ Final PR → default"]
  Final --> CI{"CI passes?"}
  CI -- Yes --> D
  CI -- No --> Fix["🔧 Auto-fix CI failures"]
  Fix --> Final
  style D fill:#d4bc7a,stroke:#6b5510,color:#1a1a1a
  style M fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style PR1 fill:#e0a050,stroke:#8b4500,color:#1a1a1a
  style PR2 fill:#e0a050,stroke:#8b4500,color:#1a1a1a
  style TI fill:#b8a9c9,stroke:#5a3d7a,color:#1a1a1a
  style Final fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
  style CI fill:#e8d44d,stroke:#8b7500,color:#1a1a1a
  style Fix fill:#e07050,stroke:#8b2500,color:#1a1a1a
```

---

## 🎯 Purpose and scope

- **Purpose:** Define how the worker handles issues that belong to a GitHub milestone: create/sync `milestone/<name>` branch, implement issues one at a time with PRs targeting that branch, and create a final PR from the milestone branch to the default branch when all milestone issues are closed.
- **Scope:** Milestone branch creation and sync; issue selection with milestone-aware open-PR blocking; PR targeting milestone branch (uses "Closes #N" — see [Issue closure for milestone issues](#-issue-closure-for-milestone-issues)); milestone completion detection; final consolidation PR; closing the GitHub milestone after merge.

### Several milestones from one plan

A planning run no longer produces at most one milestone. When the plan's
`## Milestones` table groups its sub-issues by file area and passes the
structural gate, the worker creates **one milestone per group of two or more
sub-issues**, titled `#<N> <area>: <short description>` (for example
`#2163 infra: options trading`), and assigns each sub-issue to its own group's
milestone only. A group of a single sub-issue — or one whose `Milestone` cell
is `—` — gets **no** milestone and merges straight to the default branch. A
plan may create at most **four** milestones. Two rows naming the same file area
share one milestone, and the worker warns when that happens.

Each is an ordinary milestone from this document's point of view: its own
`milestone/<slug>` branch, its own one-PR-per-target-branch budget, its own
final consolidation PR — so the streams run in parallel rather than serialising
one plan onto a single branch. Every group's milestone keeps the same `#<N>`
prefix, so `trackingIssueFromMilestoneTitle` escalates all of them to the same
planning parent. See
[planning-and-questions.md](planning-and-questions.md#-auto-milestone-for-multi-issue-plans).

## 🔀 One PR per target branch

In a single repo, issues either target the **default branch** (no milestone) or a **milestone branch**. The owner's rule is **one fleet PR per slot; multiple milestones mean multiple PRs** (Issue #2663):

- **No milestone** — Up to `fleet_pr_slots` fleet PRs (default `8`) targeting the default branch at once, one per slot. A non-milestone issue waits only once that cap is reached.
- **Per milestone** — At most one PR targeting that milestone’s branch (for issues in that milestone).

So with several milestones there are several milestone PRs at once, beside the default-branch PRs. Human-authored PRs never count. See [projects-and-dependencies.md](projects-and-dependencies.md) for the full model.

**Enforced at issue selection:** When selecting an issue for implementation, the worker skips a milestone issue whose milestone branch already has an open fleet PR, and a non-milestone issue once the fleet's open PRs on the default branch reach the cap. This is enforced at **issue selection** time — the issue finder filters out blocked issues before one is chosen. Issues with `ignore-open-prs` (added by an allowed author) bypass this check. See [resilience-and-concurrency.md](resilience-and-concurrency.md#-one-pr-per-target-branch-open-pr-blocking).

**Implementation only:** This constraint applies only to **implementation** workflows (issues selected via `find_oldest_issue`). Planning, question, and refinement workflows are **exempt** — they never create branches or PRs, so open-PR blocking is irrelevant. See [planning-and-questions.md](planning-and-questions.md#-open-pr-blocking-does-not-apply).

## 🔍 Milestone-aware repo availability

When scanning for work, the worker checks each repo for **available work streams** rather than simply checking whether any issue is assigned. A work stream is either a specific milestone or the non-milestone (default branch) stream.

**Design principle:** A PR targeting the default branch must not block issues in milestones. Milestones are independent work streams. A repo is only fully "busy" when **every** work stream has assigned work.

This means: if a non-milestone issue has a stuck PR targeting the default branch, milestone issues in the same repo **remain eligible**. The worker will scan the repo and find the milestone work.

**Implementation:** The `check-repo-availability` Deno command (`worker/deno/lib/repo_availability.ts`) groups open issues by work stream (milestone title) and checks assignment status per stream. It replaces the previous coarse `is_repo_busy()` shell function which treated any assigned issue as blocking the entire repo.

## 🎭 Actors and triggers

- **Trigger (per issue):** Issue has a milestone set and is selected for implementation (same eligibility as non-milestone issues, plus milestone-aware blocking: do not start another issue for the same milestone while this worker already has an open PR targeting that milestone branch).
- **Trigger (completion):** **All** issues in the milestone are completed (closed); worker creates the **final PR** from `milestone/<name>` to the default branch.

## 📏 Preconditions / invariants

- **One issue per milestone at a time:** The worker enforces that **only one issue per repo/milestone combination** can be in progress simultaneously. The `is_milestone_occupied` check in the issue finder ensures that if any issue in the same repo and milestone is already assigned, no additional issues from that milestone are eligible. This prevents concurrent work on different milestone issues — ensuring each issue builds on the completed work from the previous one. This applies to both milestone and non-milestone issues (one non-milestone issue per repo at a time).
- **One PR (Pull Request) per target branch:** The worker does not start a second implementation issue for the same target branch (default or a given milestone) while there is already an open PR by the configured GitHub user targeting that branch. Enforced by **issue selection**: the issue finder does not return an issue whose target branch already has an open PR by that user.
- **Milestone issues branch off the milestone branch:** When implementing an issue that has a milestone, the feature branch is created from the **milestone branch** (created/synced if needed), not from the default branch. PR targets the milestone branch.
- **Parallel target branches:** Different target branches (default vs milestone A vs milestone B) can each have one PR in progress. No separate lock object — implemented via selection filtering.

## ✅ Happy path

### 📌 Per-issue (milestone issue)

1. **Select** — Issue is in a milestone; no other open PR by the configured GitHub user for **this milestone branch**; issue is otherwise eligible (labels, author, not blocked by dependencies or open children).
2. **Branch** — Ensure `milestone/<name>` exists (from default); sync it with default (merge); **create feature branch from the milestone branch** (not from default).
3. **Implement** — Same as non-milestone: clarify if needed, Claude, quality, commit, push. One deliberate difference: the **dependency-bump phase is skipped** (Issue #1775). The default branch's own PRs bump dependencies and the [periodic sync](#-periodic-milestone-branch-sync) carries those bumps down into the milestone branch, so a child PR that bumped as well would rewrite the same lockfile lines and conflict with the sync for no new versions. The child PR body carries `Dependency bump: skipped — milestone child; the default branch's own PRs bump and the sync carries them down`, and the milestone summary PR therefore inherits the current versions rather than bumping separately.
4. **PR** — Sync the milestone branch with default, then merge it into the feature branch (see [the three branch sync points](#-the-three-branch-sync-points)). Create PR targeting **milestone branch** (not default). Use "Closes #N" in the PR body (not "Addresses #N" — see [Issue closure for milestone issues](#-issue-closure-for-milestone-issues)). Enable auto-merge at create, like any other PR (Issue #1136). If the milestone is cleanly behind the default branch, sync it inline and arm in the same cycle (Issue #2005); when that sync conflicts the reason is posted and the child is armed anyway, because the milestone ruleset holds the merge until its required checks pass (Issue #2460). The catch-up scan, post-scan sweep and 1.72 sync are the backstop — and the one base with no such ruleset to hold it is held instead of armed, see [MERGE.md](../MERGE.md).

### 🔁 The three branch sync points

A feature branch is brought up to its target at three points, each by **merge
and a plain push — never a rebase, never a force-push** (Issues #2807, #2809).
`worker/deno/tests/sync_points_test.ts` covers each point, over real repositories.

1. **Work start** — the issue-run presync merges the milestone branch up to the
   default branch, then `createFeatureBranchFromBase` fetches the target and
   starts the feature branch at `origin/<target>`'s current tip.
2. **PR raise** — `syncBranchesForPrRaise` (`lib/pr_raise_sync.ts`) first merges
   the milestone branch up to the default branch
   (`presyncMilestoneBranchForIssueRun`), **then** merges `origin/<milestone>`
   into the feature branch (`mergeOntoBase`), so the feature branch never
   catches up with a stale milestone. A declined merge gets one agent
   merge-and-fix pass, then the conflict ladder.
3. **Pre-merge** — `ensurePrMergeable` merges the target into a PR that is
   behind and plain-pushes; `enforcePreMergeRequirements` refuses the merge
   until CI is green on that synced head, and `directMergePr` pins it with
   `--match-head-commit`. See [MERGE.md](../MERGE.md#the-pre-merge-sync-point).

Each of the three sync points runs the
[delivered-fix guard](../INTERNALS.md#-delivered-fix-guard-delivered_fix_guardts)
on the merge the worker makes itself: a merge that regresses a fix the base
delivered is undone and the branch is left behind, rather than pushed. The
guard does not cover a GitHub-side `update-branch` refresh, which merges the
base without it. The milestone sync's gate repair
reconciles a regressed tree to the base's delivered behaviour.

```mermaid
sequenceDiagram
    participant D as default branch
    participant M as milestone branch
    participant F as feature branch
    participant CI as GitHub CI
    Note over D,F: 1. Work start
    D->>M: merge default into milestone, plain push
    M->>F: create feature branch at origin/milestone
    Note over D,F: 2. PR raise
    D->>M: merge default into milestone, plain push
    M->>F: merge origin/milestone into feature, plain push
    Note over F,CI: 3. Pre-merge
    M->>F: behind? merge target in, plain push
    CI->>F: required checks re-run on the synced head
    F->>M: merge only when green on that head (--match-head-commit)
```

### ✅ Milestone completion

Once **all** issues for a milestone are completed (merged to the milestone branch or closed), the worker creates a tracking issue and raises a PR targeting the default branch:

1. **Detect** — All issues in the milestone are closed.
2. **Tracking issue** — A GitHub issue titled "Merge milestone '&lt;name&gt;' to &lt;default&gt;" is created. This provides a visible record of the milestone completion and is automatically closed when the final PR merges. The tracking issue lists closed work after excluding verified trackers, including discovered branch deliveries that moved to another milestone or to none (Issue #5458) and is created without a discovery label.
3. **Final PR** — Create a single pull request from `milestone/<name>` to the **default** branch; body lists addressed issues and includes a `Closes #N` reference to the tracking issue, followed by anchored `Part of #N` lines (never a closing keyword) for the milestone's parent issue (the leading `#N` of the milestone title, when there is one) and each claimed delivered issue, up to 62 — the reviewer's per-PR read cap of 64 less the tracking issue and the parent (Issue #4967). The addressed list follows what merged into the milestone branch: an issue whose PR merged there and which has since moved to another milestone (or to none) stays eligible for the addressed list, subject to the existing PR-search and reopen checks, and its entry notes where it now sits. An issue whose every merged PR went into another milestone's branch is flagged, not claimed (Issue #5458). A milestone issue that is still open but whose PR merged into the branch (usually as `Part of #N`) is listed under "On the branch, issue still open" with its own `Part of #N` line, never as addressed and never with a closing keyword; one reopened after its PR merged is left out (Issue #6404). Resolve any merge issues, then enable auto-merge (see [pr-feedback.md](pr-feedback.md): auto-merge only when the PR is mergeable).
4. **CI (Continuous Integration) monitoring** — The final PR is monitored for CI/integration test failures. This is particularly important because **repositories that only run integration tests on the default branch** will have those tests exercised for the first time against the milestone's combined changes. The worker automatically detects and fixes CI failures at priority 1.55 in the main loop — see [CI/integration test failure detection](#-ciintegration-test-failure-monitoring).
5. **After merge** — Close the GitHub milestone (when the final PR is merged).

The completion scan lists every open milestone in pages of 100, up to 10 pages (1,000 open milestones); a repository past that bound gets a `WARNING` in the worker log naming it, and milestones beyond the bound wait (Issue #3609). Each milestone's closed issues — the list the tracking issue and final PR body are built from — are then read by milestone number with a paginated `gh api repos/<repo>/issues?milestone=<n>&state=closed`, so an older milestone's issues are not lost to the repo-wide newest-500 closed batch; a failed read logs a `WARNING` and skips that milestone for the scan (Issue #3662, see *Nothing to merge* under [Decision points and exceptions](#-decision-points-and-exceptions)). Since Issue #5458 that list also takes in closed issues moved to another milestone or to none, discovered from up to 1,000 PRs merged into the milestone branch. Discovery excludes fork heads and milestone sync PRs, and deduplicates issue numbers found in `issue-N` heads and trailing `(#N)` / `(Issue #N)` titles. The combined issue list is deduplicated by number, preferring the live moved-issue title and milestone note over overlapping cached membership. A failed or malformed branch-PR or issue read also skips that milestone for the scan; missing selected PR fields or a missing issue `milestone` field are malformed, while an explicit `milestone: null` means no milestone.

This final PR is monitored like all other PRs **authored by the configured GitHub user** (see [pr-feedback.md](pr-feedback.md)): spelling, quality (shellcheck, Deno quality checks), CI/integration test failures, and merge issues are fixed automatically; auto-merge is enabled once the PR is mergeable.

## 🔒 Issue closure for milestone issues

GitHub auto-closes issues only when a PR containing a closing keyword ("Closes #N", "Fixes #N", "Resolves #N") is merged into the **default branch**. Merging into any other branch — including a milestone branch — does **not** auto-close the referenced issue, regardless of keywords used.

### 💡 Why "Closes" and not "Addresses"

Milestone PRs use **"Closes #N"** (not "Addresses #N") even though GitHub will not auto-close the issue when the PR merges into the milestone branch. This is intentional:

- **"Addresses"** is not a GitHub closing keyword. When milestone PRs used "Addresses", the `ensure_pr_references_issue` safety net would not detect a valid closing reference, causing the worker to repeatedly pick up the same issue in an infinite loop.
- **"Closes"** satisfies the closing-keyword validation and links the PR to the issue on GitHub, but does **not** trigger auto-close because the target branch is not the default branch.

### 🕐 When milestone issues actually close

Milestone issues are closed **manually** — either by the user or by the worker via `close_milestone_issue_after_merge()` — after their individual PR is merged into the milestone branch. They are **not** auto-closed by GitHub because the PR targets a non-default branch.

The milestone completion check (`check_and_handle_milestone_completions()`) only creates the final consolidation PR once **all** milestone issues are closed. This means:

1. Each individual milestone PR merges into the milestone branch → the issue stays open (GitHub does not auto-close).
2. The issue is closed manually or by the worker after the merge.
3. Once all issues are closed, the worker detects completion and creates the final PR from `milestone/<name>` to the default branch.
4. After the final PR is merged, the GitHub milestone itself is closed.
5. Only then is a **cross-milestone** `Depends on #N` satisfied — an issue in another milestone that names a closed sub-issue of this one stays held until this milestone closes (see [Projects and dependencies](projects-and-dependencies.md#-mixed-dependencies-and-milestones)).

When the worker builds the milestone rollup, it recognises a delivered issue
from either a merged PR's canonical issue title or a same-repository head
branch named `issue-N` (with an optional slug). The branch lookup recovers
agent-raised PRs whose original title omitted the issue reference. Fork heads,
other issue numbers, sync branches and unmerged PRs do not count; a merge before
the issue's latest reopen remains flagged.
If either merged-PR search fails and the other finds no delivery, the issue is
flagged as an unreadable PR search. Verdicts based on partial results are not
cached, including when the available delivery predates a reopen; the next scan
retries the failed lookup even if the issue update timestamp has not changed.

## 📊 Diagram: milestone branch flow

```mermaid
flowchart TD
  D["default"] --> M["milestone/name"]
  M --> PR1["PR1"]
  M --> PR2["PR2"]
  M --> PR3["PR3"]
  PR1 --> M
  PR2 --> M
  PR3 --> M
  M --> TI["📋 Tracking issue created"]
  TI --> Final["✅ Final PR → default"]
  Final --> CI{"CI passes?"}
  CI -- Yes --> D
  CI -- No --> Fix["🔧 Auto-fix CI failures"]
  Fix --> Final
  style D fill:#d4bc7a,stroke:#6b5510,color:#1a1a1a
  style M fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style PR1 fill:#e0a050,stroke:#8b4500,color:#1a1a1a
  style PR2 fill:#e0a050,stroke:#8b4500,color:#1a1a1a
  style PR3 fill:#e0a050,stroke:#8b4500,color:#1a1a1a
  style TI fill:#b8a9c9,stroke:#5a3d7a,color:#1a1a1a
  style Final fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
  style CI fill:#e8d44d,stroke:#8b7500,color:#1a1a1a
  style Fix fill:#e07050,stroke:#8b2500,color:#1a1a1a
```

## 📊 Diagram: milestone branch flow (gitGraph)

The following `gitGraph` diagram shows how milestone issues branch off a shared milestone branch, merge back one at a time, and then — after a tracking issue is created and CI is monitored — a final consolidation PR merges the milestone branch into `Develop`:

```mermaid
gitGraph
    commit id: "Develop"
    branch milestone/oidc
    checkout milestone/oidc
    commit id: "Sync with Develop"
    branch issue-10-discovery
    checkout issue-10-discovery
    commit id: "Issue #10 work"
    checkout milestone/oidc
    merge issue-10-discovery id: "PR #10 merged"
    branch issue-11-validation
    checkout issue-11-validation
    commit id: "Issue #11 work"
    checkout milestone/oidc
    merge issue-11-validation id: "PR #11 merged"
    branch issue-12-tests
    checkout issue-12-tests
    commit id: "Issue #12 work"
    checkout milestone/oidc
    merge issue-12-tests id: "PR #12 merged"
    commit id: "Tracking issue created"
    checkout main
    merge milestone/oidc id: "Final PR to Develop"
    commit id: "CI monitored & fixed"
```

*The `main` line represents `Develop`. Each milestone issue branches from `milestone/<name>`, merges back via PR (one at a time). When all issues are done, a tracking issue is created, the milestone branch merges into `Develop` with a consolidation PR, and the worker monitors CI — automatically fixing any failures (including integration tests that may run for the first time against the default branch).*

## 🔧 CI/integration test failure monitoring

The milestone summary PR (final PR from `milestone/<name>` to default) is monitored for CI and integration test failures, just like any other PR authored by the worker. This is particularly important for milestones because:

- **Integration tests on the default branch:** Some repositories only run integration tests when targeting the default branch. The milestone summary PR is the first time the combined milestone changes are tested against the default branch's CI pipeline.
- **Automatic detection:** `find_failed_ci_checks` scans all open PRs for failed check runs (excluding checks whose failing step is a spelling tool, which are handled separately at priority 1.5). PRs targeting the default branch are prioritised.
- **Automatic remediation:** `work_on_ci_failure` diagnoses and fixes CI failures using Claude, then commits and pushes the fix to the PR branch. Retries are capped at `CI_CHECK_MAX_RETRIES` (default 3) per check run.
- **Priority 1.55:** CI failure remediation runs after spelling fixes (1.5) but before branch updates (1.6), ensuring CI issues on the milestone summary PR are addressed promptly.

If a CI failure cannot be fixed after the maximum number of retries, a comment is posted on the PR and the failure is left for manual investigation.

### ⏸️ Pending dependencies hold the summary PR (Issue #3014)

A green summary PR can still be merging too early: a sub-issue's declared
`Depends on #N` reference may point at work that has not actually reached the
default branch yet. `findPendingMilestoneDependencies()`
([milestone_dependency_hold.ts](../../worker/deno/lib/milestone_dependency_hold.ts))
reads every issue in the milestone (open and closed) and flags a dependency as
**pending** when it is still open, or when it is closed but assigned to a
different milestone that is still open — that work sits on an unmerged
milestone branch, not on the target branch. A dependency inside the same
milestone is ignored, since it assembles in the same PR and an open one is
already caught by the open-children gate above.

`createMilestoneSummaryPr()` runs this check when the summary PR is created,
so the PR body gains a `### ⏸️ Held: pending dependencies` section listing
each pending dependency (or a `### ⏸️ Declared dependencies not verified` note
if the check could not be read), without ever blocking creation. `decideSummaryPrMerge()`
re-checks declared dependencies independently on every merge attempt and scan,
after finding no open children: a pending dependency blocks the merge with
`reason: "pending-dependencies"`, logs a warning listing each "#A depends
on #B" description, and posts one idempotent comment carrying marker
`<!-- milestone-pending-dependencies-merge-block -->`. The PR merges, with no
human action needed, once every pending dependency lands. A cross-milestone
dependency cycle (milestone A's sub-issue depends on B's and vice versa) holds
both summary PRs; a human can still merge one by hand.

### ⚠️ Docs citing issues closed as not planned (Issue #3223)

Milestone sub-PRs merge into the milestone branch on green CI with no
review — review happens once, on the summary PR into the default branch. A
sibling sub-issue can be closed as **not planned** after other sub-issues
already documented its intended work, leaving a doc on the milestone branch
that still describes the dropped work as present.

When `createMilestoneSummaryPr()` raises the summary PR,
`findNotPlannedDocReferences()`
([milestone_not_planned_refs.ts](../../worker/deno/lib/milestone_not_planned_refs.ts))
collects the milestone's issues and their declared `Depends on`/`Blocked by`
issues closed as not planned. A dependency counts when written `#N` or as
`owner/repo#N` naming this repo (matched case-insensitively, Issue #3245); a
dependency in another repo is skipped, not looked up. The
compare diff is read only when at least
one such not-planned issue exists; it then lists each added Markdown line
naming such an issue (`#N` or `owner/repo#N` for this repo) in the PR body.
Markdown files the compare API returns without diff text are listed as not
checked, and a note says so when the response reaches the API's 300-file
cap. A lookup failure swaps in a "not checked" note instead. It never blocks
PR creation and is not re-checked at merge time — rewording each hit is left
to the reviewer of the default-branch PR.

## 🔄 Periodic milestone branch sync

Long-running milestones can drift significantly from the default branch, causing merge conflicts when the final summary PR is created. To prevent this, the worker periodically merges the default branch into active milestone branches at **priority 1.72** in the main event loop — after milestone completion checks (1.7) but before issue refinement (1.75).

### How it works

1. **Milestone detection:** For each configured repo, the worker takes **every open milestone** — except an `idle-task:` one, which never carries a branch (Issue #2125). The closed-issue query that once decided whether work had "started" is gone (Issue #1776): a milestone that has completed nothing still drifts, and it was exactly the branch nobody was watching.
2. **Cadence guard:** One `git rev-parse origin/<default>` per repo, compared against the tip each branch was last **successfully** synced against (`lastSyncedDefaultSha` in `milestone_sync_failures.json`). A branch already carrying that tip is skipped with `default tip unchanged`; anything else syncs on that cycle, which on the default 120-second loop means within two minutes of a push to the default branch. A tip git cannot report is logged and synced — never read as "unchanged".

   ```mermaid
   flowchart TD
       A["Cycle (30 s)"] --> B["git rev-parse origin/&lt;default&gt;<br/>(no API budget)"]
       B --> C{"tip == branch's<br/>lastSyncedDefaultSha?"}
       C -- yes --> S["Skip — default tip unchanged"]
       C -- "no, or unreadable" --> M["Merge the default branch down"]
       M -- success --> R["Record the tip"]
       M -- failure --> W["WARNING, record nothing<br/>→ retried next cycle"]
   ```

3. **Pass order — longest behind first (Issue #2309):** Before a repository's branches are synced, each one's behind count is measured against the default tip just fetched (one `git rev-list --count origin/<milestone>..origin/<default>`) and they are synced behind-count descending, because the branch carrying the most drift is the one most likely to conflict and the one whose conflict is cheapest to settle today. A branch the ledger already records against this tip is level by construction and is not measured at all, so an idle cycle pays nothing for an order it will not use; a branch whose count cannot be read sorts as level and is still synced, only later in the pass. A level branch still takes the cheap cadence path above. The order is decided within each repository's pass, so the cross-repo cursor (Issue #2215) and the per-repo lease (Issue #2030) are untouched.
4. **Branch existence check:** Verifies the milestone branch exists on the remote before attempting sync.
5. **Merge:** Merges the default branch into the milestone branch using `git merge --no-edit`. A clean merge goes through the repository's type check before delivery; a semantic failure in a new merge commit can use the repair rounds described below.
6. **Conflict handling:** If a merge conflict occurs, the worker **triages** it file by file rather than taking one side wholesale (Issue #1559) — see [Conflict triage](#conflict-triage) below. A **modify/delete** conflict — the milestone branch edited a file the default branch deleted — resolves as a **delete**, never by keeping the file (Issue #1048). What the triage cannot decide climbs the rest of the ladder (Issue #1777): the deterministic dependency rules, then the resolution agent. Only a file **every** rung leaves undecided aborts the merge and escalates with both sides prepared, without blocking other work.
7. **Gated branches:** Where a ruleset refuses the direct push, the same merge lands through a `sync/milestone-<name>` PR (Issue #589). That PR merges as a **merge commit, never a squash** (Issue #1048) — see below. Before it force-pushes that branch, the sync reads the remote `sync/milestone-<name>` head: when it already holds the same merge (same tree, same tips) nothing is pushed, so an open sync PR's checks are not restarted for no change; a comparison git cannot answer pushes as before (Issue #3690, see `docs/milestone-sync-overhead.md`).

### Running beside issue work, one host per branch (Issue #2030)

The sync's agent rung takes minutes to an hour. Until Issue #2030 it ran in the sequential pass list, so every issue slot on the host waited for it. It now runs in the **maintenance lane** (Issue #213) beside the issue pool, leasing each repository's shared clone for the duration of that repository's pass so an issue slot never resets the clone mid-merge; a repository a slot already holds is deferred to the next cycle with a log line. The self-heal that runs before the sync leases the same way.

Two hosts used to spend the same rung on the same branch — the sync's attempt ledger is host-local. Before a branch is synced the host now takes a **claim**: a hidden ref `refs/vibe/sync-claims/<milestone-branch>` on the remote (no branch, no PR, no ruleset), pushed with `--force-with-lease` expecting the ref to be absent. A sibling's claim younger than two hours skips the branch this cycle without opening an attempt; an older one belongs to a host that died mid-sync and is taken over, still atomically. The claim is released when the sync concludes. A claim that cannot be read or written is logged and ignored: duplicate work is the cost of a claim outage, a stalled sync is not.

**Every behind branch is offered the agent rung, and a running attempt says so (Issue #2309).** The rung used to be latched to one branch a cycle: whichever branch conflicted first spent it, and every other behind branch was refused a rung the cycle could still have covered. The latch is gone — `grantAgentRun` is asked per branch against the deadline that is actually left, so a second branch is refused only by the 24-minute floor (`DEFAULT_MIN_MS_PER_CONFLICT_ATTEMPT` plus `DEFAULT_CONFLICT_ATTEMPT_OVERHEAD_MS`), and a refused branch concludes `agent deferred: cycle budget` rather than a charged failure. A gate refusal of the resolution is counted, though: a branch the gate has refused `MILESTONE_REFUSAL_CEILING` (3) cycles in a row is charged on the next refusal, as a failure that spends the whole budget and climbs to the hand-off (Issue #4328). A cycle-budget deferral is not counted as a refusal and never climbs (Issue #4517), and it advances neither the ledger's `count` nor its `resolverDeclines`, which the resolver recovery ladder reads. Other non-climbing failures — an outage, a non-conflict git failure, a ruleset push rejection or a cargo-budget withhold — advance `count` but not `resolverDeclines`. The first agent decline after any number of deferrals is attempt 1 of 3: the branch is retried each cycle, the sweep's log line says it is waiting, and it runs on a cycle with the runway. When a branch genuinely **enters** the rung, the worker logs one line and posts one comment on the milestone's escalation target naming the host and the ISO start time, keyed on the ledger's `attemptOpenedAt` so one opened attempt is announced once; a merge the deterministic rules settle announces nothing. The lock and the claim ref below are still the duplicate-work guard — the announcement is a record, not a claim.

And because a sibling may still land the same sync while this host is resolving it, the sync re-fetches the milestone branch **right before** the gate and push: if the default tip is already an ancestor of the remote branch, the local merge is discarded, the remote branch adopted, and the outcome is a success with nothing pushed.

### Conflict triage

A conflicted sync used to have two moves, and both were wrong: taking the
default branch's side wholesale is a decision nobody made, and handing the
whole merge to a human asks a person to choose between two changes they did not
write. Since Issue #1559 the worker decides what is mechanical and escalates
only what is not.

```mermaid
flowchart TD
    A["main → milestone/* merge conflicts"] --> B{"For each conflicted file"}
    B --> T{"Test file?"}
    T -- yes --> U{"One side already keeps<br/>every case and every line<br/>of the other?"}
    U -- yes --> K["Take that side"]
    U -- no --> M["Union merge: keep both sides' hunks"]
    M --> N{"Every case on<br/>both sides survived?"}
    N -- yes --> K
    N -- no --> H["Escalate — coverage would drop"]
    T -- no --> F{"One side keeps every<br/>line of the other?"}
    F -- yes --> K
    F -- no --> D{"Both sides cite the<br/>same Fixes #NNNN?"}
    D -- yes --> E{"One side's cases for<br/>that issue a superset?"}
    E -- yes --> K
    E -- no --> H
    D -- no --> H
    K --> G{"Any file still undecided?"}
    H --> RU{"Dependency rules?"}
    RU -- decided --> G
    RU -- "left over" --> PT{"Ported? The other branch's<br/>history carries this side's<br/>exact version of the file"}
    PT -- "yes: take the side that contains the other" --> G
    PT -- "neither history does" --> AG{"Resolution agent?"}
    AG -- decided --> G
    AG -- "fails or aborts" --> G
    G -- yes --> X["Abort the merge — nothing pushed —<br/>escalate naming the failed rung, with both<br/>sides' exports, test names and the difference"]
    G -- no --> V["Commit each file's rung, then verify:<br/>the Issue #974 type check +<br/>check:manifests + the unit suite"]
    V -- green --> P["Push"]
    V -- "unreachable module host (Issues #4422, #4441)" --> PU["Push, suiteLeftToCi or checkLeftToCi<br/>names what did not run"]
    V -- red or unverifiable --> R["Roll back to the pre-merge commit<br/>and escalate with both halves<br/>(cargo-only merge-only cycle, Issue #4326:<br/>pushed UNGATED, CI builds it;<br/>a mixed tree's red Deno check still rolls back)"]
```

Three rules decide a file, and one rule outranks all of them:

1. **One side subsumes the other** — every line of the smaller side survives in
   the larger, so the larger is taken and nothing is lost. Checked first,
   because it needs no evidence about either side's tests.
2. **The same fix landed twice** — both sides' commits touching the file cite
   the same `Fixes #NNNN`, or carry this fleet's own `(Issue #N)` **subject**
   stamp. The side whose test cases *for that issue* are a superset is kept,
   and the reason names what was dropped. Cases written for other issues do not
   count: pooling them compares two populations dominated by unrelated churn.
   Where neither side wrote a case for the fix, or the evidence could not be
   read, nothing is decided — the file escalates rather than being resolved on
   no evidence.
3. **Two designs for the same problem** — neither side contains the other, so
   the triage decides nothing and the file climbs to the next rung.

**The ported rung (Issue #2023).** Between the dependency rules and the agent sits a rung that asks history instead of reading hunks. On 2026-09-12 the agent rung spent 44 minutes and 800 tool calls on a ninety-file conflict — twenty-five add/add pairs across whole directories — merging the default branch into a milestone whose content had already reached that default branch through another milestone's squash. The three-way merge saw two branches editing every file from an ancient base; the hunks had no answer, but history did. For each conflicted path the rung checks whether the **default branch's history ever carried the milestone's exact current version** of that file (`git log --find-object=<blob>`, byte for byte). If it did, the default branch absorbed the milestone's version and has since moved on, so its version contains the milestone's and is taken. Symmetrically, if the milestone's history carried the default branch's exact version, the milestone moved on and its version is taken. Neither is a side-pick: the side kept provably contains the other, and the merge commit records `ported: '<default>' already carried this exact version at <sha> and moved on` per file. A path neither history explains is left for the agent, narrowed to exactly those paths, so the rung can never make an outcome worse than today's. The conflict's shape (files, add/add pairs, directories) is logged once as `wrong-base shape` when it exceeds twenty files or add/add pairs in more than one directory, so the sync's report can say what it was looking at.

**The rest of the ladder (Issue #1777).** What the triage cannot decide is not
a human's problem yet. The sync climbs the same two rungs the PR merge-conflict
pass climbs, in the very clone the merge conflicted in:

1. **The dependency rules** — a lock file or a manifest bumped on both sides
   needs no judgement, so it never costs a model run.
2. **The resolution agent** — asked only about the paths the rules deferred,
   and required to resolve *and stage* them, exactly as the PR pass requires.

**One writer of the merge commit (Issue #1964).** The agent stages; the
worker's final-mile commit writes the merge, so the commit message always
carries the rung that settled each file. An agent that commits the merge
anyway is **tolerated, not punished**: before the plan is applied, the sync
reads the merge state, and a HEAD that is already the merge of the branch's
pre-merge commit and the default branch's tip keeps its commit and has its
message rewritten. Three guards bound that tolerance, and each resets the
branch to its pre-merge commit rather than pushing:

- **The safety gate still runs.** The index gate saw nothing to inspect, so
  the adopted commit's own changed paths are classified instead — a `.env`, a
  credential file or a stray `.heartbeat_*` refuses the adoption.
- **The triage's sides are taken before any rung runs (Issue #2006).** The
  agent rung stages the whole working tree when the agent is done, and that
  `git add -A` used to stage the triage's still-unmerged paths too — markers
  and all — so their side could no longer be taken and the whole resolution,
  agent work included, was refused. Staging the sides first means a rung that
  commits the merge commits them too, and the adopted commit is judged on its
  safety alone.
- **A state that could not be read resets nothing.** "No merge in progress" is
  only believed when git says so determinately; a timeout or a broken
  repository fails loudly with the branch untouched.

A merge that is determinately neither in progress nor committed — an agent
that aborted it, or committed something else — fails **by name**, rather than
as an unexplained `git commit` exit 1.

Every git failure on the sync path quotes git's **stdout as well as its
stderr**, because `git commit` explains "nothing to commit, working tree
clean" on stdout, and a push that fails for anything but a repository rule is
now a **failed sync** rather than a note on a success. The second-occurrence
escalation Issue #1964 added for an identical repeated reason was removed by
Issue #2311: a conflict is answered by the three-run budget, the roll-back and
the `merge-fallback` flag (none when every run's check failed, then passed on
the same tree, refusals earlier in the streak included, Issue #6334), and a
**non-conflict** failure escalates on the ordinary streak threshold.

Only a file every rung leaves undecided aborts the merge, and the refusal then
names the rung that failed (`agent: …`). It charges one of the branch's three
runs and reaches no human (Issue #2311) — the third spent run hands the branch
on: a rebuild when a roll-back was already spent on it, otherwise the roll-back
and its `merge-fallback` flag (Issue #4328; no flag for an unreproduced fallback,
Issue #6334). An agent run that stops with work
left gets one continuation run in the same clone (Issue #5806), over only the
paths still unmerged or still holding markers, when it settled at least one of
its paths or was cut short (for example at its turn limit); a run that timed
out or returned an error gets none, nor does one that settled nothing and
exited normally. It is part of the same attempt, draws on what is left of the
same agent grant and is refused under 120 s. An agent that fails, is ended by
the worker, or still leaves a path unmerged or a conflict marker behind is a
failed rung: nothing is pushed and the branch stands exactly at its pre-merge
commit. The charged reason names the cause —
`the conflict resolver declined (<cause>)`, for example
`(the agent hit its turn limit)` or `(the agent left files unresolved)` — and
stays bare when there is none. The escalation carries the preparation: what
each side exports, what each side tests, and which cases exist on one side
only. Each file that *was* settled carries the rung that settled it —
`triage: <case>`, `rule: <reason>` or `agent` — on the merge commit, in the
sync's log line and in the report comment.

**No resolution may reduce test coverage.** A conflicted test file is resolved
by taking a side only when that side already keeps every case *and* every line
of the other. Otherwise the file is merged as a **union** — both sides' hunks
kept — and the result is checked case by case before it is staged: a union that
would lose a case escalates instead. Equal case names are not enough to take a
side, because an assertion changed inside a case with the same name is a silent
loss.

**A clean textual merge can still need a repair (Issue #5530).** When the
repository's type check rejects a new merge commit, the sync offers the existing
agent rung up to two repair rounds, carrying the failing command, diagnostic
output and merged commit subjects. Each edited tree must pass the fuller
resolution verification below before the repair is folded into the merge commit
and delivered. A persistent failure resets the local branch and remains a
charged merge-gate refusal. An unavailable agent or exhausted repair grant
leaves the tree refused. An initial infrastructure refusal keeps its cause and
buys no repair; a fast-forward failure is also refused without amending the
default branch's existing commit. Passing and initially skipped clean-merge
checks keep their existing delivery behaviour. Repair-mode prompts describe
the committed merge and an empty conflict list as a verification repair. The
gate keeps the last 40 lines of a check's output. Each run of Deno's
`Download https://…` progress lines is first collapsed into one
`[N Deno module download line(s) omitted]` line, so a cold module cache cannot
push the failing test's report out of the record or the repair prompt
(Issue #5637).

**Every automatic resolution is verified before it is pushed.** The merged tree
must pass the repository's own Issue #974 type check, its `check:manifests`
task and its unit suite (`test:unit`, else `test`, else `cargo test`, else the
repository's own `./quality.sh` — Issue #2388), inside a single 15-minute
budget that starts once the type check has passed, so the sync cannot block
the event loop. The type check has its own limit: 300 s for a Deno project and
900 s for a Cargo project (Issue #4787). A red tree is reset to the
pre-merge commit and escalated — with both halves: what the verification said
*and* both sides prepared. A tree with no type check or no unit suite is
*unverifiable*, and a resolution that cannot be verified is not a resolution —
it is refused the same way. The one exception is a tree with no Deno or Cargo
project at all (a Node repository, say) that carries the repository's own
`quality.sh`: there is no type check to run, so that script is the whole
verification inside the same budget (Issue #5731). A pass lets the resolution
be pushed; the gate's own `passed` detail notes that no Issue #974 type check
ran, but the sync note, the resolution commit message and the conflict comment
do not carry that note, so they read like any other verified resolution. A
failure refuses it with the script's output. A script left to CI because the
gate account was unavailable leaves the tree `skipped`; a script that could
not be run, or did not finish within the budget, is `failed`
(`check-could-not-run` or `check-timed-out`). All of them are refused. A
Deno or Cargo project whose type check was skipped is not rescued by
`quality.sh`.

Deno tasks are discovered in string form or object form when the object has a
non-empty `command`; descriptions do not affect discovery. Dependencies-only
tasks are excluded from discovery, although Deno runs their dependencies when
the task is invoked. An object-form `check` task with dependencies is still the
repository's type check, but retains the checkout write probe because a
dependency may write project files.

There are two exceptions, and each names what went
unchecked. The first is a merge-only cycle (Issue #4326) on a cargo-only tree:
when the host cannot afford the cargo build, a resolution is pushed with the
`UNGATED` note and the milestone PR's CI builds it. The second (Issue #4422)
covers a Deno task whose remote module host, or npm registry, this host cannot
reach, in the resolution gate's tasks and, under the condition below, in the
Issue #974 type check. When a Deno task fails because this host cannot reach a
remote module host or npm registry, deno prints a failure header followed by a
connection-class cause such as `error sending request for url`, `unsuccessful
tunnel` or `dns error`. The header is `error: Import '<url>' failed.`, `error:
Failed caching npm package '<spec>'`, or `error: Failed loading <url> for
package "<name>"` (Issue #4848); the cause must follow it, and ANSI colour in
the output does not stop the match. A line whose escape byte was already
stripped upstream, leaving bare `[0m`-style remnants, has them ignored wherever
they sit in the line, so the header still matches (Issue #4853). The task is neither counted as passed nor
repaired. Every other task still runs, so a real failure elsewhere still refuses
the resolution. A
404, a certificate, a checksum or a type error is an ordinary failure and is
refused. `quality.sh` is never substituted for an unreachable unit suite. The
resolution lands with the outcome `suiteLeftToCi`. The push note is `TESTS LEFT
TO CI:`, naming the task and the cause, unless the type check was also left to
CI: the note then starts `CHECK LEFT TO CI:` and its detail names the task too.
`gateThenPushMilestoneBranch` picks the first label that applies, in the order
`UNGATED:`, `CHECK LEFT TO CI:`, `TESTS LEFT TO CI:`, `CARGO SKIPPED:`. The
report says that task did not run and that the milestone PR's CI runs it. A Deno type check that cannot fetch its remote modules is left to
CI only when another project's check passed: the outcome is then
`checkLeftToCi`, the push note starts `CHECK LEFT TO CI:`, and the report says
the type check did not fully run (Issue #4444). A tree where nothing else was
checked is `skipped`, and the resolution is refused. A Deno-only tree and a
mixed tree keep their Deno checks and suites and are rolled back when red,
except for that unreachable-module case. A mixed
tree whose Deno half passed notes that cargo was left to CI; the report does not
claim the cargo half passed.

### A conflict is reported only once the landing is confirmed

A push this host believes succeeded can still lose the race — a sibling
host's own sync, or a ruleset routing the same merge through a
`sync/milestone-*` PR — so the sync re-reads the milestone branch's tip
(`resolveBranchTips`) before it posts anything (Issue #2998). `confirmSyncLanding`
in [milestone_sync_landing.ts](../../worker/deno/lib/milestone_sync_landing.ts)
accepts the landing when the current tip **equals or contains** the merge
commit (via a GitHub compare), or when an open sync PR's head already holds
it, and only then does
`escalateSyncConflict` post the report — saying the merge **landed on
`<branch>` at `<sha>`**, or **is in sync PR #N**, never that it "was pushed".
Anything else — a tip that still sits before the merge, a sync that recorded
no merge SHA at all, or a tip that could not be read — is not confirmed: no
report is posted, a `WARNING` names both the expected merge SHA and the
observed tip SHA, and `recordSyncFailure` records the attempt against the
failure streak in `milestone_sync_failures.json` while the open
conflict-attempt ledger entry itself concludes `not-charged` — an unreadable
tip is never read as a success. The cycle counts the branch as **failed**,
not synced. With an open PR on the milestone branch, the attempt is still
charged to that PR as a failed `pass="sync"` marker (Issue #2998); with no
open PR it concludes the local ledger attempt `not-charged` as above.

```mermaid
flowchart TD
    A["Merge pushed"] --> B["resolveBranchTips:<br/>re-read the milestone tip"]
    B --> C{"tip equals, or<br/>contains, the merge?"}
    C -- yes --> D["Report: landed on<br/>&lt;branch&gt; at &lt;sha&gt;"]
    C -- no --> E{"open sync PR's head<br/>already holds it?"}
    E -- yes --> F["Report: in sync PR #N"]
    E -- "no, or unreadable" --> G["No report — WARNING names expected<br/>vs observed SHA; streak failure<br/>recorded, counted as failed; charged<br/>to an open PR as failed pass=sync,<br/>else ledger attempt not-charged"]
```

### Every sync says where its minutes went

The sync merge runs the same ladder the PR path does, and it can take just as
long. Issue #2308 gives each conflicting sync that lands the wall-clock
seconds of its stages — `deepen`, `rules`, `agent`, `gate`, `push` — and the
host it ran on, rendered as one line at the bottom of the sync report comment
(both the "resolved a conflict automatically" notice and the older
check-what-was-overwritten report) and emitted as one structured log record
with the same fields:

```text
Timings (host `mel-01`): deepen 2s · rules 1s · agent 212s · gate 94s · push 5s
```

A repair round runs the resolution agent from inside the verification, and
those minutes are counted as `agent`, not as `gate` — the gate's own slices
either side of the repair accumulate into one `gate` entry. A stage started
and never stopped renders as `unfinished` rather than vanishing from the line.

A clean merge reaching its gate and delivery path emits a timings log record
too, including when its gate refuses delivery; repair time belongs to `agent`.
A sync that refuses or escalates emits the same log record. It posts no
"resolved a conflict automatically" notice to carry the line, but it spent the
same minutes, and a twenty-minute sync that concluded in a refusal is exactly
the attempt the breakdown was built to explain.

### The sync must record the default branch as an ancestor

A squashed sync applies the default branch's *content* under a single-parent
commit, so the default branch is **not an ancestor** of the milestone branch.
Every later merge then computes its merge base from before the sync, and a
deletion the default branch made in the meantime returns as a modify/delete
conflict instead of a deletion. On `milestone/863` that revived 1984 lines of a
deliberately-removed subsystem, and it surfaced only because the resurrected
test tripped an unrelated gate.

```mermaid
gitGraph
    commit id: "shared base"
    branch milestone/863
    checkout main
    commit id: "delete subsystem"
    checkout milestone/863
    merge main id: "sync (merge commit)"
    commit id: "milestone work"
    checkout main
    commit id: "more main work"
    checkout milestone/863
    merge main id: "later merge — deletion is history"
```

Two things hold this in place:

- **The sync PR merges as a merge commit.** `mergeMethodFlagForHead` in
  `worker/deno/lib/milestone_sync_pr.ts` returns `--merge` for a
  `sync/milestone-*` head that lives in this repository, and `--squash` for
  everything else, and every auto-merge and direct-merge path routes through
  it. A milestone-fix head is the exception to that default: its callers pick
  the method with `milestoneFixMergeMethod` instead (next bullet). A fork names
  its own branches, so a cross-repository head cannot claim the merge-commit
  deviation by its name (Issue #1249); when one tries, the squash is announced
  rather than silent. This needs **merge
  commits to be permitted on the repository** (Settings → Pull Requests →
  Allow merge commits). Where they are not, the sync is armed as a squash with
  a warning naming the setting, and the check below is what catches the
  consequence.
- **A milestone-fix PR merges as a merge commit when its head merges the
  default branch** (Issue #3596). `milestoneFixMergeMethod` in
  `worker/deno/lib/milestone_fix_pr.ts` reads the default branch, the fix
  head's merge base with it, and whether that merge base is already in the
  milestone branch. When `compare` reports `ahead` or `diverged` (the merge
  base is not in the milestone branch yet), the PR merges with `--merge`; when
  it reports `identical` or `behind`, the PR squashes; any other status is an
  unreadable method (below), never a squash. Creation arming has no
  same-repository check, because the worker pushed the branch itself. The
  Auto-Merge sweep and the direct merge apply the rule only to same-repository
  heads, so a fork's fix-shaped head still squashes as before. Where merge
  commits are forbidden the fix PR is refused, never downgraded: at creation
  with a warning and a PR comment; on the sweep with a logged warning and a
  failed result; in the direct merge with an error. Each names the setting
  (Settings → Pull Requests → Allow merge commits). An unreadable method fails
  closed: at creation the PR is not armed, with a warning and a PR comment; the
  sweep returns a failed result and re-reads next scan; the direct merge is
  refused with an error and retried on the next maintenance scan.
- **A resurrection is detected directly.** The `check-resurrected-files`
  command fails when a branch carries a file the default branch deleted and
  whose deleting commit is already in the branch's ancestry:

  ```bash
  deno run --allow-read --allow-env --allow-run worker/deno/mod.ts \
    check-resurrected-files --repo-dir . --branch HEAD --default-branch origin/main
  ```

  The `milestone-resurrection` job in `.github/workflows/validate-scripts.yml`
  runs it on every PR into a `milestone/*` branch and on the milestone →
  default-branch rollup PR, naming each file and the commit that deleted it.
  A file that is new on the milestone branch and was never on the default
  branch is not reported, and neither is a branch that is merely behind the
  deletion — only a branch that has the deleting commit in its ancestry and
  the file still in its tree.

### Configuration

| Option | Default | Description |
|--------|---------|-------------|
| `sync_milestone_branches` | `true` | Enable or disable periodic milestone branch sync |

To disable milestone branch sync entirely, set `sync_milestone_branches: false` in `.config.json`.

`milestone_sync_cooldown_seconds` was retired by Issue #1776 — the cadence is the default-branch tip, not a clock. A `.config.json` still carrying the key loads normally and reports it once as an unknown key.

### Design notes

- The sync is **best-effort** — failures are logged but do not block the main event loop or prevent other work.
- The cadence state is the `lastSyncedDefaultSha` in `milestone_sync_failures.json`, so it survives a worker restart — there is no in-memory cooldown to lose (Issue #1776).
- Only a **successful** sync records the tip, so a failed sync is retried on the next cycle rather than waited out — there is no wait between a branch's three conflict attempts (Issue #2305), and the budget itself is what bounds the retrying.
- A branch's conflict budget is **three concluded failures** (`CONFLICT_RESOLUTION_BUDGET`, raised from two under Issue #2996), the same constant a conflicting PR spends, and the third spent failure hands the branch on rather than to a fourth merge — to a rebuild first when a roll-back was already spent on it, otherwise to the roll-back (Issue #4328). A gate-refused cycle (not charged) is counted in `refusedCycles` and spends nothing; the fourth consecutive one is charged, so a branch whose resolution the gate refuses every cycle cannot be retried for ever (Issues #4328, #4517). A cycle-budget deferral (`agent deferred: cycle budget`) is not counted and never climbs: the branch waits for a cycle with the runway (Issue #4517). A cargo-budget withhold is likewise not counted in `refusedCycles` and never climbs; the branch waits for disk (Issue #4588). An attempt this host opened and never concluded reads as `disrupted` on the next cycle and is charged nothing; while it is open, and while the budget is spent, the claim scan skips that milestone's issues rather than claiming a child that could only defer. This ledger stays host-local and paces itself with no wait between attempts, as it always has; the 2-hour owner-check spacing Issue #2996 adds applies only to the PR scan's own shared tally (see [the merge-conflict workflow](merge-conflicts.md#-the-shared-three-attempt-budget-and-the-owner-check-window)).
- **A branch that heads an open PR spends that PR's budget instead** (Issue #2998). When the milestone branch is the head of an open milestone → default-branch PR, `readMilestoneHeadPr` in [milestone_sync_pr_budget.ts](../../worker/deno/lib/milestone_sync_pr_budget.ts) reads the shared `CONFLICT_RESOLUTION_BUDGET` from that PR's own trusted marker comments, and each conflict attempt posts one `pass="sync"` attempt marker plus its conclusion on the PR — `resolved` (tagged with the landed merge SHA) on a confirmed landing, `failed` on a charged failure, and `failed` again on an unconfirmed landing (the merge's landing on the milestone tip could not be confirmed); a not-charged or disrupted outcome posts nothing. Two prior failed markers on the PR leave exactly one attempt; a spent PR budget skips the sync (logged `WARNING`). There is **no** #2311-style re-arm for the PR budget — only a `resolved` marker resets the PR's tally — and, with a head PR, the roll-back on a spent budget is decided by the PR tally rather than the local ledger (the rebuild-first choice reads this ledger's roll-back counts, Issue #4328). A milestone branch with **no** open PR — or one whose PR or comments could not be read, logged as a warning — falls back to the host-local ledger above (Issue #2919).
- A merge that conflicts is triaged on that cycle and reported — naming the conflicting files, what was decided about each and both sides' commits — rather than surfacing at rollup time. A clean merge raises nothing.
- **A spent budget is handed off, and a roll-back files one `merge-fallback` flag** (Issues #2311, #4328). The hand-off is one place, reached from the same-cycle failure and from the skip site of a branch with no open PR, so a budget the child run's pre-cut sync spent is handed off too rather than skipped for ever. Once a roll-back has been spent on a branch (`rollbacks` or `rollbackFailures` above zero, both lifetime counts), every later spent budget on it is offered a **rebuild** first: the branch is rebuilt from its base tip, its merged sub-PRs are replayed in merge order (less the ones the earlier roll-back reverted, below), the rebuilt tree is recorded as a `merge -s ours` descendant of the milestone tip, so it reaches the branch as a fast-forward: a plain push, or a sync PR armed as a merge commit when a ruleset refuses that push. Never forced. A sub-PR that does not replay is skipped and its issue re-queued. The sub-PRs the earlier roll-back reverted (`revertedPrs`) are not replayed at all, since their issues are already re-queued for a redo. The rebuilt tree is run through the sync's own merge gate before it is delivered; a tree the gate refuses is a failed rebuild (step `milestone-gate`) that pushes and re-queues nothing, and a sweep with no gate wired does not rebuild. A rebuild that succeeds resets the ledger and counts `rebuilds`; one that fails falls through to the roll-back, and a rebuild with no escalation target to post to logs its notice instead. Both roll-back outcomes file or append the flag in VibeCoder as a worker failure (Issue #4456) — the roll-back that merged cleanly and the one that could not — and the roll-back notice on the escalation target links it as `stSoftwareAU/VibeCoder#N`. The exception (Issue #6334): when every run found that the check failed, then passed on the same tree (refusals earlier in the streak count too), no flag is filed or appended, the incident goes to the host's self-heal log, and the notice says so. The flag names both spent runs (host, stage timings and what each made of the conflict), the conflicted files, how far behind the branch had fallen and what was reverted; a field nothing recorded renders as `not recorded`. Both the ladder's roll-back rung and the spent-budget hand-off fill the behind-by count and behind-since date the same way (Issue #4521): a lone milestone branch, which the pass never measures, is measured at the fallback, and a branch that never synced bounds the behind-since compare with the branch itself.
- **No conflict outcome applies `needs-human` or asks anyone anything.** A roll-back that could not merge posts the notice and stops; it records the default tip it answered for, and when the default branch moves past that tip the branch is offered its three runs again. The repeated-identical-failure escalation of Issue #1964 went with it; the streak escalation (`MILESTONE_SYNC_ESCALATION_THRESHOLD`) survives only for a **non-conflict** failure — a fetch, a push or an ordinary git error.
- The filing emits a `fallback_flagged` self-heal event carrying the flag's issue number. A `sync_failed` event with a roll-back and neither `fallback_flagged` nor an unreproduced fallback (`merge_fallback` / `unreproduced_fallback` in the self-heal log, every run intermittent, Issue #6334) beside it means the record was not written. A rebuild emits `rebuilt` on success (with its replayed and skipped counts) and, when it fails and the roll-back follows, `rebuild_failed`; neither files the flag.
- This complements (syncing before each feature branch creation) by proactively keeping milestone branches current between issues.

The ladder after the agent rung is bounded, so a failing branch, or a branch whose resolution the gate keeps refusing, is not retried for ever (Issues #4328, #4517). A gate refusal that repeats reaches the same hand-off as a charged failure once it hits the ceiling, a cycle-budget deferral waits for a cycle with the runway instead, a spent budget is rebuilt first when a roll-back was already spent on the branch, and a roll-back that could not merge is re-armed when the default tip moves:

```mermaid
flowchart TD
    A["Gate refused the resolution this cycle"] --> C{"Already refused three cycles<br/>in a row? (refusal ceiling)"}
    C -- "no" --> R["refusedCycles + 1<br/>not charged"]
    R --> W["Due again next cycle"]
    C -- "yes" --> X["Charged as failed —<br/>budget spent"]
    D["agent deferred: cycle budget<br/>(too little of the cycle left)"] --> DW["Not counted, never climbs:<br/>waits for a cycle with the runway (Issue #4517)"]
    F["Conflict failed and charged"] --> S{"Budget spent?<br/>(three charged failures)"}
    S -- "no" --> W
    S -- "yes" --> X
    X --> H{"Roll-back already spent<br/>on the branch?"}
    H -- "yes" --> B["Rebuild from base tip,<br/>replay merged sub-PRs"]
    B -- "rebuilt" --> OK["Ledger reset,<br/>rebuilds + 1"]
    B -- "rebuild failed" --> RB["Roll-back"]
    H -- "no" --> RB
    RB -- "merged" --> OK2["Ledger reset,<br/>rollbacks + 1"]
    RB -- "could not merge" --> WT["Waits until the default tip moves,<br/>then re-armed"]
```

### Which PRs the self-heal may retarget (Issue #2022)

The milestone **self-heal** (Issue #3912) runs just before the sync. It recreates a milestone branch that was deleted while the milestone still had open children, and it retargets an open child PR that is still based on the default branch at the milestone branch, with one explanatory comment.

The retarget is allowed only for a PR the fleet itself raised. Admission requires **both** signals, checked in [`milestone_branch_self_heal.ts`](../../worker/deno/lib/milestone_branch_self_heal.ts) `isFleetRaisedPr`:

- the PR's author is one of the fleet's logins (`service_accounts` / `fleet_pr_authors`, the same maintenance set every PR scan uses); and
- the PR body carries the worker's own marker (`<!-- vibe-worker-issue-N -->`), which every PR the worker raises has.

A branch named `issue-<n>-…` is not evidence — people use that shape too — and neither is the author on its own. A PR that fails the test is left exactly as its author raised it: no base change, no comment, no label, one log line saying why. If the fleet identity cannot be resolved, nothing is retargeted that cycle.

A fleet PR is also **not** retargeted when merging its head onto the milestone branch would conflict. The worker dry-runs the merge in its clone (`git merge-tree --write-tree`) first; a conflicting result leaves the PR where it is, and a dry run that cannot answer allows the retarget as before and says so. The pass exists to stop work landing outside the milestone, not to manufacture conflicts for the merge-conflict lane to spend an hour on.

### Milestone-fix PRs only target their milestone branch (Issue #3433)

A milestone-fix PR (`milestone-fix/<milestone>/pr-<N>-…`) is raised into its milestone branch to deliver a fix to the milestone's final PR #N. Its diff against the default branch is the whole milestone, so it must only ever target that milestone branch. Its merge method follows its head: a merge commit when the head merges the default branch, so the default branch stays an ancestor (see [the sync rule](#the-sync-must-record-the-default-branch-as-an-ancestor)).

- **The fleet never moves a PR off a milestone branch.** `spawnGh` (the worker's single `gh` chokepoint, [`gh_spawn.ts`](../../worker/deno/lib/gh_spawn.ts)) reads the PR's head and base before any base change and refuses, with `[SECURITY] [PR_BASE_CHANGE_REFUSED]`, moving a `milestone-fix/**` head to anything but its own milestone branch, or any other PR off a `milestone/**` base onto a non-milestone branch. An unreadable PR fails closed. The coding agent's `gh` guard refuses every base change outright (`gh pr edit --base`, `-B`, REST `PATCH` or `POST …/pulls/N` (or `repositories/<id>/pulls/N`) with `base`, including `gh api`'s default POST when a field is given without `-X`, and any GraphQL request (`graphql`, `/graphql` or the absolute `api.github.com/graphql` URL) that may carry an `updatePullRequest` mutation, including a document read from a file or stdin that cannot be read, and an `--input` JSON body that spells the name with `\uXXXX` escapes), whether or not the write-repo allowlist is active.

  The REST base-change guard splits the endpoint path on literal `/` before
  decoding each segment on its own, because GitHub's router treats an encoded
  slash (`%2F`) as part of the PR-number segment. It reads the PR number as
  the decoded segment's leading digits after any whitespace, so `%2012`,
  `12%2F`, `12%2Fcomments`, `12.json` and `12;x` all name PR 12, on both
  repository routes. Malformed percent-encoding, and a base change whose
  number segment has no readable number, fail closed. Literal child routes
  such as `pulls/N/comments` are not PR base-change requests.

- **A closed route closes the PR and redoes its issue** when the milestone is closed, or a rollup has merged with no open rollup after it and no open work. The arming path (`decideMilestoneBaseMerge` in `milestone_children_gate.ts`) decides this from the milestone state and its open children. It does not read the branch compare, so a file diff does not keep the route open. The PR is never merged into that branch and never retargeted; auto-merge is disarmed (best effort), then `abandonAndRestart` closes it and re-queues its originating issue, so the work comes back against the base its milestone now routes to — it is never left on hold for a human (Issue #4304). An abandon that does not happen is logged and tried again next scan (result `held_route_closed`, returned by the arming path in `pr_auto_merge.ts`).
- **An open milestone whose rollup has merged gets a fresh rollup** from the milestone branch once that branch has something new to carry (Issue #4175). When it already has, the worker opens that rollup first and then arms the child onto the milestone branch. The fresh rollup is the milestone's review. A milestone-fix pull request is not moved onto the default branch. A branch has nothing new to carry when it is not ahead of the default branch, when the branch compare lists no changed files, or when its head is still the head the merged rollup landed. The head is what decides after a squash merge, because the compare still lists the files the squash landed (Issue #4514). The test is the same whether or not a child is open: an open child is work to do, not proof that the branch holds any of it (Issue #6310). A compare that omits its file list is not read as empty. The fresh rollup's body says the milestone still has open work when it has, and otherwise that the branch has changes the default branch does not have.
- **When the branch has nothing new to carry, the child is landed by the ordinary merge path.** A base with no required checks uses the gated direct merge (green, current, and a settled head). A protected base is armed with auto-merge. The merge method is the one that path already chooses, so a repository that refuses merge commits takes a squash instead of being refused on every scan. The child merges into the milestone branch. The rollup from that branch to the default branch is opened only after the merge has landed. On a protected base the arming pass returns while GitHub still holds the merge; the next scan that sees the merged pull request opens the rollup when the milestone branch has something new to carry and no rollup is open, even when that pull request is no longer open and even when it was the last child pull request. A gate that defers leaves the child unmerged and its issue untouched. If the merge has landed and the rollup cannot be opened, the child's milestone issue is reopened and the failure is reported.
- **A merged rollup with nothing new to carry and no open work stays closed.** The fresh-rollup check (`restoreClosedMilestoneRoute`) then leaves the route closed, and milestone completion (`hasNothingToMerge`) does not raise another summary. A file diff still does not count the merged rollup as the existing summary.
- **The milestone sync does not open a sync pull request** into a branch with no open rollup. That covers a closed milestone, and a merged rollup whose branch has nothing new to carry, with or without an open child. On a milestone branch whose rules refuse a direct push, the branch then stays behind the default branch until a child lands. Catching the branch up is not how such a child reaches a rollup.
- **Auto-merge follows the base.** On every Auto-Merge sweep pass, before any arming or branch update, the worker re-reads each listed fleet PR's base (one GraphQL read: default branch, head, base, `autoMergeRequest`, latest base-change event; [`pr_base_integrity.ts`](../../worker/deno/lib/pr_base_integrity.ts)). An unarmed, non-fix PR on a milestone base skips the read, as there is nothing to disarm. A PR labelled `needs-human` is skipped before the read (Issue #6122). The read then decides, in order:
  - a PR whose head is `milestone-fix/**` and whose base is not a `milestone/**` branch is disarmed and never armed there; a `[MILESTONE_FIX_RETARGETED]` warning is logged;
  - a PR moved onto the default branch after it was opened is disarmed. A milestone sync PR is excluded: the Issue #1967 close path handles it;
  - an armed PR whose base changed after it was armed is disarmed and re-evaluated on the same pass, so the normal arming path decides afresh for its current base. If the disarm fails, the PR is held with `deferred` instead and is re-checked next pass.

  Neither of the first two is held for a human (Issue #4304). The PR is moved back onto the base it was opened against — the milestone branch named by its latest base-change event, which the base-change guard allows — with one comment (marker-deduplicated; a failed comment is logged), and returns `deferred` so the next pass arms it there. When there is no such base to return to (the PR was opened off a milestone branch, the old base has been deleted, or the move back is refused), `abandonAndRestart` closes it and re-queues its originating issue.

  A closed-and-redone PR returns `held_base_retargeted`. An unreadable PR (or a failed disarm in the third case) returns `deferred` and is not armed that pass (it fails closed and is re-read next pass). The arming path in `pr_auto_merge.ts` also returns `held_base_retargeted` for a `milestone-fix/**` PR on a non-milestone base. The sweep lists fleet-authored PRs only, so a human's PR is never checked. Comments are de-duplicated by marker among fleet-authored comments.
- **Human retargets are untouched.** A human's retarget of a PR the fleet did not raise is left alone; the Issue #2022 rule above still applies to the self-heal.

## 🏷️ Issue ordering within milestones

By default, issues within a milestone are processed oldest-first (by creation date). You can override this order using **priority labels** to control which milestone issue the worker picks next.

These `priority-high`/`priority-low` labels order issues **within a single milestone only**; they are independent of the cross-repo discovery tiers (`top-priority` > `work-on` > `low-priority` > `idle-task`) that decide which issue is picked across the whole queue. The discovery tiers are the canonical reference — see [Issue selection priority](issue-processing.md#-issue-selection-priority).

**Finish a started milestone before starting another** (Issue #2009): when an open milestone already has closed children and every leftover is fleet-viable, that leftover is selected after `top-priority` and **before** any `work-on` that would open a new milestone branch — even if the leftover is `low-priority` and the new work is older. A leftover that needs a human (`needs-human`, blocked, unlabelled) does not apply the rule. Among started milestones, the one with the fewest remaining viable issues is closed out first. See [Finish a started milestone](issue-processing.md#-finish-a-started-milestone-before-starting-another).

### Priority labels

| Label | Effect |
|-------|--------|
| `priority-high` | Issue is selected before normal and low-priority issues in the same milestone |
| *(no label)* | Default — normal priority; selected by creation date |
| `priority-low` | Issue is selected after normal and high-priority issues in the same milestone |

### How it works

1. **Within the same milestone:** Issues with `priority-high` are picked first, then normal (no label), then `priority-low`. Within the same priority level, oldest-first applies.
2. **Across milestones:** Priority labels have no effect on which *milestone* is worked. Close-out (Issue #2009) prefers the started, fleet-viable milestone with the fewest leftovers; only then does oldest-first apply. `priority-high` / `priority-low` still order issues *inside* one milestone.
3. **Non-milestone issues:** Priority labels have no effect on issues without a milestone.
4. **Fallback:** When no priority labels are present, the existing oldest-first behaviour is preserved.

### Example

A milestone "v2.0" has three issues:

| Issue | Created | Label | Selected |
|-------|---------|-------|----------|
| #10 — Add feature X | Jan 1 | — | 2nd |
| #11 — Database schema migration | Feb 1 | `priority-high` | **1st** |
| #12 — Nice-to-have cleanup | Mar 1 | `priority-low` | 3rd |

Without priority labels, #10 would be picked first (oldest). With the `priority-high` label on #11, the worker picks the database migration first — ensuring the schema is in place before dependent features.

### Implementation

Priority extraction is implemented in `worker/deno/lib/milestone_priority.ts`. The `extractMilestonePriority()` function reads priority labels from each issue and assigns a numeric value used during candidate sorting in `worker/deno/lib/issue_priority.ts`.

## 🔀 Decision points and exceptions

- **Milestone branch sync conflict:** Merge from default into milestone fails; worker logs and aborts; user may need to resolve on milestone branch manually.
- **Final PR already exists:** Worker should not create a duplicate; ensure idempotent behaviour (create or update/find existing). Only a same-repository PR headed by the milestone branch counts as the existing final PR; a fork-headed PR reusing the branch name is ignored, so it cannot stop the final PR from being raised (Issue #3595).
  - An existing final PR's body is rewritten only while the PR is `OPEN` (read live with `gh pr view`), is headed by the milestone branch in the same repository, and no longer matches the closed-issue classification (Issue #3476, PR #3640 review). The body ends with a `<!-- vibe-rollup-fingerprint value="…" -->` marker containing the full 64-hex SHA-256 digest of a `rollup-provenance-v4` version tag, the milestone title, default branch, tracker and classified issues; the full digest survives outbound body redaction. A scan that finds the current marker in the body costs that one read and makes no edit. Existing bodies with the legacy redacted marker, and bodies stamped with the pre-provenance fingerprint (the version tag was added in Issue #4967), are refreshed once after this change so they gain the `Part of #N` lines; that initial refresh can still replace owner edits. The v3 tag (Issue #5458) refreshes eligible open rollups once more, so they carry the moved-to-milestone notes; that refresh can also replace owner edits. The v4 tag (Issue #6404) refreshes them again, so they name open issues whose PR merged into the branch ("On the branch, issue still open", each with a `Part of #N` line); each issue's open state is part of the fingerprint, so a child PR that merges as `Part of #N` while its issue stays open rewrites an open rollup. Afterward, a hand edit that keeps the current marker survives later scans, while one that removes or rewrites it is overwritten on the next scan, and a changed milestone title, default branch, tracker or classified issue changes the fingerprint and triggers a rewrite. A closed issue's claim verdict uses the v3 key `milestone_claim_verdict_v3_<N>` with its number, `updatedAt` and milestone branch, and is served only for that same `updatedAt` and branch (Issue #5458); v2 and v1 verdicts are ignored, so an old `sync-pr-only` result cannot hide a branch-linked delivery. A `merged-into-other-milestone` verdict is cached when both PR searches were readable. The merged PRs into the milestone branch that feed the closed-issue list (`gh pr list --base milestone/<name>`) are cached under `prs_base_merged_<branch>` for the issue cache's TTL; an unreadable or malformed list is not cached. Moved issues are read live over REST on each body-classification scan, so a changed milestone note updates the fingerprint even while the PR list and verdict remain cached. The merged issue-branch PR search is cached per issue (including an empty result) for the issue cache's TTL; an unreadable search is not cached and is retried on the next scan. The cache TTL bounds how long a verdict can survive a merge that leaves `updatedAt` unchanged. While the milestone still has an open child, the same refresh runs only for final PRs that the cached all-state branch list shows `OPEN` (or shows no state for, when the read gave none): a milestone whose only final PR is merged or closed, as after an automated roll-back, costs no closed-issue classification and no `gh pr view` per scan.
- **Final PR closed without merging (Issue #3474):** Once no milestone issue is open, the worker reads the same-repository PRs from the milestone branch (up to 100; a fork-headed PR reusing the branch name is ignored). If one has merged, the milestone is closed as merged. If one is open, the milestone stays open. If every one was closed unmerged, the worker comments on the tracking issue (or on the closed PR when there is no tracker) naming the closed PR, closes the tracker and the milestone, and raises no new final PR. A final PR closed by the fleet's own milestone roll-back is not abandoned: it is ignored, any open sync PR is retired first, and a fresh final PR is raised. The roll-back is recognised by its close comment (`<!-- vibe-final-pr-rollback-close -->`, or the earlier "Closed by a milestone roll-back of" prose) **only when a fleet login authored that comment** — a comment from any other account is ignored and the PR stays abandoned. When the fleet logins cannot be resolved, the PR is classed neither abandoned nor superseded: the worker logs a warning and the milestone is left as it was.
- **Nothing to merge (Issues #3214, #3474):** When the milestone branch is missing, 0 commits ahead of the default branch, its comparison reports an empty changed-file list, or its head is still the head of a rollup that already merged into the default branch (Issue #4514), the milestone is closed directly with no tracker or final PR — even when it has no closed issues. A comparison with an invalid commit count, or with commits ahead and no usable file list, cannot establish that there is nothing to merge. Nor can a branch head that cannot be read. An empty milestone whose branch has file changes is still skipped, as is an empty milestone created in the last 15 minutes (or with no usable `created_at`), which planning may still be assigning issues to; a later scan closes it once it is older. The closed items are read per milestone by its number, through a paginated `gh api` read of `repos/<repo>/issues?milestone=<n>&state=closed` (Issue #3662), not filtered from the repo-wide newest-500 `gh issue list` batch, so an older milestone's closed issues are no longer dropped. A failed read is logged as a `WARNING` and that milestone is skipped for the scan: it is neither closed as "nothing to merge" nor treated as empty.
- **Milestone closed on GitHub:** Worker should not pick new issues from closed milestones; in-progress work on already-claimed issues may complete.

## 📚 Further reading

- **Internals:** [Worker Internals](../INTERNALS.md) — run loop, issue selection, PR monitoring, milestone/dependency handling.
- **Implementation details:** [worker/deno/lib/run_core.ts](../../worker/deno/lib/run_core.ts), [worker/deno/lib/issue_worker.ts](../../worker/deno/lib/issue_worker.ts), [worker/deno/lib/issue_finder.ts](../../worker/deno/lib/issue_finder.ts), [worker/deno/lib/issue_filter.ts](../../worker/deno/lib/issue_filter.ts) (milestone occupation check —), [worker/deno/lib/git_branch.ts](../../worker/deno/lib/git_branch.ts).
- **User docs:** [README.md](../../README.md), [USAGE.md](../USAGE.md), [projects-and-dependencies.md](projects-and-dependencies.md), [resilience-and-concurrency.md](resilience-and-concurrency.md), [issue-processing.md](issue-processing.md).
