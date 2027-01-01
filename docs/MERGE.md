# 🔀 Merge Enforcement — Operator Manual

This document is the operator-facing reference for how the Vibe Coder guarantees
that **every required CI status check passes _before_ a feature branch is merged
into a repository's default branch — never after**. The intent is documented in
the parent issue and the sub-issues that built it.

A post-merge check failure is too late: by the time the default branch has
moved, the deploy/publish workflows have already fired and the bad change is
live. The worker therefore enforces correctness ahead of the merge with a
**dual-layer** model and keeps the default branch **read-only** so it can only
ever change through a verified merge.

For the **agent-facing** summary see
[DESIGN-PRINCIPLES.md → Dual-layer pre-merge enforcement](../DESIGN-PRINCIPLES.md#dual-layer-pre-merge-enforcement).
For the ruleset **setup note** see
[Layer 1 — the GitHub ruleset "wall"](#layer-1--the-github-ruleset-wall) below.

## The dual-layer model

Enforcement lives in **two independent places**, so a gap in either one is
caught by the other:

| Layer        | Where                      | Mechanism                                                                                         | Covers                                                                                                                                      |
| ------------ | -------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| **Wall**     | GitHub repository rulesets | Required status checks + strict "branch up to date" (strict is off when a merge queue is enabled) | The native auto-merge path (`gh pr merge --auto`) and any human/third-party merge                                                           |
| **Backstop** | Worker pre-merge gate      | Re-fetch CI status + branch freshness immediately before merging                                  | The worker's gated direct merge (unprotected and non-strict bases, see below); never lands on a merge-queued default (`blocked: merge_queue`) |

The two layers are deliberately redundant. The ruleset is the primary defence;
the worker backstop closes the gap on repositories where no ruleset covers the
default branch or one cannot be configured (for example, when the worker lacks
admin rights on the repo). It also covers a protected base whose required checks
are not strict, or whose strictness cannot be read, because native auto-merge
could land a head that is behind it
([Issue #5693](#merge-result-freshness-issue-5693)).

```mermaid
flowchart TD
    A[Worker wants to merge PR] --> B{"Strict checks or<br/>merge queue readable?"}
    B -- No --> S{"Milestone branch with<br/>required checks?"}
    B -- "Yes (wall)" --> C
    S -- "Yes (wall)" --> C[gh pr merge --auto]
    S -- "No, or unreadable" --> E
    C --> D["GitHub holds merge until required checks green<br/>(and branch up to date, unless a merge queue is enabled)"]
    E[directMergePr — backstop gate] --> Q{Default branch with<br/>a merge queue?}
    Q -- yes --> R["Blocked: merge_queue<br/>the queue lands it; no merge call"]
    Q -- no --> F{CI status?}
    F -- pending/failed --> G[Blocked: leave PR open]
    F -- "no checks at all" --> N[Blocked: unverified —<br/>branch update, retry next cycle]
    F -- passed --> H{behindBy > 0?}
    H -- yes --> I[Defer: branch-update maintenance<br/>merges target in, plain push →<br/>CI re-runs → retry next cycle]
    H -- no --> CRQ{"Latest review of any<br/>reviewer requests changes?"}
    CRQ -- yes --> CRH["Held: changes_requested"]
    CRQ -- unreadable --> CRF["Refused — fail closed"]
    CRQ -- no --> J["gh pr merge --squash<br/>(--merge for a milestone sync, or a milestone-fix PR<br/>whose head merges the default branch)<br/>--match-head-commit &lt;checked SHA&gt;"]
    J -- head moved --> L[Defer: re-read checks<br/>for the new head next cycle]
    D --> K[Default branch updated by verified merge only]
    J --> K
```

## Layer 1 — the GitHub ruleset "wall"

The default branch's ruleset is configured **at setup time**, once per monitored
repo, idempotently. It sets these things:

- **One required check: `gate`.** The `Quality` workflow
  (`.github/workflows/quality.yml`) calls each gated workflow as a reusable
  workflow and ends with a `gate` job that `needs` all of them and fails unless
  every one reported exactly `success` (`.github/scripts/gate.sh` — a skipped or
  cancelled job closes the gate). The ruleset requires `gate` alone, so adding a
  shard or renaming a job never means editing the ruleset.
  `pr_check_contexts.ts` derives the called workflows' contexts as _covered by_
  the gate, and the offline test still refuses a check nothing requires. The
  pattern is GRQ-AutoTrader's.
- **Require status checks to pass** — the merge is blocked until every required
  check is green.
- **Require the branch to be up to date**
  (`strict_required_status_checks_policy: true`) — a stale feature branch must
  be brought current with its target before the merge is allowed, so green CI
  results are never trusted against an out-of-date head. **Unless the merge
  queue is enabled** on the default branch: then the policy is `false`, and the
  queue tests each PR against its future head instead
  ([Merge queue](#merge-queue)).
- **A merge queue, where GitHub allows one** — a `merge_queue` rule on the same
  ruleset, decided at each setup run ([Merge queue](#merge-queue)).

### Rulesets only — classic branch protection is never written

GitHub has moved enforcement to **repository rulesets**; classic branch
protection (`PUT /repos/<repo>/branches/<branch>/protection`) is the legacy
surface, and the worker **never writes it**. It used to: every setup run
recreated a classic rule that humans then deleted, and that rule demanded status
contexts (`gitleaks`, `semgrep`) many repos no longer report — so the merge box
sat on _"Expected — Waiting for status to be reported"_ forever while the repo's
real ruleset checks were green.

Two boundaries follow:

- **Defer to an existing ruleset.** When the default branch is already covered
  by a ruleset the worker does not own — a human-managed one, or an organisation
  ruleset — the sync is a genuine no-op (`skipped:
  "existing-ruleset"`). The
  worker never competes with an existing enforcement policy.
- **Report, never delete, a legacy rule.** Leftover classic protection is read
  and reported (`legacyClassicProtection: true`), and setup prints the exact
  `gh api -X DELETE …` command to clear it. Deleting it stays a deliberate human
  action.

### Never lock a direct-push branch

A required-status-checks ruleset assumes every change arrives through a pull
request. On a **data repo whose default branch the fleet pushes to directly**
(FLEET workers checking results straight in to `Develop`) there is never a PR,
so no check can ever be reported, and every push is refused:

```text
remote: error: GH013: Repository rule violations found for refs/heads/Develop.
remote: - 2 of 2 required status checks are expected.
```

Six data repos stalled that way for days after the ruleset configurator locked
them. So, before creating **or** updating its ruleset, the configurator asks
`assessBranchPushPolicy()` in
[`worker/deno/lib/branch_push_policy.ts`](../worker/deno/lib/branch_push_policy.ts)
how the branch is fed:

- **Explicit opt-out** — the repo topic `direct-push`, or the marker file
  `.vibe/no-default-branch-ruleset` at the default branch head, skips with
  `skipped: "opted-out"`.
- **Observed direct pushes** — the last 20 commits on the branch are sampled; a
  commit counts as direct when its subject carries no `(#N)` squash marker, is
  not a `Merge pull request #N` commit, and
  `GET /repos/{repo}/commits/{sha}/pulls` names no **merged** PR. Any direct
  commit skips with `skipped: "direct-push-branch"`, logging the offending sha
  and subject.
- **Uncertainty** — if the topics, marker, or commit history cannot be read, the
  branch is treated as direct-push (`skipped: "direct-push-branch"`, with the
  read failure in `detail`). The worker never locks on uncertainty, the same
  stance as the check-name discovery below.

**Removing protection needs stronger evidence than suppressing it** (Issue
\#1289). A stale ruleset the worker created earlier is **deleted** only on
evidence the worker trusts: demonstrable direct pushes (commit history it read
itself) or the `direct-push` topic, which is repository _settings_ and takes
admin permission to write. The marker file is repository _content_ — anybody
with write access, or a merged PR, can land it — so it suppresses creating a
ruleset but never removes one that already exists. Only the ruleset named
exactly `Vibe Coder default branch` and owned by the repository is ever deleted;
a human-managed or organisation ruleset is never touched, and a human-managed
ruleset covering the branch still wins (`existing-ruleset`) before any of this
runs. On an unreadable history nothing is written _and_ nothing is deleted.

The read-only sweep `audit-default-branch-rulesets` (see
[Extending → Maintenance Commands](EXTENDING.md#-maintenance-commands)) lists,
per repo, what the sync would now do without writing anything.

### Never require an unsatisfiable check

The guiding invariant is **never require an unsatisfiable check**. A check that
can never pass on a repo must never be marked required there — otherwise it
blocks **every** merge. Three filters enforce it:

- `requiresPublic` checks are dropped on non-public repos (e.g.
  `dependency-review`, which needs GitHub Advanced Security).
- Language-gated checks are dropped when the language is absent (or when the
  detected-language set is unknown).
- Any visibility other than the literal `"public"` (including `"private"`,
  `"unknown"`, or `undefined`) is treated as private — fail-safe, so a
  public-only check is never required when the answer is uncertain.

That satisfiable subset is computed by `getRequiredChecksForRepo()` in
[`worker/deno/lib/branch_protection_definitions.ts`](../worker/deno/lib/branch_protection_definitions.ts),
which reuses the `visibilityScope: "public-only"` signal from
`workflow_definitions.ts` so the two stay in lock-step.

The catalogue names **candidate** contexts only. Since a bespoke repo may name
the same capability differently (`quality` for a job that runs gitleaks as a
step, `Semgrep SAST scan` for semgrep), the candidates are intersected with the
names the repo has **genuinely reported** — `getReportedCheckNames()` in
[`worker/deno/lib/reported_check_names.ts`](../worker/deno/lib/reported_check_names.ts)
reads the check runs and commit statuses on the default branch head _and_ on the
head of the most recently closed PR (the canonical workflows trigger on
`pull_request`, so a squash-merged default branch carries none). Only the
alternative that actually reported is required. When nothing matches, or the
discovery cannot be read at all, **no ruleset is created** — a ghost context is
never written.

```mermaid
flowchart TD
    A[ensureDefaultBranchRuleset] --> B{Foreign ruleset<br/>covers the branch?}
    B -- yes --> C["No-op<br/>(skipped: existing-ruleset)"]
    B -- no --> P{Branch takes<br/>direct pushes?}
    P -- "direct pushes seen /<br/>direct-push topic" --> Q["No ruleset; delete our own<br/>stale one if present<br/>(skipped: opted-out /<br/>direct-push-branch)"]
    P -- "marker file only" --> S["No ruleset written,<br/>nothing deleted<br/>(skipped: opted-out)"]
    P -- "history unreadable" --> R["No ruleset written,<br/>nothing deleted<br/>(skipped: direct-push-branch)"]
    P -- "PR-only" --> D[Catalogue candidates<br/>visibility + language filtered]
    D --> E{Intersect with<br/>reported check names}
    E -- "no match" --> F["No ruleset written<br/>(skipped: no-reported-checks)"]
    E -- "matched" --> G[Create/update the<br/>Vibe Coder ruleset]
    A -. read only .-> H[Legacy classic protection?<br/>reported, never written or deleted]
```

### Additive convergence — foreign checks are never deleted

Convergence **only ever adds**. An update to the worker's own ruleset sends the
**union** of its current required contexts and the worker's desired set, so a
required check the worker did not create — an org security scan, a compliance
gate, another team's workflow — survives the sync instead of being silently
stripped. Those contexts are reported back as `preserved`, and their presence
alone is **not** drift: a repo whose only difference is an extra gate stays a
genuine no-op.

Pruning a stale required check is therefore a deliberate human action, not a
side effect of onboarding or a setup run.

### The update never weakens the rules it rewrites

The ruleset update is a **full-document PUT**, so the same additive stance has
to cover the rules the worker does not model, not just the contexts it does
(Issue #1290). An admin who hardens `Vibe Coder default branch` with
`pull_request` (required approvals), `non_fast_forward`, `deletion`,
`required_signatures`, or bypass actors would otherwise lose all of it the next
time a new check appeared and the sync rebuilt the body from status checks alone
— reported as a success, because the count of preserved _contexts_ says nothing
about the rules that went.

So before it rewrites the document the configurator **reads the live ruleset**
(`GET /repos/{repo}/rulesets/{id}`), rewrites only the `required_status_checks`
rule, and carries every other rule and the `bypass_actors` list through
unchanged. That rule is the **union** of the worker's contexts and the contexts
already live in the ruleset, each live check keeping its `integration_id` (Issue
\#4487), so an owner-added check such as a secret scan or static-analysis gate
survives a reconcile. The update never removes a check; pruning one is a
deliberate human action (above). The types it kept are reported as
`preservedRules` and named in the setup output, so a run over a hardened ruleset
shows what survived.

A ruleset whose current rules **cannot be read** — a 403, a 404, an unparseable
body — fails the sync loudly and writes nothing. "Could not see it" is never
read as "there was nothing there". A missing live `rules` array, or a malformed
`required_status_checks` rule (missing `parameters` or its checks array,
non-array checks, non-object entry, non-string or empty `context`, or a present,
non-null non-integer `integration_id`) refuses the update loudly too, rather
than being silently dropped. Checks with one context but different
`integration_id`s remain separate because each pins the check to a different
source app.

```mermaid
flowchart TD
    A[Update planned:<br/>new context reported] --> B[GET the live ruleset]
    B -->|read fails| C[Refuse the update<br/>— sync fails loud]
    B -->|read succeeds| D[Rewrite required_status_checks as union<br/>keep every other rule + bypass_actors]
    D --> E[PUT the merged document]
```

### Setup-time sync across all monitored repos

The walk over every monitored repo is performed by
[`syncBranchProtectionForAllRepos()`](../worker/deno/setup/branch_protection_sync.ts)
. For each repo it resolves visibility via `getRepoVisibility` and the default
branch via `gh api repos/<repo> --jq .default_branch`, then calls
`ensureDefaultBranchRuleset()`. It is wired into `setup.sh` as the
`branch-protection-sync` subcommand of `setup_cli.ts`, run **after** the
collaborator precheck (which validates access). The sync collects a per-repo
`SyncResult[]`, prints a summary, and treats every single-repo failure as a
non-fatal warning.

Setup respects a setup-time-only rate-limit budget — the metadata reads, a small
number of ruleset/check-name reads, the direct-push detection reads (three, plus
one per sampled commit lacking a PR marker;), and at most **one** ruleset write
or delete per repo, plus the merge-queue probe's create and delete where
repository metadata cannot settle availability — and never runs in the per-tick
main loop. A repo already covered by someone else's ruleset short-circuits
before the direct-push detection and the check-name discovery.

### Merge queue

Where GitHub allows one, the default-branch ruleset can also carry a **merge
queue** (Issue #4424). A queue lands approved PRs in batches and tests each one
against the real future head of the branch, so the worker stops asking a PR to
be current with its base before it merges. The queue is **default-branch only**.
A `milestone/**` branch keeps its own rules, and the direct-merge fallback never
lands a PR on a queued base.

**Availability** is decided from repository and organisation metadata where that
is conclusive, and by a probe where it is not
([`merge_queue.ts`](../worker/deno/lib/merge_queue.ts)):

| Repository                                              | Result        | Decided by |
| ------------------------------------------------------- | ------------- | ---------- |
| Owned by a user account                                 | unavailable   | metadata   |
| Organisation, public                                    | available     | metadata   |
| Organisation, private, plan `enterprise`                | available     | metadata   |
| Organisation, private, any other named plan (e.g. Team) | unavailable   | metadata   |
| Organisation, private, plan unreadable                  | probe decides | probe      |
| Repository metadata unreadable                          | probe decides | probe      |

The probe creates a **disabled** ruleset named `Vibe Coder merge queue probe`
carrying a `merge_queue` rule, then deletes it straight away. Only a setup run
creates it. The read-only `audit-default-branch-rulesets` sweep never does: it
plans with `readOnly` set (`branch_protection_sync.ts`,
`planBranchProtectionForRepo`), so an inconclusive answer is reported as
`unverified`. A setup run always attempts the delete straight after a successful
create. GitHub's `422 Invalid rule 'merge_queue'` means unavailable. Any other
create failure, or a probe that cannot be deleted, is `unknown`; a leftover
probe is named in the output for deletion by hand. `unknown` is never treated as
available.

**Opt-out.** The repository topic `no-merge-queue` opts the repository out. A
topic list that cannot be read is an error, never read as "not opted out"
([`readMergeQueueOptOut`](../worker/deno/lib/merge_queue.ts)).

**Enablement.** The queue is added only when availability is established, the
repository is not opted out, and every required check's workflow runs on the
`merge_group` event. Each required check is judged by
[`merge_queue_workflows.ts`](../worker/deno/lib/merge_queue_workflows.ts), which
refuses to enable the queue while a workflow lacks the `merge_group` trigger.
The decision is shown below.

```mermaid
flowchart TD
    A[Setup run: default-branch ruleset] --> B{Topic no-merge-queue?}
    B -- yes --> O["opted-out<br/>falls back: strict on, no queue"]
    B -- unreadable --> U["unverified<br/>a live queue is kept, none added"]
    B -- no --> C{Queue availability}
    C -- unavailable --> X["unavailable<br/>falls back: strict on, no queue"]
    C -- unknown --> U
    C -- available --> D{Every required check's<br/>workflow has merge_group?}
    D -- missing --> M["missing-merge-group<br/>falls back: strict on, no queue"]
    D -- unknown --> U
    D -- ok --> E["enabled<br/>merge_queue rule added;<br/>strict set to false"]
```

The verdicts are:

| Verdict               | Effect on the default-branch ruleset                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------- |
| `enabled`             | `merge_queue` rule added; required checks kept with `strict_required_status_checks_policy: false` |
| `opted-out`           | Falls back: no queue, strict up-to-date kept                                                      |
| `unavailable`         | Falls back: no queue, strict up-to-date kept                                                      |
| `missing-merge-group` | Falls back: no queue, strict up-to-date kept                                                      |
| `unverified`          | Nothing changes: an existing queue is never removed on an unverified read                         |

A definitive refusal writes no queue, so it removes a live queue from the
worker's ruleset, including one a human tuned there, and strict goes back to
`true`. An unverified read keeps a live queue and adds none. Only an `enabled`
decision keeps a human-tuned queue, and then only its parameters are kept
(`effectiveMergeQueue` and `repo_rulesets.ts`, where
`strict_required_status_checks_policy` is `mergeQueue === undefined`).

**Falling back** leaves the worker on the behaviour it has without a queue: a
strict base refreshes only a ready PR under the shared per-base owner, and the
direct-merge gate refuses while a branch is behind. The setup run prints one
line per repository with the reason for the fallback. The detection result is
not written to `.config.json`: it is recomputed at each setup run, and the live
ruleset is the record. (No write to `.config.json` in
[`merge_queue.ts`](../worker/deno/lib/merge_queue.ts),
[`merge_queue_workflows.ts`](../worker/deno/lib/merge_queue_workflows.ts) or
[`default_branch_ruleset.ts`](../worker/deno/lib/default_branch_ruleset.ts).)

**Queue parameters** come from `buildMergeQueueParameters()`
([`merge_queue.ts`](../worker/deno/lib/merge_queue.ts)): grouping `ALLGREEN`; up
to five entries built and five merged per batch; a minimum of one entry; a
one-minute wait; a sixty-minute check response timeout. The merge method is
`SQUASH` when the repository allows squash, otherwise `MERGE` when it allows
merge commits, otherwise `REBASE` (`pickMergeMethod()`).

**What a queued base changes.** On a merge-queued default branch, a PR that is
only behind is not updated by the branch-update loop, nor by the armed-PR step
of the auto-merge sweep; a conflicting PR still is
([`pr_branch_update.ts`](../worker/deno/lib/pr_branch_update.ts),
[`auto_merge_sweep.ts`](../worker/deno/lib/auto_merge_sweep.ts)). The queue
tests the PR against its future head, and lands it once the checks pass there.

**A queue removal is a red check, not a re-run.** When the queue removes a PR at
its current head, the CI-fix lane is handed that removal as a failed check named
`merge queue`, with the synthetic id
`merge-queue-<first 12 characters of
the head sha>`
([`merge_queue_check_id.ts`](../worker/deno/lib/merge_queue_check_id.ts)).
Nothing is looked up or re-run under that id, and a spent retry budget is not
re-run. The PR is not re-armed (`merge-queue-removed`) until a new head arrives,
and the direct-merge fallback never lands it on a queued base. See
[ci-fix.md](workflows/ci-fix.md) and [pr-feedback.md](workflows/pr-feedback.md).

**Non-default branches are unchanged.** The direct-merge queue check runs only
for a default-branch target
([`direct_merge.ts`](../worker/deno/lib/direct_merge.ts), the
`prTargetsDefaultBranch` guard), and a `milestone/**` branch whose rules carry
no `merge_queue` rule is not treated as queued
([`merge_queue_runtime.ts`](../worker/deno/lib/merge_queue_runtime.ts)).

## Layer 2 — the worker pre-merge "backstop"

The native auto-merge path is covered by the ruleset. The **gated direct
merge** (used on unprotected branches, where auto-merge is off, and on protected
bases that are [not strict](#merge-result-freshness-issue-5693)) is covered by the worker's own gate,
`enforcePreMergeRequirements()` in
[`worker/deno/lib/direct_merge.ts`](../worker/deno/lib/direct_merge.ts), called
from inside `directMergePr()` so **every** direct-merge call site is protected
by construction.

Immediately before merging, the gate:

1. **Re-fetches CI status** via `checkCiStatus()` and refuses (a typed "blocked"
   result, never a throw) unless the status is `passed`.
2. **Re-fetches fresh branch state** (`behindBy` from `pr_branch_state.ts`) and
   refuses when `behindBy > 0`, so stale CI results are never trusted.

Both signals are re-fetched **at merge time**, not reused from PR-creation time.
After the gate passes, `directMergePr()` also checks for a
[standing change request](#a-standing-change-request-holds-every-direct-merge-issue-5693).

On a default branch with a merge queue, the gate is never reached.
`directMergePr()` returns a typed deferral, `blocked: "merge_queue"`, with no
gate and no merge call: it checks for the queue and returns before it calls
`enforcePreMergeRequirements()`
([`direct_merge.ts`](../worker/deno/lib/direct_merge.ts)). If the base
cannot be read to decide, the merge fails closed with an error and is retried on
the next scan. The escalation layer treats `merge_queue` as "await checks",
since the queue lands the PR
([`merge_block_escalation.ts`](../worker/deno/lib/merge_block_escalation.ts)).

### The merge is pinned to the SHA its checks were read for

Re-fetching at merge time still leaves a window: the gate reads the checks for
one specific head commit, and two-to-three `gh` round trips later the merge
runs. A push landing in between would be squash-merged on checks that never
evaluated it.

The gate therefore reports the head SHA it read (`headSha` on both
`CiStatusResult` and `PreMergeGateOutcome`), and `directMergePr()` merges with
`gh pr merge --squash --match-head-commit <sha>` — or `--merge` when the head is
a `sync/milestone-*` branch, which must land as a merge commit (Issue #1048), or
a same-repository `milestone-fix/**` head that merges the default branch (Issue
\#3596). GitHub refuses the merge if the head has moved, so the merge is only
ever performed on the exact commit the verdict was formed against.

- **Head moved** — a deferral (`blocked: "head_moved"`), not a fault. The PR is
  left open, the new head's checks run, and the next maintenance cycle
  re-evaluates the gate.
- **No head SHA reported** — refused outright. An unpinnable merge cannot be
  tied to the verdict that allowed it, so the worker fails closed and retries on
  the next scan rather than merging whatever the head happens to be now.

### A standing change request holds every direct merge (Issue #5693)

After the pre-merge gate passes, `directMergePr()` re-reads the PR's reviews, on
every worker direct merge whatever the base: the default branch, `milestone/**`,
`release/*`, and sync and milestone-fix heads.

- **What holds.** Any reviewer's latest decisive review is `CHANGES_REQUESTED`
  (`COMMENTED` and `PENDING` ignored, latest by `submittedAt`; the rule is
  `latestDecisiveReviews` in `pr_feedback_supersede.ts`, which PR feedback also
  uses, and an undated change request holds). Fleet logins count, because a
  blocking verdict only withholds a merge. The PR is held as
  `changes_requested`: no merge call, logged, re-read next scan, not escalated.
- **What clears it.** The request stands whatever commit it was given on, as on
  GitHub, until that reviewer approves later or the review is dismissed. An
  approval, fresh or carried over a clean base sync, does not outrank it. The
  owner's emergency merge is the owner merging by hand or dismissing the review;
  the worker adds no override.
- **Fail closed.** An unreadable, empty or malformed review list refuses the
  merge with the cause. Only an explicit `[]` means no reviews.
- **No approval is added.** A base other than the default branch still needs
  none: an explicit `[]` merges.

Native `--auto` paths read no reviews; GitHub decides there. Pinned by
`worker/deno/tests/stale_approval_changes_requested_5693_test.ts`.

### The CI verdict is an allowlist

`determineCiStatus()` decides "green" from an **allowlist**, never a denylist. A
check run passes only when its conclusion is `success`, `skipped` or `neutral`;
every other completed conclusion — `failure`, `cancelled`, `timed_out`,
`action_required`, `startup_failure`, `stale`, or any value GitHub adds in
future — is `failed`. The same rule applies to the combined commit status:
anything that is neither `success` nor pending is `failed`.

GitHub's own aggregate verdict, `statusCheckRollup.state` (fetched by
`check_runs_batch.ts`), is folded into the decision and the **worse** of the two
verdicts wins, so a red rollup can never be masked by check runs that
individually look green.

When that rollup cannot be read, `checkCiStatus()` falls back to
`repos/{repo}/commits/{sha}/check-runs` with `per_page=100` and `--paginate`.
`gh` applies `--jq` per page and prints one object per line; those pages are
merged before `determineCiStatus()` runs. A page that cannot be parsed, pages
that disagree on `total_count`, or a merged run count that does not equal
`total_count` is a lookup failure, and the gate retries. A short page is not the
full set, so a failed or still-running check past the first page cannot read as
`passed`.

This matters because a PR waiting on a manual approval (`action_required`)
reports a completed check run. Under the old denylist that conclusion hit
neither the failure branch nor the pending branch, so it fell through to
`passed` and was direct-merged past branch protection.

A workflow that fails at startup is different. When the repository's Actions
policy rejects a `uses:` action, GitHub records a check **suite** with
conclusion `startup_failure` and creates **no check run** at all, so a check-run
rollup never shows it (Issue #4347). `determineCiStatus()` therefore also reads
the head commit's check suites: a completed suite from the `github-actions` app
whose conclusion is not on the passing allowlist makes the verdict `failed` only
when that suite created no check run of its own. A suite that has runs is
already judged through the latest check run, so an earlier failed or cancelled
run of the same workflow does not fail the commit again. The suites come from
GraphQL `checkSuites` (including `checkRuns.totalCount`) on the batched read,
and from `repos/{repo}/commits/{sha}/check-suites` (`latest_check_runs_count`)
on the REST fallback. Suites from other apps do not affect the verdict.

An unfinished `github-actions` suite makes an otherwise passing verdict
`pending`, regardless of its check-run count. A workflow waiting to start may
have no check run yet, leaving the rollup `SUCCESS` while CI is still queued; a
rerun may leave earlier green checks visible too. Failed check runs, commit
statuses, rollups and zero-run suites retain precedence. The review gate
likewise returns `waiting-ci` after checking failures and cancellations. No age
threshold turns an unfinished suite green.

The CI-fix scan reads the same zero-run suites: a completed `github-actions`
suite with conclusion `startup_failure` becomes a CI-fix candidate keyed by the
suite id and named after the workflow and file path. The run URL is carried in
its annotations, so the agent can locate the startup refusal while the check
name and failure signature stay stable across pushes. Without workflow metadata
the name is `GitHub Actions workflow startup failure`. GraphQL reads the path
from `workflowRun.file.path`; the REST fallback reads the workflow run by suite
id. The CI-fix handoff distinguishes suite ids from job ids. A no-change repair
re-runs the entire workflow because a startup failure has no failed job to
re-run. Startup suites stay eligible for repair even after the local job retry
budget is spent; the fleet-wide attempt cap still bounds them and invokes the
existing abandon-and-restart path, including when GitHub refuses a rerun.

```mermaid
flowchart TD
    A[Check-run conclusion] --> B{On the passing allowlist?<br/>success / skipped / neutral}
    B -- yes --> C[passed]
    B -- no --> D[failed — including unknown<br/>and future conclusions]
    S[Completed github-actions suite<br/>with no check run] -- conclusion not on allowlist --> D
    C --> E{Rollup state supplied?}
    E -- no --> F[Verdict stands]
    E -- yes --> G[Worse of the two verdicts wins]
```

### An unprotected default branch needs an approval, not a refusal

Two guards used to intersect at nothing. On a base with **no required checks**
the worker refuses GitHub's `--auto` (it would merge immediately whatever CI
said) and routes the PR through the gated direct merge instead — which then
refuses **every** default-branch target as a blast-radius guard. A repo whose
default branch carries no ruleset therefore had no path at all:
`NEAT-AI-Ockham#116` was green, approved and mergeable, and the worker logged
the same refusal roughly forty times over four hours while all six `work-on`
issues behind it stayed blocked.

The blast-radius guard asks for "branch protection or a human review". On an
unprotected default branch there is no protection to bypass, so the worker now
asks for the review explicitly:

- **An approving review from a login outside the fleet** — the PR proceeds to
  the same pre-merge gate as any other: green CI, current branch, settled head,
  SHA-pinned merge. Nothing is relaxed except the target-branch refusal.
- **No such approval** — a typed deferral (`default_branch_unapproved`), so the
  PR is _held_ and the hold is logged. It is not retried as a failure and it is
  not escalated to a human.
- **The approval must cover the gated head** (Issue #5693). After the gate
  passes, the approval has to be on that exact commit. Failing that, it may be
  on an earlier commit whose PR change is provably unchanged: the compare
  against the base gives the same changed files with the same blob SHAs, and the
  base commits taken in since then touch none of those files. Otherwise the PR
  is held as `default_branch_unapproved` until it is approved again. A repair
  push that changes a PR file needs a fresh approval. A clean base-sync merge
  push does not. A compare that cannot be read refuses the merge with the cause
  (fail closed). A file list at GitHub's 300-file compare cap cannot prove
  carry-over, so it counts as not covered.
- **A [standing change request](#a-standing-change-request-holds-every-direct-merge-issue-5693)
  holds the merge**, checked before the approval coverage.
- **Then the freshness recheck**
  ([Issue #5693](#merge-result-freshness-issue-5693)). Just before the merge
  call the base comparison is read again. A moved base defers the PR as
  `behind_target`. An unreadable answer refuses the merge.
- **A sibling fleet account's approval does not count.** The fleet cannot review
  itself into a merge; only a login outside `service_accounts` /
  `fleet_pr_authors` / the host login satisfies the guard.
- **An unreadable review list fails closed** — refused and retried next scan,
  never treated as an implied approval.

A **protected** base whose required checks are strict ("require branches to be
up to date"), that uses a merge queue, or that is a `milestone/**` branch goes
through native auto-merge, which GitHub holds until the required checks are
green. A default branch whose required checks are not strict (or whose
strictness cannot be read) takes the gated direct merge instead, with no outside
approval required
([Issue #5693](#merge-result-freshness-issue-5693)).

**GitHub's own refusal outranks the rules endpoint** (Issue #1763). Whether a
base that is neither strict nor queued has required checks is answered by `repos/{repo}/rules/branches/{base}`, which
lists only the rules the fleet token can see — an organisation-level ruleset
needs `admin:org` to list. `stSoftwareAU/GRQ-FX` `Develop` answered `[]`, the
base was judged unprotected, and the gated direct merge was refused with "the
base branch policy prohibits the merge" on every cycle the PR stayed open. So a
direct merge refused with that wording (or a `GH013` rule violation) marks the
base **protected** for the rest of the process and logs one line naming the repo
and branch. The worker then asks the same question as for any protected base:

- **`milestone/**`, a readable merge queue, or a readable strict policy** (rules
  or classic protection) — native `--auto`.
- **Otherwise** — the PR is held, and lands through the gated direct merge, with
  the head pin and the final `behind_target` recheck.

To avoid a refused merge every cycle, on such a base the worker first reads the
PR's `mergeStateStatus` and attempts nothing while it is `BLOCKED`, the state for
which `gh` prints that refusal. Once GitHub stops reporting `BLOCKED`, the next
scan attempts the gated direct merge, which lands the PR only if the gate, any
approval the base needs, the change-request check and the freshness recheck all
pass. If that read fails, the failure is logged and the gated merge
goes ahead; GitHub still refuses it if it must.

A refusal proves that some policy exists, not that it requires status checks. So
`baseEnforcesRequiredChecks` is **not** passed, and a default-branch PR there
still needs the outside approval of Issue #1082. Any other direct-merge failure
is reported as the failure it is. Pinned by
`worker/deno/tests/pr_auto_merge_test.ts` and
`worker/deno/tests/merge_result_freshness_nonstrict_5693_test.ts`.

```mermaid
flowchart TD
    A[PR targets the default branch] --> S{"Strict (rules or classic)<br/>or merge queue?"}
    S -- yes --> C["gh pr merge --auto — GitHub holds it"]
    S -- "no, or unreadable" --> B{Required checks on the base?}
    B -- yes --> P{"Protection inferred from<br/>a policy refusal?"}
    P -- yes --> Q{"mergeStateStatus BLOCKED?"}
    Q -- yes --> Z["Held: nothing attempted<br/>(re-read next scan)"]
    Q -- "no, or unreadable" --> D
    P -- no --> G2["Pre-merge gate:<br/>green · current · settled head<br/>(no approval needed)"]
    G2 -- blocks --> Y["Deferred: gate reason<br/>(retried next scan)"]
    G2 -- passes --> R2{"Latest review of any<br/>reviewer requests changes?"}
    R2 -- yes --> CR["Held: changes_requested<br/>(logged, re-read next scan)"]
    R2 -- unreadable --> F
    R2 -- no --> W
    B -- no --> D{Approving review from<br/>outside the fleet?}
    D -- no --> E["Held: default_branch_unapproved<br/>(logged, re-read next scan)"]
    D -- unreadable --> F[Refused — fail closed]
    D -- yes --> G[Pre-merge gate:<br/>green · current · settled head]
    G -- blocks --> E
    G -- passes --> R1{"Latest review of any<br/>reviewer requests changes?"}
    R1 -- yes --> CR
    R1 -- unreadable --> F
    R1 -- no --> V{"Approval covers the<br/>gated head commit?"}
    V -- no --> E
    V -- compare unreadable --> F
    V -- yes --> W{"Base unchanged since<br/>the gate? (recheck)"}
    W -- behind --> X["Deferred: behind_target"]
    W -- unreadable --> F
    W -- current --> H["gh pr merge --squash<br/>(--merge for a milestone sync)<br/>--match-head-commit"]
    H -- "refused by policy on a base read as unprotected (#1763)" --> M["Base marked protected"]
    M --> S
```

### Zero checks is not "passed"

A head commit with **no check runs and no commit statuses** has been verified by
nothing. `checkCiStatus()` reports it as `no_checks` — a status distinct from
`passed` — and the gate blocks the merge with the `no_checks` reason. A failed
`github-actions` check suite with no check run of its own on such a head makes
it `failed` instead; an unfinished Actions suite makes it `pending` instead,
even before its first check run exists
([the allowlist](#the-ci-verdict-is-an-allowlist)). The direct-merge path is the
one that bypasses branch protection, so it must fail closed here exactly as its
neighbouring guards do.

The automated path never merges such a PR and never hands it to a human (Issue
\#4304): `classifyMergeAttempt({ kind: "no_checks" })` returns `retry`, which
requests a branch update — a fresh head the repository's checks can run on —
logs a warning, and tries again next cycle.

The only way to land such a PR through the worker is the **explicit operator
override** on the CLI:

```bash
deno run ... merge-if-checks-passed --repo owner/repo --pr 42 --allow-no-checks
```

The override relaxes the "no checks" refusal only; unfinished Actions suites
still block it as `checks_pending`. Every other requirement — non-default target
branch, branch freshness, repo allowlist, PR authorship — still applies.

### Who may call `merge-if-checks-passed`

The command applies the same two gates the maintenance scan applies before it
touches GitHub:

- **Monitored-repo allowlist** — `--repo` must be listed in `.config.json`
  `repos`; anything else is refused before any API call is made.
- **PR authorship** — the PR must be authored by this worker's own `gh` login or
  by a configured sibling fleet host (`fleet_pr_authors`).

Both fail closed: an unresolvable worker login or an unreadable PR author is a
refusal, never an implied pass.

### Defer-and-retry when behind

On a merge-queued default branch this section does not apply: the gate is not
reached, and a PR that is only behind is not updated (see
[Merge queue](#merge-queue)).

When the gate blocks because the branch is behind its target, the PR is **left
open** and a deferral is logged. The existing branch-update maintenance
(Priority 1.27, `pr_branch_update.ts`) merges the target into the branch and
pushes normally — never a rebase, never a force-push, so a PR under review keeps
its commits and review comments (#2807) — CI re-runs on the new head, and the
next cycle re-evaluates the gate — an automatic **auto-update → re-check →
merge-if-green** loop with no bespoke retry machinery.

```mermaid
sequenceDiagram
    participant G as Pre-merge gate
    participant M as Branch-update maintenance
    participant CI as GitHub CI
    G->>G: behindBy > 0 → blocked, leave PR open
    M->>M: merge target into feature branch, plain push
    CI->>CI: re-run required checks on new head
    G->>G: next cycle: CI passed + behindBy == 0 → merge
```

#### The pre-merge sync point

Pre-merge is the last of the three branch sync points (the others are work start
and PR raise — see
[milestones.md](workflows/milestones.md#-the-three-branch-sync-points)).
`ensurePrMergeable` (`git_pull.ts`) merges the target into a branch that is
behind and pushes plainly. That merge is checked by the
[delivered-fix guard](INTERNALS.md#-delivered-fix-guard-delivered_fix_guardts):
a regression is undone and the branch is left behind, with the evidence in the
log. Nothing holds it there: a GitHub-side `update-branch` refresh still merges
the base on the server without the guard, so the guard itself covers the
worker's own merges only. The branch-update loop keeps that refresh for every
behind PR, but a PR that is not independent of the fixes the base delivered (it
overlaps a delivered path or module, it changes code or tests while the base
delivered code or tests, or the check could not be completed) must first pass a
local, no-push trial merge that clears the guard (Issue #5691); a refused trial
holds the PR with the evidence in the log, and the next cycle retries it. The
`behind_target` escalation, the stall-repair branch sync, the auto-merge sweep,
the fleet PR babysitter's behind refresh and the review-fleet-prs reviewer's
behind-branch refresh run the same overlap check before they refresh. For such a
PR the first four request no refresh and hold it for that trial instead; the
reviewer's refresh instead runs its own temporary-clone trial merge (no push)
and requests the refresh only when it clears. A PR is independent only when one
side changed nothing the guard reads (prose, lockfiles, `docs/`): a different
file name is not proof, because a clean merge can restore an obsolete value
through a consumer in a differently named file (for example the base changed
`src/budget.ts` and the PR adds `src/replay.ts`). Only an independent PR is
refreshed server-side with no trial. Only a refused trial holds the PR at that
head; a trial that could not run is skipped and retried on the next pass. The
loop selects worker PRs, bot PRs the host pushed to and same-repository PRs from
the host, a fleet PR author or a service account, so those PRs have the trial to
refresh them; a PR from any other author scoped in by an operator receives a
guarded trial merge in its babysitter clone before the shared refresh is
requested. `enforcePreMergeRequirements` (`direct_merge.ts`) then refuses the
merge while CI is pending or failing, while the branch is still behind
(`behind_target`), or while the head moved since the CI read (`head_moved`) — so
it merges only once the required checks are green on that synced head — and
`directMergePr` passes `--match-head-commit` so GitHub rejects the merge if the
head moved after the gate read it (Issue #2809).

#### Merge-result freshness (Issue #5693)

Just before `gh pr merge`, `directMergePr` re-reads
`gh api repos/<repo>/compare/<base>...<gated head SHA> --jq .behind_by`. Behind
by more than 0 defers the PR as `behind_target` with no merge call. An
unreadable or empty answer refuses the merge (fail closed) and the next
maintenance scan retries it. This closes two gaps: the base advancing (for
example a concurrent merge) between the gate's freshness read and the merge
call, and the batch branch-state read in `pr_branch_state.ts`, which reads a
missing comparison as 0 behind.

Outside that one round trip, this ties the delivered content to the validated
tree. When the gated head is level with the base tip, the base is an ancestor of
the head. So the tree GitHub produces is the head's tree, for squash and for
merge-commit alike, and that is the tree the required checks ran on. The merge
commit SHA differs from the head SHA; the tree does not. No extra CI run is
needed when nothing changed (an unchanged result reuses its evidence). A base
that moved sends the PR back through branch-update maintenance, a plain merge
push (no force-push) that re-runs the required checks on the new head.

Paths checked:

- Direct merge (`directMergePr`): the pre-merge gate reads CI and the behind
  count, the head is pinned with `--match-head-commit`, and after the gate the
  reviews (for the
  [change-request hold](#a-standing-change-request-holds-every-direct-merge-issue-5693))
  and the base comparison are read before the merge.
- Approved default branch (Issue #1082): on a default branch with no required
  checks, the
  [approval must cover the gated head](#an-unprotected-default-branch-needs-an-approval-not-a-refusal),
  and a
  [standing change request](#a-standing-change-request-holds-every-direct-merge-issue-5693)
  outranks it. The case was `stSoftwareAU/GRQ-AutoTraderBackTesting#621`
  (6 Dec 2026): `Develop` unprotected, approval by `nleck` at 02:29 UTC on the
  earlier head, a base-sync push, `stsoftware-pr-reviewer` `CHANGES_REQUESTED`
  at 03:24 UTC on the exact current head, and a worker direct merge at 03:29
  UTC.
- GitHub auto-merge (`enableAutoMerge` in `pr_auto_merge.ts`): GitHub merges
  once the required checks pass. Freshness against a moved base is GitHub's own
  job, and it holds only where the branch rule requires branches to be up to
  date (strict) or a merge queue is used, so those bases keep native
  auto-merge or the queue. A PR whose base branch cannot be read is neither
  armed nor merged; it is held (`base-unreadable`) and re-read next scan. A base
  with no required checks is routed through the
  gated direct merge (Issue #4375). So is a base whose required checks are not
  strict (`strict_required_status_checks_policy` false), provided it has no
  merge queue and is not a `milestone/**` branch (Issue #5693). The queue and
  strictness are read even when the rules endpoint lists no
  `required_status_checks`, because it does not show classic branch protection:
  a base with strict classic protection, or whose only visible rule is a merge
  queue, stays on native auto-merge.
  `readStrictBasePolicy` in
  `worker/deno/lib/required_branch_checks_4613.ts` answers it, for arming and
  for the branch-refresh lane alike. It reads every page of
  `repos/<repo>/rules/branches/<base>` and the branch's classic protection. The
  base is strict when any `required_status_checks` rule or the classic
  protection is strict. Strict classic protection that names no check does not
  count, because GitHub holds nothing there. A failed or malformed read is logged with its cause and
  counts as not strict for that attempt, which takes the gated merge. A
  successful answer is kept for the process per repo and base; a failed one is
  not, so the next scan can arm a strict base and the refresh lane, which
  updates only armed PRs there, can level it. A base inferred protected from a
  policy refusal is read the same way
  ([Issue #1763](#an-unprotected-default-branch-needs-an-approval-not-a-refusal)).
  On the non-strict route where the required checks were read, `directMergePr`
  is passed `baseEnforcesRequiredChecks: true`: GitHub still enforces those
  checks on this non-admin merge, so a default-branch PR needs no outside
  approval (the Issue #2416 guard's branch-protection condition holds). The
  gate, the change-request hold, the `--match-head-commit` pin and the final
  base recheck (`behind_target`) all apply. A GitHub policy refusal on that
  route holds the PR (deferred, retried next scan) instead of arming `--auto`.
  A merge-queue base is left to the queue (Issue #4424).
  Tests pin this routing: `worker/deno/tests/pr_auto_merge_test.ts` (the
  Issue #4375 unprotected-base tests),
  `worker/deno/tests/merge_result_freshness_nonstrict_5693_test.ts` (the
  non-strict routing) and `worker/deno/tests/pr_auto_merge_merge_queue_test.ts`.
  The default-branch ruleset the fleet writes itself is strict unless it uses
  a merge queue (`buildDefaultBranchRulesetBody` in
  `worker/deno/lib/repo_rulesets.ts`, pinned by
  `worker/deno/tests/repo_rulesets_test.ts`). A non-strict default branch
  arises only where a ruleset or protection the fleet did not write governs the
  branch, since the fleet defers to such rules (`planDefaultBranchRuleset` in
  `worker/deno/lib/default_branch_ruleset.ts`), and it now takes the gated
  direct merge. Milestone children stay on native `--auto` against a
  non-strict base by design: the fleet writes the `milestone/**` rulesets with
  `strict_required_status_checks_policy: false` itself
  (`buildMilestoneRulesetBody` in `worker/deno/lib/repo_rulesets.ts`,
  Issue #2623). A child armed with native `--auto` can therefore land behind
  its milestone branch. The combined result is validated when the rollup PR
  goes to the default branch.
- Arming already in place: the worker's live sweep (`sweepAutoMerge`, through
  its base check), the `ensure-auto-merge-on-open-prs` command and the
  `/review-fleet-prs` reviewer gate (for Dependabot PRs) disarm an arming a
  fleet account made (for the gate, the reviewer) when the base takes the gated
  merge, then route the PR normally (`disarmStaleArming` in
  `pr_auto_merge.ts`). The sweep and the command leave a `needs-human` PR alone
  (Issue #6122), so its arming stays. This covers an arming by an older worker,
  or one GitHub carried across a retarget. A base known to be strict or queued keeps
  its arming, whatever rules the token can see. Where neither could be read the
  base is treated as needing the gated merge, as arming treats it, so the
  arming comes off and the next scan re-reads the base. An unreadable arming or
  a failed disarm leaves it armed and is logged. Pinned by
  `worker/deno/tests/stale_arming_5693_test.ts`.
- Milestone rollup into the default branch: the rollup PR is held to the
  default branch's protection or merge queue. The combined milestone result is
  validated before it reaches the default branch on native auto-merge with a
  strict or merge-queue base, and on the gated direct merge with its final
  recheck (a base with no required checks or with non-strict ones). The
  exceptions are the residual limitations below: the one-round-trip race and a
  bypass actor.
- Milestone sync and repair (`sync/milestone-*`, `milestone-fix/**`): a sync
  PR is raised only when a repository rule refuses a direct push into the
  milestone branch (sync, roll-back or conflict rebuild). A fix PR is raised
  into a milestone branch by the CI-fix, review-feedback and conflict-takeover
  lanes. Both are armed with `gh pr merge --auto` when raised, and the
  auto-merge sweep keeps a protected `milestone/**` base on native `--auto`, so
  neither path rechecks freshness there. The gated direct merge (recheck, head
  pin, change-request hold) applies only where the sweep finds no required
  checks on the milestone base, or as the fallback when `--auto` is refused. A
  head that lands behind its milestone branch is by design (Issue #2623), and is
  validated at the rollup into the default branch. On either path a
  same-repository sync head lands with `--merge`. A milestone-fix head lands
  with `--merge` only when its head merges the default branch, and otherwise
  squashes, as a fork head does.
- Dependabot upkeep (`/review-fleet-prs`): an approved Dependabot PR into the
  default branch goes through the same `enableAutoMerge` routing: native
  `--auto` on a strict or merge-queue base, otherwise the gated direct merge
  pinned to the head. The reviewer's own approval at the head counts there as
  the outside approval (the PR's author is not a fleet account); sibling fleet
  approvals do not. A PR that is behind gets one branch update per head through
  the reviewer's existing guarded refresh; any other hold is logged and re-read
  next pass. Any failed merge or arming call is recorded and not retried at that
  head, while a hold or an unreadable pre-merge answer is retried next pass. A
  repository with auto-merge switched off is excluded: its Dependabot PRs are
  neither armed nor merged. Pinned by
  `worker/deno/tests/review_fleet_prs_dependabot_test.ts`.
- Retry: a deferral (`behind_target`, `head_moved`, `checks_pending`) leaves
  the PR open, and the next direct-merge attempt re-reads CI, the branch state
  and the final comparison, which `directMergePr` reads uncached. The
  milestone route gate's own comparison keeps a short in-process memo
  (`behindMemo` in `milestone_children_gate.ts`).

Residual GitHub limitations:

- GitHub's merge API takes an expected head SHA but no expected base. On the
  gated direct-merge path (bases with no required checks or non-strict ones)
  the final recheck narrows the window to one API round trip but cannot close
  it. Only strict up-to-date protection or a merge queue closes it on GitHub's
  side.
- On `milestone/**` bases native auto-merge can still land a child behind its
  milestone branch. That is by design (Issue #2623), and the rollup into the
  default branch is where the combined result is validated. Sync and
  milestone-fix PRs are armed with `--auto` when raised, so on a milestone base
  with no required checks GitHub merges them at once (Issue #4375); the rollup's
  own checks on the combined result remain the validation before the default
  branch.
- The rules endpoint does not say whether the worker's own identity may bypass
  a rule. On a default branch whose required checks are not strict, the gated
  direct merge (`baseEnforcesRequiredChecks`) reads the reviews only for a
  standing change request and relies on GitHub to enforce the rule's other
  requirements, such as required reviews.
  The worker never passes `--admin`, but where a repository owner has made the
  worker's identity a bypass actor of that rule, the worker cannot tell
  whether GitHub applies the bypass to its direct merge. The gate still
  requires green checks on the pinned head and a head level with the base.
  Only the owner closes this, by removing the bypass or by making the checks
  strict.
- On a base that keeps native `gh pr merge --auto` (strict required checks, a
  merge queue or `milestone/**`), GitHub decides the merge. A change request
  blocks it only where the base's protection requires an approving review,
  because the worker reads no reviews on that path.
- An arming made outside the fleet (a person, or a consuming repo's workflow)
  is never disarmed. On a base that takes the gated merge, GitHub can still
  land a behind head, or one with a change request, through it. Only strict
  required checks or a merge queue close this.
- The same holds for a `needs-human` PR that was already armed: neither the
  sweep nor the command disarms it (Issue #6122).

#### The milestone base is behind the default branch

The same defer-and-retry shape covers the _base_ as well as the head (Issue
\#1779). A child PR whose base is a `milestone/*` branch that is behind the
default branch is **armed anyway** (Issue #2460). Only a milestone ruleset with
the strict up-to-date policy holds the _merge_ until the branch is level. The
fleet writes its `milestone/**` rulesets with
`strict_required_status_checks_policy: false`, so under those a child can land
behind once its checks pass, and the rollup into the default branch validates
the combined result. Arming early still depends on the base **having** required
checks — see "A behind base with no required checks" below.
`decideMilestoneBaseMerge` in
[`worker/deno/lib/milestone_children_gate.ts`](../worker/deno/lib/milestone_children_gate.ts)
still returns `defer` / `milestone-behind` — that decision is what triggers the
inline sync and the reason comment, and it rides along on the armed outcome as a
log marker rather than withholding the arming.

- **What is compared.** `repos/{repo}/compare/{default}...{milestone}`, whose
  `behind_by` is the milestone branch measured against the default branch. The
  orientation is the Issue #470 one: in `compare/{base}...{head}` the numbers
  describe the **head**, so the milestone branch must be the head.
- **What it costs.** The comparison is memoised per (repo, milestone branch) for
  60 seconds, so the N children of one milestone in a single Priority 1.65 sweep
  cost **one** API call, and a PR based on the default branch costs none. The
  memo expires well inside a cycle, so the next sync is seen rather than a stale
  reading held for the life of the process.
- **What the worker does.** It first tries the same inline milestone sync the
  child run uses before cutting a branch (Issue #2005 / #1780), once per
  milestone per cycle. A clean landing (or a sync PR that merges in the
  remaining budget) invalidates the compare memo and arms the PR in the same
  cycle — at creation, on the post-scan sweep, and on priority 1.65. A
  conflicting sync is never side-picked, but it no longer holds the child back
  either: the reason is posted on the PR and `--auto` is issued regardless
  (Issue #2460), leaving GitHub to release the merge when the base's ruleset
  allows it; the periodic 1.72 sweep levels the branch. The armed outcome still
  names the behind base (`deferral: "milestone-behind"`) for logging, so the
  PR-maintenance scan treats a healthy child as landed rather than escalating it
  to `needs-human`.
- **A behind base with no required checks is still held.** Arming is only safe
  while something holds the merge, and on an unprotected base nothing does:
  `--auto` there merges immediately whatever CI says (Issue #4375), and the
  gated direct merge only measures the head against its own base, not the base
  against the default branch. Either route would land the child on a stale tip —
  the side-pick this section exists to prevent — so a behind base that does not
  enforce required checks defers to the next scan instead, until the periodic
  1.72 sweep has levelled the branch (Issue #2460). A protection lookup that
  _fails_ reads as unprotected here, as it does everywhere else in the arming
  path. The protection is settled **before** the sync reason is written, so that
  one comment says which of the two happened — a held PR is never told it was
  armed.
- **The milestone sync PR is exempt.** Its base _is_ the milestone branch and
  its head is `sync/milestone-*` — it is the PR that clears "behind". Deferring
  it for the state it exists to fix would deadlock the milestone: the sync could
  never land, the branch could never catch up, and no child could ever merge.
  `isMilestoneSyncBranch(headRefName)` skips the check, and the exempt PR costs
  no comparison at all. A head that cannot be read defers as `lookup-failed`
  rather than guessing which PR this is.
- **…but a sync PR whose base is the _default_ branch is closed, never merged**
  (Issue #1967). A sync PR merges the default branch into a milestone branch, so
  one targeting the default branch has had its base deleted and been retargeted
  there by GitHub — approval and auto-merge carried over, and a diff that
  reverts the milestone's own work. `enableAutoMerge` — the door every arming
  path goes through — closes a same-repository `sync/milestone-*` head on the
  default branch before either GitHub's `--auto` or the gated direct merge is
  reached, posting the reason on the PR. A default branch it cannot read, or a
  sync PR whose own base cannot be read (Issue #3614), defers as
  `sync-base-unreadable` rather than arming. See
  [INTERNALS](INTERNALS.md#-a-sync-pr-never-outlives-the-branch-it-targets).
- **An unreadable comparison defers as `lookup-failed`**, exactly as an
  unreadable route does (Issue #477). "I could not read it" is never actioned.
- **Who holds the merge.** GitHub does, not the worker. Once `--auto` is issued
  the merge is GitHub's to release, and nothing the worker decides afterwards is
  consulted. The `milestone/**` ruleset holds the merge until the child's
  required checks pass; it does **not** require the branch to be up to date.
  Setup writes every `milestone/**` ruleset to the GRQ-AutoTrader template,
  whose `strict_required_status_checks_policy` is `false` (Issue #2623), so an
  armed child whose base is still behind lands on green checks and the 1.72
  sweep levels the milestone branch afterwards.
- **The strict policy is no longer a finding.** Issue #2461 made
  `assessMilestoneRuleset` in
  [`worker/deno/lib/milestone_ruleset_check.ts`](../worker/deno/lib/milestone_ruleset_check.ts)
  raise a `non-strict-checks` error on a ruleset without the strict policy.
  Issue #2623 removed it: setup writes that policy as `false` itself, and must
  not report the ruleset it just wrote as broken. The findings that remain for a
  `milestone/**` ruleset the fleet cannot rely on — `no-required-checks`,
  `create-blocked` and `unreportable-checks` — are printed per repository by
  `setup`'s ruleset pass (`reportMilestoneRuleset`).

Two callers deliberately do **not** require a synced base. The post-merge
landing check (`merge_landing.ts`) asks a different question — that PR has
already merged, and how far the branch has drifted since says nothing about
whether its work landed. `directMergePr()` is not opted in either: on the
automated routes it is reached only _after_ `enableAutoMerge` has run this gate
(the fallback fires on `not_allowed`, never on a deferral), and the one route
that reaches it directly is the explicit operator command
`merge-if-checks-passed`, which is a human asking for that merge by name.

## Hands-off landing — precedence and loud failure

The auto-fix loop (fetch → diagnose → fix → merge) is only hands-off if a green
fix PR actually lands. Two things make that true.

**Every repo and every fleet author is swept.** The main loop's priority 1.65
sweep (`sweepAutoMerge` in
[`worker/deno/lib/auto_merge_sweep.ts`](../worker/deno/lib/auto_merge_sweep.ts))
lists PRs for **every push-capable fleet author**, the same set
`getBlockingPRForIssue()` defers `work-on` issues to. A single-login sweep left
`GRQ-GTC#305` — authored by a sibling fleet account — with no merge attempt
logged against it for five days while its repository stayed frozen.

It also walks the **monitored repo list**, not the repos with claimable work: a
repo whose only PR blocks all of its own issues has no claimable work by
construction, so a work-driven sweep would never revisit it. That was already
true before the sweep was extracted; it is now asserted by a test rather than
left to be re-broken.

**A PR is armed when it is created, not next cycle.** The sweep is a
**backstop**, never the primary mechanism. Priority 1.65 runs near the top of a
cycle and the Priority 2 issue scan — the pass that raises PRs — runs after it,
so a PR raised by cycle N is structurally invisible to cycle N's sweep. PR #1133
was created 51 minutes after that cycle's sweep and sat green, unblocked and
unarmed until a human merged it, freezing every sibling issue the blocking guard
defers to it (Issue #1136).

Two changes close that window:

- **Arm at creation.** The completion phase calls `finalisePr` immediately after
  `gh pr create` for **every** PR it raises, milestone children included. GitHub
  then lands the PR the moment its checks pass, with no cycle boundary involved.
  The milestone _summary_ PR is raised by `milestone_completion.ts`, not here,
  and arms itself there through the same `finalisePr` chokepoint (Issue #2458) —
  head the milestone branch, base the default branch — so it too is armed before
  the function returns rather than waiting for the next sweep. Every arming is
  re-gated on open children at merge time by `decideSummaryPrMerge` (Issue
  #3909), so neither a child PR nor the summary PR merges a milestone early: an
  open child withholds the arming and the gate's own comment is the only one
  posted, while a refusal nothing else explained gets exactly one reason comment
  naming the sweep retry (Issue #2457). The same gate is also re-gated on each
  sub-issue's declared dependencies (Issue #3014): a dependency still open, or
  closed into a different still-open milestone, withholds the summary PR's merge
  the same way an open child does, until it lands. A repository with
  `skip_auto_merge` set has its summary PR raised and left unarmed, exactly as
  the sweep already treats it.
- **Sweep again once the slots drain.** `runPostScanAutoMerge` in
  [`worker/deno/lib/run_core.ts`](../worker/deno/lib/run_core.ts) repeats the
  sweep at the end of a cycle that did work, catching the paths arming cannot:
  an arming call that failed, a host that died mid-run, and an unprotected base
  whose gated direct merge deferred because CI was still running when the PR was
  raised. It lists **live**, not from the iteration-scoped `prs_${author}` cache
  the 1.65 sweep filled before those PRs existed. An idle cycle skips it and
  says so — it raised nothing to sweep.
- **Drafts are skipped, not failed** (Issue #1800). GitHub refuses to arm
  auto-merge on a draft ("Pull Request is still a draft"), and the sweep used to
  log that refusal as a failure every cycle for as long as the draft stayed
  open. The fleet listing now carries `isDraft`; the sweep skips a draft with
  one line the first time this process sees it, and an arming call that still
  meets a draft (at creation, or from a listing written before the field
  existed) returns the typed `draft` outcome, logged at info. A draft is the
  author asking for eyes — marking it ready is what puts it back in the sweep.
- **A `needs-human` PR is left alone** (Issue #6122). It waits on a person, so
  the sweep skips it before anything else and logs the skip. There is no base
  check, draft self-heal, arming, branch update or merge. The sweep does not
  disarm it either, so an already armed PR stays armed, even on a base that
  takes the gated direct merge. It returns to the sweep once the label is
  removed. If a branch-refresh refusal it had already posted a
  diagnostic comment about is still recorded, the sweep clears that record and
  updates the comment once to say the refresh is on hold.
- **Orphaned fleet drafts are readied and armed** (Issue #4952). A fleet draft
  that nothing else will ever mark ready — its issue has no live claim and its
  body does not open with the draft-continuation marker — is the one draft the
  sweep does not skip. Its `readyOrphanedDraft` hook
  ([`draft_pr_self_heal.ts`](../worker/deno/lib/draft_pr_self_heal.ts)) readies
  it only when the head branch names an open issue (`issue-<N>-…`) with no
  assignee among the fleet authors, and the body does not open with a marker. A
  marker quoted mid-body, in a code span or in prose, does not count. The
  PR-body sync keeps a leading marker when it rebuilds a held draft's body
  (after a merge-conflict repair or at a completion exit), so that rebuild does
  not turn a hold into an orphan. The sweep only lists PRs by fleet authors, so
  the author rule holds by construction. The hook marks the PR ready and waits
  for its ready-for-review CI to start (Issue #4160). When the CI starts, the
  sweep arms the PR in the same pass. When it does not, the PR is left ready but
  unarmed, and a later pass arms it once CI has run. A failed `gh` call is
  logged with the PR number and the PR is not armed in that pass. Any other
  draft is skipped as above.
- **A draft continuation with a promotion record is retried** (Issue #5996). A
  body that opens with the draft-continuation marker is still a hold, with one
  exception: a draft carrying a promotion record
  (`<!-- vibe-ready-promotion … -->`) written by a fleet author for the PR's
  live head, left when completion's `gh pr ready` failed. On any worker the
  sweep re-reads the newest fleet-authored record (an unreadable comment read
  keeps the draft held), then checks the live head (it must equal the record's
  head, else stale head and no change), the backoff (`next-after`: 30 minutes
  doubling per attempt, capped at 6 hours), the attempt bound (after 6 attempts
  the record becomes `exhausted`, the sweep stops and the next completion run
  retries) and the issue (open, with no fleet-author assignee). Only once all
  of those pass are the PR's review decision and live labels read, last and
  immediately before marking ready (`gh pr view --json reviewDecision,labels`).
  A due record (live head matches, backoff passed,
  attempts below the bound) whose issue is closed, or whose head branch names no
  issue, is logged and reported as a `draft_promotion` / `ready_retry` event
  whose next action is `none: its issue #N is closed, so no completion run will
  retry the promotion` or `none: its head branch names no issue, so no
  completion run can retry the promotion`. It is not readied, its review
  decision is not read, no attempt is counted and the record is unchanged. An
  open issue a fleet author holds still returns silently, since that run is
  working on it.
  A live `needs-human` label (any case) keeps the draft held, counts no attempt
  and logs a `draft_promotion` / `ready_retry` event whose next action is for a
  person to remove the label; this re-reads the explicit hold at decision time,
  since the sweep's listing may predate the label. `CHANGES_REQUESTED` keeps the
  draft held, counts no attempt and leaves the record unchanged, because a
  person resolves it; it logs a `draft_promotion` / `ready_retry` event on every
  pass, whose reason says the review requests changes and whose next action is
  to address them. An unreadable decision (a failed read, or a response without
  a string `reviewDecision` or without a `labels` array) also keeps the draft
  held, but counts as a failed ready attempt through the same failure path, once
  the record write succeeds: the attempts go up, `next-after` backs off (30
  minutes doubling, capped at 6 hours), the cause is classified from the read's
  error text (for a malformed response, from a worker-written text, so `other`),
  and after 6 attempts the record becomes `exhausted` and the sweep stops (the
  next completion run retries). The write first re-reads the PR's comments (one
  paginated REST read) and then PATCHes the existing record comment (or POSTs
  one). If that write fails, no attempt is counted and `next-after` does not
  move: the failure is logged ("could not record the unreadable review read
  ..."), and the sweep re-reads the review decision on its next pass. The record
  comment names the failed step as "the review-decision read before
  `gh pr ready`". The event keeps its reason (the review decision is unreadable)
  and its next action is the retry time, that the sweep stopped, or (when the
  write failed) that the sweep re-reads the review decision on its next pass.
  `APPROVED`, `REVIEW_REQUIRED` or an empty decision proceeds: GitHub still
  enforces review and required checks at merge, since arming uses the normal
  `--auto` path with no bypass. The sweep then marks the PR ready with a
  stale-head guard (if the head moved, nothing changes and no attempt counts),
  waits for ready-for-review CI to start on that head (Issue #4160) and arms
  through the normal path only then. Success sets the record to `promoted`; a
  failure updates attempts, cause and `next-after`. A draft with no record (a
  timed-out, unfinished continuation or an intentionally held rollout draft)
  stays held, and the `needs-human` skip still applies first. On each pass where
  its issue is closed (whatever its assignees), its branch names no issue, or
  its issue is open and no fleet author holds the claim, it is logged as held,
  naming its `Part of #N` (when the body has one), stating that its body opens
  with the draft-continuation marker and has no fleet-authored promotion record,
  its age (hours since the PR's `createdAt`, read in the same `gh pr view`
  call), its blockers (on the open, unclaimed path, the open or unreadable ones,
  then any closed ones; elsewhere the declared ones) and its resume condition.
  Blockers are the `Depends on` / `Blocked by` references (outside code spans)
  in the PR body then the issue body, de-duplicated, or "no declared blocker"
  (the log says "no open blocker" when every declared blocker is closed). For an
  open, unclaimed issue (only that path) each declared blocker's state is read
  with one `gh issue view <N> --repo <repo> --json state` (GraphQL) per blocker
  per pass. A closed (or merged) blocker is listed in `closedBlockers` and
  dropped from the resume condition. An open blocker, or one whose read fails, lacks
  a `state` or reports a state other than open, closed or merged, stays in
  `blockers` (fail closed) and the read failure is logged. The resume condition is that the remaining blockers close (when any
  remain), then a completion run of its issue records a ready promotion for its
  head; for a closed issue or a branch that names no issue it is "none", because
  no completion run will record one, and no blocker state is read there
  (`blockers` stays the declared list and `closedBlockers` is empty). It also
  logs a `draft_promotion` / `held_no_record` event (result `skipped`) carrying
  that age, the `Part of` issue, the `blockers` and `closedBlockers` lists and
  the resume condition as its next action. An open issue a fleet author holds is
  not reported (that run is still working on the draft); a failed, assignee-less
  or state-less issue read is only logged, and the next pass re-reads. Each
  attempt logs a `draft_promotion` / `ready_retry` event to
  `logs/self-heal.jsonl` (reported by `self-heal-summary`). A stranded
  stale-head or exhausted record logs the same event on every pass, and a
  waiting record logs its age, cause and next action. `self-heal-summary` lists
  under "Stranded drafts" each PR whose latest `draft_promotion` event in the
  window is not a successful promotion and is from the last 24 hours, with its
  age, reason and next action, once per PR however many passes logged it. A
  still-stranded draft is re-reported every pass, so one not reported for 24
  hours (readied by its completion run, merged or closed) drops off. Marking
  ready never approves or merges, review and required checks are unchanged, and
  a stale draft-state CI run is never re-run (Issues #4160, #5966).

```mermaid
sequenceDiagram
    participant C as Cycle N
    participant S as Auto-merge sweep
    participant W as Issue work (Priority 2)
    participant G as GitHub
    C->>S: priority 1.65 sweep
    S->>G: arm/merge PRs that already existed
    C->>W: claim issue, run agent
    W->>G: gh pr create
    W->>G: gh pr merge --auto --squash (armed at creation)
    C->>S: post-scan sweep (slots drained, live listing)
    S->>G: backstop — anything arming missed
```

**Precedence is fixed, not a race.** The auto-merge scan
(`ensureAutoMergeOnOpenPrs` in
[`worker/deno/lib/pr_maintenance.ts`](../worker/deno/lib/pr_maintenance.ts))
tries GitHub's **native auto-merge first**, and falls back to direct merge when
native auto-merge is refused because the target branch is unprotected, or is
switched off on the repository. Two bases take the gated direct merge first,
inside `enableAutoMerge`: one with no required checks (Issue #4375), and a
protected one whose required checks are not strict, or whose strictness cannot
be read, unless it has a merge queue or is a `milestone/**` branch
([Issue #5693](#merge-result-freshness-issue-5693)). A base found
protected only through a policy refusal follows the same rule
([Issue #1763](#an-unprotected-default-branch-needs-an-approval-not-a-refusal)).
Where the worker arms, native auto-merge is idempotent, so a consuming repo's
own `auto-merge.yml` arming the same PR converges on the identical state. On a
base that takes the gated merge the worker does not arm; an arming made by a
consuming repo's workflow or a person stays in place and lands when GitHub
allows. Strict required checks or a merge queue close that.

**A sweep that does nothing says so.** Every repository the sweep visits
produces a line: the candidate PR numbers it found, or `no candidates` when the
fleet had no open PR there. Every attempt's outcome is logged by
`logAutoMergeOutcome` with the repo, PR number and result. Without those lines
"the sweep found nothing" and "the sweep refused everything" read identically,
which is why five unarmed PRs in one day were each treated as an isolated
omission rather than one defect (Issues #470, #1136).

**A blocked merge is never silent.** Every outcome runs through
`handleMergeAttempt()` in
[`worker/deno/lib/merge_block_escalation.ts`](../worker/deno/lib/merge_block_escalation.ts),
which maps it to exactly one of four dispositions. None of them hands the PR to
a human (Issue #4304): every PR merges once it is approved and green, and the
worker keeps working it until it does.

| Outcome                                                | Disposition     | Worker behaviour                                                                                                   |
| ------------------------------------------------------ | --------------- | ------------------------------------------------------------------------------------------------------------------ |
| Merged, or native auto-merge armed                     | `landed`        | Nothing — the PR will land unattended                                                                              |
| Checks pending or failed                               | `await_checks`  | Log and wait; the CI-fix loop owns a red check; its 3-attempt cap closes the PR and redoes its issue (Issue #4304) |
| Branch behind its base                                 | `update_branch` | Shared readiness policy requests a refresh only when eligible; otherwise logs the reason and retries next cycle    |
| No checks at all on the head commit                    | `retry`         | Readiness policy checks current-head and test-merge required contexts; a missing required result is not refreshed  |
| Head moved after its checks were read                  | `await_checks`  | Log and wait; the new head's checks are on their way and the next cycle re-evaluates                               |
| Merge refused (protection rule, conflict, unmergeable) | `retry`         | Guarded refresh is requested when eligible; conflict resolution stays on the merge-conflict ladder                 |

A hold or refusal from `enableAutoMerge`'s own gated merge, whatever its
reason, reaches the sweep as `merge_error` and so is a `retry`, unless it is a
milestone deferral (a behind milestone base is `await_checks`).

A failed branch update is retried the same way. A PR that conflicts with its
base is the merge-conflict ladder's, which finds it by its mergeable state; that
conflict path posts no comment and applies no `needs-human` label. The
auto-merge sweep is the exception for strict-base refreshes: after the same
transient mergeability or test-merge-parent refusal on two consecutive passes,
it posts or updates one diagnostic PR comment and emits a fleet-health error log
while continuing automatic recovery. It never applies `needs-human`.

Review requests are **informational**: a requested reviewer never blocks a fix
PR. Only branch protection can require an approval, and that is a per-repo
setting. Branch upkeep (Issue #2702) and strict-base refresh readiness consult
`reviewDecision`: a PR at `CHANGES_REQUESTED` is **never branch-updated** — not
by the auto-merge sweep's armed-and-behind rule (Issue #2462), nor by the
Priority 1.6 branch-update pass. It cannot merge until the review is answered,
so the update unblocks nothing, and on GRQ#5032 it moved the head underneath the
owner's review. Both read the decision from a call they already make — the
sweep's live `gh pr view`, the branch-update pass's batched GraphQL state — and
log the skip at info.

An armed PR that is behind and has `REVIEW_REQUIRED` also waits for a review of
its current head before the shared strict-base refresh. The auto-merge sweep
logs that wait at info, and the babysitter leaves it for review rather than
repeatedly acquiring a branch lock for a refresh the shared policy refuses.
Conflicts, failing CI and requested changes remain actionable.

Every fleet PR is armed for auto-merge and stays armed (Issue #4291), except on
a base that takes the gated direct merge: there any fleet arming is removed
(except on a `needs-human` PR, below), and the PR lands through that merge
instead ([Issue \#5693](#merge-result-freshness-issue-5693)). On a base that
arms, PRs do not merge until they have a review approval and CI is green, and
GitHub enforces both; a base that takes the gated direct merge follows the
[gated-merge rules](#merge-result-freshness-issue-5693) instead. No review or
finding withholds arming, and no label disarms a PR; only the gated-merge
routing, the routing holds above (a closed milestone route, a retargeted base, a
retargeted sync PR, an open-children summary PR) and a draft withhold arming or
disarm. The only label the auto-merge sweep honours is `needs-human`: it leaves
that PR alone, so it neither arms, disarms nor merges it, on any base
(Issue #6122). Arming when a PR is raised (`enableAutoMerge`) reads no label.
The only drafts the sweep arms are an orphaned fleet draft, which it readies
first (Issue \#4952), and a draft continuation with a promotion record for its
live head (Issue #5996); see _Drafts are skipped, not failed_ above. When a
pre-PR verifier finding or a Standards violation survives its recovery turn on
an existing PR (Issues #3382, \#3796), the completion phase posts the findings
on that PR and still arms it. A top-level findings comment whose first line is
`<!-- vibe-pre-pr-verifier-hold -->` and whose author is a fleet login is
actionable feedback, including when this host wrote it; a fleet eyes reaction
prevents repeat processing (Issue \#3798).

A repository with auto-merge switched off is no exception (Issue #4304):
`enableAutoMerge()` falls back to the same gated, SHA-pinned direct merge an
unprotected base takes, so the PR lands once it is approved and green instead of
carrying a "merge it manually" note.

The scan lists PRs authored by the worker only, so **human-authored PRs are
never commented on or merged** by this path.

```mermaid
flowchart TD
    A[Auto-merge scan<br/>worker-authored PR] --> S{"No required checks, or not strict or unreadable<br/>with no merge queue and not milestone?"}
    S -- yes --> D["enableAutoMerge's own<br/>gated direct merge"]
    S -- no --> B[gh pr merge --auto]
    D -- merged --> L[landed]
    D -- "held or refused" --> E
    D -- "policy refusal on an apparently unprotected base:<br/>strict, queue or milestone" --> B
    B -- enabled --> L
    B -- "not allowed (branch unprotected)<br/>or auto-merge off on the repo" --> C[fallback directMergePr — backstop gate]
    B -- other failure --> E
    C -- merged --> L
    C -- "pending / failed / changes_requested" --> W[await_checks<br/>log and wait]
    C -- behind target --> R[Shared readiness and base owner]
    R -- ready and selected --> U[update-branch<br/>checks re-run]
    R -- waiting or not ready --> W
    C -- "merge-queued default branch" --> Q[await_checks<br/>the queue lands it]
    C -- "refused, including by policy" --> E[retry:<br/>update-branch when eligible, warn,<br/>try again next cycle]
    U -- update fails --> E
```

## Read-only default branch

The default branch must only ever change via a **verified merge**. The worker
never pushes commits directly to it — no formatting changes, no version bumps,
no dependency bumps, no lint/scan fix-ups. Every such change rides a normal
feature-branch PR and passes through the pre-merge enforcement like any other
change.

This is enforced at the single git-push choke-point by
`assertPushTargetAllowed()` in
[`worker/deno/lib/git_push.ts`](../worker/deno/lib/git_push.ts), through which
`commitAndPushPending()` and `pushUnpushedCommits()` flow:

- **Fails closed on the default branch.** When the resolved default branch
  equals the target branch, the push is rejected with an explicit error.
- **Fails open when the default cannot be resolved.** If `origin/HEAD` is unset
  the default branch is unknown, so a legitimate feature-branch push is never
  blocked by a transient lookup failure — direct-to-default is only possible
  when the target literally equals the resolved default.
- **Opt-out reserved for merge machinery.** An `allowDefaultBranch` parameter
  (default `false` = forbid) exists only for the legitimate merge path that must
  update the default-branch ref.
- **Worker-owned state files are unstaged, not allowed through** (Issue #1661).
  Between `git add -A` and the pre-commit safety gate, `commitAndPushPending()`
  drops the worker's own state files (`.heartbeat_<owner>_<repo>_<n>`,
  `.heartbeat-marker_<owner>_<repo>_<n>`, `.vibe_default_branch` — the shapes
  `worker/deno/lib/worker_state_paths.ts` defines) from the index and warns,
  naming each path. The gate never sees them, so a stray worker file no longer
  costs the whole commit; the gate itself is unchanged and still refuses every
  genuinely hidden or secret-bearing path.
- **A merge's already-tracked hidden files are not the agent's** (Issue #2737).
  Merging the base branch in stages every path the base changed, including
  hidden files it already tracks (`.claude/…`). The gate exempts a staged path
  only when its blob and mode are identical to that path on `MERGE_HEAD`, and
  logs each exemption at INFO. A hidden or secret file the agent adds or edits
  during the merge is still refused; with no readable `MERGE_HEAD` nothing is
  exempt. See [SECURITY.md](../SECURITY.md) for the full rule.
- **The same holds for a merge commit a rung wrote itself** (Issue #2739). When
  the sync adopts a milestone merge commit it did not write, a flagged path is
  exempt only when its blob and mode are identical on the default branch's tip,
  and only when that tip and the pre-merge commit are the commit's two parents.
  Each exemption is logged at INFO. Agent-added or agent-edited hidden or secret
  files are still refused, and an unreadable parent exempts nothing.
- **Nor is a hidden file the default branch already publishes** (Issue #2774).
  Outside a merge too, a staged path is exempt when its blob and mode are
  identical to that path on the default branch's tip, read from the local
  `origin/<default>` ref that `origin/HEAD` names, never fetched. Each exemption
  is logged at INFO naming the ref. An added, edited or deleted hidden or secret
  file is still refused, and an unresolvable `origin/HEAD` exempts nothing.
- **Nor is a hidden path the repository's own `.gitignore` re-allows** (Issue
  #3296). A staged hidden path outside the fleet-wide allowlist is exempt when
  `git check-ignore` finds an explicit `!`-negation rule, decided by that
  repository's own tracked, unmodified root `.gitignore` itself, for the path or
  an ancestor directory — for example this repository's `.gitignore` re-allows
  `.claude/skills/` and `.claude/agents/` (Issues #2675, #2976).
  `HEAD:.gitignore` must also match `.gitignore` on the local `origin/<default>`
  ref, so a re-allow committed only on the branch under review cannot exempt a
  later commit on that branch (PR #3308 review). Every forbidden secret pattern
  stays refused regardless, and if `.gitignore` cannot be read, has been
  modified, differs from `origin/<default>`'s copy, or no rule decides the path
  at all, nothing is exempt. See [SECURITY.md](../SECURITY.md) for the full
  rule.

Existing maintenance that touches files (bump-deps, gitignore/gitattributes
sync) **stages locally and rides the next feature-branch PR** — it never pushes
to default. `directMergePr()` additionally applies `prTargetsDefaultBranch()` as
a blast-radius guard at every call site.

## Workflow-trigger normalisation

To honour **"don't re-run required status checks on the default branch"**,
test/lint/scan workflows are made **PR-only** while publishers keep firing on
push. Classification drives the decision:

| Category                       | Examples                                                                                                                        | Trigger policy                                                                                |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| **test / lint / scan**         | `deno test`/`lint`/`check`, `cargo fmt`/`clippy`, `eslint`, `pytest`, `actionlint`, `semgrep`, `gitleaks`, audits               | **PR-only** — drop `push:` to default; keep `pull_request` / `schedule` / `workflow_dispatch` |
| **deploy / publish / release** | `gh release`, `npm`/`cargo`/`deno publish`, `softprops/action-gh-release`, `actions/deploy-pages`, `aws-actions/*`, docker push | **Keep `push:`** — reporting a publish failure at PR stage is too late                        |
| **ambiguous**                  | mixed or unknown signatures                                                                                                     | **Left as-is** — never risk breaking a publisher                                              |

The classifier (`classifyWorkflow()` in `workflow_classifier.ts`) is a pure
function returning a category, a confidence level, and the evidence (matched
signatures) used. A workflow is classified `deploy` when any step matches a
publisher signature; otherwise `test` when steps match test/lint/scan
signatures; mixed or unknown signatures resolve to `ambiguous`.

### Detect and file, never bulk-rewrite

The worker does **not** bulk-rewrite workflow YAML — a blind rewriter risks
losing comments and breaking publishers. Instead the `github-actions-audit`
idle-task template **detects and files**: for each high-confidence
test/lint/scan workflow whose `on:` block still includes `push:` to the default
branch, it files a `BP-TRIGGER-<workflow>` finding describing the change. Deploy
and ambiguous workflows produce no finding. The actual YAML fix then lands as a
normal worker PR, which itself passes through the pre-merge gate — keeping the
default branch read-only. The scan itself raises no PR (see
[`docs/GITHUB-ACTIONS-AUDIT-SCAN.md`](GITHUB-ACTIONS-AUDIT-SCAN.md)).

## No post-merge re-run of required checks

Required status checks run on the **feature branch / PR before merge**. They are
**not** re-run on the default branch after merge — that would be a duplicate run
with no enforcement value (the merge has already happened) and it would burn CI
minutes on every push to default. Making test/lint/scan workflows PR-only is
precisely what removes that duplicate post-merge run, while
deploy/publish/release workflows remain on push so publishing problems surface
at the only point where they are actionable.

## This repository's own `main` ruleset

The sections above describe the ruleset the worker configures on a **monitored**
repo. This repository's `main` is different: its ruleset is human-managed, so
the worker never writes it — and it drifted. `validate` was not a required
status check, so auto-merge fired on a PR whose `deno lint` was red and put
`main` red twice (PRs #825 and #832, recovered by #827 and #833). Nothing
reported the gap; the only evidence was `main` going red and a human noticing.

The fix is a committed payload plus a check that compares it against reality,
mirroring
[`infra/rulesets/release-tags.json`](../infra/rulesets/release-tags.json) for
tags:

- **[`infra/rulesets/main.json`](../infra/rulesets/main.json)** is the source of
  truth for the ruleset applied to `main`, including every required context.
- **The required set is derived, not remembered.** `pr_check_contexts.ts` reads
  the workflows and expands each job — matrix included — into the check contexts
  a PR into `main` always reports. Every one of them is either required by the
  payload or carries a recorded reason in `EXEMPT_CONTEXTS`. A new CI job that
  nobody adds to the ruleset fails the test suite, which is what closes the
  class rather than the two names that were missing.
- **A path-filtered workflow never contributes.** `dependency-audit` runs only
  when a lockfile changes, so requiring one of its contexts would leave the
  merge box waiting for a check that never arrives — the same trap the
  reported-check-name intersection avoids above.

```mermaid
flowchart LR
    W[".github/workflows/*.yml"] -->|expand jobs + matrix| D["Contexts every main PR reports"]
    D --> R{"required in<br/>infra/rulesets/main.json?"}
    R -->|no, and not exempt| F["Test suite fails — drift"]
    R -->|yes| L["check-main-ruleset"]
    G["Ruleset GitHub applies"] --> L
    L -->|differs| O["Per-field diff + the gh api command"]
    L -->|agrees| K["main is gated by every check"]
```

Reconcile the applied ruleset against the file at any time — read-only, and it
skips loudly rather than passing when there is no credential:

```bash
deno run --allow-all worker/deno/mod.ts check-main-ruleset
```

Applying the payload needs **admin** on the repository, which the fleet's
service account does not hold; branch protection stays a deliberate human
action. The command prints the exact call:

```bash
gh api --method PUT repos/stSoftwareAU/VibeCoder/rulesets/21019403 \
  --input infra/rulesets/main.json
```

## Never push to a ruleset-gated PR head

The rule above protects a _branch_ from being locked. This one protects the
_agent passes_ from a branch that is already locked (Issue #1679).

`stSoftwareAU/GRQ#4702` is the case. Its head is the milestone branch
`milestone/4690-…`, and GRQ's ruleset applies `required_status_checks` to
`milestone/**`, so a commit can only reach that branch through a pull request.
The spelling, CI-fix and merge-conflict passes did not know that: each checked
the head out, let the agent commit on it, and pushed —

```text
remote: error: GH013: Repository rule violations found for
  refs/heads/milestone/4690-….
remote: - 2 of 2 required status checks are expected.
```

— once per worker run, for as long as the PR stayed open. Each refusal spent a
merge-conflict attempt or a CI-fix retry on a push that could never land, and
the spelling pass then claimed the refused push had landed.

So every pass asks
[`worker/deno/lib/gated_head_guard.ts`](../worker/deno/lib/gated_head_guard.ts)
**before** the branch is checked out:

```mermaid
flowchart TD
    A[PR pass picks up a PR] --> B{"Head is a milestone branch?"}
    B -- no --> W[Work the PR as before]
    B -- yes --> M{"Which pass?"}
    M -- merge-conflict --> S["Conflict takeover, same cycle:<br/>open or reuse one milestone-fix PR"]
    M -- spelling --> C[GET /rules/branches/head]
    C -- unreadable --> W
    C --> D{"required_status_checks<br/>or pull_request rule?"}
    D -- no --> W
    D -- yes --> E[Stand down: no agent run,<br/>no attempt, no retry]
    E --> F[One comment per branch,<br/>naming the rule]
    S --> F2["Skip only while another host<br/>holds a live lock (logged)"]
    M -- CI fix --> G[GET /rules/branches/head]
    G -- unreadable --> W
    G --> H{"required_status_checks<br/>or pull_request rule?"}
    H -- no --> W
    H -- yes --> I{"Open same-repository milestone-fix<br/>PR for this PR, opened by a fleet author?"}
    I -- yes --> J["Stand down silently: no agent run,<br/>no attempt, no retry, no comment"]
    I -- no --> K["Fix on milestone-fix/pr-N-ci-n,<br/>PR into the gated head,<br/>auto-merge armed"]
    M -- review feedback --> G2[GET /rules/branches/head]
    G2 -- unreadable --> W
    G2 --> H2{"required_status_checks<br/>or pull_request rule?"}
    H2 -- no --> W
    H2 -- yes --> K2["Fix on milestone-fix/pr-N-feedback-commentId,<br/>PR into the gated head,<br/>auto-merge armed<br/>(no pre-agent stand-down)"]
```

What each pass does with a `milestone/**` head:

| Pass            | On a `milestone/**` head                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Marker on the comment                                                           |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| Spelling fix    | `guardGatedHead` — stands down when a rule gates it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `vibe-gated-head`, owner `conflict takeover`                                    |
| CI fix          | Fixes on `milestone-fix/<leaf>/pr-<N>-ci-<n>`, raises an auto-merge-armed PR into the gated head; stands down before the agent runs (no retry spent) while an open fix PR for this head exists that the fleet opened from this repository (a same-repository head), or when the check for one fails, for example on bad JSON or a full results page (Issues #2907 and #3854)                                                                                                                                                                                 | None — the stand-down is silent; the open fix PR itself carries the explanation |
| Review feedback | Fixes on its own `milestone-fix/<leaf>/pr-<N>-feedback-<commentId>` branch and raises an auto-merge-armed PR the same way; no pre-agent stand-down — a different comment's fix in flight does not stop this one (Issue #2907). The delivery decision is made against origin: commits on the fix branch on origin that the PR head lacks are raised as a fix PR even when the run's local change/push view reads "nothing pushed" (for example the agent pushed the branch itself), so a pushed fix is never stranded behind a no-change reply (Issue #4466). | None                                                                            |
| Merge conflict  | **Conflict takeover in the same cycle**, gated or not: opens one `milestone-fix/<leaf>/pr-<N>-takeover-<sha12>` PR into the head, or reuses the open one (Issue #3031)                                                                                                                                                                                                                                                                                                                                                                                       | None — no stand-down; the takeover's attempt and conclusion markers             |

- **The merge-conflict pass takes a milestone head over in the same cycle**
  (Issue #3031). It used to stand down and leave the head to the milestone sync
  (Issue #1772), and GRQ-AutoTrader#2028 and #1957 both stalled there until a
  human merged the base by hand. Now `processMergeConflict` calls
  `runConflictTakeover` for any `milestone/**` head, decided on the branch name
  alone: the takeover resolves on a `milestone-fix/**` side branch and opens one
  PR into the milestone branch, or reuses the open one, so a milestone PR never
  gets a second fix PR. It never pushes the head, so it cannot race the sync's
  push. It skips only while another host holds a live PR lock, and the log line
  names that host and the lock's age. A failed takeover posts a `failed` marker
  that counts against the shared `CONFLICT_RESOLUTION_BUDGET`, the same as the
  ordinary route. No stand-down comment is posted. The CI-nudge behaviour (Issue
  #1762) is unchanged by this.
- **The spelling pass's agent never runs on a gated head**, so nothing is
  committed that cannot be pushed, and no attempt or retry is spent —
  `guardGatedHead` runs before the checkout.
- **CI fix and review feedback fix instead of standing down** (Issue #2907).
  Each checks the gated head's rules the same way, but instead of refusing
  outright it works on a `milestone-fix/<leaf>/pr-<N>-ci-<n>` (CI fix) or
  `milestone-fix/<leaf>/pr-<N>-feedback-<commentId>` (review feedback) side
  branch, runs the agent there, and — once the fix pushes — opens (or reuses) an
  auto-merge-armed pull request into the gated head via `raiseMilestoneFixPr()`
  (`milestone_fix_pr.ts`). A retry is spent on that attempt exactly as an
  ungated head would.
  - **CI fix stands down before the agent runs** when `findOpenMilestoneFixPr()`
    finds an open `milestone-fix/pr-<N>-*` PR for that head that the fleet
    opened in this repository, so a repeat CI failure on the same PR does not
    spend a retry racing a fix already in flight.
  - **Review feedback has no such pre-check** — each comment gets its own
    `feedback-<commentId>` branch, so a different comment's fix in flight does
    not stand this one down. `raiseMilestoneFixPr()`'s own reuse only matches
    that exact branch name, which recurs solely on a retried attempt at the same
    comment.
- **The fix PR's merge method follows its head** (Issue #3596). A
  `milestone-fix/**` PR into a `milestone/**` base merges as a merge commit when
  its head merges the default branch, and as a squash otherwise
  (`milestoneFixMergeMethod` in `milestone_fix_pr.ts`). A squash of a head that
  carries a merge of the default branch drops that ancestry, so the final PR
  stays CONFLICTING. Creation arming has no same-repository check, because the
  worker pushed the branch itself. The Auto-Merge sweep and the direct merge
  apply the rule only to same-repository heads, so a fork's fix-shaped head
  still squashes as before. Where the repository forbids merge commits, a fix PR
  that needs one is refused and never squashed: at creation with a warning and a
  PR comment; on the sweep with a logged warning and a failed result; in the
  direct merge with an error. Each names Settings → Pull Requests → Allow merge
  commits. If the method cannot be read, the PR is not armed or merged: at
  creation with a warning and a PR comment; on the sweep as a failed result,
  re-read next scan; in the direct merge refused with an error, retried on the
  next maintenance scan.
- **The CI-nudge pass asks too** (Issue #1762). Its `none` path adds an empty
  commit and pushes it to the head, so on VibeCoder#1741's own milestone head it
  was refused with GH013 every cycle the PR stayed a nudge candidate. The guard
  now runs before that checkout; a gated head is recorded as a `noop` nudge and
  left for the milestone completion path. The `queued` path only re-runs a
  workflow and pushes nothing, so it is not gated.
- **One comment per branch, not one per run.** The comment carries a hidden
  marker — `<!-- vibe-gated-head branch="…" at="…" -->`; a later run that finds
  the marker stays silent. (The retired merge-conflict stand-down's
  `<!-- vibe-milestone-head … -->` marker is no longer posted, Issue #3031.)
  Dedup matches on the `branch="…"` prefix, so a legacy marker without `at=`
  still suppresses a repeat comment. A comment thread that cannot be read posts
  nothing and says so in the log — a duplicate every run is the noise this
  removes.
- **Each stand-down names its owner and a takeover time** (Issue #2997).
  `buildGatedHeadComment` (owner `conflict takeover`) adds an **Owner:** line
  naming the pass that now owns the conflict, and a
  `**Takeover at <ISO-8601 UTC>**` line, which is the stand-down time plus
  `CONFLICT_OWNER_CHECK_HOURS` (2 hours): if the PR head has not moved by then,
  the merge-conflict pass takes the conflict back and fixes it forward. A
  builder given a non-finite time throws, so a comment with no takeover time is
  never posted. The merge-conflict pass's own park comment
  (`buildParkedPrComment`, owner `conflict takeover`) carries the same two
  lines — see
  [`docs/workflows/merge-conflicts.md`](workflows/merge-conflicts.md) for the
  park comment. `readLatestStandDownAtMs(comments, isTrustedAuthor)` in
  `gated_head_guard.ts` is the pure reader for all three stand-down markers —
  `vibe-gated-head`, the legacy `vibe-milestone-head` (still read on PRs that
  carry one) and the park marker `vibe-merge-conflict-parked`: it returns the
  newest trusted marker's `at=` time (epoch ms), falling back to the comment's
  `created_at` for a legacy marker and ignoring untrusted authors. It is not yet
  wired to the stall watchdog — that is a later sub-issue of #2965.
- **Only `milestone/**` heads are assessed.** `GET /rules/branches/{branch}`
  does not account for the caller's bypass permission, so assessing every head
  would stand the passes down on repos where the fleet account can push
  perfectly well. A milestone head is the case #589 already settled: changes
  land there through a PR into the milestone branch.
- **Unreadable rules fail open.** The push is attempted exactly as before, and a
  genuine refusal is still loud on stderr. Failing closed would stop every
  milestone PR being worked on a transient API blip.
- **A push a ruleset refuses anyway spends no merge-conflict attempt** (Issue
  #1772). Rules only gate `milestone/**` heads here, so an ordinary head under a
  repo-wide ruleset still reaches the push and is still refused with GH013. That
  refusal recurs identically every run, so the pass posts no
  `vibe-coder:merge-conflict-failed` conclusion: it withdraws the attempt
  marker, logs `not charged: push rejected by ruleset`, and the next scan counts
  zero attempts. The drain carries on to the next conflicting PR — only a
  withdrawal made because the **run** was ending (`runEnded`) stops the pass, so
  one gated PR cannot starve the cycle. Every other push failure — a race, a
  network fault — is charged exactly as before.

A claim that the fix was pushed is now made against the remote in all three
passes: the spelling pass adopted `verifyPushLanded()`
([`push_claim_verification.ts`](../worker/deno/lib/push_claim_verification.ts),
Issue #579) and treats a failed commit-and-push as "not pushed" whatever the
local HEAD did.

## The merge-conflict attempt budget

A PR that conflicts with its base cannot run CI, so the merge-conflict pass
merges the base branch in for real rather than side-picking. That pass is
bounded by **two concluded attempts, with no wait between them** —
`DEFAULT_MAX_CONFLICT_ATTEMPTS`
([`pr_merge_conflict_scan.ts`](../worker/deno/lib/pr_merge_conflict_scan.ts)) —
the first attempt and one retry against whatever the base has become since
(Issue #2305). The second judged failure runs the abandon-and-restart rung, and
no outcome of the _scan's_ spent-budget route asks a person at all (Issue
\#2310); the resolution processor's own spent budget asks no person either — it
goes to abandon-and-redo in its turn (Issue #3032). A PR one concluded failure
in is due again on the very next pass: the four-hour cooldown that used to sit
between the attempts bought nothing a moved base does not, and two hosts are
kept off one PR by the cross-host lock rather than by a wait.

That rung closes the PR — never force-pushes it — and re-queues its originating
issue. A pickup label the issue already carries is kept as it is, so a restart
never demotes a `top-priority` issue; an issue carrying none gains `idle-task`,
the one pickup label the worker may apply, and no route through the rung parks
the issue at `needs-human` (Issue #2277). Every fallback on this path files one
`merge-fallback` issue recording what happened, linked from the closed PR (only a
milestone fallback whose check failed, then passed on the same tree, files none,
Issue #6334); a PR
whose originating issue cannot be found is closed too, and its flag carries
`idle-task` and the PR's diff summary so the flag _is_ the re-do item (Issue
\#2310). There is no cap on restarts per issue (Issue #3033): every redo starts
on a fresh branch cut from the base branch's current tip, never the abandoned
one. Its preconditions and its exits are in
[the merge-conflict workflow](workflows/merge-conflicts.md#%EF%B8%8F-abandon-and-restart-before-a-human-is-asked).

**Milestone branches spend the same budget.** `milestone_sync_streak.ts` exports
`MILESTONE_CONFLICT_ATTEMPT_BUDGET` as that same constant — one constant, two
consumers — so the PR ladder and the milestone ladder cannot drift apart. The
sync pass opens and concludes an attempt around every conflicting merge and
hands an exhausted budget on: to a rebuild first when a roll-back was already
spent on the branch, otherwise to the roll-back (Issues #1778, #4328); nothing
is posted to a comment, a label or an issue while an automatic attempt remains.

What does and does not spend an attempt:

| Attempt outcome                                                 | Charged? | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Failed** — the merge was judged unmergeable                   | Yes      | The conflict itself was looked at and beat the worker — or a clean merge produced a tree the repository's own check genuinely refuses, a conflict git could not see (Issues #4304, #4847)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **Disrupted** — opened, never concluded                         | No       | A restart, a swept heartbeat, or the worker killing the agent at the cycle deadline; the conflict was never judged (Issues #395, #1693). An agent that runs out **its own** timeout is judged and charged (Issue #2305)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **Not-charged** — a conclusion the branch is not answerable for | No       | The resolution gate refused an agent's resolution, the merge gate could not verify a clean merge's tree (a timeout, a check that could not run, an unreadable tree, a host rustc too old; Issue #4847, counted in `refusedCycles` and climbing on the fourth consecutive one), a ruleset refused the push, or the pass stood down before touching the branch. Not charged is not _no consequence_: a resolution-gate refusal that repeats unchanged is counted separately as a wedge, which holds the milestone's issues back and files one worker diagnostic in VibeCoder (Issue #2388). A resolution-gate refusal is also counted in `refusedCycles`, and the fourth consecutive one is charged as a failure so the branch climbs to the hand-off (Issue #4328); a cycle-budget deferral (`agent deferred: cycle budget`, the rung was not offered because too little of the cycle was left) is neither charged nor counted (it adds nothing to the ledger's `resolverDeclines`, which the resolver ladder reads), and the branch waits for a cycle with the runway (Issue #4517) |

**A provider outage is not a conflict** (Issue #2613). When the agent's provider
refuses the request — a spent balance (HTTP 402), a refused credential
(401/403), a usage limit, or a 429/5xx that outlasted its retries — the conflict
was never judged, so the attempt is concluded as disrupted and charged nothing.
The milestone sync reports the branch `disrupted`: no `merge-fallback` issue is
filed, no roll-back is attempted, gate repair stops, and the branch is left
exactly as it was for a later cycle. A PR conflict run cut short the same way is
not charged either. A spent balance is parked like a usage limit rather than
walking the model ladder, so it adds nothing to a failure streak or a repo
back-off. Provider authentication failures belong in operational health, not
GitHub issues — see
[INTERNALS.md → Provider outages and operational health](INTERNALS.md#-provider-outages-and-operational-health).

A disrupted attempt is re-attempted rather than charged, and is bounded
separately: `DEFAULT_MAX_DISRUPTED_ATTEMPTS` disruptions on one PR means the
disruption — not the conflict — is the problem, and it is logged loudly rather
than asking a person: no label is applied and the PR is left queued.

**A protective stop is not a conflict either** (Issue #5626). When the worker
stops a PR's conflict agent to protect the guest — the guest-memory floor
([CONTAINER.md](CONTAINER.md#a-running-agent-stops-at-the-guest-memory-floor-issue-4815))
or the host-disk park — the conflict was never judged. This holds for the
resolution run and for a pre-push gate-repair round alike. The merge is aborted
(or, in a repair round, the local merge is discarded), the attempt is withdrawn
without being charged, and no failed conclusion is posted: the attempt marker is
deleted, as for a provider outage. The conflict drain then stops for that pass
instead of starting the next PR's agent into the same low memory or full disk.

For a **PR**, the ledger is the attempt/conclusion marker comments on the PR
itself, so the bound holds across hosts and worker restarts. For a **milestone
branch that heads an open PR** (the milestone → default-branch PR), the sync
reads and writes the same shared marker comments, so a milestone branch and its
rollup PR cannot each believe they hold separate budgets (Issue #2998). Only a
**milestone branch with no open PR** falls back to the persisted per-branch
ledger in `milestone_sync_failures.json`, described in
[INTERNALS.md → the milestone conflict ledger](INTERNALS.md#%EF%B8%8F-the-conflict-attempt-ledger-a-milestone-branch-spends).
Either way a **success** is the only thing that refills the budget: a moved
default tip never refills the attempt count.

## Failure and recovery modes

| Situation                                                                       | Worker behaviour                                                                                                                                                                                                                                                                                                            | Recovery                                                                                                                                                              |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Required CI check **pending**                                                   | Backstop returns blocked; PR left open                                                                                                                                                                                                                                                                                      | Next cycle re-checks once CI completes                                                                                                                                |
| Required CI check **failed**                                                    | Backstop returns blocked; PR left open                                                                                                                                                                                                                                                                                      | Fix lands on the feature branch; CI re-runs; re-evaluated next cycle                                                                                                  |
| Feature branch **behind target** on a strict base without a queue               | Backstop defers; PR left open                                                                                                                                                                                                                                                                                               | Only an otherwise-ready PR is refreshed; one persisted owner per base holds through merge or failure                                                                  |
| Feature branch **behind target** on a non-strict base                           | Backstop defers; PR left open                                                                                                                                                                                                                                                                                               | Existing branch updater requests the refresh                                                                                                                          |
| Default branch has a **merge queue**                                            | Direct-merge fallback returns `blocked: merge_queue`; a PR that is only behind is not updated                                                                                                                                                                                                                               | The queue tests the PR against its future head and lands it once green                                                                                                |
| Head **moves** between the check read and the merge                             | SHA-pinned merge refused by GitHub; deferred, PR left open                                                                                                                                                                                                                                                                  | The new head's checks run; next cycle re-evaluates the gate                                                                                                           |
| Green PR **refused by the merge**                                               | Branch update requested; warning logged                                                                                                                                                                                                                                                                                     | Retried every cycle (Issue #4304) — never handed to a human                                                                                                           |
| **Branch update fails** on a behind PR                                          | Warning logged; repeated strict-base transient mergeability or test-merge-parent refusals get one diagnostic PR comment and a fleet-health error log                                                                                                                                                                        | Strict-base refresh re-reads those transient states three times in the same pass, then retries on the next cycle; a conflict is resolved by the merge-conflict ladder |
| Push **targets default branch**                                                 | Push rejected with explicit error                                                                                                                                                                                                                                                                                           | Change is redirected through a feature-branch PR                                                                                                                      |
| Default branch **cannot be resolved**                                           | Push allowed (fail-open)                                                                                                                                                                                                                                                                                                    | Feature-branch pushes are never blocked by a transient lookup failure                                                                                                 |
| Ruleset write **fails for one repo**                                            | Logged as a non-fatal warning                                                                                                                                                                                                                                                                                               | Setup continues; the next setup run retries idempotently                                                                                                              |
| Required check is **unsatisfiable** on the repo                                 | Check is dropped from the required set                                                                                                                                                                                                                                                                                      | The merge is never blocked by a check that can never pass                                                                                                             |
| PR head is a **ruleset-gated** `milestone/**` branch (spelling pass)            | Pass stands down before the agent runs; one comment names the rule                                                                                                                                                                                                                                                          | Changes land through a PR into the milestone branch, or an operator adds a bypass actor                                                                               |
| PR head is a **ruleset-gated** `milestone/**` branch (CI fix / review feedback) | Fix runs on a `milestone-fix/**` branch and is raised as an auto-merge-armed PR into the gated head (Issue #2907); the CI-fix pass alone stands down without spending a retry while an open fix PR for the head exists that the fleet opened from this repository (a same-repository head), or when the check for one fails | The fix PR's own CI runs and it auto-merges into the gated head once green                                                                                            |

### Strict-base branch refresh ownership (Issue #4613)

On a strict base without a merge queue, every behind-only updater checks the
live PR, review decision, effective required-check rules, current-head and
verified test-merge results before requesting `update-branch`. Pending, missing,
failed or unreadable required checks do not qualify; optional jobs do not block
selection. A GitHub comment owner record keyed by repository and base serialises
different PRs across hosts and lanes. Reconciliation and claiming use one shared
lock lease, avoiding a second acquisition behind a delayed contender. After
initial readiness checks, the winner claims ownership, validates current-head
checks and test-merge parents, and requests the update. A validation refusal or
failed update deletes only that attempt's owner comment by its recorded ID,
without reacquiring the shared lock. An already-deleted comment is treated as
released; other cleanup failures are logged with redaction while preserving the
original validation or update refusal. The selected
PR keeps that owner while its refreshed checks and merge are pending; a later
pass releases it after merge, closure, required-check failure or the six-hour
expiry. A merge-queue base is not refreshed merely for being behind. Conflict resolution continues through the
explicit conflict-repair path. The branch-update loop requests this refresh for
every behind PR. A PR that is not independent of the fixes the base delivered
(overlap, shared code or tests, or an incomplete check) keeps the refresh and
its gates, but first a local, no-push trial merge must clear the delivered-fix
guard (Issue #5691); a refused trial holds the PR with the evidence in the log
and the update details, and the next cycle retries it. The `behind_target`
escalation, the stall-repair branch sync, the auto-merge sweep's strict-base
refresh and the fleet PR babysitter's behind refresh run the same overlap check
first and hold such a PR with the evidence in the lane's error, leaving the
trial merge to refresh it. The review-fleet-prs reviewer's refresh
(`updateBranch`, used by its gate and post paths) applies the same rule, but
because Dependabot PRs are never selected by the branch-update loop, it
trial-merges a non-independent PR it would refresh in a temporary clone (no
push, no CI) and requests the refresh only when the trial clears. A PR that
changes only prose, lockfiles or `docs/` is independent and is refreshed with no
trial. A refused trial holds the PR at that head; a trial that could not run, or
a PR view that could not be read, is skipped and retried on the next pass.

### Repair merges and refresh attribution (Issue #4943)

Repair lanes merge the base only for a `CONFLICTING` pull request. The
babysitter and CI-fix lane can also merge for a failed check when
`confirmBaseFailureFixed()` proves that the same check failed with the same
failure signature on the PR's merge base and passes on a newer base commit. A
green check on the current base alone is not proof: a PR can introduce its own
failure while the base remains green. An unreadable or inconclusive comparison
skips that merge. This exception is used by the babysitter and CI-fix lane,
which have the failing check to compare; review and spelling repairs merge only
for conflicts.

The same policy applies immediately before repair publication, including when
the CI, feedback or spelling library is called directly. A successful repair
does not authorise a base merge during its final commit and push. The CI lane
rechecks its historical failure evidence at that boundary.

Behind-only refreshes continue through `requestReadyBranchUpdate()` and the
shared owner above. A PR that is not independent of the delivered fixes
(overlap, shared code or tests, or an incomplete check) must first clear a
local, no-push trial merge through the delivered-fix guard (Issue #5691), and is
held until the trial clears. The `behind_target` escalation, stall-repair sync,
auto-merge sweep and fleet PR babysitter hold it without requesting the refresh.
The review-fleet-prs reviewer runs its own temporary-clone trial for such a PR
and requests the refresh only when the trial clears; a refused trial holds the
PR (upkeep reports `branch update held for the delivered-fix check`) and is not
retried at that head, while a trial that could not run (a clone, fetch or git
failure, a merge that failed without conflicting, or a delivered-fix guard that
could not run) is skipped and retried on the next pass. Required checks and
valid review approval remain gates for that request. A merge queue still tests
the proposed head and does not need a behind-only refresh. Genuine conflict
repairs remain on their conflict-repair path.

Repair mergeability tracking and the auto-merge sweep update the persisted
refusal file under the same file lock. The lock covers only the read, decide and
write: the diagnostic PR comment is posted after it is released, and `notified`
is then recorded in a second short transaction. The sweep treats this tracking
as best effort: a lock or filesystem failure is logged and the pass carries on,
so it never stops the sweep or relabels a branch update that succeeded. A
repair's known mergeability reading clears only a mergeability refusal: it
cannot clear a stale test-merge-parent refusal. A successful refresh, a skipped
PR or a permanent refusal ends the streak; an UNKNOWN reading continues it. This
keeps concurrent repairs and alternating lanes from losing an unresolved refusal
while ensuring that only consecutive transient refusals escalate.

Refresh decisions emit bounded `[base-refresh]` lines with the lane, outcome,
repository, PR, base, current owner, reason and worker build stamp. Every field
is redacted before truncation, and complete diagnostic messages, including
counter paths and refusal-tracking warnings, pass through secret redaction
before emission. Standalone repair commands persist cumulative named counters in
`base_refresh_counters.json`, including the `<lane>-publication` decision the
CI, feedback and spelling libraries take just before they publish (the command's
work directory is passed through `repairBaseForPublication`); in-process callers
persist to that file when their work directory is available. A counters file
that parses but has the wrong shape logs one warning naming the field before the
tally restarts. The separate local conflict updater records its successful and
failed merge attempts when it has a work directory. These diagnostics attribute
decisions; they do not establish that fleet-wide churn has fallen. Local
conflict-repair command paths that do not supply a counter directory are logged
but are not retained across process exits.

## Related implementation

- [`worker/deno/lib/branch_protection_definitions.ts`](../worker/deno/lib/branch_protection_definitions.ts)
  — visibility/language-aware satisfiable required-check candidates
  (`getRequiredChecksForRepo()`).
- [`worker/deno/lib/repo_rulesets.ts`](../worker/deno/lib/repo_rulesets.ts) —
  ruleset read/write primitives; the only classic-protection endpoint touched
  anywhere is its read.
- [`worker/deno/lib/reported_check_names.ts`](../worker/deno/lib/reported_check_names.ts)
  — `getReportedCheckNames()`, the genuinely-reported check names the candidates
  are intersected with.
- [`worker/deno/lib/gated_head_guard.ts`](../worker/deno/lib/gated_head_guard.ts)
  — `assessGatedHead()`, the read the CI-fix and review-feedback passes use to
  detect a gated head before working on a `milestone-fix/**` branch instead
  (Issue #2907), `guardGatedHead()`, the stand-down the spelling pass still
  makes on a head no direct push can reach. The merge-conflict pass no longer
  stands down on a `milestone/**` head: it calls `runConflictTakeover()`
  (`conflict_takeover.ts`) in the same cycle (Issue #3031).
- [`worker/deno/lib/milestone_fix_pr.ts`](../worker/deno/lib/milestone_fix_pr.ts)
  — `milestoneFixBranchFor()`, `findOpenMilestoneFixPr()` and
  `raiseMilestoneFixPr()`, the CI-fix and review-feedback passes' delivery of a
  gated-head fix through an auto-merge-armed pull request (Issue #2907).
- [`worker/deno/lib/branch_push_policy.ts`](../worker/deno/lib/branch_push_policy.ts)
  — `assessBranchPushPolicy()`, the direct-push / opt-out detection that keeps a
  data repo's branch unlocked.
- [`worker/deno/lib/default_branch_ruleset.ts`](../worker/deno/lib/default_branch_ruleset.ts)
  — `planDefaultBranchRuleset()` (read-only decision) and
  `ensureDefaultBranchRuleset()`, the idempotent ruleset configurator.
- [`worker/deno/lib/default_branch_ruleset_audit.ts`](../worker/deno/lib/default_branch_ruleset_audit.ts)
  — the read-only `audit-default-branch-rulesets` sweep.
- [`worker/deno/lib/pr_check_contexts.ts`](../worker/deno/lib/pr_check_contexts.ts)
  — `pullRequestCheckContexts()` / `reconcileRequiredContexts()`, the contexts a
  PR into `main` always reports and the drift against the committed ruleset.
- [`worker/deno/lib/main_branch_ruleset_check.ts`](../worker/deno/lib/main_branch_ruleset_check.ts)
  — `checkMainBranchRuleset()`, the read-only live-versus-committed
  reconciliation behind `check-main-ruleset`.
- [`worker/deno/lib/ruleset_reconcile.ts`](../worker/deno/lib/ruleset_reconcile.ts)
  — `reconcileRuleset()` / `diffRulesetPayloads()`, the fetch and the
  drift/absent/skipped semantics that check shares with the release-tag one
  ([`check-release-tag-ruleset`](RELEASE-TAGGING.md#reconciling-it), Issue
  #1049).
- [`worker/deno/lib/direct_merge.ts`](../worker/deno/lib/direct_merge.ts) —
  `enforcePreMergeRequirements()` (backstop gate), `directMergePr()`,
  `checkCiStatus()`, `prTargetsDefaultBranch()`.
- [`worker/deno/lib/merge_block_escalation.ts`](../worker/deno/lib/merge_block_escalation.ts)
  — `classifyMergeAttempt()` / `handleMergeAttempt()` / `requestBranchUpdate()`
  (hands-off landing and loud merge failure).
- [`worker/deno/lib/git_push.ts`](../worker/deno/lib/git_push.ts) —
  `assertPushTargetAllowed()` / `resolveLocalDefaultBranch()` (read-only
  default-branch guard).
- [`docs/GITHUB-ACTIONS-AUDIT-SCAN.md`](GITHUB-ACTIONS-AUDIT-SCAN.md) — the
  idle-task template that files the workflow-trigger findings.
