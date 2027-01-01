# 🔧 Workflow: CI (Continuous Integration) fix

This page is part of the **user manual** for the Vibe Coder. It describes how
the appliance **automatically diagnoses and fixes CI failures** on PRs (Pull
Requests) authored by the configured GitHub user. For internal details, see
**Further reading** at the end.

---

## ⚡ TL;DR

**When a CI check fails on a PR authored by the configured GitHub user, the
worker automatically attempts to fix it.** It extracts failure annotations
(file, line, message), classifies the failure (test, build, lint,
infrastructure, transient —), sends them to Claude with the latest `ci_fix`
prompt (from [`prompts/ci_fix/`](../../prompts/ci_fix/)), and pushes a fix
commit. The worker retries up to 3 times per check before giving up and posting
a classifier-aware comment. CI fix runs at **priority 1.55** — after PR feedback
(1) and spelling/quality fixes (1.5), but before branch updates (1.6).

```mermaid
flowchart TD
    Scan["Scan open PRs for failed checks"] --> Detect{"CI failure?"}
    Detect -->|No| Sleep["Sleep"]
    Detect -->|Yes| Lock{"PR lock acquired?"}
    Lock -->|No — another host holds it| Sleep
    Lock -->|Yes| Checkout["Checkout PR branch"]
    Checkout --> Claude["Run Claude with ci_fix prompt"]
    Claude --> Changes{"Changes made?"}
    Changes -->|Yes| Quality["Run quality checks"]
    Quality --> Push["Commit and push fix"]
    Changes -->|No| Comment["Comment: no changes needed"]
    Push --> Done["Done"]
    Comment --> Done
    style Scan fill:#d4bc7a,stroke:#6b5510,color:#1a1a1a
    style Detect fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
    style Lock fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
    style Checkout fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
    style Claude fill:#e0a050,stroke:#8b4500,color:#1a1a1a
    style Changes fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
    style Quality fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
    style Push fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
    style Comment fill:#707070,stroke:,color:#fff
    style Done fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
    style Sleep fill:#707070,stroke:,color:#fff
```

---

## 🎯 Purpose and scope

- **Purpose:** Automatically diagnose and fix CI check failures on PRs authored
  by the configured GitHub user, without operator intervention.
- **Scope:** General CI failures — build errors, test failures, lint violations.
  Spelling failures are handled separately at priority 1.5 (see
  [pr-feedback.md](pr-feedback.md)).
