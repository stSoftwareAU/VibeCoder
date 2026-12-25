# 🔗 Workflow: Projects and issue dependencies

This page is part of the **user manual** for the Vibe Coder. It describes
**milestones as projects**, how issues depend on each other (Depends on, Blocked
by, parent/child), and how the appliance honours those relationships — including
circular dependencies and branching rules. For internal details, see **Further
reading** at the end.

---

## ⚡ TL;DR

**Milestones = projects; dependencies = order.** A **milestone** is a group of
issues that share a branch: at most **one PR (Pull Request) per target branch**
(default + one per milestone), so more milestones = more concurrent PRs. Issues
can **depend** on others (`Depends on`) or be **parents** of sub-issues (task
list in body); the worker only picks **ready** issues (deps closed, children
closed). **Circular deps** (A→B→C→A): the rest wait on the lowest-numbered
member, which the ordering rule puts first; work selection picks it up only when
it is otherwise claimable. The milestone deadlock scan records that order in an
evidence comment on the loop's lowest member, with no label, written once per
loop shape and released member: a combination not yet recorded gets a new
record, and one already recorded is not written again. Only a loop through a
deployment prerequisite gets an owner question. All workflow labels are
**auto-created** with consistent colours and descriptions.

```mermaid
flowchart TD
  subgraph oneRepo [One repo: max 1 PR per target]
    D["default"]
    MA["milestone/A"]
    MB["milestone/B"]
  end
  subgraph issueState [When selecting an issue]
    Ready["✅ Ready: pick this one"]
    Blocked["❌ Blocked: skip"]
    Circular["⚠️ Circular: lowest member first, rest wait"]
  end
  oneRepo --> issueState
  style oneRepo fill:#c8e4f0,stroke:#1d4a6a,color:#1a1a1a
  style issueState fill:#c8e8d0,stroke:#1d5a35,color:#1a1a1a
  style D fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style MA fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style MB fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style Ready fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
  style Blocked fill:#c45858,stroke:#6b2020,color:#fff
  style Circular fill:#e0a050,stroke:#8b4500,color:#1a1a1a
```

---

## 🎯 Purpose and scope

- **Purpose:** Define how the worker treats a set of related issues as a
  "project" (via milestones), how dependency and parent/child relationships are
  expressed and honoured, and how corner cases (e.g. circular dependencies) are
  handled.
- **Scope:** Milestones as projects; "Depends on" / "Blocked by" / "Requires
  deployment of"; parent/child (sub-issues); one PR per target branch; branching
  off the correct base; deadlock detection and handling (including deployment
  deadlocks). Dependencies are checked via the GitHub API (Application
  Programming Interface) during issue selection.

## 💡 Concepts

### 🎯 Pseudo-project: milestones

A **milestone** on GitHub acts as a pseudo-project: a group of issues that
belong together. The worker:

- Creates one **milestone branch** per milestone (e.g. `milestone/oidc-auth`).
- Bounds the fleet's open PRs per target branch in a repo — **one fleet PR per
  slot; multiple milestones mean multiple PRs** (Issue #2663). Target branches
  are: the **default branch** (for issues with no milestone) and **each
  milestone branch** (for issues in that milestone). So in one repo:
  - Issues with **no milestone** → up to `fleet_pr_slots` fleet PRs (default
    `8`) targeting the default branch at once, one per slot.
  - Issues in **milestone A** → one PR targeting `milestone/A` at a time.
  - Issues in **milestone B** → one PR targeting `milestone/B` at a time.
- Human-authored PRs never count towards either limit.
- **Enforced at issue selection:** The worker skips a milestone issue whose
  milestone branch already has an open fleet PR, and a non-milestone issue once
  the fleet's default-branch PRs reach the cap. This filtering happens at
  **issue selection** time, not at PR creation. Issues with `ignore-open-prs`
  (added by an allowed author) bypass this check. See
  [resilience-and-concurrency.md](resilience-and-concurrency.md#-one-pr-per-target-branch-open-pr-blocking).
- **Implementation only:** This constraint applies only to implementation
  workflows. Planning, question, and refinement workflows are exempt — they
  never create branches or PRs. See
  [planning-and-questions.md](planning-and-questions.md#-open-pr-blocking-does-not-apply).

When **all** issues in a milestone are completed (each milestone-issue PR has
auto-merged into the milestone branch — no human review per issue, so the worker
can safely run 24/7), the worker raises **one final PR** from the milestone
branch to the default branch. **No code reaches the default branch without your
review:** that final PR is your single gate. You approve it when ready — many
issues completed, all quality gates already run. See
[milestones.md](milestones.md).

### 🔗 Issue relationships the worker honours

1. **Forward dependencies ("Depends on" / "Blocked by")**\
   In the issue body, text such as `Depends on` or `Blocked by` (and cross-repo
   forms) declares that this issue must not be worked on until that issue is
   **closed** — and, when the dependency belongs to another milestone, until
   that milestone is closed too (see
   [Mixed dependencies and milestones](#-mixed-dependencies-and-milestones)).
   The worker skips any issue that has an open dependency.

2. **Parent/child (sub-issues)**\
   A **parent** issue lists **children** (sub-issues) via:
   - GitHub task list syntax in the body (e.g. `- []`, `- [x]`), or
   - Sub-issues detected via API.\
     A task-list reference only counts as a child when the referenced issue
     **links back** to the parent in its own body — otherwise a plain checklist
     item such as `- [ ] #747 body updated` would block the parent. The accepted
     back-reference wording is `Part of #N`, `Child of #N`, `Parent: #N` or
     `Parent #N` (case-insensitive; text inside code blocks or code spans is
     ignored). A passing mention such as "the parent of #N is unclear" is not a
     back-reference. Children found via the sub-issues API need no
     back-reference.\
     The worker does **not** select a parent for implementation until **all** of
     its child issues are closed. Children can be worked on independently (and
     in dependency order if they have "Depends on" among themselves).

The worker uses both dependency checking and parent/child checking during issue
selection so that only **ready** issues (no open dependencies, and not a parent
with open children) are eligible. Dependency and parent/child checks are
_suppression filters_: they remove a candidate from its tier but do not change
the tier order itself. The overall order — the `top-priority` → `work-on` →
`low-priority` → `idle-task` tiers, globally oldest-first within a tier — is
documented in
[issue-processing.md → Issue selection priority](issue-processing.md#-issue-selection-priority).

## 🌿 Branching rule: milestone issues

- **Issues with no milestone** — Feature branch is created from the **default**
  branch. PR targets the default branch.
- **Issues in a milestone** — Feature branch is created from the **milestone
  branch** for that milestone (if it exists; otherwise the worker creates it
  from default). PR targets the **milestone branch**, not the default branch.

So milestone issues always branch off the milestone branch when present, keeping
the milestone branch as the single integration line for that project.

## ⚠️ Corner cases

### 🔄 Circular dependencies (deadlock)

**Example:** A depends on B and C; C depends on A. No issue can become "ready"
because each is waiting on another in the cycle.

**Workflow behaviour:**

1. **Detect** — The worker builds a dependency graph over the dependency-blocked
   `work-on` issues and detects cycles (DFS — Depth-First Search). Issues that
   participate in a cycle are classified as **circular**.
2. **Break the cycle in issue-number order** — The lowest-numbered member of
   each cycle becomes a candidate and is worked first once it is otherwise
   claimable; the other members wait on it as ordinary dependencies and are
   unblocked as it closes (Issue #4298). A member that also waits on an open
   issue _outside_ its cycle is a real wait and stays blocked. A member held by
   a deployment prerequisite stays blocked too: only a production deployment
   meets that wait (Issue #5725).
3. **Never hand back** — A pure `Depends on` loop is ordered by the worker and
   is never handed to a human: an issue the worker cannot order itself is a Vibe
   Coder bug, not a human task (Issue #4298). The milestone deadlock scan writes
   one evidence record comment on the loop's lowest member (a fixed issue, not
   the released member), opening with a `cycle-order` marker. It lists the
   loop's `Depends on` edges, the released member and the order, and states that
   no prerequisite was removed. The record is written once per loop shape and
   released member: a combination not yet recorded gets a new record, and one
   already recorded is not written again. Restarts and concurrent scans settle
   to one comment. The order is re-derived each scan from the current issue
   bodies, and the worker never removes a `Depends on` line itself. The record
   adds no label, no question and no hand-back. The only owner question is for a
   loop through a deployment prerequisite, which still gets one question comment
   and no label or hand-back (see
   [Deployment deadlocks](#-deployment-deadlocks-issue-5725)).

**Summary:** Detect circular dependencies; order the loop with the
lowest-numbered member first, claimable work permitting; let the rest follow as
ordinary dependencies; record that order as evidence, once per loop shape and
released member (a combination already recorded is not written again).

### 🚚 Deployment deadlocks (Issue #5725)

A deployment prerequisite can wait in a loop that is not a cycle of `Depends on`
links: an open issue requires deployment of a closed issue whose milestone is
still open, and that milestone cannot close until the open issue is done.

**Workflow behaviour:**

1. **Detect** — The milestone deadlock scan looks for an open issue that
   requires deployment of a closed issue whose milestone is still open, where
   that milestone waits on the held issue — directly, via the held issue itself
   in the same milestone, or transitively through `Depends on` and deployment
   edges. This is deterministic, so no agent run is needed to find it.
2. **Detach a lone verification issue** — When the held issue V is its milestone
   M's only open issue (checked against the repo-wide open listing, then
   confirmed against a per-milestone open listing), the worker first records one
   detach attempt in a fleet-authored comment on V. Only the scan that verifies
   ownership of the earliest matching record removes V from M. The comment opens
   with
   `<!-- vibe-deadlock-recovery fingerprint="<12 hex>" action="detach" -->`. V's
   body, dependencies and acceptance criteria are untouched; the deployment gate
   keeps holding V without agent runs until successful production deployment
   evidence contains the prerequisite, and M, with no open issues left,
   completes through its normal summary rollup, review and CI gates. When that
   listing no longer holds V (another scan or a person already moved it), the
   worker neither detaches nor raises a rollup for it.
3. **Respect re-attachment** — If a fleet-authored detach record with the same
   fingerprint exists and V is in M (after an interrupted attempt or
   re-attachment), the worker does not detach again; it raises the partial
   rollup instead.
4. **Raise the partial rollup** — If M still has other open issues (or after a
   re-attachment), the worker raises the milestone's partial rollup (Issue
   #2830) through the normal review, CI and merge gates. An already-open marked
   partial rollup is reused, so restarts and concurrent scans do not raise a
   second one.
5. **Hold, then resume** — The waiting issue stays open and is held without
   agent runs. Once the rollup lands and the delivered revision has a successful
   production deployment, the gate is satisfied at the next scan and the issue
   resumes. Nothing is closed and no protected environment is bypassed.

A prerequisite already merged into the default branch does not justify another
partial rollup while deployment is pending. Verification still requires
successful GitHub production deployment evidence. Repositories that publish only
a release tag or manifest (including VibeCoder tooling) must not automatically
declare this hold until an authoritative production delivery signal is
available; a release tag alone is not evidence that the tooling is deployed.

**Recovery state.** The blocker fingerprint is the first 12 hex characters of
SHA-256 over the deadlock's kind, milestone, held issue, prerequisite and
waiting issues (for a loop, its edges). The marker `action` is `detach`,
`owner-question` or `cycle-order`. The `cycle-order` record for a pure
`Depends on` loop has a fingerprint over the loop's edges and the released
member. The record is the marker comment on the issue, so it survives restarts.
It is honoured only as the first line of a comment by a fleet account; a quoted
or non-fleet marker is ignored and the recovery applies again. Two scans that
race can both post; each re-reads the thread after posting and, when an earlier
fleet-authored record for the same blocker exists, deletes only the comment it
just created, so one record remains. The scan re-checks on every pass, whether
or not the repository has an open milestone: an unchanged fingerprint repeats no
action, and a changed one is handled afresh. No agent run is involved, because
the dependency gate already refuses held issues.

**Loops through a deployment edge.** A pure `Depends on` loop keeps the
circular-dependency handling above: its order is recorded as a `cycle-order`
evidence record on the loop's lowest member, written once per loop shape and
released member (a combination already recorded is not written again), and it
gets no question. When open issues wait on each other in a loop that includes a
`Requires deployment of #N` edge between two open issues (for example V requires
deployment of N, and N depends on V), no eligible next action exists: the
deployment edge can only be met after N closes and deploys, and N waits on the
loop. The deadlock scan decides whether the loop is reported using the same
single rule work selection uses (`releasedCycleMembers` in
[`issue_dependencies.ts`](../../worker/deno/lib/issue_dependencies.ts)), fed
with blockers derived from the dependency graph. A member is not counted as
releasable when it has a deployment prerequisite that is still open or that is
closed but lacks production deployment evidence, when it has a closed
`Depends on` dependency held in a different still-open milestone that has not
landed (the cross-milestone hold, Issue #2173), when it carries a label that
work selection refuses (for example `needs-human`), or when it has a cross-repo
dependency that is open, unread or unreadable. The scan reads the state only of
a reference to a monitored repository (the fleet `repos` list), each distinct
reference once and at most 20 per pass. A closed one is dropped, and an
unreadable one is warned about, as in work selection. Any issue body can name
any repository, so a reference to an unmonitored repository, or one past the
cap, is never read and keeps blocking; its state cannot change what the scan
posts. The refused labels are the configured names (needs-revision,
refine-issue, planning, question and needs-human labels, as configured, plus the
hardwired backtesting label), read through the same `refusedLabelNames` helper
`filterAndSort` uses. Issues carrying such a label are also left out of the
ordering graph, as work selection does, so a wait on such an issue counts as a
wait outside the cycle and holds the waiting member back. The scan reads every
open issue rather than work selection's candidate set, so the pickup-label,
assignee, pull-request, deferral and in-flight gates are not modelled, and nor
are sub-issues; a cross-repo dependency blocks while it is open or unread. The
loop is reported only when that rule releases none of its members. Otherwise the
lowest releasable member is the one the ordering rule puts first, and work
selection picks it up only when it is otherwise claimable; the loop is checked
again once it closes. Choosing which prerequisite goes is a product decision, so
when the loop is reported the worker posts one question comment on the loop's
lowest-numbered issue (marker action `owner-question`) listing the edges and
alternatives: remove a deployment line, remove a `Depends on` line that is not a
real prerequisite, or split the verification into its own issue. It removes no
prerequisite itself, adds no label (no `needs-human`), leaves the issues open
and held, carries on with unrelated work, re-checks every scan, and asks again
only if the loop changes.

```mermaid
flowchart TD
  V["Open issue V requires deployment of closed issue A"] --> Q{"Milestone of A still open and waiting on V?"}
  Q -->|no| Held["V held open, no agent runs"]
  Q -->|yes| Lone{"V is the only open issue in the milestone?"}
  Lone -->|yes| Detach["Detach V from the milestone, one marker comment"]
  Lone -->|no| Roll["Raise partial rollup of the milestone through review, CI and merge gates"]
  Detach --> Held
  V --> Loop{"Open issues loop through a deployment edge?"}
  Loop -->|yes| Ask["One owner question, no label, work continues"]
  Ask --> Held
  Roll --> Land{"Successful production deployment contains A?"}
  Held --> Land
  Land -->|no| Held
  Land -->|yes| Resume["V resumes at the next scan"]
  style V fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style Detach fill:#e0a050,stroke:#8b4500,color:#1a1a1a
  style Ask fill:#e0a050,stroke:#8b4500,color:#1a1a1a
  style Roll fill:#e0a050,stroke:#8b4500,color:#1a1a1a
  style Held fill:#c45858,stroke:#6b2020,color:#fff
  style Resume fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
```

### 🧪 Verification issues split from coding issues

A coding issue must be closable by the Vibe Coder alone: the implementation,
automated verification, normal review and CI, and deployable code. Any
actual-account, owner or operator, production-read, real-client or post-release
check of that code is a separate linked **evidence issue** (Issue #5971):

- It carries `Requires deployment of #N`, where #N is the coding issue, and
  holds until successful production deployment evidence contains #N's delivered
  revision (see deployment prerequisites above).
- It holds no code change. A failed check is recorded on the evidence issue with
  its result and limitations; a separate, narrowly scoped code issue carries the
  fix, and the evidence is then taken again.
- It sits outside every milestone. A milestone must never contain post-release
  verification, because that verification waits on its own rollup and the
  milestone could never close.
- The code issue never depends on its own evidence issue.
- Security, approval and enablement gates for consequential live behaviour are
  not verification. Disabled-by-default wiring merges with synthetic tests, and
  enablement stays separately gated. Genuine pre-merge security, approval and CI
  gates still apply.

**Intake split.** The clarity phase splits a mixed issue before it is
implemented (`worker/deno/lib/mixed_verification_intake.ts`, wired in
`worker/deno/lib/phases/clarity_assessment_phase.ts`). When an issue's
acceptance-criteria list (the same list the closure gate reads) mixes code
criteria with post-release verification criteria, the worker files a
verification issue, or reuses one with the same title through
`fileRoutedIssue`. That issue carries no reserved label and no milestone. A
reused issue is read back first: unless it already carries
`Requires deployment of #N` for the code issue and every criterion being moved,
the worker changes nothing and asks one question on the code issue (see "A split
that needs a trusted choice" below). Otherwise the worker moves
those criteria into a `## Post-release verification (split out to #M)` section,
marked not verified, releases the claim, and implements the code-only issue on
the next cycle. The split is byte-preserving and invertible: the moved list
items are copied verbatim (original line endings), and the section's marker
`<!-- vibe-evidence-split successor="#M" at="start:count,..." -->` records each
moved item's original line position and line count. Machine-owned worker record
blocks are kept after the section; if a record block is not at the end of the
body, the split is rejected and the issue is left unchanged. A criterion phrased
as a precondition (`before`, `prior to`, `until`, `unless`, precondition,
enablement) or as an enablement gate (`stays disabled`, `disabled by default`),
or one that concerns approval, authorisation, sign-off, enablement or
activation, switching or turning on, going live, live trading or live orders, or
order submission, is a consequential gate and is never moved, whatever it
verifies.

**Starting without a label.** The worker may start a verification issue that
its own intake filed, with no new approval, once the code is deployed (owner
decision of 25 December 2026, Issue #5971). A trusted person must have applied
the parent's approval label, and the verification issue's title and body must be
unchanged since the worker posted them. The worker says so in a comment on the
issue first. In these cases it waits for a person's label, as every one did
before:

- the issue was edited, or the fleet filed it in some other way;
- the parent was work the worker had scheduled for itself;
- it was filed by an older version, which kept no record;
- the host that filed it is gone, because the record is kept on that host only.

To stop one, close it or add `needs-human`. To turn this off, set
`self_schedule_verifications_enabled: false`. The security rules are in
[SECURITY.md](../../SECURITY.md), section 5h.

**Evidence issues inside a milestone.** When every acceptance criterion of the
issue being admitted is post-release verification (none is executable, and an
issue carrying a consequential approval or enablement gate counts as executable
and is never moved) and the issue sits in a milestone, the clarity phase removes
it from the milestone (`gh issue edit --remove-milestone`), posts one comment
saying why, leaves the body and labels unchanged, and releases the claim. The
run ends early with reason `mixed_verification_detached: removed from milestone
'<title>'`, and the next cycle runs the issue outside the milestone, so the
milestone can complete without waiting on it. If the removal fails, the issue
stays in its milestone. If the removal succeeds but the comment fails, the issue
is already out of the milestone. Either way the run fails with a
`mixed_verification_rejected` reason naming the cause, and the claim is
released. The intake detach is repeated, once per claim, if a person puts the
issue back in a milestone, because the rule is that evidence issues sit outside
every milestone; unlike the Issue #5725 detach, it records no one-attempt
marker. The detached issue gains no `Requires deployment of #N` line (its body
is left unchanged); a run that finds the code not yet deployed ends with the
issue prompt's `Requires deployment of #N` blocked shape, which holds it. An
evidence issue held by `Requires deployment of #N` is not claimed while that
hold stands, so the intake path does not reach it then (the milestone scan
described next does). The Issue #5725 lone-verification detach in
`worker/deno/lib/milestone_deadlock_recovery.ts` covers that case, and only when
it is the milestone's only open issue.

**Evidence issues nobody claims.** An issue the worker never claims (for
example one labelled `needs-human`) never reaches the intake detach, so the
milestone completion scan does the same job. Once per repository, before it
checks the milestones for completion, the scan removes from its milestone every
open issue in an open milestone whose acceptance criteria are all post-release
verification, using the same classifier as the intake; an issue carrying a
consequential approval or enablement gate counts as executable and is never
moved. It takes its candidates from each open milestone's own fresh
open-issue listing, so a listed issue is a member of the milestone when it is
detached; if that listing fails, nothing in that milestone is detached. For each issue it removes the
milestone, then posts the same comment as the intake, saying "by the milestone
scan" instead of "at intake". A failed removal leaves the issue in its milestone
and posts no comment; a failed comment after a removal leaves the issue out of
the milestone. Each failure is logged as a warning with its cause, and the scan
carries on. The body and labels are unchanged, no `Requires deployment of #N`
line is added, and no one-attempt marker is recorded, so an issue that is
re-attached is detached again on a later scan.

The content-approval gate accepts the worker's own split. Besides the approved
body, it also accepts the body with the split undone (`restoreSplitBody`
in `mixed_verification_intake.ts`, used by `candidateApprovalBodies` in
`content_approval_tracker.ts`). The exemption is author-blind and scoped to
the edit, not the editor, and it applies only when re-splitting the restored
body reproduces the current body byte for byte and the classifier still picks
exactly the moved items as post-release verification. The next scan or pickup
therefore does not read the split as an untrusted modification, while any
other edit (to a kept criterion, to the moved text, or a forged note moving
a code criterion) is still a content change judged by the existing editor
check. Because that exact split is accepted whoever made it, intake does not
simply admit an already-split issue: it reads the successor the marker names
and admits the issue only when that successor carries `Requires deployment
of #N` for the issue and every moved criterion (the same check as a reused
successor). Otherwise the worker asks the one choice described next, so a split
pointing at the wrong successor does not leave the moved criteria owed by
nobody. A successor that cannot be read at all still fails the run with a
`mixed_verification_rejected` reason. If the classifier changes between the
split and the check, the restore fails closed to the ordinary editor check.

**A split that needs a trusted choice.** When an evidence successor falls short,
intake does not fail the run. This covers a reused successor (same title) and
the named successor of an already-split body, when either lacks
`Requires deployment of #N` for the code issue or any criterion being moved. The
worker leaves both issues unchanged and posts one comment on the code issue. It
opens with `<!-- vibe-mixed-verification-decision parent="N" successor="M" -->`
and asks the one unresolved choice:

- For a reused successor, make #M carry the prerequisite and every verification
  criterion, or remove those verification criteria from the code issue.
- For the named successor of an already-split body, make #M carry them, or undo
  the split by putting the moved criteria back in the acceptance list.

A later claim reads the issue's comments and posts nothing when a
fleet-authored comment with the identical text exists. A copy by any other
author does not count, and if the fleet author set cannot be resolved the
question is posted again. Criteria quoted in the comment have HTML comment
delimiters neutralised. The worker adds no label (not `needs-human`) and
releases the claim. The run ends early with reason
`mixed_verification_decision_needed: evidence successor #M needs a trusted choice`,
and it is not counted as a coding failure. The next claim re-checks and
continues with whichever choice was made.

An issue with no acceptance-criteria list, or whose criteria are all code or all
verification, is not split. If filing, the successor read or the body edit
fails, the run fails with a `mixed_verification_rejected` reason naming the
cause, and the next claim tries again. A shortfall found by the reuse check asks
the question above instead. Failing to read the comments or to post the question
also fails the run.

**A PR whose mixed acceptance was missed at intake.** The PR does not wait for
the release it must verify. Its summary records each post-release criterion
`missing` with a reason starting `external:` that names the check, and reviewers
record that entry without blocking on it (`prompts/pr_review_brief/prompt.md`).
At merge the worker leaves the issue open with its labels (Issue #3177) and runs
the Issue #5892 path, `recordBlockedCriteriaDependencies` in
`worker/deno/lib/blocked_criteria_dependencies.ts`: an `external:` entry records
no `Depends on` line, so the issue stays queued; when every unmet entry is
blocked or external, each `blocked:` entry's issue is recorded as `Depends on`
and the issue is held until it closes. The next claim runs the intake split
above on the unchanged body: it files the evidence issue, or reuses the one with
the same title, and moves the criterion there, so a repeated scan files no
second evidence issue and no criterion is lost. A criterion the intake does not
recognise as post-release verification is not moved.

### 🏷️ Workflow labels

All workflow labels (e.g. `failed-once`, `failed`, `needs-human`,
`refine-issue`, `planning`, `question`, `needs-screenshot`,
`circular-dependency`) must be **automatically created** when first needed, with
**consistent colours and descriptions** across repositories. This applies to
every label used by the workflow so that repo maintainers do not have to create
them by hand and so the meaning is clear. The worker ensures each label exists
(create if missing) with the same colour and description as defined in
configuration or code.

### 👪 Parent with open children

- Parent is **blocked** until all children are closed. No special case: the
  parent is simply not eligible until every child issue is closed.

### 🔀 Mixed dependencies and milestones

- Dependencies can cross milestones (e.g. issue in milestone A depends on issue
  in milestone B). Closing the dependency is not enough when it belongs to
  **another milestone that is still open**: its merged code only reaches the
  default branch — and so the dependant's milestone branch — once that
  milestone's final PR merges. The dependant is therefore held until the
  dependency's milestone is closed (Issue #2173). It is also released once the
  dependency's code has landed on the default branch (Issue #2834). **Behaviour
  change (Issue #5725):** that landed lookup now also finds a dependency merged
  into its milestone branch with no closing reference, by its merged
  `issue-<N>-…` PR into that branch. So an existing cross-milestone `Depends on`
  hold now also releases when that PR's merge commit is contained in a merged
  partial rollup or in the default branch. Before, such a dependency was never
  treated as landed, and its dependant stayed held until the milestone closed.
- A plain `Depends on` / `Blocked by` with **no milestone**, or one in the
  candidate's **own milestone**, is satisfied as soon as it closes — unchanged
  behaviour. This plain-close rule does not apply to deployment prerequisites
  (next bullet).
- **Deployment prerequisites** (`Requires deployment of #N`, also
  `Depends on deployment of #N`; same repo only, ignored inside code spans and
  fences) hold the issue until #N is closed and its delivered revision is
  contained in a successful production deployment. Merge ancestry alone, a
  closed milestone, or no milestone does not release the hold. The latest GitHub
  deployment for the `production` environment must be marked as production and
  have a latest status of `success`; its revision must be on the default branch.
  For squash rollups, the prerequisite must be an ancestor of the rollup head
  and the rollup merge revision must be an ancestor of the deployed revision.
  Missing or unreadable evidence keeps the issue blocked. Repositories that do
  not publish this deployment evidence cannot automatically release this gate.
  The issue stays open, and the gate re-evaluates on each scan without an agent
  run while held. A no-change run records a `Requires deployment of #N` line
  under `## Blocked:` (see issue-processing.md).
- The **one PR per target branch** rule is independent: it limits how many
  concurrent PRs exist per base branch; dependency rules limit which **issue**
  is selected next.
- The same cross-milestone rule also gates the milestone **summary PR**'s merge,
  not just issue selection: a pending dependency holds the summary PR open until
  it lands (Issue #3014). See
  [Pending dependencies hold the summary PR](milestones.md#%EF%B8%8F-pending-dependencies-hold-the-summary-pr-issue-3014)
  in the milestones workflow doc.

### 🚫 All issues in a milestone blocked

- If every open issue in a milestone is either blocked by dependencies or is a
  parent with open children, the worker will not pick any of them. It may pick
  an issue in another milestone or an issue with no milestone (subject to one PR
  per target branch). When dependencies are later closed, milestone issues
  become eligible again.

## 📊 Diagram: dependency and readiness

```mermaid
flowchart TD
  subgraph deps [Dependencies]
    A["Issue A"]
    B["Issue B"]
    C["Issue C"]
    A -->|Depends on| B
    A -->|Depends on| C
    C -->|Depends on| A
  end
  subgraph result [Classification]
    Ready["✅ Ready: no open deps, not parent with open children"]
    Blocked["❌ Blocked: has open dependency or open children"]
    Circular["⚠️ Circular: lowest member first, rest wait"]
  end
  deps --> Circular
  deps --> Blocked
  deps --> Ready
  style deps fill:#c8e4f0,stroke:#1d4a6a,color:#1a1a1a
  style result fill:#c8e8d0,stroke:#1d5a35,color:#1a1a1a
  style A fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style B fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style C fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style Ready fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
  style Blocked fill:#c45858,stroke:#6b2020,color:#fff
  style Circular fill:#e0a050,stroke:#8b4500,color:#1a1a1a
```

## 📊 Diagram: one PR per target branch

```mermaid
flowchart TD
  subgraph repo [One repo: max 1 PR per target]
    Default["default"]
    M1["milestone/A"]
    M2["milestone/B"]
  end
  style repo fill:#c8e4f0,stroke:#1d4a6a,color:#1a1a1a
  style Default fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style M1 fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style M2 fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
```

So: **no milestone** → up to 1 PR (to default). **One milestone** → up to 2 PRs
(default + milestone). **N milestones** → up to N+1 PRs.

## 📊 Diagram: parallel milestone branches (gitGraph)

The following `gitGraph` diagram shows how multiple milestones allow parallel
work — each milestone has its own branch with independent PRs, while
non-milestone issues target `Develop` directly:

```mermaid
gitGraph
    commit id: "Develop"
    branch milestone/auth
    checkout milestone/auth
    commit id: "Auth issue #1"
    commit id: "Auth issue #2"
    checkout main
    commit id: "Non-milestone issue"
    branch milestone/perf
    checkout milestone/perf
    commit id: "Perf issue #1"
    checkout main
    merge milestone/auth id: "Auth final PR"
    checkout milestone/perf
    commit id: "Perf issue #2"
    checkout main
    merge milestone/perf id: "Perf final PR"
```

_The `main` line represents `Develop`. Each milestone has its own branch with
sequential PRs. Non-milestone issues merge directly to `Develop`. Multiple
milestones can have work in progress simultaneously — one PR per target branch._

## 📚 Further reading

- **Internals:** [Worker Internals](../INTERNALS.md) — run loop, issue
  selection, PR monitoring, milestone/dependency handling.
- **Implementation details:**
  [worker/deno/lib/issue_dependencies.ts](../../worker/deno/lib/issue_dependencies.ts),
  [worker/deno/lib/issue_finder.ts](../../worker/deno/lib/issue_finder.ts),
  [worker/deno/lib/git_branch.ts](../../worker/deno/lib/git_branch.ts).
- **User docs:** [milestones.md](milestones.md),
  [resilience-and-concurrency.md](resilience-and-concurrency.md),
  [issue-processing.md](issue-processing.md).