- **Not in scope:** Infrastructure failures (e.g. runner unavailability), flaky
  tests that pass on re-run, or failures on PRs authored by other users. A
  `cancelled` check, or a `failure` whose job never started, is re-run once
  rather than handed to the CI-fix agent (see
  [Decision points and exceptions](#-decision-points-and-exceptions)).

## 🎭 Actors and triggers

- **Trigger:** A CI check run with `conclusion == "failure"` is detected on an
  open PR authored by the configured GitHub user; `conclusion == "cancelled"` is
  also read, but diverted to the infrastructure re-run path rather than the fix
  lane (Issue #2914).
- **Actors:** The worker (via `findFailedCiChecks` in
  `worker/deno/lib/pr_ci_checks.ts`); Claude (via the `ci_fix` prompt); GitHub
  API (check runs, annotations).
- **Priority:** 1.55 — runs after PR feedback (1) and spelling/quality fixes
  (1.5), before branch updates (1.6).

## 📏 Preconditions / invariants

- The PR is authored by the configured GitHub user.
- The failed check is not a genuine spelling failure — one whose failing _step_
  is codespell, cspell or typos (those are handled at priority 1.5). A
  non-spelling step inside a spelling-named job, such as a bats failure in a
  bundled `Scripts & spelling` job, stays on this route (Issue #1579).
- Exactly one host works a given PR's CI failure at a time — the cross-host PR
  lock is acquired before the heartbeat, before Claude and before any push.
- The retry count for this specific check run has not exceeded
  `CI_CHECK_MAX_RETRIES` (default: 3).
- The worker has the PR branch checked out and synced with the base branch
  before invoking Claude.

## ✅ Happy path

1. **Detect** — `find_failed_ci_checks()` scans all open PRs authored by the
   configured GitHub user. For each PR, it queries the GitHub API for check runs
   with `conclusion == "failure"` or `conclusion == "cancelled"`, filtering out
   only those whose failing step is a spelling tool; a `cancelled` run, or a
   `failure` whose job never started, is diverted to the infrastructure re-run
   rather than reaching Claude (Issue #2914).
2. **Extract annotations** — Failure annotations (file path, line number, error
   message) are extracted from the check run and encoded as base64 JSON for safe
   transport through shell.
3. **Checkout** — The worker checks out the PR branch, fetches the latest
   changes, and syncs with the base branch (rebase) to prevent merge conflicts.
4. **Run pre-setup** — If the repository has a configured `pre_setup_command`,
   it is executed before Claude starts.
5. **Build prompt** — `build_ci_fix_prompt()` constructs the Claude prompt with:
   - The failed check name and annotation details
   - The `ci_fix` prompt template (from `prompts/ci_fix/`)
   - Coding guidelines and quality instructions
   - Any repository-specific custom instructions
6. **Run Claude** — Claude analyses the failure, reads the relevant source
   files, and applies a minimal fix. The prompt instructs Claude to:
   - Read the failing test or build configuration
   - Fix the root cause in the source code
   - Never disable or skip tests
   - Create a `.pr_response_message` file summarising the fix
7. **Quality gate** — If Claude made changes, the worker runs quality checks
   (`./quality.sh` or the repository's custom quality command, in the PR
   checkout). If quality fails, Claude is retried once. `skip_quality_check`
   skips this step.
8. **Commit and push** — Changes are committed with the message
   `Fix CI failure ($check_name) for PR #$pr_number` and pushed. When the branch
   is behind its base, the base is merged in just before that push, so the fix
   and the branch update go out together and CI runs once; a conflict leaves the
   fix to be pushed as before (see
   [One push per fix](../INTERNALS.md#-one-push-per-fix-the-base-rides-along-git_pushts)).
9. **Re-sync the description** — After that push is verified on the PR's own
   head, the worker rebuilds the PR description from
   `docs/archive/pr-summaries/pr-summary-<N>.md` when the summary at the head
   differs from the SHA-256 digest recorded in the body's hidden marker —
   whichever push changed it, this run's or an earlier one. A summary brought in
   by a merged stacked child PR is added below the description instead (Issue
   #6564, see [PR feedback](pr-feedback.md)). A body raised before
   the digest marker existed keeps the older rule: rebuilt only when this run's
   own push changed the summary file. Fix branches for a gated milestone head
   are skipped, and only a PR the worker authored is edited. A failed sync is
   logged once at warning and does not fail the run (Issues #3089, #3315). A
   description written outside the worker (no `vibe-worker-issue-N` marker, on a
   branch other than the run's own `issue-<N>-…` branch) is never rebuilt; the
   prompt tells the agent to update the title and description with
   `gh pr edit <n> --title <title> --body-file <file>` (a bot PR's title states
   the change, e.g. a reverted bump) and name that in `.pr_response_message`
   (Issue #4515).
10. **Reply** — The worker posts a comment on the PR with the fix summary from
    `.pr_response_message`, or a generic message if none was provided.

## 🔁 The reproduction loop before the fix

Until Issue #661 the whole of the prompt's diagnosis guidance was "read the
failing test, CI config, and relevant source to find the root cause" — straight
to hypothesis, with nothing between a plausible theory and a pushed commit, and
no way to tell "the check is green now" from "the check is green because the
cause is gone". The `ci_fix` prompt now gates the fix behind a **red-capable
command**: one command, run once in the run, that drives the failing path and
reproduces the check's own symptom. No red command, no hypothesis.

The gate is **cheap where the failure is mechanical**. A lint violation, a
formatting drift, a type error or a `semgrep` finding is already reproduced by
the tool that reported it, so running that tool _is_ the loop — one line, no
ceremony. The rest of the discipline is for failures the log does not explain:
an assertion failure, a crash, a flake, an order-dependent test.

- **Bounded, with an honest give-up path.** Roughly three shapes of command; if
  none goes red the run says which it tried, what each did instead, and why the
  symptom would not reproduce. A loop that could not be built is a legitimate
  reportable outcome — a fix guessed without one is not.
- **Minimise before fixing.** Cut one element at a time, re-running each time,
  until removing anything left turns it green. What survives is the regression
  test the fix ships with.
- **Three to five ranked, falsifiable hypotheses before instrumenting**, each
  stating the prediction that would kill it. One hypothesis anchors the run on
  the first plausible idea.
- **Tagged instrumentation.** Temporary debug logs carry a unique `[DEBUG-…]`
  prefix so a single `grep -rn "\[DEBUG-" .` clears them before the commit. The
  pre-existing scratch-file rule only covers files _beside_ the source;
  instrumentation hides _inside_ it.
- **The reply carries the evidence.** Both `.pr_response_message` skeletons —
  changed-code and no-change — have a `**Reproduction:**` line, so a reviewer
  sees the command and its symptom, or the commands tried and why none went red.

```mermaid
flowchart TD
    F["Failing check"] --> M{"Does the tool output<br/>already name file + rule?"}
    M -->|"yes — lint, format,<br/>type, semgrep"| T["Run that tool once<br/>(the loop, in one line)"]
    M -->|"no — assertion, crash,<br/>flake, order-dependent"| L["Build a red-capable command<br/>deterministic · seconds · unattended"]
    L --> R{"Red within a<br/>bounded attempt?"}
    R -->|no| N["No-change reply:<br/>commands tried, what each did"]
    R -->|yes| S["Minimise → regression test"]
    S --> H["3–5 ranked falsifiable<br/>hypotheses + predictions"]
    H --> I["Instrument, tagged [DEBUG-…]"]
    T --> FIX["Fix the root cause"]
    I --> FIX
    FIX --> G["Re-run the loop: green,<br/>grep out [DEBUG-…]"]
    style F fill:#d4bc7a,stroke:#6b5510,color:#1a1a1a
    style M fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
    style R fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
    style N fill:#707070,stroke:,color:#fff
    style G fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
```

The reporting end of the same discipline is the `## Reproduction` block a
`bug`-labelled issue run must write — see
[Issue processing § Reproduction status](issue-processing.md#-reproduction-status-on-a-bug-fix).
Credit for the phase-gated shape belongs to
[mattpocock/skills](https://github.com/mattpocock/skills) (see
[REFERENCES.md](../REFERENCES.md)); the bound and the give-up path are ours,
because these runs are unattended and budgeted.

## 🔒 Cross-host locking

Every fleet host scans the same PRs, so the CI-fix path takes a **cross-host
lock before it does anything else** — before the heartbeat, before Claude,
before any push. Without it two hosts fixed one PR's CI failure concurrently
(2026-08-03), burning tokens twice and racing each other's pushes.

The lock stops two hosts working one PR **at the same time**; the fleet-wide
attempt markers below stop them repeating each other's work **over time**.

- **Granularity: the whole PR, not a single check.** Two hosts picking
  _different_ failing checks on one branch would still push to that branch at
  the same time, so the lock claims the PR. It is the same `BRANCH_UPDATE_LOCK`
  comment used by the [branch-update workflow](pr-feedback.md), so a CI fix and
  a branch rebase can never run against one branch at once.
- **Earliest claim wins.** Each host posts a lock comment, pauses for GitHub's
  eventual consistency, re-reads the comments, and the earliest `created_at`
  wins. The loser deletes its own comment, logs `pr_ci_lock=lost winner=<id>`,
  and returns immediately so the next scan can retry.
- **Held for the whole run.** The lock TTL is 5 minutes but a CI fix may run for
  `ci_fix_timeout` (30 minutes), so the holder **renews** its lock every ~100
  seconds rather than the TTL being raised. Renewal keeps the crash-recovery
  window at one TTL: a host that dies mid-fix frees the PR within five minutes
  instead of hours.
- **Released on every exit path.** Success, failure and throw all release the
  lock in a `finally`. A lock left behind by a crashed host is deleted by
  `cleanStaleBranchUpdateLocks` once it passes the TTL, so a PR is never
  permanently deadlocked.
- **Visible on the PR.** The lock comment carries a readable line ("Locked PR #N
  for a CI fix …") under the hidden marker, so it never renders as a blank
  comment.
- **The whole thread is read, and nothing is left on it.** The comment read is
  paginated (`--paginate`, `per_page=100`): the unpaginated call returned only
  the **30 oldest** comments, so once a PR thread outgrew one page the sweep
  found no lock to expire and a host could not see the comment it had just
  posted. Every cycle then added one more lock comment and acquired nothing —
  765 of them piled up on `NEAT-AI-Lamarck#239`, no host could update that
  branch, and a human was asked to sort it out. Three rules close that off
  (Issue #2265): the read is paginated; the posted comment is deleted on
  **every** not-acquired path, not only when the race is lost; and an
  **expired** marker is ignored when the winner is chosen, so a delete that
  never succeeded cannot wedge the PR. The sweep clears at most 100 stale
  markers per pass and says out loud what it could not read or delete.

```mermaid
sequenceDiagram
    participant A as Host A
    participant PR as PR comments
    participant B as Host B
    A->>PR: post BRANCH_UPDATE_LOCK (A)
    B->>PR: post BRANCH_UPDATE_LOCK (B)
    A->>PR: re-read → A is earliest
    B->>PR: re-read → A is earliest
    B->>PR: delete own lock
    Note over B: pr_ci_lock=lost winner=A<br/>no heartbeat, no Claude, no push
    loop every ~100s
        A->>PR: renew lock (fresh timestamp)
    end
    A->>PR: push fix, then release lock
```

## 🔄 Retry behaviour

The worker tracks retries per check run ID using state files in the CI check
state directory:

- **State files:** `${CI_CHECK_STATE_DIR}/${safe_repo}_${check_id}.retries`
- **State directory:** resolved by `worker/deno/lib/ci_check_state_dir.ts` to
  `${WORK_DIR}/.ci_check_state`, **always absolute**, and **shared by the scan
  and the fix** (Issue #552). The old relative default resolved against the
  worker's working directory — the read-only checkout in container mode — so the
  scan read retry counters from a store nothing wrote to and the cap was never
  enforced. That is why semgrep failures waited for somebody to ask for a fix by
  hand.
- **Maximum retries:** 3 (configurable via `CI_CHECK_MAX_RETRIES`)
- **On max retries exceeded:** For a merge-queue removal nothing is re-run,
  because no Actions run stands behind it
  ([Merge-queue removals](#merge-queue-removals-issue-4424)). Otherwise the
  worker re-runs the failed jobs of that check run
  (`gh run rerun <run-id> --failed`) and posts nothing (Issue #4304). The fresh
  run has a fresh retry budget and comes back to the lane on the next scan; the
  fleet-wide attempt cap below, which closes the PR and redoes its issue, bounds
  the whole loop.

### Fleet-wide attempt cap and comment dedup (Issue #1879)

The check-run retry counter above is **host-local and per check run**. The
`max_auto_fix_attempts` cap is neither: it is counted from the pull request's
own fleet-authored markers, so every host shares one budget of three attempts
per failure signature and posts one comment per signature.

- **The record is the marker in the comment.** Each comment the lane posts
  carries
  `<!-- vibe-ci-fix-attempt signature="…" check="…" head="…" attempt="N" outcome="pushed|no-change" -->`.
  The processor fetches the PR's comments once (`getIssueComments`, which pull
  requests share with issues) and tallies the markers **fleet accounts wrote** —
  `github_user` plus `fleet_pr_authors` / `service_accounts`. A marker from
  anyone else is ignored and reported: only a comment's author is authenticated.
- **Nothing host-local is consulted.** No code path reads or writes
  `*.autofix.json`; the lane's host-local state is the check-run retry counter
  alone.
- **No change ⇒ the worker re-runs the check (Issue #4304).** A run that pushes
  nothing posts its diagnosis and then re-runs the failed jobs of the check's
  own Actions run (`gh run rerun <run-id> --failed`). If GitHub responds with
  `This workflow run cannot be retried`, the worker records the refusal in a
  fleet-authored PR comment keyed by repository and run ID; later scans skip
  that run. The worker pushes one empty commit to request fresh CI for the
  current head, and records that fallback by repository and head so another scan
  does not push it again. A transient rerun failure remains retryable. The cap
  below bounds the loop. The one exception is a secret already in the base
  branch's history, which keeps its `needs-human` hand-off: a re-run cannot
  clear it and the credential must be rotated.
- **Cap reached ⇒ abandon and redo (Issue #4304).** Once `max_auto_fix_attempts`
  attempts are spent on one signature, the PR is closed and its originating
  issue re-queued through the stall-repair rung (`abandonAndRestart` in
  [`conflict_abandon_restart.ts`](../../worker/deno/lib/conflict_abandon_restart.ts),
  `tried: "ci-fix-cap"`). Nothing is labelled `needs-human`; a declined or
  failed abandon is logged and retried on the next scan.
- **A refused CI log is not a stop (Issue #4304).** A configured CI provider
  answering 401/403/404 is logged with its remediation, and the fix proceeds on
  the built-in GitHub Actions log and the check's annotations rather than
  parking the PR for someone to fix the credentials.
- **New head, same failure ⇒ edit in place.** The failure is diagnosed afresh,
  but a repeat "no change required" appends its marker to the existing comment
  (`GitHubClient.updateComment`, `PATCH repos/{repo}/issues/comments/{id}`)
  rather than posting a second copy. If the edit cannot be applied it is logged
  as an error and a fresh comment is posted — the record is never silently
  dropped.
- **Not every run is charged.** An `infrastructure`-category failure writes no
  marker, so it is never charged. The tally counts attempt markers only — a
  deferral marker (`vibe-ci-fix-deferred`, written by the base-branch deferral
  in #1880) is not an attempt, and nor is a human-gate marker
  (`vibe-ci-human-gate`, #2727). An unverified-base hold is an attempt marker
  with `outcome="base-unverified"` that charges no attempt.
- **An unknown tally is never a fresh budget.** A comment list that cannot be
  read stands the cycle down with an error rather than spending an attempt
  nothing could count; the next scan retries. An unresolved fleet identity (no
  `github_user` / `fleet_pr_authors` / `service_accounts`) is a configuration
  fault that would never resolve itself, so the repair proceeds and the error
  names the keys that restore the cap.
- **The record outlives a green build.** Nothing sweeps the markers, so a
  signature's budget runs for the life of the pull request: the same failure
  returning after a green build resumes its tally, while a different failure
  fingerprints differently and gets its own three attempts.

### Deferred checks are not rescanned (Issue #1881)

A check the base-branch deferral (#1880) parked on an issue stays parked **on
every host** until that issue closes. `findFailedCiChecks` reads the pull
request's comments once per PR that has a non-aggregator failure, collects the
fleet-authored `vibe-ci-fix-deferred` markers, and asks GitHub whether each
marker's `depends-on` issue is still open — a bare `#N` was already resolved to
`owner/repo#N` when the marker was written, so a blocker in another repository
is read with `--repo`. While it is open, the check the marker names is skipped
(`skipReason` `ci-fix-deferred`, once per PR per cycle) and no agent runs; other
failing checks on the same PR are scanned as usual. A **new push with the same
failure posts nothing**, because the scan never returns the check. Once the
issue closes the check comes back on the next cycle, and #1880's loop guard
refuses a second deferral on the same closed issue, so the loop fails loud
through the attempt cap instead of parking the PR again. Refreshing the deferred
PR against its base once the blocker lands is the branch-update scan's job
(#1849). The fail direction is towards scanning: a comment fetch that errors, an
issue state that cannot be read, a marker authored outside the fleet, or a
malformed reference each leave the check undeferred and are logged as errors.

```mermaid
flowchart LR
    S["computeFailureSignature"] --> C["getIssueComments(PR) once"]
    C --> M["fleet-authored markers<br/>for this signature"]
    M -->|"attempts ≥ max"| E["abandon the PR,<br/>redo its issue"]
    M -->|"else"| R["run agent → reply<br/>+ attempt marker<br/>(edit in place on repeat)"]
    R -->|"no change pushed"| X["re-run the<br/>failed jobs"]
```

### Merge-queue removals (Issue #4424)

A PR that a GitHub merge queue removes at its current head (a failed group
check, or a conflict) reaches this lane as a failed check named `merge queue`.
The removal reason is its annotation, so the fix agent sees why the queue
refused the PR.

- **Read in the scan, once per PR.** `findFailedCiChecks` reads the PR's most
  recent `RemovedFromMergeQueueEvent` with one GraphQL query for each open PR
  whose base is behind a merge queue, on every scan (`readQueueRemoval` in
  [`merge_queue_removal.ts`](../../worker/deno/lib/merge_queue_removal.ts),
  called from `readScanQueueRemoval` in
  [`pr_maintenance.ts`](../../worker/deno/lib/pr_maintenance.ts)). Whether a
  base is queued is asked once per scan and memoised for ten minutes
  ([`merge_queue_runtime.ts`](../../worker/deno/lib/merge_queue_runtime.ts)). A
  PR on an unqueued base gets no removal query; the base's queue state is one
  rules read per base per scan.
- **Only the current head counts.** A removal that names the commit the queue
  built applies only to that commit. Without one, it applies only when it was
  recorded at or after the head's committed date, so a later push ends it
  (`queueRemovalAppliesToHead` in
  [`merge_queue_removal.ts`](../../worker/deno/lib/merge_queue_removal.ts)).
- **Its own check id.** The id is
  `merge-queue-<first 12 characters of the head sha>`
  ([`merge_queue_check_id.ts`](../../worker/deno/lib/merge_queue_check_id.ts)),
  so a fresh head gets a fresh id and its own retry budget.
- **No GitHub job is asked about it.** No code path asks the Actions job, log,
  check-run annotation or rerun endpoints about a merge-queue id. The rerun and
  log-excerpt paths in
  [`pr_ci_processor.ts`](../../worker/deno/lib/pr_ci_processor.ts) check
  `isMergeQueueCheckId` first. The annotation is the removal reason, carried on
  the check itself.
- **A spent budget is not re-run.** Once the check's retries reach `maxRetries`,
  the scan logs that it is not re-running it and hands the lane no failed check
  for it (`pr_maintenance.ts`, the merge-queue branch of `findFailedCiChecks`).
  The fleet-wide attempt cap above bounds the loop when the head keeps changing.
- **Not re-armed until a new head.** While the removal applies to the current
  head, auto-merge arming returns `Deferred` with `merge-queue-removed`
  ([`pr_auto_merge.ts`](../../worker/deno/lib/pr_auto_merge.ts)). A new head
  ends the removal's application, and arming resumes. On a queued base the
  direct-merge fallback never lands the PR anyway (`blocked: merge_queue`).

## ⏱️ Timeout handling

The CI-fix phase is capped by its own `ci_fix_timeout` (`1800`s / 30 minutes) —
**not** by the issue-work `claude_timeout` — and the no-output watchdog
typically kills a stuck process well before that ceiling. Both the run loop and
the single-shot `pr-ci` command resolve that key (Issue #213 fixed the run loop,
which passed `claude_timeout`); an unset `ci_fix_timeout` still inherits an
explicitly-configured `claude_timeout` for back-compat. The authoritative
defaults and the interaction between the two live in
[CONFIGURATION.md](../CONFIGURATION.md#%EF%B8%8F-how-timeouts-interact); this
page deliberately does not restate them.

On timeout (exit code 124 or 137), the worker posts a PR comment with the last
100 lines of Claude output for diagnostic purposes.

## 🔀 Decision points and exceptions

- **Draft failures by design:** On a draft, the scan drops `gate` by name and
  drops a check whose immediate `needs:` (one level, read from the host clone)
  were all skipped on that head. The skipped-check lookup reads all pages, 100
  check runs per page. A check with no needs, no topology, or an unreadable
  skipped list is kept; a job that ran and failed on a draft still goes to the
  fixer. The skip reason is `draft-by-design-ci`.

- **Draft-state runs on any PR:** On any PR, ready or draft, a red `gate` (or
  a check whose `needs:` were all skipped) is judged by its own workflow run:
  when that run skipped every job it depends on, it is a draft-state run whose
  re-run replays the draft event, so the scan drops it and never re-runs it.
  The skip reason is `draft-state-run-ci`. A failure in a run whose jobs ran
  still goes to the fixer (Issue #5966). The run's jobs are read page by page
  until `total_count`; an incomplete read keeps the failure.

- **No CI failures found:** Skip; no side effects.
- **Spelling failure detected:** Excluded — handled at priority 1.5 by the
  spelling fix workflow. The test is the failing _step_, not the job name (Issue
  #1579).
- **Aggregator checks:** A job that exists only to gate on other jobs — the
  NEAT-AI-Backpropagation `ci-required` job (`name: CI Required Checks`,
  `needs: [validation, quality, …]`, `if: always()`) is the canonical shape — is
  red whenever a job it needs is red, so it has no failure of its own. The
  `needs:` topology is read from the checked-out workflow YAML
  ([`workflow_job_needs.ts`](../../worker/deno/lib/workflow_job_needs.ts)), and
  a failing check whose needed job is **also red on the same head** is skipped
  rather than diagnosed (Issue #1878). Job matching uses the job's `name:`, else
  its id, because that is what the check run is called; a check matching no job
  — a matrix leg such as `Build (ubuntu-latest)`, or a check from outside
  Actions — is never treated as an aggregator. The scan filters against the
  host's existing clone and never clones to do it, so a repo with no clone is
  not filtered; the processor repeats the decision against the branch it
  actually checked out, and on a skip it records the check-run retry, posts
  nothing and runs no agent.
- **Base-branch failure (deferral):** A dependency audit is the exception the
  CI-fix prompt instructs the agent to make: it is fixed in the PR even when the
  base is red, never deferred, and the dependency replaced or vendored, never
  handed to a human, only when no edge can be upgraded, removed or replaced; the
  one exception is a Deno dependency whose every fixed release is still inside
  the minimum-age window (Deno's native `minimumDependencyAge` enforces the age
  and is never edited; a fix elsewhere is adopted at once, Issue #5878), where
  the run makes no dependency change (no bump, removal, replacement or
  vendoring) and replies saying when the fix leaves the window
  ([Dependency audit failures](../../prompts/ci_fix/prompt.md#dependency-audit-failures)).
  Until stSoftwareAU/VibeCoder#3141 lands, the worker does not enforce this
  exception: `_resolveBaseBranchDeferral` does not look at which check failed,
  so an audit check whose reply still ends in `Depends on owner/repo#N` on a red
  base is deferred like any other check below, and a PR already parked on an
  audit's `vibe-ci-fix-deferred` marker stays parked until its tracking issue
  closes. The repair PR for a red default branch is a second exception (Issue
  #5437): its head branch, `fix/red-default-branch-*`, exists to fix the red
  check its base also has, so it is never deferred to that base, and the worker
  enforces this. A `Depends on` claim on that branch is refused with a warning,
  and the run takes the ordinary no-changes path, charging an attempt, with no
  hold and no `vibe-ci-fix-deferred` marker. When the agent finds any other
  check already failing on the PR's **base branch**, it ends its
  `.pr_response_message` with a line of its own — `Depends on owner/repo#N` —
  naming the issue that tracks it (searching that repository first with
  `gh issue list --search "<root cause> in:title,body" --state open`, and filing
  one issue per root cause only when none exists). The agent makes that claim
  only after reproducing the failing signature on a `git worktree` of
  `origin/<base>` in a scratch directory. The worker does not take the claim on
  trust. [`readBaseBranchCheck`](../../worker/deno/lib/ci_base_branch_check.ts)
  reads the base head's SHA and the check runs on that head, and
  `readCheckIdentity` resolves the check's name, producer app and, for GitHub
  Actions, workflow file. Only a completed run of that same check is evidence; a
  same-named check from another workflow is not. `success` counts as green and
  `failure` as red; cancelled, skipped, neutral, timed-out and action-required
  runs count as no evidence. When the base head itself has no run of the check
  (a PR-only workflow), the worker lists the pull requests merged as that head
  (`commits/{sha}/pulls`, at most five) and, for each head commit whose **tree
  is identical** to the base head's tree, reads that commit's runs of the same
  check from the same app and workflow file. That is commit-bound evidence from
  the same workflow on the same code, and its newest `success` or `failure`
  decides as above.

  A red run's conclusion alone does not grant the deferral (Issue #4680). When
  that newest evidence is `failure`, the worker reads the failing job's log of
  the same run and compares it with the pull request's own failure. The pull
  request's failure lines are its annotation messages and log lines containing
  `error`, `fail`, `panic`, `exception`, `fatal`, `assert`, `cannot` or
  `denied`, as well as failing-test names: Jest `●`, `✕` and
  `FAIL file.test.js`, node:test `✖`, Bats `✗`, TAP `not ok`, Mocha numbered
  names (a describe header is joined to the test line under it), Vitest
  `FAIL file > name`, pytest `FAILED id::name`, Go `--- FAIL:`, Deno or cargo
  `name ... FAILED` and Deno's `name => path:line:col`. Each line is normalised
  first: timestamps, durations, TAP and Mocha sequence numbers, Deno source
  positions and the counts beside `passed`, `failed`, `failures`, `errors`,
  `tests` and the like are replaced. Left out of the comparison are passing test
  lines in every runner format (`... ok`, TAP `ok <n>`, `✓`, `✔`, `√`,
  `--- PASS`, `PASS`, pytest `PASSED`), output that tests print (Deno
  `------- output -------` blocks, Jest `● Console` and `console.*` blocks and
  Vitest `stdout |` blocks), lines made only of `<count> <word>` groups whatever
  the noun (`1 failed, 42 passed, 3 warnings in
  0.31s`, `Deprecations: 3`,
  `42 examples, 1 failure`, the generic `1) Failure:` header), the runner's exit
  line, other generic assertion and command-failed lines, assertion-library
  headers and remote library stack frames (`Values are not equal.`,
  `throw new AssertionError(...)`, `at assertEquals (https://jsr.io/...)`),
  Jest's `Test suite failed to run` and an annotation without a failure word. A
  failing-test name must equal a whole line of the base log, so `parses header`
  does not match `parses header
  with a BOM`. Semgrep finding files and rules
  also must equal whole base-log lines, as a file-and-rule pair within the same
  finding. The file header before a rule is distinguished from source, separator
  and autofix lines and carries across subsequent rules at any severity icon
  (`❱`, `❯❱`, `❯❯❱` or `❯❯❯❱`); an omission clears the carried file. Deno lint
  and check rule and location lines, and ShellCheck file and rule lines
  (excluding wiki footers), are likewise compared as pairs. Other lines may sit
  inside a longer base line. Output printed by a passing test that no recognised
  block marks (for example inline logger lines in Mocha or node:test) is still
  compared. When the pull request has no such line (semgrep, shellcheck, cspell
  and similar checks print rule ids, not failure words), distinctive rule
  identifiers and file loci in the failing step output are compared with
  standalone numbers ignored. Without distinctive evidence the failure is
  unreadable. Deno formatter `from <path>:` lines identify files; its file-count
  summary is ignored. Deno failure-section and Jest suite-failure headers
  without a test or suite locus are unreadable even when an assertion or
  exception is present. The comparison gives one of three signatures:
  - **Same** — every comparable normalised failure line of the pull request
    appears in the base run's log, so the base is red for this failure.
  - **Different** — the base excerpt has no omission and at least one comparable
    pull request failure line or diagnostic pair is absent, so the claim is not
    verified as this failure.
  - **Unreadable** — either side cannot be compared: the pull request has no
    failure line or failing step output, a Semgrep finding lacks its file
    header, or a missing base line or pair could have been omitted from the
    excerpt; the check is not a GitHub Actions check, or the base log cannot be
    fetched.

  [`_resolveBaseBranchDeferral`](../../worker/deno/lib/pr_ci_processor.ts) then
  applies the verdict:
  - **Red, same failure** — the latest matching run on the base head (or on a
    merged pull request's head with an identical tree) failed, and its log holds
    all comparable lines of this pull request's failure (**Same**). The deferral
    stands as before: the diagnosis is posted **once** with a
    `vibe-ci-fix-deferred` marker, **no `needs-human`** is applied, **no attempt
    is charged**, and the PR resumes automatically when the blocking issue
    closes (Issue #1880, Issue #1849).
  - **Red, different failure** — the latest matching run failed, but its
    complete excerpt is missing a comparable pull request failure line or pair
    (**Different**). The base is red for another reason, so the claim is not
    verified as this failure: the ordinary charged path runs (the ordinary
    no-changes reply and one attempt charged), with no deferral and no hold.
  - **Green** — the latest matching run succeeded, or there is no base ref to
    read. There is no deferral: the ordinary no-changes reply is posted and one
    attempt is charged.
  - **Unverified** — no applicable run on the base head (typical for a check
    that runs only on pull requests), a run only for an older base commit
    (stale), a lookup that failed or could not resolve the check's identity, or
    a red run whose log cannot be compared (**Unreadable**, evidence state
    `unavailable`). The claim is neither accepted nor treated as a pass. The
    diagnosis is posted with a note that the base claim could not be verified,
    an attempt marker with `outcome="base-unverified"` is recorded, **no fix
    attempt is charged**, no `needs-human` is applied and nothing is deleted.
    There are at most two such holds per failure signature; after that the
    ordinary charged path runs, so the fleet-wide attempt cap still bounds the
    PR. A later scan that finds a red base run whose log matches grants the
    deferral.

  A base-level defect belongs on the base branch, even when this PR could patch
  it locally: it is not fixed inside this unrelated PR, and no workflow or check
  is deleted or disabled to turn it green. A failure this PR's own diff
  introduced stays this PR's to fix. The worker does not re-run the check on the
  base tree itself: a PR-only check's base defect is verified by a run of the
  same workflow on a commit with the base head's tree, and stays unverified
  (held) when no such run exists, for example when the pull request merged with
  a different tree or through a merge queue. In that case the agent says what it
  observed, which is not permission to patch the base defect or to delete or
  disable a workflow inside this PR. A base defect verified by a same-failure
  red run uses the existing deferral: the `Depends on` issue and
  `vibe-ci-fix-deferred` marker, and the PR resumes automatically when that
  issue closes (Issue #1881, Issue #1849). Comparing logs reads the log of a run
  that already exists; it re-runs nothing.

  A failure already carrying a fleet-authored deferral marker posts nothing at
  all; if that marker's blocker has since **closed** and the agent names it
  again, the deferral is refused and the ordinary path runs, so the loop fails
  loud through the attempt cap rather than parking the PR for ever.
- **Dependency age (`dependency-age`):** A recognised release-age failure stands
  down without an agent attempt when a valid future eligibility time is
  supplied. The local retry is refunded until that time. At eligibility, fresh
  CI is requested through the existing rerun path. Undated resolver errors
  remain actionable for diagnosis of eligible alternatives. When that diagnosis
  finds no eligible graph, the agent ends `.pr_response_message` with
  `vibe-dependency-age: <dependency> <version>; eligible alternatives
  exhausted; earliest eligibility <ISO-8601 UTC>`.
  The worker records one incident per repository, base branch, dependency, version and
  fingerprint of the failure's normalised age-failure lines (log timestamps,
  ISO dates, JavaScript `Date.toString()` dates and pnpm's relative
  "released N hours ago" are masked) in
  `dependency-incidents.json` in the CI-check state directory
  ([dependency_incident_ledger.ts](../../worker/deno/lib/dependency_incident_ledger.ts)),
  but only when the CI-fix run made no change (the line is read from its
  `.pr_response_message`), the CI log was itself classified as a dependency-age
  failure (a recognised release-age failure with no independent scanner, test or
  compiler failure) and the eligibility time is in the future and no more than
  30 days away. While the incident is open, a later dependency-age failure on
  any PR in that repository on the same host stands down only when one of its
  age-failure lines (the `vibe-dependency-age:` line or the native age error
  line, such as pnpm's `ERR_PNPM_NO_MATURE_MATCHING_VERSION`) names that
  dependency and its normalised age-failure lines are the same as the
  incident's; a mention elsewhere in the log does not count. A changed
  constraint, version or registry message is a material change: it does not
  match, is diagnosed afresh and may record its own incident. A stand-down runs
  no agent, charges no attempt and posts no comment, exactly like a log that
  carries its own dated verdict. Expiry is the only clear (a material change is
  a non-match, not a clear): the CI-fix lane never sees a passing check, so
  nothing else could report recovery. Once the eligibility time passes the
  record is pruned and the ordinary path runs again (one fresh diagnosis). An
  unreadable record never suppresses a repair. Independent security and test
  failures retain their normal routing. No CI script emits the log declaration
  yet; the incident record is host-local, not fleet-wide (Issue #5751). Records
  written before the fingerprint existed are ignored, so the first such failure
  is diagnosed afresh. The incident records the base branch and its head
  commit when the head can be read before the agent runs. A matching repeat
  with a recorded base commit on the same base branch is rechecked when the
  GitHub compare API shows the base has since changed a
  dependency-resolution input (a manifest or lockfile the bump scanner
  classifies, a Deno, pnpm, npm, Renovate or Cargo age configuration, or a
  workflow), or when the comparison fails, is not `ahead` or `identical`, has an
  unreadable file count or lists 300 or more files (fail open). A base change
  touching only other files still stands down. An unreadable base head or
  an old incident without a recorded base commit cannot suppress diagnosis.
  Each base branch has its own incident, even when the failure fingerprints
  match. When the recheck again proves no eligible graph, the incident moves
  to the new base commit on that branch with the new date, so later repeats
  stand down against that base.
- **Human gate (`human-gate`):** A repository's check declares that only a
  person can clear it by printing a line whose content starts `vibe-human-gate:`
  — for example
  `vibe-human-gate: apply infra/bootstrap.yaml with AWS SSO, then add the bootstrap-applied label`.
  The classifier
  ([`ci_failure_classifier.ts`](../../worker/deno/lib/ci_failure_classifier.ts),
  Issue #2726) checks for it ahead of every other category and lifts the text
  after the colon as the step, flattened, marker-neutralised and bounded. The
  CI-fix lane then posts **one comment per PR per gate check** naming the check
  and the step (rendered in a code span sized so the step cannot break out, open
  Markdown structure or `@`-mention anyone), carrying a
  `<!-- vibe-ci-human-gate check="…" head="…" -->` marker (Issue #2727). It
  spends **no attempt**, writes no `vibe-ci-fix-attempt` marker and runs **no
  agent**. It **labels the PR `needs-human`** (owner rule, 2026-11-01): a PR
  that waits on a person cannot merge, so every base merge or repair on it would
  only rerun CI. Every lane reads the label as hands off. That covers the
  merge-conflict scan, the CI-fix, review-feedback and auto-merge scans
  (`listActionablePrs`), the auto-merge sweep's branch updates and the fleet PR
  babysitter. Stall repair never lifts this label. The label is re-applied on
  every pass while the gate still fails. After taking the step, the person
  re-runs the check and removes the label, and the lanes resume. When the step
  is an approval, the [fleet PR babysitter](fleet-pr-babysitter.md#approval-gates)
  does both itself (Issue #5895). The marker is
  keyed by **check name**, not failure signature or head, so a later pass on any
  host — after a new push, or with a changed log — finds a fleet-authored gate
  marker and posts nothing. Its `head` names the commit the gate was last
  confirmed on (PR #2762): a pass that re-confirms the gate on a new head edits
  that one comment in place to name the new head, and the scanner parks the
  check only while the marker names the PR's current head — so after a push the
  check is re-classified from its log once, and a genuine failure reaches the
  fix path instead of staying parked. A re-stamp that fails is logged as an
  error with `processed: false`. A gate marker written outside the fleet is
  ignored. A marker read that fails stands the pass down without posting; a gate
  comment that cannot be posted (or an unresolved fleet identity, which makes
  the one-comment rule unenforceable) is logged as an error and the pass reports
  `processed: false`, so the next scan retries rather than recording a silent
  success. The gate path does not remove a `needs-human` label an earlier
  escalation already applied.
- **Cancelled or never-started checks (Issue #2914):** A `cancelled` check, or a
  `failure` whose Actions job has **zero steps** (never started — e.g. "not
  started because an Actions budget is preventing further use"), is
  infrastructure, not code, and is never handed to the CI-fix agent. Instead
  [`ci_infrastructure_rerun.ts`](../../worker/deno/lib/ci_infrastructure_rerun.ts)
  re-runs the workflow run with `gh run rerun <run-id>` — re-runs **at most once
  per PR head commit across the whole fleet** (Issue #2919). After a successful
  rerun the worker posts one PR comment carrying a
  `<!-- vibe-ci-infra-rerun head="<40-hex sha>" -->` marker; every host's scan
  reads the PR's fleet-authored markers (the same author-attributed marker
  approach `ci_fix_attempt_markers.ts` uses for the CI-fix attempt cap, Issue
  #1879) and will not re-run a head any fleet host has already re-run — a new
  push allows another rerun. A marker from an account outside the fleet is
  ignored. If the PR comments cannot be read (or the fleet identity is
  unresolved), nothing is re-run and the scan logs an error, retrying on the
  next scan; if posting the marker comment fails, the rerun stands but an error
  is logged because another scan may re-run that head again. The scan logs
  `skipReason` `ci-cancelled`. A run that a newer run of the same workflow has
  replaced on the same head (same event, branch and pull request) is not re-run:
  the newer run already reports its checks, and a re-run would repeat every job
  and could cancel it. If the head's runs cannot be read, the scan logs a
  warning and re-runs as usual. A run that also holds a genuinely failing job is
  left alone — that failure goes to the CI-fix lane, whose fix push starts fresh
  runs — **unless** the only other red check on that run is an `if: always()`
  aggregator whose own redness traces only to the cancelled/never-started job;
  that aggregator is then also classified as infrastructure
  (`reason: "aggregator"`) and re-run together with it, rather than being
  silently dropped by the Issue #1878 aggregator filter with nothing to show for
  it. A refusal with `This workflow run cannot be retried` is recorded in a
  fleet-authored marker keyed by repository and run ID, independent of the PR
  head, and later scans skip that run; transient failures remain retryable.
  Because a refused run can never yield a new CI signal, the scan then asks for
  fresh CI with one empty commit made through the Git Data API (a commit on the
  head's own tree, then a non-force ref update, so a branch that moved is never
  overwritten), recorded before the push by a `vibe-ci-rerun-fallback` marker
  keyed by repository and head so no other scan or host repeats it; a head under
  a ruleset that refuses direct pushes is left alone (Issue #4497). The same
  fallback follows a refusal met when re-running a check that has exhausted its
  retries. A cancelled check that is not an Actions job (no run id) cannot be
  re-run, is logged at warn, and is still not handed to the agent. The
  `review-fleet-prs` gate still reports such a PR as `ci-failed` until
  stSoftwareAU/VibeCoder#2916 lands, which will change it to report
  `ci-cancelled` instead (that gate lives under `.claude/`, outside the worker's
  write scope).
- **Max retries exceeded:** Post a comment on the PR and skip the check on
  future runs. The operator should investigate manually.
- **Rate limit exhaustion:** After `MAX_RATE_LIMIT_RETRIES` (default: 2) with
  exponential backoff, the worker exits with code 2 and posts a comment.
- **Claude makes no changes:** The worker posts a classifier-aware comment
  explaining the most likely failure category (test, build, lint,
  infrastructure, transient) and recommended next step rather than a generic
  "transient or infrastructure" message.
- **Quality check fails after fix:** Claude is retried once. If it fails again,
  the fix is not pushed.

The base-branch deferral, end to end (Issue #1880, with the Issue #4680 log
comparison):

```mermaid
flowchart TD
    A["agent: no change,<br/>message ends<br/>'Depends on o/r#N'"] --> B{"base branch's latest<br/>run of the check red?"}
    B -->|"green or no base ref"| D["ordinary no-changes reply<br/>+ attempt charged"]
    B -->|"no evidence: no run,<br/>stale run, lookup failed"| U["base-unverified note<br/>+ attempt marker, no charge"]
    B -->|yes| S{"base log holds every<br/>comparable PR line and pair?"}
    S -->|same| P{"prior deferral<br/>for this signature?"}
    S -->|different| D
    S -->|unreadable| U
    P -->|none| C["post the diagnosis once<br/>+ vibe-ci-fix-deferred marker<br/>no needs-human, no attempt"]
    P -->|"same blocker, now closed"| D
    P -->|otherwise| N["post nothing"]
```

The CI-fix prompt instructs the agent to keep a dependency audit out of this
chart entirely: it is fixed in the PR even when the base is red, never deferred,
and the dependency replaced or vendored, never handed to a human, only when no
edge can be upgraded, removed or replaced. A release an advisory names as its
fix is adopted at once, even inside the minimum-age window (Issue #5878). The
one exception is a Deno dependency whose every fixed release is still inside the
window, because Deno's native `minimumDependencyAge` enforces the age and is
never edited: the run makes no dependency change and replies saying when the fix
leaves the window, and that reply is not a `Depends on` deferral. See
[Dependency audit failures](../../prompts/ci_fix/prompt.md#dependency-audit-failures).
Until stSoftwareAU/VibeCoder#3141 lands, the worker does not enforce this
exception: an audit check whose reply ends in `Depends on` on a red base still
runs through this chart like any other check, and a PR already parked on an
audit's `vibe-ci-fix-deferred` marker stays parked until its tracking issue
closes. The repair PR for a red default branch (`fix/red-default-branch-*`) is
kept out of this chart too, and the worker enforces that: it refuses a
`Depends on` claim on that head before the base branch is read.

The base-branch verdicts, on the claimed `Depends on` check (Issue #4680):

```mermaid
flowchart TD
    A["agent claims 'Depends on o/r#N'<br/>after reproducing it on the base tree"] --> E{"completed run of the same check on the base head<br/>or on a merged PR head with the same tree,<br/>same app and workflow file?"}
    E -->|"success, or no base ref"| O["ordinary no-changes reply<br/>+ attempt charged"]
    E -->|"failure"| L{"base run's failing log contains<br/>all comparable PR failure lines?"}
    L -->|"same: all comparable PR failure lines<br/>appear in the base log"| R["deferred: diagnosis posted once<br/>+ vibe-ci-fix-deferred marker<br/>no needs-human, no attempt"]
    L -->|"different: complete base excerpt,<br/>a PR line or diagnostic pair is missing"| O
    L -->|"unreadable: missing evidence or Semgrep header,<br/>non-Actions check, log fetch error"| H{"fewer than two holds<br/>for this signature?"}
    E -->|"no run, stale run,<br/>cancelled or skipped,<br/>lookup failed"| H
    H -->|yes| U["base-unverified note<br/>+ attempt marker, no charge"]
    H -->|no| O
```

The human gate, end to end (Issue #2727):

```mermaid
flowchart TD
    L["check log carries<br/>'vibe-human-gate: step'"] --> K["classifier: human-gate"]
    K --> R{"PR comments readable?"}
    R -->|no| S["stand down, post nothing"]
    R -->|yes| G{"fleet-authored<br/>vibe-ci-human-gate marker<br/>for this check?"}
    G -->|yes, same head| N["post nothing<br/>no agent, no label, no attempt"]
    G -->|yes, older head| E["edit that comment:<br/>marker head → this head"]
    G -->|no| P["post one comment:<br/>check + step + marker"]
    P -->|post failed| F["log error,<br/>processed: false → retry next scan"]
```

The cancelled-check re-run, end to end (Issue #2914):

```mermaid
flowchart TD
    A["red check"] --> B{"cancelled or<br/>0 steps?"}
    B -->|no| X["CI-fix lane"]
    B -->|yes| C{"run also holds<br/>a real failure?"}
    C -->|yes| X2["left to CI-fix<br/>fix-push"]
    C -->|no| U{"PR comments<br/>readable?"}
    U -->|no| Z["error,<br/>retry next scan"]
    U -->|yes| N{"replaced by a<br/>newer run?"}
    N -->|yes| X3["left to the<br/>newer run"]
    N -->|no| D{"fleet marker for<br/>this head?"}
    D -->|yes| G2["gh run rerun again,<br/>no second comment"]
    D -->|no| G["gh run rerun"]
    G --> E{"accepted?"}
    E -->|yes| M["post marker comment"]
    E -->|no| R["warn,<br/>retry next scan"]
```

## 🛠️ Common CI failure patterns

| Pattern                 | How the worker handles it                                      |
| ----------------------- | -------------------------------------------------------------- |
| Test assertion failure  | Claude reads the failing test and source, fixes the root cause |
| Build/compilation error | Claude reads error annotations and fixes the source            |
| Lint violation          | Claude applies the required code style fix                     |
| Type error              | Claude reads the type error and corrects the type mismatch     |
| Missing dependency      | Claude adds the required import or dependency                  |

## 🆘 When auto-fix fails

Nothing is handed to a person (Issue #4304). Each attempt that cannot fix the
failure:

1. **Posts its diagnosis** — the agent's own `.pr_response_message` verbatim,
   followed by a `**Classifier reason:**` / `**Signals:**` line recording how
   the failure was categorised (Issue #1876). When the agent wrote no message, a
   stock category-specific explanation is posted instead. Its **Next attempt**
   line is where the next run starts.
2. **Re-runs the failed jobs** — so a flaky test or a runner blip clears without
   a code change, and a real failure comes back as a fresh check run for the
   next attempt.
3. **Ends in a restart** — once `max_auto_fix_attempts` attempts are spent on
   the same failure signature, the PR is closed and its issue redone from the
   base branch.

The only exception is a `history-rewrite-required` failure that survives with
nothing left to rewrite: the secret is in the base branch's history, so the PR
gets the `needs-human` escalation naming the credential to rotate.

## 📚 Further reading

- **CI fix prompt:** the latest template in
  [`prompts/ci_fix/`](../../prompts/ci_fix/) — used to instruct Claude (failure
  classification introduced in).
- **CI failure classifier:**
  [`worker/deno/lib/ci_failure_classifier.ts`](../../worker/deno/lib/ci_failure_classifier.ts)
  — categorises failures as test, build, lint, infrastructure, or transient.
- **CI failure detection:**
  [`worker/deno/lib/pr_ci_checks.ts`](../../worker/deno/lib/pr_ci_checks.ts) —
  CI check detection and retry tracking.
- **Base-branch verification:**
  [`worker/deno/lib/ci_base_branch_check.ts`](../../worker/deno/lib/ci_base_branch_check.ts)
  — `readBaseBranchCheck()` and `readCheckIdentity()`, the reads behind the
  base-branch verdicts.
- **Base-failure signature (Issue #4680):**
  [`worker/deno/lib/ci_base_failure_signature.ts`](../../worker/deno/lib/ci_base_failure_signature.ts)
  — compares the red base run's failing log with the pull request's failure,
  giving the same, different or unreadable signature.
- **Base-branch deferral resolver:**
  [`worker/deno/lib/pr_ci_processor.ts`](../../worker/deno/lib/pr_ci_processor.ts)
  — `_resolveBaseBranchDeferral()`, which applies the verdict.
- **Attempt markers and unverified-base holds:**
  [`worker/deno/lib/ci_fix_attempt_markers.ts`](../../worker/deno/lib/ci_fix_attempt_markers.ts)
  — `countUnverifiedBaseHolds()`, the count behind the two-hold cap on
  unverified base claims.
- **Cross-host PR lock:**
  [`worker/deno/lib/pr_branch_lock.ts`](../../worker/deno/lib/pr_branch_lock.ts)
  — acquire, renew and release the `BRANCH_UPDATE_LOCK`.
- **CI fix handler:**
  [`worker/deno/lib/ci_failure_issue.ts`](../../worker/deno/lib/ci_failure_issue.ts)
  and the CI-fix processor wired in
  [`run_core.ts`](../../worker/deno/lib/run_core.ts).
- **Prompt building:**
  [`worker/deno/lib/prompt_builder.ts`](../../worker/deno/lib/prompt_builder.ts)
  — CI fix prompt construction.
- **Timeout and retry:**
  [`worker/deno/lib/claude_runner.ts`](../../worker/deno/lib/claude_runner.ts) —
  `runClaudeWithRetry()`, `timeoutWithCleanup()`.
- **Workflow orchestration:** Unified workflow handler in Deno TypeScript —
  `execute_workflow_priority()`.
- **Related workflows:** [PR feedback and upkeep](pr-feedback.md),
  [Issue processing](issue-processing.md).
- **Configuration:** [CONFIGURATION.md](../CONFIGURATION.md),
  [TROUBLESHOOTING.md](../TROUBLESHOOTING.md).
