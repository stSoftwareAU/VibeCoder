# 🔍 Workflow: Issue processing (implementation)

This page is part of the **user manual** for the Vibe Coder. It describes how
issues move from discovery to an open pull request (the standard implementation
path — code changes). For internal implementation details, see **Further
reading** at the end.

---

## ⚡ TL;DR

**Issue → branch → Claude → quality → PR (Pull Request).** The worker picks the
next eligible issue from a four-tier priority order: **`top-priority`** →
**`work-on`** → **`low-priority`** → **`idle-task`** (lowest tier). All four
labels mean the same thing — _work on this issue_ — and differ only in priority;
`idle-task` is simply last and is the only one the Vibe Coder may self-apply.
Within the chosen tier the **globally oldest** by creation date wins. The legacy
`help wanted` and `claude` discovery labels were retired in; only `idle-task` is
self-appliable by the Vibe Coder. Repo scan order is **fair by default** —
`shuffle_repos` (enabled by default) randomises the order in which repos are
queried, but the final selection is always the globally oldest eligible issue
across all repos ("fair scanning, then oldest first"). After filters and the
open-PR gate (one fleet PR per slot on the default branch, one per milestone
branch) it **claims** the issue (assign self, verify; tie-break if two workers
claimed), sets up the repo and branch (default or milestone), optionally asks
for clarification, runs Claude and `./quality.sh`, commits, pushes, and opens a
PR with auto-merge. Fail once → retry; fail twice → label and skip until you
remove it.

```mermaid
flowchart TD
  Issue["Labelled issue"] --> Claim["Claim issue"]
  Claim --> Branch["Branch from default or milestone"]
  Branch --> Clarify{Clear?}
  Clarify -->|No| Ask["❌ Ask, needs-human"]
  Clarify -->|Yes| Complex{"Too complex\nfor single PR?"}
  Complex -->|Yes| Escalate["🔄 Comment asking human to add planning label, unassign"]
  Complex -->|No| Claude["Claude + quality.sh"]
  Claude --> PR["✅ Create PR, auto-merge"]
  style Issue fill:#d4bc7a,stroke:#6b5510,color:#1a1a1a
  style Claim fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style Branch fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style Clarify fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
  style Ask fill:#c45858,stroke:#6b2020,color:#fff
  style Complex fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
  style Escalate fill:#e0a050,stroke:#8b4500,color:#1a1a1a
  style Claude fill:#e0a050,stroke:#8b4500,color:#1a1a1a
  style PR fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
```

---

## 🎯 Purpose and scope

- **Purpose:** Define how the worker should discover, claim, and implement
  issues that result in a feature branch, Claude-driven changes, quality checks,
  and a PR.
- **Scope:** Issue discovery (across configured repos), claiming under
  concurrency, repo setup, clarification phase, implementation, quality gate,
  commit, push, PR creation, and auto-merge. Milestone-aware open-PR blocking
  (checking for existing open PRs **by the configured GitHub user** before
  starting a new issue) is part of issue selection — this is separate from PR
  monitoring/upkeep, which is covered in [pr-feedback.md](pr-feedback.md).

## 🎭 Actors and triggers

- **Trigger:** An issue exists in a configured repo with the `top-priority`
  label, the `work-on` label (added by an allowed author), or — when both higher
  tiers are globally empty — an auto-filed worker diagnostic the worker
  schedules itself (tier 2b, no label) or the `low-priority` label (added by an
  allowed author), or — when every other tier is empty — an `idle-task` issue
  filed by the worker itself. Tiers are evaluated in order; the globally oldest
  eligible issue within the highest non-empty tier is selected. See
  [Issue selection priority](#-issue-selection-priority). The issue must be
  unassigned or assigned to this worker and not blocked (no `needs-human`,
  dependency issues, or open sub-issues; repo/milestone PR blocking applies —
  see [resilience-and-concurrency.md](resilience-and-concurrency.md)). A
  leftover `failed` label does not block: the next scan strips it as stale and
  the issue is claimable (Issue #4158).
- **Actors:** The worker (single process per machine); GitHub API (Application
  Programming Interface); optional Deno/Claude.

## 📏 Preconditions / invariants

- Configuration is valid; repos are in allowlist; labels are set. The
  trusted-author set is derived from each repo's write collaborators minus the
  Vibe Coder logins and bots (Issue #1066).
- The worker has not already chosen a higher-priority work item in this loop
  iteration.
- **Label priority:** A four-tier order — `top-priority` → `work-on` →
  `low-priority` → `idle-task`, with the label-less self-scheduled diagnostic
  tier 2b sitting between `work-on` and `low-priority` (Issue #505). A lower
  tier is only considered when the higher tier yields **no eligible candidate in
  any scanned repo**. If a configured-label search fails (API error), the worker
  waits for the API to recover rather than falling back to `work-on` or
  `low-priority` — this prevents accidentally processing a lower-priority issue
  when higher-priority ones may exist but were invisible due to API errors.
  Among candidates of the same tier, the worker selects the **globally oldest**
  by creation date across all configured repos (after filtering and
  milestone-aware open-PR blocking). See
  [Issue selection priority](#-issue-selection-priority) for the full rules.
  Claim happens **before** any work.

## 🥇 Issue selection priority

When the worker scans for eligible issues it groups every candidate into one of
four **tiers** and selects from the highest non-empty tier. Within a tier, the
globally oldest issue (by `createdAt`) wins. After `top-priority` and before
`work-on`, leftovers that finish a **started, fleet-viable milestone** are
lifted into a close-out band (Issue #2009) so a long-lived milestone branch is
merged before another one is opened.

| Tier | Source                                                        | Global rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | **`top-priority`** discovery label                            | Selected before any lower tier. The human urgency signal — close-out does not override it.                                                                                                                                                                                                                                                                                                                                                                                       |
| 1b   | **close-out** — leftover in a started, fleet-viable milestone | Selected after `top-priority` and **before** `work-on`, regardless of the leftover's own tier. A `low-priority` issue that completes a started milestone beats a `work-on` issue that would open a new branch. See [Finish a started milestone](#-finish-a-started-milestone-before-starting-another).                                                                                                                                                                           |
| 2    | **`work-on`** label (added by an allowed author)              | Selected only when **no** eligible `top-priority` or close-out candidate exists in **any** scanned repo.                                                                                                                                                                                                                                                                                                                                                                         |
| 2b   | **self-scheduled worker diagnostic** (no label — provenance)  | An issue the worker auto-filed about itself, in its own repo, carrying a recognised provenance marker. Selected only when **no** eligible `top-priority`, close-out or `work-on` candidate exists in **any** scanned repo, and always ahead of the backlog. See [Self-scheduled worker diagnostics](#-self-scheduled-worker-diagnostics-tier-2b).                                                                                                                                |
| 3    | **`low-priority`** label                                      | Selected only when **no** eligible `top-priority`, close-out, `work-on` **or** self-scheduled diagnostic candidate exists in **any** scanned repo.                                                                                                                                                                                                                                                                                                                               |
| 4    | **`idle-task`** label                                         | The lowest-priority "work on this" tier. An `idle-task` issue is worked exactly like any other — it raises a fix PR through the standard pipeline — **except** a registered scan _wrapper_ (identified by title or body) runs its scan template instead of raising a PR. A **fleet-global floor**: selected only when **no** repo in **any** `nice` tier has a selectable `top-priority` / `work-on` / `low-priority` candidate. The single label the Vibe Coder may self-apply. |

The label priority order is therefore: `top-priority` > `work-on` >
`low-priority` > `idle-task`. The legacy `help wanted` and `claude` discovery
labels were retired in; only `idle-task` is self-appliable by the Vibe Coder.
Tier 2b carries **no label at all** — it is claimable on provenance — so it does
not change that order.

> [!IMPORTANT]
> **All four labels mean "work on this issue" — they differ only in priority**
> (`top-priority` > `work-on` > `low-priority` > `idle-task`). No other logic is
> attached to any of them.
>
> `idle-task` is **not** a scan-only marker. Any `idle-task` issue — a scan
> finding, a chore, a hand-written task — is worked through the standard
> issue→PR pipeline just like a `work-on` issue, only last. The **only** thing
> special about `idle-task` is **who may apply it**: the Vibe Coder may
> self-apply `idle-task`, whereas `top-priority` / `work-on` / `low-priority`
> are reserved for trusted humans and are stripped if the worker self-applies
> them (see `RESERVED_LABELS` in
> [`config_defaults.ts`](../../worker/deno/lib/config_defaults.ts)).
>
> When a claimed `idle-task` issue happens to be a registered scan _wrapper_
> (its title matches a template's `buildIssueTitle`, or its body matches
> `matchesIdleTaskBody`), the worker runs that scan instead of raising a PR.
> That is simply _how that particular work item is done_ — not an extra priority
> gate. Every other `idle-task` issue flows through the normal fix pipeline. To
> get the worker to fix a scan _finding_, any of the four priority labels works
> — `idle-task` alone is enough; it will just be done last.

The global guarantee for `low-priority` follows from the cross-repo collection
in [`find_oldest_issue.ts`](../../worker/deno/lib/find_oldest_issue.ts): every
scannable repo contributes its candidates before
[`selectHighestPriority`](../../worker/deno/lib/issue_priority.ts) picks a tier.
A single eligible `top-priority` issue in repo A will suppress every `work-on`
and `low-priority` issue across repos B, C, … That keeps `low-priority` strictly
idle-time work — backlog items the worker only reaches when there is genuinely
nothing else to do anywhere.

### Conflict redo first in its repo (Issue #3034)

An issue re-queued by merge-conflict abandon-and-redo (see
[merge-conflicts.md](merge-conflicts.md)) is a **conflict redo** once its
comments carry a fleet-authored restart marker (author-checked, so an outsider's
marker is ignored), it has no open fleet PR, and no PR referencing it was raised
after the abandoned one. The tier ladder above still decides **which repo**
wins, unchanged; once a repo is chosen, a conflict-redo candidate in that repo
is returned ahead of every other candidate there — `top-priority` included —
whatever pickup label the redo itself carries. Several redos in the same repo
pick the oldest restart claim first, redos are exempt from the per-repo
`low-priority`/`idle-task` suppression, and a redo never displaces another
repo's candidate; week-pace (Issue #1885) still blocks
`low-priority`/`idle-task` redos. This is ordering, not a label —
`label_security` strips a worker-applied `top-priority` — and every selection of
this kind is logged as
`[issue-finder] selected repo=<repo> issue=#<n>
reason=conflict-redo source=<tier> restarted-at=<iso>`.

```mermaid
flowchart TD
    A[All repos scanned] --> B[Collect candidates per tier]
    B --> J{Any selectable real work<br/>in ANY nice tier?<br/>top-priority / work-on / low-priority}
    J -- yes --> C{Any configured-label?}
    C -- yes --> D[Tier 1: oldest configured-label]
    C -- no --> CO{Any close-out leftover<br/>in a started fleet-viable<br/>milestone?}
    CO -- yes --> CP[Band 1b: closest-to-done leftover]
    CO -- no --> E{Any unblocked work-on?}
    E -- yes --> F[Tier 2: oldest work-on]
    E -- no --> M{Any self-scheduled<br/>worker diagnostic?}
    M -- yes --> N[Tier 2b: oldest diagnostic]
    M -- no --> H[Tier 3: oldest low-priority]
    J -- no --> K{Any idle-task?}
    K -- yes --> L[Tier 4: idle-task<br/>fleet-global floor]
    K -- no --> I[No issue selected]
    style D fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
    style CP fill:#7a9c6a,stroke:#3d5a2d,color:#1a1a1a
    style F fill:#e0a050,stroke:#8b4500,color:#1a1a1a
    style N fill:#c48a8a,stroke:#6a1d1d,color:#1a1a1a
    style H fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
    style L fill:#b89a5a,stroke:#6a541d,color:#1a1a1a
    style I fill:#707070,stroke:,color:#fff
```

### 🏁 Finish a started milestone before starting another

Long-lived milestone branches drift from the default branch and then fail to
merge. Selection is the cheapest place to prevent that: **finish a started
milestone before opening another**, when everything left in it is fleet-viable
(Issue #2009).

- **Started:** the open milestone already has at least one closed child
  (`closed_issues > 0` on the cached milestone listing).
- **Fleet-viable:** every remaining open non-tracking issue already passed the
  existing gates — it carries a work-tier label (or is a self-diagnostic) and is
  not blocked (`needs-human`, `grill-me`, `planning`, `refine-issue`, unresolved
  dependency, open sub-issue, occupied stream, paced behind). A leftover
  `failed` label never makes an issue non-viable: it is not a blocking label,
  and the labelled tiers' collectors strip it as stale before filtering (Issue
  #4158). If any leftover needs a human, the rule does not apply.
- **Order inside the band:** fewest remaining viable issues first, then
  in-milestone `priority-high` / `priority-low`, then oldest. `nice` does not
  apply.
- **What it must not override:** `top-priority` stays first. The open-PR gate
  (one fleet PR per slot on the default branch, one per milestone branch),
  dependency blocking, milestone-behind pacing, and the weekly quota pace gate
  for tiers 3 and 4 are unchanged — the band only re-orders candidates those
  gates have already admitted. A paced or blocked started milestone contributes
  nothing, so the fleet does not sit idle waiting for it.
- **Non-milestone `work-on`** still beats non-milestone `low-priority`. The
  promotion applies only to leftovers that close out a started milestone.

The decision is logged once per selection
(`close-out: has N viable issues left, selecting #X over tier-2 #Y`).

### ⏳ Weekly Claude quota pace gate (tiers 3 and 4)

The operator's goal is to spend the **whole** seven-day Claude subscription
window by the time it resets, on as many issues as it covers, highest priority
first. Tiers 3 and 4 work against that when the week is burning too fast: the
last hours of a spent week went on backlog and busywork while `top-priority`
issues waited for the reset.

Issue #1885 adds a pace gate over those two tiers only. Once per scan cycle a
single-token host reads the seven-day window of the token this run selected — a
pooled host reads every credential's, see
[below](#a-credential-pool-is-judged-as-a-pool-issue-2647) — through the
existing budget probe, re-measured only when the reading is older than the
credential pool's **ten-minute** snapshot age — and projects it linearly:

```text
projected share at reset = used share ÷ elapsed share
```

| Verdict     | When                                                                                                   | Effect on pickup                                                                   |
| ----------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| **engaged** | at least **24 h** of the 168-hour window has elapsed **and** the projection is **≥ 1.0**               | tiers 3 (`low-priority`) and 4 (`idle-task`) are dropped from the ladder this scan |
| **off**     | inside the first 24 h, projection under 1.0, or the reported reset is already in the past              | every tier is eligible, exactly as before                                          |
| **unknown** | the probe reported no seven-day window (a failed probe, or a response carrying only the five-hour one) | every tier is eligible; one WARNING line                                           |

```mermaid
flowchart TD
    A[Scan cycle begins] --> B{Seven-day window<br/>reading available?}
    B -- no --> W[WARNING: unknown<br/>every tier eligible]
    B -- yes --> C{At least 24 h<br/>of the week elapsed?}
    C -- no --> O[Gate off<br/>every tier eligible]
    C -- yes --> D{used ÷ elapsed ≥ 1.0?}
    D -- no --> O
    D -- yes --> E[Gate engaged<br/>tiers 1, 2, 2b only]
    style E fill:#c48a8a,stroke:#6a1d1d,color:#1a1a1a
    style O fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
    style W fill:#e0a050,stroke:#8b4500,color:#1a1a1a
```

#### A credential pool is judged as a pool (Issue #2647)

The table above is how a **single-token** host is judged, unchanged. On a host
with two or more Claude subscriptions (GRQ-23 has three) one nearly spent token
says nothing about whether the host lasts: another may have plenty left, or
reopen within hours. There, "will not last" is judged across **every**
credential the pool holds, from the pool's own ten-minute snapshots
([`claudePoolWeekPaceVerdict`](../../worker/deno/lib/claude_week_pace.ts)):

1. **Burn rate** — the sum over credentials of `used share ÷ elapsed hours` of
   each one's own window, in windows per hour. A credential inside its 24 h
   grace, or whose window has rolled over, gives no rate.
2. **Capacity walk** — start from the sum of every credential's remaining share
   and step through reset times in order, drawing at the burn rate from the
   largest remaining shares first. Equal shares are levelled as capacity is
   consumed; at each reopening boundary the reset credential receives a full
   window and the remaining shares are ranked again. The walk ends at the latest
   reset in the pool, at most 168 h out.
3. **Verdict** — **engaged** if capacity reaches zero before the next reopening
   would refill it; **off** otherwise. A credential whose reading is unknown is
   left out of both the rate and the capacity (headroom has to be evidenced); no
   usable reading at all is **unknown**, with a WARNING.

The five-hour window takes no part in it — it keeps its role in token selection
only. The pool line names the figures, never a token:

```text
claude-week-pace: engaged — pool counted=3/3 rated=3 remaining=43.0% burn=2.95%/h runs-out=2026-09-27T07:26:49.497Z next-reopen=2026-09-29T01:00:00.000Z; the pool runs out before capacity reopens, …
```

That is GRQ-23's reading on 2026-09-25 at 06:54Z: 68 %, 90 % and 99 % used, the
last reopening at 09:00Z. Even with that credential's fresh window counted, the
pool burns about 2.95 % of a window an hour, so the capacity is spent around
07:27Z on the 27th — some 42 hours before the next credential reopens — and the
guard stays engaged on the pool's own figures.

Boundaries worth stating:

- **Tiers 1, 2 and 2b are never gated.** The point is to redirect what is left
  of the quota, never to stop working. A run that has already **claimed** a
  `low-priority` or `idle-task` issue finishes it.
- **The idle-task _filer_ is deferred while the gate is engaged** (Issue #1915).
  Nothing it files could be claimed before the window resets, and deciding where
  to file walks every monitored repository — ~800 GraphQL points a cycle on
  GRQ-25, out of the fleet's shared 5,000. The idle hooks log one
  `reason=week_pace_engaged` line instead, and the fleet's idle-starvation
  detector treats the deferral as by-design rather than as a starved fleet. See
  [The week-pace guard defers idle-task filing](../IDLE-TASK-FRAMEWORK.md#the-week-pace-guard-defers-idle-task-filing-issue-1915).
- **A failed probe never refuses work.** `unknown` leaves the gate off — the
  same rule the five-hour selection gate follows.
- **No hysteresis, and no reserve.** The verdict is re-read from the fresh
  reading each cycle, and the target is full use _exactly_ at the reset, so
  nothing is held back below 100%.
- **The 24 h grace and the 1.0 threshold are code constants**
  (`CLAUDE_WEEK_PACE_GRACE_HOURS`, `CLAUDE_WEEK_PACE_THRESHOLD` in
  [`claude_token_selection.ts`](../../worker/deno/lib/claude_token_selection.ts)),
  beside the five-hour gate's own constant and deliberately **not**
  `.config.json` keys — they describe how Anthropic's windows behave, not how
  one host is configured.

- **The idle-decision census models the refusal.** A tier the gate skipped is
  reported as `low_priority_suppressed`, not as claimable work the scan refused,
  so an engaged week cannot file a false idle-inversion issue about the worker's
  own pace gate. The idle-detect audit models it the same way (Issue #1915),
  reporting `reason=pace_suppressed` rather than counting the skipped tiers in
  its claimable total. The quota polling gate's idle-tier deferral gets the same
  treatment: while it holds, an issue whose only discovery label is `idle-task`
  reports `reason=quota_idle_deferred` (Issue #3628).
- **Only a Claude run is paced.** A run on another coding agent is never gated,
  even if a stale `CLAUDE_CODE_OAUTH_TOKEN` is left in the shared environment,
  and a mid-run token switch discards the previous token's reading rather than
  judging the new subscription on it.
- **The gate never moves work to another provider** (Issue #2637). An engaged
  gate drops tiers 3 and 4 and switches nothing, even with an `ordered`
  `agent_provider_fallback` configured: a projection is not exhaustion, and
  Claude is drained completely before any fallback runs. Issue #2470 briefly
  routed the paced backlog to the fallback by switching the whole host's
  provider; on GRQ-23 that put `top-priority` and `work-on` claims on DeepSeek
  with a third of the week still unspent, and DeepSeek refused them for want of
  balance. The fallback now takes over only at the health gate, once **every**
  Claude credential in the pool is exhausted on its five-hour window or its
  weekly limit — see
  [Which Claude token a run uses](../SETUP.md#which-claude-token-a-run-uses).
  The claim scan, the idle census and the filer all read the gate's one recorded
  verdict, so none of them can disagree about what is claimable.

The verdict itself is the pure
[`claudeWeekPaceVerdict`](../../worker/deno/lib/claude_week_pace.ts); the gate
emits one `claude-week-pace:` line when the verdict or its figures change —
engaged, lifted, or a WARNING while the reading is unknown — rather than
repeating the same sentence on every scan cycle in every slot. It is a
**different** quota from the GraphQL window's `graphql-quota:` line — that one
is GitHub's API budget, this one is the Claude subscription's.

### 🩺 Self-scheduled worker diagnostics (tier 2b)

The worker detects its own faults, files them accurately, and states the remedy
— and until Issue #505 it stopped there, because scheduling a fix means applying
`work-on`, the one label it must never self-apply. Unattended, nobody applied
it: `NEAT-AI-Rebase#39` waited two days for a label, and the fix took 79 minutes
once it arrived.

Tier 2b closes that loop **without weakening any label guard**. Nothing is
self-labelled; instead an auto-filed diagnostic becomes claimable on its
provenance, collected by
[`collect_self_diagnostic_candidates.ts`](../../worker/deno/lib/collect_self_diagnostic_candidates.ts).
`top-priority` and `work-on` remain human-only, unconditionally.

**Four signals must agree** (`self_diagnostic_provenance.ts`) — author alone is
not enough, because an injected agent can file issues too:

1. **Repo** — the issue is in the worker's own repo (`stSoftwareAU/VibeCoder`),
   where the deciding code lives. A worker-filed issue in a **product** repo is
   never self-scheduled.
2. **Marker** — its body carries a recognised machine-written marker from a
   known template family (`<!-- VIBE_IDLE_INVERSION:… -->`,
   `<!-- VIBE_RUN_FAILURE:… -->`), matched as a whole HTML comment. Marker
   forgery through a filed body is closed at the source: the filers escape
   `<!--`/`-->` out of every interpolated field.
3. **Author** — it was filed by a fleet worker login.
4. **Filing attestation** — the worker's own filer recorded the created issue
   number, and a digest of the title and body it posted, in the tamper-evident
   audit chain under the `file-self-diagnostic` verb
   (`self_diagnostic_attestation.ts`, Issue #1277).

Signals 1–3 are all things the **agent subprocess** can produce: it holds the
run's `gh` credential, its writes are allowed in the claimed repo, and it writes
the very body the marker lives in — so on their own they reduce to "filed by the
worker account", which is not provenance. Signal 4 cannot be produced through
GitHub at all: the journal lives outside every working tree, the agent's own
`gh` calls are journalled under the mutation classifier's verb rather than this
one, and only a journal whose hash chain reconciles with its chain anchor is
read — so a hand-appended line, a rewritten entry, and a freshly dropped
unanchored journal file are all skipped rather than believed. The audit store is
tamper-_evident_ rather than tamper-proof, so an agent with unrestricted local
shell could still forge a journal, its anchor and its roster entry together;
that is a far higher bar than typing a marker into an issue body, and it leaves
a permanent record outside the repo.

The content digest closes the follow-on move — rewriting a genuinely-filed
diagnostic's title or body no longer makes it self-schedulable, because the
attestation covers what the filer posted.

Two consequences worth knowing: attestations are **host-local**, so a diagnostic
is self-scheduled by the host that filed it and waits for a human on any other;
and diagnostics filed before this gate existed carry no attestation, so they too
wait for a human `work-on`. An unattested marker-bearing issue is never lost —
the refusal is logged, the issue stays open, and a human `work-on` schedules it
exactly as before.

A run-failure issue is also self-scheduled only once its body's **Source** line
or a fleet-authored follow-up occurrence line names a (public) source (Issue
#4462). A run on a private repository withholds its source (Issue #4318), so an
issue whose every occurrence was withheld waits for a human `work-on`; the
refusal is logged, and the worker does not guess the cause.

**Bounded, visible and reversible:**

| Property   | How                                                                                                                                                                                                                                                                                                                            |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Bounded    | At most `self_schedule_diagnostics_max_in_flight` (default `1`) in flight, counting assigned diagnostics — the assignee is the fleet's claim lock. The surplus is refused and logged, never dropped silently.                                                                                                                  |
| Visible    | The decision is written to the audit chain under the distinct `self-schedule-diagnostic` verb **and** announced in a comment on the issue (posted once, deduped by marker). If either fails the diagnostic is **not** scheduled that scan — an untraceable privilege-bearing decision is worse than one more cycle of waiting. |
| Escalating | A diagnostic blocked **permanently** (a merged fleet PR names it by a closing keyword or a delimited title reference, which never self-clears) gets `needs-human` plus one explanatory comment instead of sitting open as an alarm nobody is obliged to read.                                                                  |
| Reversible | `self_schedule_diagnostics_enabled: false` restores the previous behaviour exactly — the diagnostic waits for a human `work-on`.                                                                                                                                                                                               |

A human `work-on` still works, and still wins: tier 2 is evaluated before tier
2b, so applying the label schedules a diagnostic _sooner_.

```mermaid
flowchart LR
    A["Diagnostic auto-filed<br/>(marker in body)"] --> B{Repo + marker<br/>+ author agree?}
    B -- no --> W[Waits for a human `work-on`]
    B -- yes --> X{Filing attested<br/>in the audit chain?<br/>number + body digest}
    X -- no --> W
    X -- yes --> C{Under the<br/>in-flight cap?}
    C -- no --> R[Refused + logged]
    C -- yes --> D{Gates pass?<br/>milestone / PR / deps}
    D -- "merged PR<br/>(permanent)" --> E[needs-human + comment]
    D -- yes --> F[Audit entry + announcement]
    F --> G[Claimable as tier 2b]
    style G fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
    style E fill:#c48a8a,stroke:#6a1d1d,color:#1a1a1a
    style R fill:#707070,stroke:,color:#fff
```

### Intra-tier ordering — oldest first, with a small randomisation pool

Inside a single tier, candidates are sorted by `createdAt` (oldest first) by
[`selectOldestCandidate`](../../worker/deno/lib/issue_priority.ts). To reduce
claim races when several workers scan simultaneously, introduced a small
randomisation pool: when `SelectionOptions.randomFn` is supplied, the worker
picks at random from the **N oldest** candidates (default `randomPoolSize = 3`)
rather than always taking the single oldest. The fairness guarantee — the worker
never picks a far-younger issue over an older one — is preserved by capping the
pool at the top of the sorted list.

### Per-repo `nice` tiering and fair within-tier rotation

Within a label tier, the final cross-repo selection is **`nice`-aware**. Each
repo carries an optional operator-side `nice` integer (`repo_config.nice`,
default `0`; see
[CONFIGURATION.md → Per-repo `nice` rotation tier](../CONFIGURATION.md#%EF%B8%8F-per-repo-nice-rotation-tier)).
Borrowing Unix-`nice` semantics, **lower `nice` is worked sooner**:

1. **Label tier decides first, fleet-wide.**
   [`selectHighestPriority`](../../worker/deno/lib/issue_priority.ts) walks the
   label ladder (`top-priority` → `work-on` → self-scheduled diagnostic →
   `low-priority` → `idle-task`) as the **outermost** grouping and drains each
   tier across _every_ repo before considering the next. `nice` is a tie-breaker
   inside a band, never a band of its own (Issue #1063).
2. **Partition by `nice` within the tier.** The candidates of the winning tier
   are partitioned by their repo's resolved `nice` value, resolved through
   [`getRepoNice`](../../worker/deno/lib/repo_config.ts), and the lowest-`nice`
   group wins. A `nice: -1` repo therefore jumps ahead of every
   default-`nice: 0` repo **of the same tier**; a `nice: 99` filler repo is
   reached only when every lower-`nice` repo in that tier is idle.
3. **Fair within a `nice` group.** Among repos sharing one `nice` value,
   [`selectFairWithinTier`](../../worker/deno/lib/issue_priority.ts) rotates
   fairly across equal repos (oldest-first within a repo, fair rotation across
   repos when a `randomFn` is injected), so a busy repo in a tier never starves
   its peers. With the default `nice: 0` everywhere, every repo shares one group
   and the behaviour reduces to the existing oldest-first selection.

**Why the label wins.** Until Issue #1063, `nice` was the outermost partition: a
`nice: -20` repo's ordinary `work-on` backlog was drained before a `nice: -15`
repo's `top-priority` issues were even looked at, so `top-priority` meant "top
priority _within a repo's `nice` tier_". An urgency signal another repo's
routine backlog can outrank is not an urgency signal, so the ordering was
inverted to the one the module header always documented. The worked
winner-per-combination table lives with the setting itself, in
[CONFIGURATION.md → Per-repo `nice` rotation tier](../CONFIGURATION.md#%EF%B8%8F-per-repo-nice-rotation-tier).

**`idle-task` is still the fleet-global floor.** `idle-task` sits below every
real-work tier in _every_ repo, not just within its own `nice` tier — a
low-`nice` repo's tier-4 idle-task scan is never selected ahead of a
higher-`nice` repo's tier-2 `work-on` issue (the inversion fixed by Issue
#2812). With the label tier now outermost this falls out of the ladder directly:
`idle-task` is the last tier walked, so it is reached only when no repo has
selectable real work. The per-repo idle suppression is unchanged.

**Scope: new-work selection only.** `nice` tiers the **new-work** scans — the
Priority 2 new-issue scan
([`find_oldest_issue.ts`](../../worker/deno/lib/find_oldest_issue.ts)), the
label scan
([`find_issues_by_label.ts`](../../worker/deno/lib/find_issues_by_label.ts)),
and the planning scan
([`find_planning_issues.ts`](../../worker/deno/lib/find_planning_issues.ts)). It
does **not** reorder Priority 1.x in-flight maintenance (PR feedback, CI fixes,
revisions): once a piece of work is in flight the worker finishes it regardless
of its repo's tier.

### Suppression rules — what can knock out a higher-priority candidate

#### Completion-first admission (Issue #4942)

Repositories opting into `repo_config.<repo>.completion_admission` use shared
implementation capacity instead of the legacy default-stream PR-only cap. Start
the busy-repository pilot with `{"high": 4, "low": 2}`. At four logical changes,
stop new unrelated implementation and drain to two before reopening intake.
Priority labels do not bypass this rule. Other repositories continue.

Capacity includes live implementation claims, draft and ready PRs from every
author, and final milestone integration PRs targeting the same branch. A claim
and its PR occupy one slot. Each milestone child branch has its own one-change
limit. Human PR metadata contributes pressure; this grants no permission to
repair, review, dismiss or merge that human's PR.

The existing issue claim wins first, then reserves capacity under the existing
distributed comment lock before implementation starts. Authenticated state is
stored on the oldest issue, including after it closes. Initial activation
reconciles existing live claim heartbeats; new claims awaiting admission are
marked separately. Claims expire on the existing heartbeat recovery window, and
claim-to-PR conversion never creates a free slot. Unreadable state delays intake
for this repository until the next scan. Corrupt authenticated state is rebuilt
from live evidence, retaining completion mode above the low watermark.

Free issue slots dispatch the existing feedback, CI-fix and conflict handlers
before considering new implementation. They retain the same repository lease, PR
ownership, retry logic, watchdog and final base-refresh ownership (#4613).
Different hosts can repair different PRs concurrently. On one host, repairs
sharing a clone remain serialised to protect the working tree. Draft resumption
uses its already-counted slot; running implementations are not interrupted.

One bounded recovery change per target branch may be admitted even when an
inherited backlog already exceeds the cap: an existing fleet-authored PR must
explicitly say `Depends on #N` or `Blocked by #N`. This also admits a genuinely
blocking base-CI repair issue. Normal issue authorisation and dependency checks
still apply. The recovery reservation stays occupied until its PR closes or
merges; another priority label cannot create another exception.

Deploy the same revision and per-repository settings to every host before
enabling the pilot. The first shared state records the watermarks; a host whose
settings disagree declines new implementation while maintenance continues.
Policy changes must update that authenticated shared policy and all host
settings together. Repositories without this option retain their current
behaviour. No observation period or human acceptance gate is added to merging.

The rules below describe legacy PR-only admission. Completion admission also
runs before final selection and again at claim time for opted-in repositories.

A `top-priority` issue is **not** automatically picked just because the label is
present. Five filters are applied during candidate collection (in
[`find_oldest_issue.ts`](../../worker/deno/lib/find_oldest_issue.ts),
[`collect_label_candidates.ts`](../../worker/deno/lib/collect_label_candidates.ts),
[`collect_work_on_candidates.ts`](../../worker/deno/lib/collect_work_on_candidates.ts),
and
[`collect_low_priority_candidates.ts`](../../worker/deno/lib/collect_low_priority_candidates.ts)).
Any one of them removes the candidate from its tier — the next-oldest issue in
the same tier is then considered, and only if every tier 1 candidate is
suppressed does the worker fall through to tier 2.

1. **Milestone occupancy** —
   [`isMilestoneOccupied`](../../worker/deno/lib/issue_filter.ts) skips an issue
   when a Vibe Coder — this host or a sibling in
   `fleet_pr_authors`/`service_accounts` — already has another issue assigned in
   the same `repo + milestone` work stream. Enforces "one issue per milestone
   per repo at a time". Human-assigned issues do not count: the match set is the
   fleet-identity set (`resolveFleetMaintenanceAuthorSet`), never the
   `allowed_authors` permission list. Since Issue #2532 the gate binds
   `low-priority` and `idle-task` only — a `top-priority` or `work-on` claim
   shares a busy stream in its own fresh conversation (Issue #2530), and only
   the single issue a sibling slot on this host already holds is refused, as
   `slot-in-flight`.
2. **Open PR blocking** —
   [`getBlockingPRForIssue`](../../worker/deno/lib/issue_query.ts) applies the
   owner's rule: **one fleet PR per slot; multiple milestones mean multiple
   PRs** (Issue #2663).
   - **Non-milestone issues** are held only while the fleet's open PRs on the
     repository's default branch number at least the slot cap, `fleet_pr_slots`
     (default `8`; per repository via `repo_config.<repo>.fleet_pr_slots` — see
     [Configuration](../CONFIGURATION.md)). Below the cap the issue is
     claimable, so every free slot can have its own PR in flight. PRs onto a
     `milestone/*` branch, and milestone-merge PRs, are on other streams and
     never count.
   - **Milestone issues** are held while a fleet PR targets their own
     `milestone/<name>` branch — one PR per milestone stream, so several
     milestones run several PRs at once.
   - Only fleet accounts count — `github_user` plus the union of
     `fleet_pr_authors` and `service_accounts`, which `loadConfig` folds
     together so a host naming a sibling under either key counts its PRs. A
     human's open PR never counts: the developer manages their own PR.
   - The held issue's gate comment states the count against the cap — e.g. "6
     fleet PRs are open on this repo's default branch (cap 6)" — rather than
     naming one PR as the blocker. The idle census, the idle-detect audit and
     the idle-task filer's own gate apply the same call with the same cap, so
     none can call work claimable that the scan holds (the #460 / #2563
     invariant).
   - Until Issue #2663 any single fleet PR held every non-milestone issue: one
     fleet PR at a time on the default branch, per repository, fleet-wide. On
     stSoftwareAU/GRQ-AutoTrader all 13 `work-on` issues waited three hours
     behind one PR.
3. **Recently-closed PR cooldown** —
   [`fetchRecentlyClosedPRsByUser`](../../worker/deno/lib/issue_query.ts) plus
   [`isBlockedByRecentlyClosedPR`](../../worker/deno/lib/issue_query.ts)
   suppress candidates whose target branch was the subject of a worker-closed
   (un-merged) PR inside the cooldown window.: prevents the worker from
   immediately re-opening a PR that was just closed (e.g. a reviewer rejected
   the approach) before a human has had time to react.
4. **Dependency blocking** —
   [`extractDependencyReferences`](../../worker/deno/lib/issue_dependencies.ts)
   and [`checkParentBlocked`](../../worker/deno/lib/issue_dependencies.ts) read
   `Depends on #N` / `Blocked by #N` markers (and GitHub task-list sub-issues)
   from the issue body and skip the candidate if any referenced issue is still
   open. Cross-repo dependencies (`Depends on org/repo#42`) are supported. Fails
   closed on a lookup it cannot complete: a dependency whose state cannot be
   read, and a native sub-issues lookup that fails or returns empty, unparseable
   or non-array output, both hold the candidate rather than release it (Issue
   #3321). Only an unreadable issue body, with no other blocker already found,
   lets the candidate through.
5. **Content modified after approval** —
   [`verifyWorkOnContentIntegrity`](../../worker/deno/lib/work_on_content_integrity.ts),
   backed by
   [`content_approval_tracker.ts`](../../worker/deno/lib/content_approval_tracker.ts),
   compares a SHA-256 hash of the issue title + body against the snapshot
   captured when an allowed author added `work-on`: if the issue content has
   been edited by an untrusted author after approval, the candidate is
   suppressed and `needs-human` is added. The approval label itself is left in
   place (Issue #3964) — stripping it destroyed the record of who had approved
   what. TOCTOU protection, so a mutated issue body cannot ride a stale
   approval.

   **Two signals count as re-approval** (Issues #1561, #1617). A trusted author
   re-adding the approval label is one; a **trusted human removing
   `needs-human`** is the other — the escalation comment asks for exactly that,
   so honouring it makes the instruction do what it says. Either signal must
   post-date **both** the snapshot and the newest recorded edit; an older signal
   is genuine but stale (`[REAPPROVAL_PREDATES_EDIT]`) and the block stands. A
   `needs-human` removal by a fleet login (`service_accounts` /
   `fleet_pr_authors`) is label maintenance rather than review, and never reads
   as a human's re-approval. A counted re-approval logs
   `[SECURITY] [ISSUE_REAPPROVED_AFTER_MODIFICATION]`, re-baselines the snapshot
   onto the current content, and proceeds; a later untrusted edit blocks again
   with its own fresh comment.

   **The block path re-reads the timeline uncached once** (Issue #1617). The
   re-approval scan is served by the file-backed
   [`timeline_cache.ts`](../../worker/deno/lib/timeline_cache.ts) (300 s TTL by
   default), so a re-approval made minutes ago can be invisible to it —
   NEAT-AI-core#593 blocked at 01:53:34 on a `work-on` re-add made at 01:46:51.
   Immediately before escalating, and only when a cache is configured, the gate
   invalidates that issue's entry and evaluates the two signals once more
   against a live read; a re-approval found this way logs
   `[SECURITY] [ISSUE_REAPPROVED_AFTER_MODIFICATION] … (uncached re-read)` and
   proceeds. The pass paths cost nothing extra: unchanged content never reads
   the timeline, and a cached read that already shows re-approval never
   invalidates. Only the block path pays — at most one extra live read per scan
   of an issue that is about to be escalated, which is the cheap half of that
   trade.

   **Exact-form `Depends on` lines are outside the signed content** (Issue
   #1616). The worker's own blocked-deferral path appends
   `Depends on owner/repo#N` to an approved body as the fleet login, which this
   gate read as an untrusted edit on every scan. The digest
   (`content-approval/v3`) is therefore taken over the body with whole lines of
   exactly the form `Depends on owner/repo#N` / `Depends on #N` removed, so
   adding one verifies as `unchanged` whoever made the edit — no label change
   and no comment. Nothing wider is tolerated: prose around the ref, a second
   ref on the line, a different case, a changed title or any other added or
   altered text is still `changed`, and so is _removing_ a dependency line that
   was present at approval, because the refs approved with the snapshot are
   recorded alongside the digest. Snapshots stamped `content-approval/v2` (or
   unstamped) are re-checked against the normalised body as well, so a host
   holding a pre-fix snapshot migrates silently on its next scan rather than
   needing a fleet-wide re-baseline.

### PR-blocked configured-label suppresses `work-on` in the same repo + milestone

Even when tier 1 yields no _selectable_ candidate,
[`selectHighestPriority`](../../worker/deno/lib/issue_priority.ts) does not
blindly fall through to tier 2. If a configured-label candidate was found but
held by the open-PR gate on its work stream, every `work-on` candidate in the
same `repo + milestone` is dropped before the tier 2 pool is considered. The
intent is to keep a full work stream from being over-filled — the stream is
already at its PR limit (its slot cap on the default branch, or its one PR on a
milestone branch), and the worker should wait rather than race ahead with a
lower-priority issue on the same branch. Surviving `work-on` candidates from
other repos / milestones remain eligible. If suppression empties tier 2
entirely, selection falls through to tier 3 (`low-priority`) under the same
global gate. The idle-decision census models this gate too (Issue #2922) and
reports the suppressed candidates as `work_on_suppressed=<n>` rather than
counting them towards an inversion signal.

A `top-priority` issue waiting on a **dependency** suppresses nothing (Issue
#2563). The wait belongs to that one issue — it says nothing about its stream —
so the `work-on` issues beside it stay eligible: top priority starves nothing,
and a tier that is truly blocked means working elsewhere. Until #2563 the
dependency wait parked the stream whenever the repo had any open fleet PR, even
a milestone rollup PR that blocks nothing in the stream. On
stSoftwareAU/GRQ-AutoTrader that left four claimable `work-on` issues unclaimed
for hours with no skip reason recorded, while the idle-decision census rightly
counted them as claimable and filed an idle-inversion issue. A `time-deferred`
skip (Issue #2873, below) is the same shape and follows the same rule: the
`until` wait belongs to the one issue parked on it, never to its repo, milestone
or tier, so a multi-day defer on a `top-priority` issue does not starve the
`work-on` and `low-priority` candidates sitting beside it.

```mermaid
flowchart TD
    Cand["Candidate from tier 1/2/3"] --> S1{"Milestone occupied?<br/>(isMilestoneOccupied)"}
    S1 -- yes --> Skip["Suppress candidate"]
    S1 -- no --> S2{"Open PR on target branch?<br/>(getBlockingPRForIssue)"}
    S2 -- yes --> Skip
    S2 -- no --> S3{"Recently-closed PR cooldown?<br/>"}
    S3 -- yes --> Skip
    S3 -- no --> S4{"Open Depends on / Blocked by?<br/>(checkDependencies)"}
    S4 -- yes --> Skip
    S4 -- no --> S5{"Content edited after approval?<br/>"}
    S5 -- yes --> Skip
    S5 -- no --> Eligible["Eligible — joins tier pool"]
    Skip --> Next["Try next candidate in tier"]
    Eligible --> Pick["selectHighestPriority chooses<br/>oldest (or random pool top-N)"]
    style Skip fill:#c45858,stroke:#6b2020,color:#fff
    style Eligible fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
    style Pick fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
```

### Per-repo tier suppression — a suppressing `work-on` issue parks the lower tiers

Alongside the per-candidate filters above there is one **per-repo** gate. A repo
that holds a _suppressing_ open `work-on` issue contributes **no**
`low-priority` or `idle-task` candidate to selection at all, and a repo with an
open `low-priority` issue **not waiting on a human** contributes no `idle-task`
candidate. [`find_oldest_issue.ts`](../../worker/deno/lib/find_oldest_issue.ts)
collects the two sets (`reposWithOpenWorkOn`, `reposWithOpenLowPriority`) and
[`selectHighestPriority`](../../worker/deno/lib/issue_priority.ts) filters the
lower tiers by them. The intent is serialisation: a repo with higher-tier work
pending should wait rather than open a backlog PR beside it.

"Suppressing" is narrower than "open", because a `work-on` issue the worker can
**never** action would otherwise deadlock the repo's whole backlog behind it.
[`collect_work_on_candidates.ts`](../../worker/deno/lib/collect_work_on_candidates.ts)
counts, over the post-`filterAndSort` set, the issues whose refusal **clears by
itself** — and nothing else. Which gates those are is not written into the rule:
it is declared once, per gate, in `SKIP_REASON_CLEARING`
([`skip_reason_clearing.ts`](../../worker/deno/lib/skip_reason_clearing.ts),
Issue #524), a map total over `SkipReason`, so a new gate fails the type check
until somebody says how it clears.

| `work-on` issue is…                                                                                   | Clearing    | Suppresses tier 3/4?                                 | Why                                                                                                                                   |
| ----------------------------------------------------------------------------------------------------- | ----------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Eligible, or deferred by an open PR / occupied stream / closed-**unmerged** PR cooldown               | `self`      | **Yes**                                              | Every one of these clears by itself, so waiting is correct.                                                                           |
| Assigned, carrying a blocking label, or a milestone-tracking tracker                                  | `human`     | No — dropped by `filterAndSort` before it is counted | The worker never actions it.                                                                                                          |
| Blocked solely by an open dependency                                                                  | `human`     | No                                                   | The dependency is often a `low-priority` issue in the same repo; suppressing would deadlock the chain.                                |
| Named by a **merged** fleet PR's closing keyword or delimited title reference (`merged-pr-permanent`) | `permanent` | No                                                   | The block is permanent — only a trusted re-label dated after the merge lifts it, or the housekeeping sweep closes the issue outright. |
| Refused for an untrusted label add, or a content change needing re-approval                           | `human`     | No                                                   | A person must act before the issue can ever be claimed, so it must not park the backlog meanwhile.                                    |

The `low-priority` → `idle-task` gate follows the same idea (Issue #2751).
[`collect_low_priority_candidates.ts`](../../worker/deno/lib/collect_low_priority_candidates.ts)
reports `hasSuppressingLowPriority` from the raw open list — taken before
`cleanStaleLabels` and the per-issue skips — counting only issues **not waiting
on a human**. A `low-priority` issue is waiting on a human, and so leaves the
repo's `idle-task` issues selectable, when it carries any of:

- a handoff label — `refine-issue`, `planning`, `question`, `needs-revision` or
  `needs-human` (the configured names), or
- an assignee outside the fleet-identity set
  (`resolveFleetMaintenanceAuthorSet`), i.e. a human has taken it.

A leftover `failed` label alone does not count as waiting on a human and still
suppresses idle tasks; stale-label cleanup runs after this census.

Every other open `low-priority` issue still suppresses the repo's `idle-task`
tier — including one blocked by an open dependency or an open PR, or assigned to
a fleet account — because that work clears by itself. A claimable `low-priority`
issue (a `Finish #N:` follow-up included) is still selected ahead of any
`idle-task` issue by the tier ladder.

The rule is checked at the loop's own altitude rather than per gate.
`claim_path_monotonicity_test.ts` asserts that adding an issue never leaves the
scan with nothing to claim, and that a gate parks the lower tiers **iff** it is
declared `self`-clearing; `claim_path_differential_test.ts` replays generated
repo states through both the claim scan and the idle-decision census and fails
on any disagreement.

Issue #504 attacks the other end of the same fault: the worker only closed an
issue whose PR merged from inside the run working that issue, so a fix merged by
anyone else left the issue open for ever in exactly this refused state. The
housekeeping `merged-pr-issue-sweep` step now closes those issues — see
[INTERNALS.md](../INTERNALS.md) → _Worker driver_, step 4 — so
`merged-pr-permanent` stops being a standing strand rather than merely being
excluded from the suppression signal.

The merged-PR carve-out is Issue #499. `stSoftwareAU/NEAT-AI-Rebase#48` carried
`work-on` and was named by merged PR #49, so the scan refused it on every cycle
while it parked all 28 of the repo's `low-priority` issues indefinitely —
neither the suppressing issue nor anything it suppressed could ever be claimed.
The idle-decision census, which does model the merged-PR gate, kept reporting
those 28 as claimable and escalated the disagreement as "the claim scan keeps
refusing this work". The census now mirrors this gate too and reports a
suppressed backlog as `low_priority_suppressed=<n>` (see
[IDLE-TASK-FRAMEWORK.md](../IDLE-TASK-FRAMEWORK.md#idle-decision-claimable-work-census)).

Issue #655 is the same shape one step later in the pipeline. After every
collector has passed a candidate, `find_oldest_issue.ts` drops the ones
`isIssueInCooldown` names — the persisted retry cooldown plus this run's
processed-issue registry, whose entries live as long as the process.
`stSoftwareAU/VibeCoder#622` and `#623` were both handed back earlier the same
day, so the scan refused them silently on every later cycle while the census
counted them claimable. The hold set is now resolved once and shared by both
readers (`run_local_hold=<n>` in the census line), and the cooldown filters
record their refusal in `blockedDetails` so the escalation can name the gate
instead of listing the issues and nothing else. Issue #3464 adds the issues
whose milestone the persisted pacing ledger holds (`milestone-behind`) to that
same set, read through the scan's own `milestonePacedUntil`. Issue #3587 applies
the same read in the idle-detect audit and the idle-task filer's startable gate,
through the shared `loadIdleDetectionHold`.

Issue #898 is the same disagreement one level up: not a gate the census missed,
but a repository the scan was never shown. `find_oldest_issue.ts` skips every
repo in its `excludeRepos` set — since Issue #1091 those the maintenance lane
(Issue #213) has leased wholesale — before any collector runs, so it records no
skip reason for a single one of their issues. A sibling slot's hold no longer
removes a repository: it occupies one work stream (Issue #1091), and the scan
refuses that stream through `isMilestoneOccupied` while evaluating the rest of
the repository. `stSoftwareAU/VibeCoder` escalated on three consecutive cycles
with nine claimable `work-on` issues and an empty "what the claim scan did with
them" section, while the lane was busy servicing one of its own PRs. The pool
now keeps that exclusion set and hands it to both readers, which report the repo
as `skip_reason=repo_held_in_flight` and raise neither the escalation nor the
`mis_classification` ALERT for it (see
[IDLE-TASK-FRAMEWORK.md](../IDLE-TASK-FRAMEWORK.md#a-repo-the-scan-was-never-shown-issue-898)).

### Why was X picked over Y? — diagnostic surfaces

Two diagnostics answer the "why was this issue selected and not that one?"
question without reading TypeScript:

- **`selection-reasoning` log line** — emitted unconditionally by
  [`logSelectionReasoning`](../../worker/deno/lib/issue_finder_logger.ts)
  whenever the worker selects a `work-on` (or lower-tier) candidate while
  configured-label candidates were considered or blocked. The line includes the
  selected issue, how many configured-label candidates were considered, and
  which were blocked (`repo#N(reason)`), making the bypass auditable from the
  worker log alone. Top-priority skips are listed first in `blocked=`, so a
  truncated line still names them (Issue #4362).
- **`ISSUE_FINDER_DEBUG=true`** — set this environment variable to enable the
  per-issue trace from
  [`createDiagnostics`](../../worker/deno/lib/issue_finder_logger.ts). Every
  candidate considered, eligible, or skipped is emitted to stderr with its skip
  reason (`milestone-occupied`, `pr-blocked`, `closed-pr-cooldown`,
  `dependency-blocked`, `time-deferred`, `content-modified-after-approval`,
  `cooldown`, `needs-human`, …). Use this when the unconditional
  `selection-reasoning` line is not enough — for example when no candidate at
  all was selected.

### How to use `low-priority`

`low-priority` is opt-in per repository. To start using it:

1. Create the label in the target repository (default name `low-priority`,
   configurable via `low_priority_label` — see
   [CONFIGURATION.md](../CONFIGURATION.md)). For example:

   ```bash
   gh label create low-priority --repo my-org/my-repo \
     --description "Worker picks up only when idle" --color cccccc
   ```

2. Apply the label to issues you want the worker to handle only when its
   higher-priority queues are empty — typical examples are backlog documentation
   tasks, low-risk cleanups, or speculative refactors. As with `work-on`, the
   label must be added by an allowed author; a non-trusted adder is ignored.
3. Leave higher-priority labels off the issue. If an issue carries both
   `top-priority` and `low-priority`, tier 1 wins — the `low-priority` label has
   no effect while a higher tier is in play.

The worker never self-applies `low-priority` — it is a human scheduling signal,
listed alongside `top-priority` in the reserved-label set.

## 🛡️ The one-PR-per-issue fleet invariant

The desired end state is **exactly one PR per issue across the whole fleet**.
The fleet runs on several machines, each authenticated as a different GitHub
account (e.g. `Vibecoderbot` on one host, `stsvcbot` on another). Without
fleet-wide guards, two hosts can each open a PR for the same issue — the
duplicate-PR class of bugs seen after / /. This section documents the invariant,
the two ways it can break, the guard stack that enforces it, and the single
recovery path.

### The two failure modes

| Mode                             | What happens                                                                                                                                                                       | Guard that closes it      |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| **A — concurrent cross-account** | Two hosts discover the same open issue at nearly the same time; each passes the discovery open-PR guard because neither PR existed yet, then both open a PR.                       | Claim-time live re-check. |
| **B — post-merge re-pickup**     | An issue's PR has already **merged** (by a sibling account **or** this host's own account), but a later scan re-picks the issue after the cooldown window and opens a _second_ PR. | Permanent merged-lock.    |

### The guard stack (a duplicate is prevented if ANY layer fires)

1. **Fleet-author union** — every guard resolves its fleet set through
   [`resolveFleetAuthors`](../../worker/deno/lib/fleet_authors.ts), which unions
   the host's own login, `allowed_authors`, `fleet_pr_authors` **and**
   `service_accounts` (case-insensitively de-duplicated). A sibling listed in
   _only one_ of those keys is still covered — the structural blind spot behind
   the original incident.
2. **Milestone occupancy** —
   [`isMilestoneOccupied`](../../worker/deno/lib/issue_filter.ts) treats a work
   stream as occupied when **any account the fleet operates** already has an
   assigned issue in the same `repo + milestone`, so a sibling host's assignment
   stops a second host starting the same work stream. The set is
   `resolveFleetMaintenanceAuthorSet()` — the same push-capable set layer 3 uses
   — so a _human_ assignee never occupies a stream.
3. **Discovery open-PR guard** — during candidate collection,
   [`getBlockingPRForIssue`](../../worker/deno/lib/issue_query.ts) over
   [`fetchOpenPRsForFleet`](../../worker/deno/lib/issue_query.ts) skips an issue
   when the push-capable fleet accounts' open PRs fill its work stream — one PR
   on a milestone branch, or the `fleet_pr_slots` cap on the default branch
   (Issue #2663). A human's PR is filtered out first. The duplicate itself is
   stopped by the claim, the claim-time re-check and the merged-lock below: the
   deterministic branch `issue-<n>-<slug>` means one issue has one PR.
4. **Claim-time live re-check** — closes Mode A's residual window. After this
   host wins the atomic-claim comment race and **before any Claude/token work
   begins**, [`claimIssue`](../../worker/deno/lib/claim_issue.ts) performs a
   live, **cache-bypassing** (`forceRefresh`) fleet open-PR re-check with the
   same gate and cap as discovery. If the fleet's PRs now fill the work stream
   the claim is **aborted** — the claim comment is removed, the assignment
   released, and the caller receives `reason: "fleet_pr_exists"` — so no tokens
   are spent and no second PR is opened. Fails open (a transient API error never
   blocks a legitimate claim) and is skipped when no fleet authors are supplied.
5. **Permanent merged-lock** — closes Mode B.
   [`fetchRecentlyClosedPRsForFleet`](../../worker/deno/lib/issue_query.ts)
   unions every fleet account's closed PRs. A **merged** fleet PR that names the
   issue by a closing keyword or delimited title reference blocks re-pickup
   **permanently**, regardless of the cooldown window; a **closed-unmerged** PR
   only blocks within the cooldown window, preserving the retry path. The
   claim's `fetchIssueState` check additionally **fails closed** (treats the
   issue as closed) after exhausting retries, so a transient error never starts
   work on an already-merged issue.
6. **Branch reuse on retry** — a retry after a **closed-unmerged** attempt lands
   on the same deterministic branch (`issue-<n>-<slug>`);
   [`findClosedUnmergedPrForBranch`](../../worker/deno/lib/pr_issue_linking.ts)
   **reopens** that PR instead of opening a fresh one. A **merged** prior PR is
   never eligible for reuse.

```mermaid
flowchart TD
    D["Discovery: candidate issue"] --> L2{"Fleet PRs fill<br/>this work stream?<br/>(union, per-slot cap)"}
    L2 -- yes --> Skip["Skip — no duplicate"]
    L2 -- no --> L4{"Merged fleet PR<br/>for this issue?<br/>(permanent)"}
    L4 -- yes --> Skip
    L4 -- "no (or closed-unmerged<br/>past cooldown)" --> Claim["Win atomic claim race"]
    Claim --> L3{"Live re-check:<br/>fleet PR opened in<br/>the claim window?<br/>"}
    L3 -- yes --> Abort["Abort claim: remove comment,<br/>unassign, fleet_pr_exists"]
    L3 -- no --> Push["Push deterministic branch"]
    Push --> L5{"Closed-unmerged PR<br/>on the branch?<br/>"}
    L5 -- yes --> Reopen["Reopen it — one PR"]
    L5 -- no --> Create["Create PR — one PR"]
    style Skip fill:#c45858,stroke:#6b2020,color:#fff
    style Abort fill:#c45858,stroke:#6b2020,color:#fff
    style Reopen fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
    style Create fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
```

### Configuration requirement — every host must name all fleet accounts

The guards are only as good as the fleet configuration that feeds them. **Every
host must name every fleet account** in `service_accounts` or `fleet_pr_authors`
(its own `github_user` is always covered). Those fleet logins are write
collaborators on the monitored repos — and are then excluded from the
trusted-author set, so they cannot instruct the worker (Issue #1066).
`allowed_authors` plays no part in this any more:
[`validateFleetConfig`](../../worker/deno/lib/fleet_config_validation.ts) runs
at startup and in `diagnose-repo`, emitting a `[fleet-config] WARNING` for a
`fleet_pr_authors` sibling missing from `allowed_authors` and a
`[fleet-config] ERROR` when the effective fleet set is empty (the guard would be
inoperative). See [CONFIGURATION.md](../CONFIGURATION.md) and
[`docs/DUPLICATE-PR-ROOT-CAUSE-3138.md`](../DUPLICATE-PR-ROOT-CAUSE-3138.md).

### Recovery path — human re-open / re-label

Once a fleet PR **merges**, the issue is **done for the fleet** and the
permanent merged-lock keeps it out of discovery. The **only** way an issue
becomes eligible again after a merged PR is a **human** action: re-open the
issue, or re-apply the discovery label (`work-on` / `top-priority` /
`low-priority`). This is prevention-only — there is no auto-close or
duplicate-cleanup machinery, and multi-account fleet operation is retained. A
**closed-unmerged** PR needs no human action: it expires with the cooldown
window and the retry path (branch reuse) takes over automatically.

## Per-cycle trusted-author refresh

Every scan cycle begins by asking for the trusted-author snapshot
(`refreshTrustedAuthors` in [`run_core.ts`](../../worker/deno/lib/run_core.ts)).
A resolve is one paginated `gh api` collaborator list per monitored repo, plus
one team-members call when `exclusion_team` is set, and its result is reused for
`trusted_authors_cache_hours` (default one hour, Issue #1453) before it is
fetched again — inside that window a cycle makes no trust call at all. There is
no local-array mode to short-circuit it. See
[CONFIGURATION.md — Snapshot, refresh and `gh` cost](../CONFIGURATION.md#snapshot-refresh-and-gh-cost).

A monitored repo the worker's login cannot list (404, or 403 "Must have push
access") is **skipped**, named once, and left out of the fold: it is a property
of the deployment, and the worker could not write there anyway. Only when every
repo is skipped is there nothing to trust.

A failed refresh is otherwise **fail-closed**: the cycle logs `[TRUST_REFRESH]`,
marks the host unhealthy, and skips claiming and every other trust-dependent
pass. The one thing it may serve instead is the worker's own in-memory snapshot
of a real fetch, when the failure was transient and the snapshot is under six
hours old — said in the log with its age. A 403 on the team fetch (missing
`read:org`) is the searchable symptom of a misconfigured token — the worker does
not become silently permissive. See
[Setup — Token scopes for derived trust](../SETUP.md#token-scopes-for-derived-trust).

## ✅ Happy path

1. **Select issue** — After the trusted-author refresh, scan configured repos
   for eligible issues (scan order is randomised by default via `shuffle_repos`
   for fairness — see below); apply filters (labels, authors, blocking labels,
   dependencies, open PRs (Pull Requests), one-issue-per-milestone —); choose
   the globally oldest by `createdAt` across all repos.
2. **Claim issue** — Assign self to the issue; brief pause; re-read assignees;
   if contested, use alphabetical tie-break; losers unassign themselves.
3. **Setup repo** — Clone or update target repo; reset worker repo to
   `origin/Develop`; create or sync feature branch from default or
   `milestone/<name>`.
4. **Quality baseline** — Run `./quality.sh` on the clean repo (if it exists) to
   establish a baseline of any pre-existing quality failures. This baseline is
   threaded through to failure comments so reviewers can distinguish
   pre-existing issues from worker-introduced regressions. Non-blocking: work
   continues regardless of baseline result.
5. **Clarification (important)** — Unless max rounds reached, the fleet assesses
   whether information is missing. An unclear issue gets questions,
   `needs-human`, claim release and no implementation this run. A `too_complex`
   heuristic result alone proceeds to implementation: numbered requirements,
   checkboxes and scope counts are not requests for human clarification. The
   implementing agent can use the existing `vibe-needs-planning` path when
   decomposition is actually needed. See
   [Clarification](planning-and-questions.md#-clarification).
6. **Implement** — Run Claude with issue prompt; run `./quality.sh`; commit
   changes; push branch.
7. **PR** — Build PR body from `docs/pr-summary-<issue>.md` (or
   `docs/archive/pr-summaries/pr-summary-<issue>.md`, or legacy `.pr_summary`);
   create or recover PR; enable auto-merge; resolve mergeability as needed.

## 🔀 Repository scan order: fair scanning, then oldest first

When multiple repos are configured, the worker must decide the **order** in
which to query them for eligible issues. This is controlled by the
`shuffle_repos` configuration option (default: `true`).

- **`shuffle_repos: true` (default)** — Repo scan order is **randomised** each
  iteration using a Fisher-Yates shuffle. This prevents any single repo from
  being consistently queried first, avoiding starvation in multi-repo setups.
  All repos are still scanned; only the query order changes.
- **`shuffle_repos: false`** — Repos are scanned in the order they appear in the
  `repos` configuration array. This is useful in multi-worker setups where each
  worker has a different repo list to create per-worker priority.

**Important:** Scan order affects only which repos are **queried first**, not
which issue is **selected**. After all repos are scanned and candidates
collected, the worker always selects the **globally oldest** eligible issue by
creation date. In short: **fair scanning, then oldest first**.

See [CONFIGURATION.md](../CONFIGURATION.md) for the `shuffle_repos` setting.

## 📊 Diagram: issue intake and claim

```mermaid
flowchart TD
  Scan["Scan repos (shuffled or configured order)"]
  Filter["Filter: labels, authors, blocked, deps, open PRs"]
  Oldest["Select globally oldest by createdAt"]
  Claim["Assign self to issue"]
  Wait["Brief pause for GitHub consistency"]
  Verify["Re-read assignees"]
  Single{Exactly one assignee?}
  Win["✅ Claim success: proceed"]
  Contested["Multiple assignees: alphabetical tie-break"]
  Lose["❌ Unassign self, skip"]
  Scan --> Filter
  Filter --> Oldest
  Oldest --> Claim
  Claim --> Wait
  Wait --> Verify
  Verify --> Single
  Single -->|Yes, self| Win
  Single -->|No| Contested
  Contested --> Win
  Contested --> Lose
  style Scan fill:#d4bc7a,stroke:#6b5510,color:#1a1a1a
  style Filter fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style Oldest fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style Claim fill:#e0a050,stroke:#8b4500,color:#1a1a1a
  style Wait fill:#707070,stroke:,color:#fff
  style Verify fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style Single fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
  style Win fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
  style Contested fill:#e0a050,stroke:#8b4500,color:#1a1a1a
  style Lose fill:#c45858,stroke:#6b2020,color:#fff
```

## 🔗 Dependency and parent/child filtering

During issue selection (step 1 of the happy path), the worker checks each
candidate issue for **dependency** and **parent/child** relationships before
considering it eligible. This filtering happens after label and author checks
but before the final oldest-first selection.

### 🔗 Forward dependencies: "Depends on" / "Blocked by"

If an issue body contains `Depends on #N` or `Blocked by #N` (case-insensitive),
the worker checks whether issue #N is still open. If **any** referenced
dependency is open, the issue is **skipped**. Both `Depends on` and `Blocked by`
are treated identically — either one blocks the issue.

Cross-repo dependencies are also supported (e.g.
`Depends on org/other-repo#42`). The worker queries the referenced repository to
check the dependency's state.

### 👪 Parent/child (sub-issues)

If an issue body contains GitHub task list items referencing other issues (e.g.
`- []`, `- [x]`), the issue is treated as a **parent**. A parent issue is
blocked until **all** referenced child issues are closed. Children can be worked
on independently (and in dependency order if they have dependencies among
themselves).

### 🔒 One-issue-per-milestone enforcement

The worker enforces that **only one lower-tier issue per repo/milestone
combination** can be in progress at a time. During issue selection, the
`is_milestone_occupied()` check ensures that if any issue in the same repo and
milestone is already assigned, no additional `low-priority` or `idle-task`
issues from that milestone are eligible. `top-priority` and `work-on` issues
share the stream instead (Issues #2530, #2532). This prevents multiple workers
from simultaneously working on different issues in the same milestone — ensuring
each issue builds on the completed work from the previous one.

- **Milestone issues** — Only one issue per milestone per repo at a time.
- **Non-milestone issues** — Only one non-milestone issue per repo at a time.

This is separate from the open-PR gate (which caps the fleet's open PRs per
target branch — one per slot on the default branch, one per milestone branch).
The milestone occupation check operates at the **issue assignment** level, while
open-PR blocking operates at the **PR** level.

### 🔓 Fail-open design

If the GitHub API (Application Programming Interface) is temporarily
unavailable, the dependency checker **fails open** — the issue is treated as
**not blocked** rather than stalling the worker indefinitely.

For full details on dependency relationships, milestones, and circular
dependencies, see [projects-and-dependencies.md](projects-and-dependencies.md).

## 📊 Diagram: branching and merge flow (gitGraph)

The following `gitGraph` diagram shows how feature branches are created from the
`Develop` branch, worked on, and merged back via PR with auto-merge:

```mermaid
gitGraph
    commit id: "Develop"
    commit id: "Existing work"
    branch issue-42-add-feature
    checkout issue-42-add-feature
    commit id: "Claude implements"
    commit id: "Quality checks pass"
    checkout main
    merge issue-42-add-feature id: "PR merged (squash)"
    commit id: "Next issue..."
```

_The `main` line represents the `Develop` branch (default). Each issue gets its
own feature branch (`issue-<number>-<title>`), which is merged back via a
squash-merge PR with auto-merge enabled._

## 🔀 Decision points and exceptions

- **No eligible issue:** Skip implementation this iteration; sleep before the
  next loop while the run target is still ahead and no shutdown was requested.
  That end-of-cycle sleep is capped at the time remaining to the target and
  wakes on SIGTERM or SIGINT. End-of-cycle callbacks and circuit-breaker
  accounting still run when that sleep is skipped; normal run-ending cleanup
  follows.
- **Claim fails:** Log and skip; do not retry same issue this run (another
  worker may have won).
- **Clarification requested:** Post questions, add `needs-human`, unassign; user
  removes label and responds; next run re-evaluates.
- **Large scope alone:** The fleet does not apply `needs-human` or remove
  discovery labels because the clarity heuristic returned `too_complex`.
  Implementation proceeds; an actual decomposition decision uses the existing
  `vibe-needs-planning` path. Vague or missing-information results proceed too,
  with the agent stating its assumptions (Issue #4298). See
  [Clarification](planning-and-questions.md#-clarification).
- **Implementation failure (every time):** Comment with the failure record, add
  or keep `failed-once`, clean stale branch, unassign, and start the escalating
  cooldown (2 h, rising to 24 h after repeated failures). A repeat failure is
  recorded again under `failed-once` and the issue stays claimable once the
  cooldown ends; the worker never applies `failed` (Issue #4158).
- **Unrecoverable blocker (`needs-human` escalation):** If the worker determines
  the task cannot be completed autonomously — e.g. it needs credentials only a
  human can grant, or depends on a product decision — it adds the `needs-human`
  label, posts a comment explaining what a human must do next, and stops. The
  issue is **excluded from discovery** on every subsequent scan until a human
  removes the label. The worker never self-applies `top-priority` or any other
  reserved workflow label for this purpose. See
  [Worker escalation via `needs-human`](#-worker-escalation-via-needs-human)
  below.
- **Zero output — prior work on remote branch:** If Claude produces no changes
  but the remote feature branch has commits from a prior attempt (e.g., worker
  crashed after push but before PR creation), the worker fast-forwards the local
  branch and proceeds to create the PR. The issue is completed, not failed.
- **Zero output — already-complete check:** If Claude produces no changes and no
  prior work is found on the remote branch, the worker runs a short follow-up
  Claude prompt asking "is this issue already complete in the current codebase?"
  If Claude confirms the work is done (e.g., completed via a different PR or
  branch), the issue is auto-closed with a comment. If not complete, normal
  failure handling continues.
- **Blocked on a dependency — deferral:** A run that produces no code changes
  because the work is blocked on **another issue** is deferred, not closed and
  not escalated. When the output opens a `Blocked` / `Depends on` section naming
  an issue other than the one being worked, the worker posts a deferral comment
  quoting the run's own reason, records `Depends on owner/repo#N` in the issue
  body inside a delimited machine-owned block (the form the dependency gate
  reads; the `blocked` label is the fallback when the body cannot be edited).
  The content-approval gate strips that block before hashing, so the worker's
  own bookkeeping write is not read as a content change after approval — the
  exemption covers the _edit_, not the author, and only lines matching
  `Depends on [owner/repo]#N` are ever ignored (Issue #1631), leaves the issue
  open with its discovery label — no `needs-human` — and releases the claim with
  the outcome `deferred: depends on owner/repo#N`. When the run instead declares
  a `Requires deployment of #N` (or `Depends on deployment of #N`) line, the
  worker records `Requires deployment of #N` in that block even when the body
  already declares `Depends on #N`, and releases the claim with
  `deferred: requires deployment of #N`; the gate then holds the issue until
  successful production deployment evidence contains #N's delivered revision,
  and this applies on the no-changes path only, under the run's `## Blocked:`
  heading (a bare deployment line opens no blocked section). The committed path
  keeps its earlier behaviour: a `Requires deployment of #N` line is not a
  declaration there and a `Depends on deployment of #N` line is read as a plain
  `Depends on #N`, so a run that committed work still defers only on a
  dependency it reads as open (Issue #5725). The next scan skips the issue until
  that dependency closes. A run that reports the **same** dependency a second
  time is not deferred again (the deferral comment carries a hidden marker,
  looked up across the issue's full comment thread rather than the budgeted
  prompt comments — Issue #2936 — and counted only when a fleet account posted
  it, so a marker pasted by anyone else never stops a deferral): the gate did
  not hold, so the repeat returns a not-finished failure on the retry ladder
  rather than deferring again, and is never handed to a human (Issue #4227).
  When the issue body does **not** declare the dependency, the earlier deferral
  never reached the gate (its body edit failed — an exhausted GraphQL quota
  leaves only the `blocked` visibility label, which gates nothing), so the
  worker defers again, up to three deferrals on that dependency, and then takes
  the retry ladder (Issue #5684). A blocked declaration is never classified
  `interrupted`, and never gets the described-code-change nudge, whatever its
  wording (a closing `Not done:` line used to trip the interrupted check). A
  dependency this fleet filed during the same run (fleet author, `createdAt` at
  or after the run start) is not deferred either; the run retries as not
  finished rather than waiting on a dependency the run itself just created —
  bypassing the usage-limit and interrupted-run retries, the
  described-code-change retry, and the short-output failure on the no-changes
  path, each of which would otherwise return a `failure` with no `needs-human`
  and leave the next run to defer onto a follow-up nothing picks up (Issue
  #3146). See [`blocked_outcome.ts`](../../worker/deno/lib/blocked_outcome.ts)
  and [`blocked_deferral.ts`](../../worker/deno/lib/blocked_deferral.ts).
- **Analysis-only / no-PR issues:** Some `work-on` issues have no PR deliverable
  — their outcome is a recommendation, a coverage matrix, or "populate the
  issue" analysis posted as a comment, with no code/prompt change. Because the
  pipeline treats a raised PR as its completion signal, a no-PR run used to read
  as "not done" and the issue was re-picked-up and re-run indefinitely (the loop
  seen in). Now an issue whose body declares itself analysis-only via the
  `<!-- analysis-only -->` (or `<!-- no-pr -->`) marker is finished by its
  analysis: the worker posts it and closes the issue as completed (Issue #4298),
  never handing it to a human. **Any other approved issue is never handed back
  (Issue #4227):** a run that ends with no PR posts one
  `## Not finished — retrying` comment carrying its output and returns a
  `no_changes` failure, so the issue is retried on the `failed-once` ladder with
  its escalating cooldown, keeping `work-on` and `top-priority`. **A branch that
  changes only the run's own record is a no-PR run (Issue #5070):** a record
  file is `docs/archive/pr-summaries/pr-summary-<N>.md` for this issue, or
  `.pr_response_message`, and a change is any path in
  `git diff --name-only <base>...HEAD`, any tracked uncommitted change, or any
  untracked non-ignored file. When every such path is a record file, the run
  raises no PR and returns `no_changes`, so it takes this retry rather than
  raising a PR with no deliverable. Another issue's summary file, or any other
  path, still counts as a real change, a PR already open for the issue still
  carries the run on to completion, a failed or unfinished agent is still an
  `interrupted` retry, and a git failure while reading the paths is logged and
  the run carries on as before. **Exception — a described code change is
  retried, not handed off:** when the run's output names files to change (for
  example "Implement fix in `worker/shared/x.sh`" or a RED/GREEN regression test
  in a named file) yet it committed no change to them, that is a failed
  implementation, not analysis. The worker posts a
  `## Retry: make the code change` nudge — which the retry's prompt carries —
  and returns a `no_changes` failure, so the issue is retried on the normal
  `failed-once` ladder with its escalating cooldown and never escalated as
  analysis-only. An explicit `<!-- analysis-only -->` / `<!-- no-pr -->` body
  marker still wins over this retry. A `## Blocked:` run whose `Depends on`
  names a follow-up this fleet filed during the run instead takes the
  not-finished retry above (Issues #3146, #4227). See
  [`described_code_change.ts`](../../worker/deno/lib/described_code_change.ts)
  (Issue #2687). See
  [`handle_no_changes_phase.ts`](../../worker/deno/lib/phases/handle_no_changes_phase.ts)
  and [`analysis_only.ts`](../../worker/deno/lib/analysis_only.ts).
- **Completion summaries (Issue #5707):** A finished no-changes answer whose
  closing line is a `Not done:`, `Not finished:` or `Not complete:` label (bold
  or not) is not read as an interrupted run, so it takes the not-finished retry
  ladder with its `failed-once` cooldown instead of an immediate infrastructure
  retry; wording such as "not done yet" or "still running" still marks a run
  interrupted (Issue #108).
- **A crashed run is never analysis-only (Issue #4147):** a run whose agent
  exited non-zero, reported a failed or unfinished structured result, or
  completed zero model turns is a run failure. With no recoverable local
  changes, commits or PR, both execution entry points reject it through the
  shared `emptyRunFailureReason` check: the standalone command reports
  `execution_error`; the fleet phase reports `interrupted` and takes its bounded
  infrastructure retry on a fresh session. A failed run hands no session on to
  its stream, including a structured failure reported with exit code zero.
  Providers without structured metadata retain their exit-code rule. On
  2026-10-22 46 implementation issues were handed to a human as "analysis-only"
  by runs in which no model ran. The runner also retries an unusable resumed
  session once without `--resume` (the #204 path). See
  [`execute_claude_phase.ts`](../../worker/deno/lib/execute_claude_phase.ts),
  [`phases/execute_phase.ts`](../../worker/deno/lib/phases/execute_phase.ts) and
  `detectResumedSessionUnusable` in
  [`claude_executor.ts`](../../worker/deno/lib/claude_executor.ts).
- **Zero output — cooldown:** After a failure, the issue is skipped for a
  configurable cooldown period (default 10 minutes) so the worker can process
  other issues instead of immediately re-picking the same one. The cooldown is
  per-issue and resets on worker restart.
- **Quality gate fails:** Treated as implementation failure (comment, labels,
  unassign).
- **Push rejected:** Pull/rebase and retry push; if conflict, create fresh
  branch and retry (see
  [resilience-and-concurrency.md](resilience-and-concurrency.md)).
- **Timed-out run — WIP preserved, but no half-done PR:** A hard timeout with a
  dirty tree commits the work as a `wip:` commit on the claim-locked issue
  branch and pushes it, so the next claim (or a human) resumes from the branch
  instead of starting from zero; the release comment names the branch. Because
  that commit leaves the branch _ahead of base_, the completion phase adds a
  second guard beside the ahead-of-base check: when **every** commit ahead of
  base is a worker-authored WIP marker (`wip: …` or `WIP checkpoint: …`) **and**
  the branch tip is exactly where it stood before this run's agent started, no
  PR is raised — the resume must advance the branch first. Anything the guard
  cannot determine (the pre-run HEAD was unreadable, the commit log failed)
  fails open and the PR proceeds. See
  [`wip_commit_marker.ts`](../../worker/deno/lib/wip_commit_marker.ts) and
  [`phases/completion_phase.ts`](../../worker/deno/lib/phases/completion_phase.ts).
- **Preservation runs before the existing-PR lookup:** An interrupted execute
  (timeout, SIGKILL, external SIGTERM) preserves its work **first**, then asks
  whether a PR exists. The order matters: the "a PR already exists → treat the
  run as a success" self-heal used to run first, so _any_ PR for the issue —
  including a sibling host's, and including one already merged — skipped
  preservation entirely and the run's uncommitted work was discarded. The
  completion phase's "no commits ahead" bail-out preserves the tree the same way
  instead of only reporting that uncommitted changes were present. See
  [`phases/run_wip_preservation.ts`](../../worker/deno/lib/phases/run_wip_preservation.ts).
- **Already-landed active work (Issue #3977):** before completion recovery and
  immediately before failure bookkeeping, the worker proves the exact
  repository, issue, run branch, PR target and merged commit, then checks that
  the clean local branch and HEAD contain no work outside that PR's head. The
  existing branch-PR lookup covers milestone merges whose issue-closing
  connection is empty. Explicit partial criteria, unrelated PRs, untracked work,
  extra commits, reapproved scope and unavailable evidence stay on the normal
  path. A plain historical summary still needs an explicit issue-closing
  contract and the commit proofs. A proved landed run releases with
  `claim_stale:work_already_merged`, carrying the PR, target, default branch and
  merge commit; it spends no coding attempt and earns no success/failure
  callback or default-branch throughput credit. Integration into a milestone
  therefore stays distinct from default-branch delivery. Production stops a
  failed run's heartbeat timer but defers its terminal marker until the final
  reconciliation and claim release, avoiding a provisional false failure tally.
  Earlier genuine failure records and labels are retained.

- **Portable handover note (Issue #769):** Preservation saves the run's _code_;
  the note saves its _intent_. Beside the `wip:` commit the worker writes
  `docs/archive/handover/issue-<N>.md` into the clone **before** the commit
  runs, so the same `commitAndPushPending` carries it to the issue branch. It
  names the interruption cause, the branch, what was done (the commits this run
  added and the files it left uncommitted), what remains, and whether a
  wind-down notice was delivered — all from what the worker already knows, so it
  needs no agent call and works on the timeout path where no agent is alive.
  Everything in it is provider-neutral: no host paths, no session ids, nothing
  specific to one agent. Each interruption **rewrites** the note and keeps a
  short "previous attempts" tail, so a third claim can see two prior runs were
  interrupted. The path is the single constant `handoverFilePath()` in
  [`preserved_wip_branch.ts`](../../worker/deno/lib/preserved_wip_branch.ts),
  shared with the release comment that advertises it (Issue #770) and the
  resuming prompt that reads it (Issue #771) — not the `.vibe/…` the issue
  sketched, because
  [`gitignore_enforcer.ts`](../../worker/deno/lib/gitignore_enforcer.ts) ignores
  every hidden path in a monitored repo and
  [`pre_commit_safety.ts`](../../worker/deno/lib/pre_commit_safety.ts) refuses
  to commit one, so `git add -A` would have dropped the note silently;
  `docs/archive/` is excluded from the markdownlint globs, so free agent prose
  on a WIP branch cannot trip a docs gate. When the phase-end checkpoint has
  already left the tree clean, the note alone is committed as
  `wip: handover note …`, which the #148 WIP-only gate still refuses to build a
  PR from. A failed write is logged and non-fatal: losing the note never costs
  the code. See [`handover_note.ts`](../../worker/deno/lib/handover_note.ts).
- **Superseded by another PR (`superseded:pr#N`):** The existing-PR lookup
  distinguishes an **open** PR (work in flight — the run continues, as before)
  from a **merged or closed** one (this run has nothing left to raise). An open
  PR does not excuse a repeated no-progress timeout (Issue #5726): the draft
  continuation PR a first timeout opens (#4146) stays open on the resumed run,
  so when a run the fleet did not stop times out with a branch fingerprint equal
  to the last recorded timeout's, the run falls through to the timeout failure
  instead, the tally records the repeat, and the next claim decomposes. The
  shortcut is kept whenever there is no fingerprint to compare: the lookup
  failed, git was unreadable, or the self-heal decision carries no latest
  timeout fingerprint (an analysis-only issue, a newest attempt that was
  delivered or `other`, or a check-phase timeout that recorded no fingerprint; a
  check-phase timeout with one carries it, and a newest external stall carries
  the newest work fingerprint recorded, the stall's own when it recorded one,
  else the earlier timeouts', if any). A merged sibling PR stops the run
  cleanly: the claim releases with a `superseded` outcome naming the PR and the
  branch any preserved WIP is on, the issue is **not** labelled failed, and no
  `unknown`-class run-failure issue is filed. Every lookup failure fails safe to
  "open", so a `gh` hiccup can never invent a superseded stop. See
  [`superseding_pr.ts`](../../worker/deno/lib/superseding_pr.ts) and
  [`run_outcome.ts`](../../worker/deno/lib/run_outcome.ts).

### Repeated timeouts change the recovery (Issue #5726)

A timed-out run preserves its work (above); the next run then asks whether the
timeout made progress before it spends another billed agent call. The evidence
is durable and structured: the attempt tally on the fleet's release comments
plus a work fingerprint. Elapsed time is not an input, and there is no new
scheduler, label, cooldown or retry ladder (the narrow-scope rungs below change
only the prompt text). Dependency and milestone deadlocks are handled by the
milestone deadlock scan, not by this self-heal (Issue #5725; see
[Deployment deadlocks](projects-and-dependencies.md#-deployment-deadlocks-issue-5725)).
Dependency-blocked issues are refused before claim by the existing dependency
gate (`isDependencyBlocked` in
[`issue_finder_common.ts`](../../worker/deno/lib/issue_finder_common.ts)), so
the timeout self-heal never sees them and has no dependency action.

- **Work fingerprint.** On preservation (`resolvePreservedWip`) the worker
  hashes the sorted `git ls-tree -r HEAD` entries, minus its own handover note
  `docs/archive/handover/issue-<N>.md`, and keeps the first 12 hex characters of
  the SHA-256. It reads no history, so it is safe in a shallow checkout, and it
  is the same on every host for the same tree. A resumed run that changed
  nothing (`preserveRunWip`, `resumedFromCheckpoint`) records the unchanged
  branch's fingerprint too, which is what makes the no-progress case visible. It
  is kept in a separate `workFingerprint` field (`PhaseState` and the `no_pr`
  outcome), not as preserved work: such a run names no WIP branch and opens no
  draft continuation PR. A non-resumed clean run records none. The token rides
  the release comment as `work=<hex>` on the attempt tally line, and on the
  `**Work in progress:**` line (`renderPreservedWipClause`) or, for an unchanged
  resumed run, on its own `**Work fingerprint:** work=<hex>.` line;
  `parseReleaseAttemptFromBody` reads it back only from those worker-written
  shapes. The outcome block's overall 900-character bound can still cut the
  token, in which case the attempt has no fingerprint. An attempt without a
  fingerprint (a tally written before this shipped, or a cut token) is never
  read as a repeat of identical work, so it cannot trigger `decompose` on its
  own. The size rule below (long-job label or `too_complex` clarity verdict)
  reads it as no demonstrated progress, and without a size signal two or more
  execute-phase timeouts with unknown progress narrow the scope instead of
  re-running the same prompt. See
  [`work_fingerprint.ts`](../../worker/deno/lib/work_fingerprint.ts).
- **Decision.** In the execute phase, after the prompt is built and before the
  billed agent call, the worker reads the fleet-authored release comments
  (`loadSelfHealDecision` requests `gh issue view --json labels,comments`; fleet
  = this host, `fleet_pr_authors` and `service_accounts`, never the human
  `allowed_authors`) and `decideSelfHealRecovery` picks one action. Its inputs
  include the issue title and body, taken from the run's issue context rather
  than that call, from which `analyseIssueClarity`
  ([`assess_clarity.ts`](../../worker/deno/commands/assess_clarity.ts), the
  verdict the clarity phase computes) rates the issue, and, in the execute
  phase, the checkout's PR summary criteria (`loadPrSummary`), read before the
  decision. A delivered attempt (raised PR, superseded, PR pending) resets the
  streak. The attempts come from the fullest tally on the thread (highest
  `total`, as the token-scope fleet bound reads it, through
  `parseFullestAttemptTally` in
  [`heartbeat_storage.ts`](../../worker/deno/lib/heartbeat_storage.ts)), never
  from the newest fleet comment: a later comment can carry a shorter, stale
  tally beside the canonical one. A malformed or failed lookup is logged and the
  run proceeds unchanged. The adaptive claim floor (Issue #245) reads the same
  decision before claiming, through `decideSelfHealFromThread` with the same
  inputs (the fleet-authored attempt tally, the long-job labels, the issue title
  and body for the clarity verdict, the `work-on` anchor with no prior
  `vibe-planning-handoff` marker, and the analysis-only marker in the issue
  body), so its one `gh issue view` call (`claim_evidence_lookup.ts`) requests
  `labels,comments,body,title`; a reply without a `body` or a `title` string is
  a lookup error and the claim proceeds on the plain runway floor. Only a
  `decompose` verdict is used at claim time: the claim then carries no adaptive
  floor (required runway 0), because the next run hands the issue to planning
  before any billed agent call and needs no execute runway. Every other verdict
  leaves the floor as it was. At claim time there is no checkout, so when the
  thread alone gives `decompose` the claim lookup reads the exact issue branch
  (`git/matching-refs/heads/issue-<N>`) and its PR summary (the paths
  `loadPrSummary` reads, in the same order, through `prSummaryCandidatePaths`)
  through `gh api`, and re-decides with those criteria: an all-met branch
  narrows and keeps the floor, exactly as in the execute phase. No branch, or a
  branch without a summary (HTTP 404), leaves the criteria unknown. Any other
  failure, or more than one issue branch, keeps the floor and is logged as a
  warning (`Claim-evidence branch summary unread`). Every other verdict makes no
  extra call. The claim-time read can be stale, so the execute phase still
  re-reads the decision and is what actually hands off; if that hand-off is
  refused or fails it falls back to `narrow-scope` on whatever runway is left,
  and the hard-cap kill preserves the work as usual. See
  [`self_heal_recovery.ts`](../../worker/deno/lib/self_heal_recovery.ts).

The rules apply in this order:

| Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Action                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Analysis-only issue                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `proceed` (not decomposed)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Newest attempt in the streak an external stall (`rate-limit`, `host-disk`, `killed`, `clone-corrupt`, `token-scope`, `missing-tools`, `infrastructure-error`, `no-output`, or a `timeout` in phase `setup`, the setup deadline before any agent turn)                                                                                                                                                                                                                                                                                                                    | The worker first decides the recovery the earlier attempts call for, skipping the trailing external stalls and fleet-stopped `scheduled-release` runs. When that recovery is `decompose` or `narrow-scope` it stands, with one evidence line naming the skipped external stall, so unchanged or unknown-progress work is not sent the same full-size prompt again behind a host fault; the decision then carries the newest work fingerprint recorded (the stall's own when it recorded one, else the earlier timeouts'), if any. A stall whose own fingerprint differs from the earlier timeouts' newest one shows progress, so the result is `defer-external`, not the earlier recovery. Otherwise `defer-external`, which carries that same fingerprint too (so an open draft PR cannot excuse the next unchanged timeout): decided and logged only. No new cooldown, backoff or retry is added: the existing transient cooldown already paced the claim, and the run then proceeds. A setup-phase timeout carries no cooldown (a setup fault is released unlabelled, Issue #2954), so nothing paced that claim; the run still proceeds |
| Execute phase only: the checkout's PR summary closure block assesses at least one criterion (`met`, `partial` or `missing`; `unrequested` is not counted) and records none as `partial` or `missing`, and any of the three split rules below (same defined fingerprint, two or more trailing check-phase timeouts without demonstrated progress, or the size rule), or the unknown-progress narrow rule, would fire                                                                                                                                                      | `narrow-scope`, never `decompose` and never `resume`, whether or not planning is available: nothing is left to split into sub-issues, but unchanged work still changes the recovery, and the narrow-scope rungs still climb on further repeats. This all-met `narrow-scope` uses a closing-only note, not the slice note: no new feature work remains, so it tells the run to verify each `met` entry (fixing only one that proves not met), finish the closing deliverables (the targeted tests, the quality gate, the PR summary) and raise the PR. On further unchanged repeats its escalation text replaces the slice rungs: commit what is there, run only the targeted tests, write the summary and stop. The summary is whatever `pr-summary-<N>.md` the checkout holds, which can be a copy an earlier merged PR left on the default branch. The execute phase re-reads and is what acts, so a claim-time `decompose` that it turns into `narrow-scope` runs on whatever runway is left                                                                                                                                            |
| Two or more consecutive `timeout` attempts outside the `setup` phase (execute-phase and check-phase timeouts, `quality_gate` and `quality_fix`) where the newest repeats the previous counted attempt's defined fingerprint (external stalls and fleet-stopped `scheduled-release` runs are skipped: they neither count as a timeout nor break the run). A check-phase timeout is a slow or stuck check after the execute turn ended; it resumes the exact branch only when its fingerprint does not repeat, and when it does it counts as unchanged work like any other | `decompose` (`narrow-scope` when the planning hand-off is unavailable)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Two or more consecutive check-phase timeouts (`quality_gate`, `quality_fix`) are the newest attempts and the newest two show no demonstrated progress (their fingerprints are not both defined and different, which covers the usual case where the quality-gate path records no fingerprint). A lone newest check-phase timeout, or one whose fingerprint changed, still resumes                                                                                                                                                                                        | The split: `decompose` (`narrow-scope` when planning is unavailable, or the all-met `narrow-scope` above). Further repeats climb the narrow-scope rungs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Newest two timeout fingerprints both defined and different, or, comparing execute-phase timeouts only, the newest two execute-phase fingerprints both defined and different (progress hidden behind a check-phase timeout between them, which normally records no fingerprint). This runs before the size rule, so productive progress outranks a long-job label or a `too_complex` verdict                                                                                                                                                                              | `resume` the exact branch                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| A size signal, either a long-job label (`claim_long_job_labels`; defaults `size/l`, `size/xl`, `epic`) or a `too_complex` clarity verdict from `analyseIssueClarity`, and at least two execute-phase timeouts in the run without demonstrated progress (a setup-phase timeout is skipped, and no check-phase timeout counts toward the two: only execute-phase timeouts count, whatever their fingerprint) (an execute-phase timeout with no fingerprint, including every pre-deploy tally entry, counts as no demonstrated progress)                                    | `decompose` (`narrow-scope` when unavailable)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Two or more execute-phase timeouts in the run, no size signal, and progress unknown: the newest attempt is an execute-phase timeout and, comparing execute-phase timeouts only (check-phase timeouts between them are skipped), the newest two did not record two different work fingerprints (usually because one recorded none, as with every pre-deploy tally entry), so they show neither demonstrated progress nor an unchanged fingerprint                                                                                                                         | `narrow-scope`, never `decompose`, whether or not planning is available: unknown progress is no evidence for a split, but the same prompt is not sent again (the all-met `narrow-scope` above when it applies). Execute-phase progress behind a check-phase timeout never reaches this row: it resumed above. Further such timeouts climb the narrow-scope rungs, counted back to the last pair of execute-phase timeouts whose fingerprints were both defined and different                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Exactly one execute-phase timeout                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `resume` (long-job and `too_complex` issues included: scope alone never splits an approved issue, and the existing adaptive claim runway gives long-job issues the full budget)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Anything else                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `proceed`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

- **`decompose`** is the existing audited planning hand-off
  (`handOffOversizedIssueToPlanning`, as for the context-budget ceiling and the
  `vibe-needs-planning` marker). It needs the trusted `work-on` anchor, and it
  is refused when a `vibe-planning-handoff` marker is already on the thread, so
  a later or restarted run cannot hand the issue off a second time. (The
  existing claim lock, not this hand-off, is what keeps two hosts from running
  one issue.) Its reason, capped at 500 characters, asks planning to carry every
  original acceptance criterion into the sub-issues so the parent can complete,
  to reuse the existing branch and any open PR or child, to keep a mandatory
  atomic change in one sub-issue and to file no further follow-ups; the code
  does not verify that planning does so. The reason ends with a count of the
  criteria the PR summary `loadPrSummary` finds in the checkout
  (`docs/archive/pr-summaries/pr-summary-<N>.md`, else the legacy
  `docs/pr-summary-<N>.md` or `.pr_summary`) records `partial` or `missing`,
  when there are any. When the hand-off is applied, the run ends early
  (`self_heal_decomposed`) before the agent call.
- **`narrow-scope`** is the recovery when the hand-off is unavailable, for the
  unknown-progress rule above, and also when a `decompose` hand-off is refused
  or fails (no `work-on` anchor, already handed off, or the label add fails).
  The execute prompt gains a `## Recovery —` note: resume from the branch,
  deliver the smallest independently testable and mergeable slice as a
  `Part of #N` PR with every original criterion recorded
  `met`/`partial`/`missing`, do not split an atomic change across unsafe
  intermediate states, and do not file follow-ups or hand the issue to a human.
  The issue stays open and the next run continues. From the third consecutive
  unchanged timeout (`NARROW_SCOPE_ESCALATION_REPEATS`, two repeats) the note
  adds an "Earlier narrowed runs changed nothing" paragraph that names the
  unchanged fingerprint (for the unknown-progress rule the paragraph is instead
  headed "Earlier timeouts showed no progress" and says the timeouts did not
  record two different work fingerprints in a row) and climbs one rung per
  further unchanged timeout (`NARROW_SCOPE_RUNGS`), so the next host gets a
  different prompt until the terminal rung: at three, a strictly smaller slice
  committed as soon as its targeted tests pass; at four, a change of method —
  one remaining criterion only, its failing test made to pass and committed
  before anything else; at five, the owner-decision rung — no further attempt at
  the same change and no stopping to ask: a design choice the run can make is
  made and recorded with the rejected alternatives under
  `### Essential Design Decisions`, and only a decision that needs the owner's
  authority is recorded `missing` in the closure block with at least two
  concrete alternatives, so the owner can choose on the pull request (no label
  is added); from six, the terminal rung — no further code or test change:
  commit what is on the branch, run only the targeted tests, write the PR
  summary with every criterion as it stands, and raise it as `Part of #N` (no
  label is added); that terminal rung then repeats for every later unchanged
  timeout. When that PR summary records criteria `partial` or `missing`, the
  note also gains a `### Remaining acceptance criteria` section naming the file
  the criteria came from and listing them (up to 8, each cut to 300 characters,
  the rest counted as `…and K more`) in a fenced block, as data recorded by an
  earlier run rather than instructions; it adds nothing when the summary has no
  such criteria, is absent, or cannot be read (that read failure is logged as a
  warning).

```mermaid
flowchart TD
    T["Execute interrupted<br/>(timeout / SIGKILL / SIGTERM)"] --> H["Write the handover note<br/>docs/archive/handover/issue-N.md"]
    H --> P["Preserve WIP<br/>wip: commit (with the note) pushed to the issue branch"]
    P --> L["Look up the existing PR for the issue"]
    L -->|none| F["Fail with the diagnosis<br/>+ 'WIP preserved: …'"]
    L -->|open| C["Continue — work is in flight<br/>(unless an unchanged fingerprint repeats the last timeout: Issue #5726)"]
    L -->|merged / closed| S["Stop: outcome superseded:pr#N<br/>no failure label, nothing filed"]
    style P fill:#2d6a4f,stroke:#1b4332,color:#fff
    style S fill:#1d3557,stroke:#14213d,color:#fff
```

## 🤝 Worker escalation via `needs-human`

Some issues cannot be completed autonomously. Rather than looping or
self-applying `top-priority`, the worker escalates through a single, dedicated
label: `needs-human` (config key `needs_human_label`, default colour `fbca04`).

**Flow:**

```mermaid
flowchart TD
  Start["Worker picks up issue"] --> Work["Attempts implementation"]
  Work --> Blocker{"Unrecoverable blocker?"}
  Blocker -->|No| Continue["Normal flow<br/>(quality gate, PR, etc.)"]
  Blocker -->|Yes| Label["Add needs-human label<br/>(create if missing)"]
  Label --> Comment["Post comment:<br/>what was attempted,<br/>why it blocked,<br/>what a human must do"]
  Comment --> Stop["Stop work — no retry"]
  Stop --> Discover{"Next scan cycle"}
  Discover --> Skip["Discovery skips issues<br/>with needs-human"]
  Skip --> Human{"Human removes<br/>needs-human?"}
  Human -->|No| Skip
  Human -->|Yes| Eligible["Issue re-enters<br/>normal discovery"]
  style Start fill:#d4bc7a,stroke:#6b5510,color:#1a1a1a
  style Blocker fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
  style Label fill:#e0a050,stroke:#8b4500,color:#1a1a1a
  style Comment fill:#e0a050,stroke:#8b4500,color:#1a1a1a
  style Stop fill:#c45858,stroke:#6b2020,color:#fff
  style Skip fill:#707070,stroke:,color:#fff
  style Human fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
  style Eligible fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
  style Continue fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
```

**Typical triggers:**

- The change touches files that require GitHub OAuth scopes or permissions the
  worker account does not hold.
- Credentials or system access only a human can grant are needed.
- A product or architectural question only a human stakeholder can answer.

**What the worker does not do:** it never self-applies `top-priority`,
`work-on`, `low-priority`, `refine-issue`, `planning`, `question`, `best-model`,
or the deprecated `help wanted` / `claude` / `needs-clarification` /
`skip-clarification` / `answered` labels as an escalation signal. Those are
human-scheduling or internal-state labels, not escalation. The single label the
Vibe Coder may self-apply is `idle-task`. `needs-human` is the worker's **only**
way to hand an issue back to a person.

**Comment dedup:** a caller that passes a `dedupKey` gets one hand-off comment
per key per 24 hours —
[`escalateToHuman`](../../worker/deno/lib/needs_human_escalation.ts) tags its
comment with `<!-- needs-human-escalation: <key> -->` and skips the duplicate
when a fleet-authored comment already carries that marker inside the window (the
label is still re-applied). The scan reads the **newest 50** comments:
[`gh_escalation_client.ts`](../../worker/deno/lib/gh_escalation_client.ts)
fetches every page at 100 per request (capped at 1 000 comments) because
GitHub's default page is the oldest 30 and a `direction=desc` request against
this endpoint came back in the same ascending order when checked live, so on a
busy issue the marker would otherwise never be fetched and the escalation would
repeat every scan (Issue #1619).

**Discovery behaviour:**
[issue_filter.ts](../../worker/deno/lib/issue_filter.ts) and
[issue_finder.ts](../../worker/deno/lib/issue_finder.ts) exclude any issue whose
labels include `config.needsHumanLabel`, with a `"needs-human"` skip reason
recorded via `diag.logIssueSkipped(...)`. `needs-human` is also part of
`OPERATIONAL_LABEL_NAMES` in
[label_security.ts](../../worker/deno/lib/label_security.ts) so the timeline
check ignores it if a non-trusted user adds it.

**To resume work:** a human resolves the blocker (e.g. grants the missing
scope), removes the `needs-human` label, and the worker picks the issue up on
the next scan cycle.

**Removing `needs-human` is also a re-approval** (Issue #1617). When the label
was added by the content-approval gate
([`work_on_content_integrity.ts`](../../worker/deno/lib/work_on_content_integrity.ts))
because the issue was edited after approval, a **trusted human's** removal that
post-dates the newest edit re-baselines the approval snapshot onto the current
content and the issue proceeds — the label is not re-added on the next scan. A
removal by a fleet login is worker maintenance and does not count, and neither
does one that predates the edit. Before blocking, that gate drops the cached
timeline for the issue and re-reads it live once, so a removal made minutes
earlier is never hidden behind the 300-second cache.

For user-facing guidance, see
[USAGE.md — Worker escalation via `needs-human`](../USAGE.md#-worker-escalation-via-needs-human).
For the config key, see
[CONFIGURATION.md — `needs_human_label`](../CONFIGURATION.md#-configuration-defaults).

## 🧭 Analysis-only / no-PR issues

`work-on` treats a raised PR as its completion signal. An issue whose only
deliverable is analysis — a gap analysis, coverage matrix, or "populate the
issue" recommendation posted as a comment — produces no PR, so the "no PR"
outcome reads as "not done". Without a dedicated exit the worker re-picks-up and
re-runs the issue indefinitely (the loop, which re-posted the same matrix plus
an "unable to make code changes" note about five times).

**The structured signals below are honoured even when the run committed code
(Issue #3088).** A `declared_handoff` phase runs after execute and before
`bump_deps` / the quality gate / completion. On that committed path a
`## Blocked:` heading defers only when its `Depends on` or `Blocked by` line
names a dependency the worker reads as open. A closed dependency, a missing
`state`, or a lookup that fails does not defer; the run is retried as not
finished and raises no PR (Issue #4227). A dependency filed during this run does
not defer either, on either path: the worker reads that from the issue, when its
author is this host's login or another fleet author and its `createdAt` is at or
after the whole run started. A later execute attempt does not move that start. A
committed run is retried and raises no PR; a no-changes run is retried the same
way, straight away — bypassing the usage-limit and interrupted-run checks, the
described-code-change retry, and the short-output failure, so the next run never
defers onto a follow-up nothing picks up (Issue #3146). Neither is handed to a
human (Issue #4227). Wording such as "out of scope" does not turn an older open
dependency into that case. A bullet, or a heading with no declaration line,
still continues and raises its PR. A `vibe-defer-until` time deferral and a
`vibe-needs-planning` marker are still read after a commit, so the worker defers
or hands to planning instead of raising a PR with `Closes #N`. An invalid or
over-horizon deferral, a planning marker with no reason, and a signal the guard
refuses (a repeat deferral, a planning request without the `work-on` anchor) are
retried as not finished (Issue #4227). Before any of those outcomes the phase
pushes the branch through `commitAndPushPending`. The outcome is applied only
after that push leaves nothing unpushed, so the next claim can resume from
`issue-<N>-…` whether or not session resume's checkpoint already pushed. A
failed push applies no hand-off and posts no comment naming the branch. The
phase raises no PR. See
[`lib/phases/declared_handoff.ts`](../../worker/deno/lib/phases/declared_handoff.ts).

An author, grill-me, or planning declares an issue analysis-only by adding the
HTML-comment marker `<!-- analysis-only -->` (or `<!-- no-pr -->`) to the issue
body. The worker runs Claude on it like any other issue — the analysis is the
deliverable, so it has to be produced. When the run finishes with **no code
changes** but useful text, the worker posts the analysis and **closes the issue
as completed** (Issue #4298). It is never handed to a human, and the closed
issue cannot loop. A run that does commit code on a marked issue raises its PR
as normal.

On an approved issue without the marker the same outcome is **not finished** and
is retried, never handed back (Issue #4227,
[`unfinished_issue_retry.ts`](../../worker/deno/lib/unfinished_issue_retry.ts)).
The same applies to every guard that used to fall through to a human: a repeat
deferral or planning request, a self-filed or closed dependency, an exhausted
time deferral, and an unhonoured declared hand-off on committed work. One case
keeps even a marked issue open: when an untrusted author's image sat in front of
an agent that then reported the issue already fixed, nothing the agent said may
close it (Issue #1385), so the run is retried.

```mermaid
flowchart TD
  Pick["work-on issue picked up"] --> Run["Run Claude"]
  Run --> Changes{"Code changes<br/>produced?"}
  Changes -->|Yes| PR["Quality gate → PR"]
  Changes -->|"No, blocked on another issue"| Defer["Defer: record Depends on owner/repo#N,<br/>keep the discovery label, release the claim"]
  Changes -->|"No, verified already resolved<br/>(commit / PR cited)"| Close["Close with the evidence<br/>in the comment"]
  Changes -->|"No, useful text, marked analysis-only"| Done["Post the analysis,<br/>close as completed (#4298)"]
  Changes -->|"No, anything else"| Retry["Not finished: comment + no_changes failure,<br/>retried on the failed-once ladder (#4227)"]
  Changes -->|"No, no output"| Guard["Fallback loop guard:<br/>failed-once + escalating cooldown"]
  style Pick fill:#d4bc7a,stroke:#6b5510,color:#1a1a1a
  style Done fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
  style PR fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
  style Guard fill:#c45858,stroke:#6b2020,color:#fff
  style Defer fill:#5a86b0,stroke:#1d3a5a,color:#fff
  style Close fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
```

**A verified already-fixed run is closed, not escalated.** When the run reports
the issue already resolved **and cites the evidence** — a commit and/or PR, plus
how it checked — the worker closes the issue with that evidence in the comment.
The agent declares it with
`<!-- vibe-already-resolved commit="…" pr="…" verified="…" -->`
(`prompts/issue/prompt.md`); a broadened keyword list remains as a fallback for
output that carries no marker. A claim with no commit or PR behind it is _not_
enough to close a live issue — an unmarked approved issue is retried as not
finished; a marked analysis-only issue is closed with its analysis. See
[already_resolved_outcome.ts](../../worker/deno/lib/already_resolved_outcome.ts).

**A blocked run is checked first.** "Blocked on another issue" is a deferral,
not an analysis-only answer — and it is decided before the already-complete
check, because a blocked answer routinely contains phrases such as "no changes
needed" and closing a live task is the one outcome the next scan cannot undo.
The agent cannot make that call itself either: the `gh` guard refuses
`gh issue close|reopen|delete|transfer|lock` on the claimed repo.

### Time-gated deferral (Issue #2873)

An analysis-only run can be correct about the issue and still have nothing to
report, because the data it needs to answer does not exist yet — "measure X over
the last 7 days" when that window has not elapsed, for example. That is not
"blocked on another issue" (the `## Blocked:` shape above) and it is not
"analysis-only with no deliverable" — it is a wait for the calendar. The agent
declares it by ending its final message with a marker on its own line:

```text
<!-- vibe-defer-until until="<ISO-8601 time with Z or ±HH:MM offset>" reason="<why the data is not there yet>" -->
```

The no-changes handler checks for this marker **immediately after** the
`## Blocked:` dependency deferral and before the already-resolved /
analysis-only checks, so a time-gated wait is never mis-read as either of those.
`until` must be in the future and at most 30 days away; a marker that is
unparseable, in the past, or further out than that bound is ignored and the run
falls through to the ordinary no-changes handling as if no marker had been
emitted.

When the marker is honoured, the worker **parks** the issue rather than
escalating it:

- posts exactly one comment, `## Deferred until <time>`, carrying a hidden
  `<!-- vibe-time-deferral until="…" -->` record so a later scan can recognise
  the same wait and count it;
- writes a `Deferred until YYYY-MM-DDTHH:MM:SSZ` line into the same
  machine-owned worker-record block that carries `Depends on owner/repo#N`
  (`<!-- vibe-worker-record-start -->` … `<!-- vibe-worker-record-end -->`) —
  the line is denial-only (it can only ever make discovery skip the issue later,
  never process unapproved content), so the content-approval gate strips it
  before hashing exactly as it already does for the dependency line (Issue
  #1631);
- keeps the discovery label and adds **no** `needs-human`;
- releases the claim with the outcome `deferred: until <time>`.

Discovery then skips the issue with the skip reason `time-deferred` until
`until` passes, and re-runs it automatically on the first scan after — no human
involvement, no extra attempt charged. This skip reason suppresses only the one
issue it is recorded against, the same as `dependency-blocked`: a multi-day wait
on a `top-priority` issue must not park the repo's `work-on` / `low-priority`
work sitting beside it.

**Deferral has a budget.** After three time-deferrals on the same issue
(`MAX_TIME_DEFERRALS`), the next `vibe-defer-until` marker is not honoured: the
worker posts a `## Deferral limit reached` comment listing the prior deferral
history, and the approved issue is retried as not finished (Issue #4227), never
handed to a human.

**Only a time is supported.** There is no "wait N runs" variant; the marker's
sole parameter is `until`.

```mermaid
flowchart TD
  Run["No-changes run"] --> Blocked{"## Blocked: /<br/>Depends on section?"}
  Blocked -- yes --> Defer1["Dependency deferral<br/>(above)"]
  Blocked -- no --> Marker{"vibe-defer-until<br/>marker, until valid<br/>(future, ≤30 days)?"}
  Marker -- no --> Resolved["Already-resolved /<br/>analysis-only checks<br/>(unchanged)"]
  Marker -- yes --> Budget{"Prior time-deferrals<br/>on this issue < 3?"}
  Budget -- yes --> Park["Park: post '## Deferred until …',<br/>write Deferred until … into the<br/>worker-record block, keep label,<br/>no needs-human, release claim"]
  Budget -- no --> Limit["## Deferral limit reached<br/>+ not-finished retry (#4227)"]
  Park --> Skip["Discovery skips with<br/>skip reason time-deferred<br/>until the time passes"]
  Skip --> Reissue["Time passes →<br/>issue re-enters discovery,<br/>run repeats"]
  Reissue --> Run
  style Park fill:#5a86b0,stroke:#1d3a5a,color:#fff
  style Skip fill:#707070,stroke:,color:#fff
  style Limit fill:#c45858,stroke:#6b2020,color:#fff
```

**Implementation:**
[`worker_record_block.ts`](../../worker/deno/lib/worker_record_block.ts) (shared
grammar for the `Depends on` and `Deferred until` lines).

**Fallback loop guard.** When Claude produces no changes **and** no useful
output, the run returns a failure and the `failed-once` record and its
escalating cooldown ([label_failure.ts](../../worker/deno/lib/label_failure.ts))
keep the issue from being re-run back to back.

**Implementation:** [analysis_only.ts](../../worker/deno/lib/analysis_only.ts)
(marker detection) and
[handle_no_changes_phase.ts](../../worker/deno/lib/phases/handle_no_changes_phase.ts)
(`finishOrRetry`: close with the analysis, or retry).

## ✅ Acceptance-criteria closure before the PR

The planner writes a `## Acceptance Criteria` checklist into every published
sub-issue, and until Issue #518 nothing downstream ever read it back: the
implementing run never saw the criteria as a target, and the PR summary never
said which of them were met, so a reviewer had to re-derive the list by hand.
Adopted from GitHub spec-kit's `/speckit.converge` — the _assessment_ half of
it, inside the existing implementation run rather than as a new loop (see
[SPEC-KIT-COMPARISON.md](../SPEC-KIT-COMPARISON.md)).

**What the run must produce.** When the issue body carries a
`## Acceptance Criteria` section (a heading that ends in “acceptance criteria”
counts too, such as `## Scope and acceptance criteria` — up to five plain words
(letters, digits and `& , / ' . -`) may precede it, Issue #4107) (or, with none,
a `## Definition of done` list, Issue #3761), `prompts/issue/` requires the run
to walk each criterion before writing the PR summary and record the assessment
as a `## Acceptance Criteria` block in
`docs/archive/pr-summaries/pr-summary-<issue>.md`:

- **`met`** — satisfied by this diff, naming the file or test that evidences it.
- **`partial`** — evidence plus a one-line reason for what is still outstanding.
- **`missing`** — a one-line reason why it is not done.
- **`unrequested`** — a change in the diff not traceable to the issue, with a
  one-line reason. This is the output surface the prose "Change Scope" rule
  never had: scope creep is named in the PR rather than found at review.

Each assessment starts with its status word (plain, emphasised or
code-formatted). `partially` or `partially met` reads as `partial`, and
`not met` as `missing`, so an unmet entry written another way still withholds
the close (Issue #5053). A status word inside a criterion description or nested
test name is prose, not an assessment: a negative test for a "missing or
unreadable value" must not prevent the issue closing or trigger a human
hand-off.

**The gate.**
[`acceptance_criteria_gate.ts`](../../worker/deno/lib/acceptance_criteria_gate.ts)
parses both artefacts. When a criteria-bearing issue produces a summary with no
closure block, with fewer assessments than criteria, with a `met`/`partial`
entry that names no evidence, or with a gap that carries no reason, completion
sends the verdict through `reportSummaryRuleBlock` in
[`phases/completion_phase.ts`](../../worker/deno/lib/phases/completion_phase.ts).
Since Issue #4234 that is advice, not a stop. The first report in a run is given
to the agent once, in the same session (the in-run recovery,
[`summary_rule_gate_retry.ts`](../../worker/deno/lib/summary_rule_gate_retry.ts)),
naming each rule broken and the required shape. Whatever the re-run reports is
posted as one comment on the pull request (the reviewer note); it can include
findings the agent was never given, and the comment says so (Issue #5656). When
the note's invocation is refused before it starts (a host-disk or cargo-budget
park), the agent never saw the first report, so the comment carries that first
report plus any section only the re-run reported, and its intro says the run saw
none of them (Issue #5659). Neither report fails the run or stops the pull
request: it is still raised and armed. An unexplained gap is still a failure to
surface, not a pass, and the note names it so the reviewer can see it. Issues
with **no** acceptance criteria (neither list) are outside the gate: it does not
apply, so no closure block is required. A `missing` entry the run writes for a
part it leaves undone still holds the issue open (see _At PR creation_ below).

**One shape, both gates.** The remediation comment prints
[`REVIEW_BLOCK_TEMPLATE`](../../worker/deno/lib/review_block_template.ts) — the
whole two-axis block, `## Standards Review` included — and so does the
independent-review gate below. A blocked run writes its next summary from the
comment it was just handed, so two templates meant two shapes: the closure
gate's `unrequested` line carried no `reviewer:` field, the independent gate
rejected exactly that, and Issue #728 died in `completion` four times over
copying one gate's answer into the other's rejection.
`review_block_template_test.ts` feeds the printed block back through both
validators, so the shapes cannot drift apart again (Issue #751).

```mermaid
flowchart TD
    P["Planner publishes sub-issue<br/>## Acceptance Criteria"] --> I["Implementation run<br/>prompts/issue/"]
    I --> S["PR summary carries<br/>## Acceptance Criteria block"]
    S --> G{"Closure gate<br/>every criterion assessed,<br/>evidence + reasons present?"}
    G -->|yes| PR["PR created"]
    G -->|no| B["In-session note names<br/>each rule broken; once"]
    B -->|"re-run: its findings become a PR comment"| PR
    N["Issue with no criteria"] --> PR
    style P fill:#d4bc7a,stroke:#6b5510,color:#1a1a1a
    style G fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
    style PR fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
    style B fill:#d4bc7a,stroke:#6b5510,color:#1a1a1a
```

### An unmet criterion does not close the issue

"A missing core deliverable is not a PR" used to be prose that only a reviewer
enforced, and a PR into a milestone branch has no reviewer: it merges as soon as
CI is green. GRQ-AutoTrader#2459 marked three of its four criteria `missing`,
merged into its milestone and closed its issue as completed; #2307 and #2370 did
the same. The run had already said, in the closure block the gate parses, that
the deliverable was absent. Since Issue #3177 the worker reads that signal at
both ends
([`missing_criterion_close_guard.ts`](../../worker/deno/lib/missing_criterion_close_guard.ts)):

- **At PR creation.** When the summary's closure block has any `partial` or
  `missing` entry, `assemblePrBody` rewrites the summary's closing keywords for
  the issue to `Part of #N`, adds a `## Not closing #N` section naming the unmet
  criteria, and appends no `Closes #N`. The same assembly runs when the PR body
  is re-synced from the summary, so a later commit that finishes the work (and
  marks the criteria `met`) restores the closing keyword. The block is read from
  the summary alone, so it also holds the issue open when the issue lists its
  requirements under a heading the criteria parser does not read: the prompt
  tells the run to record each part it leaves undone as a `missing` entry
  quoting the issue, with no reviewer provenance marker (Issue #4477).
- **At merge.** A fleet PR's title still names its issue (`(Issue #N)`), and the
  merged-PR closers read titles, so the body's `Part of #N` holds the issue open
  only because the closers check for it. Both closers — the priority-1.67
  `closeIssuesForMergedPrs` (the milestone auto-close) and
  `ensureIssueClosedIfPrMerged` (used by the housekeeping sweep and the recovery
  path) — read the merged PR's closure block. With a `partial` or `missing`
  entry they leave the issue open and preserve its existing discovery labels.
  They also leave it open (Issue #5135), labels kept, when the merged body names
  the issue only as `Part of #N` and no closing keyword
  (`Closes`/`Fixes`/`Resolves #N`) names it (`namesIssueOnlyAsPartOf`, shared
  with the claim scan's `merged-pr-permanent` gate below). A closing keyword
  naming the issue still wins and the issue closes, and a body that names the
  issue nowhere still closes it from the title. Only `Part of #N` holds it:
  `Ref`, `Refs`, `References`, `Related to` and `Relates to` do not stop the
  title closing it. Both closers log the unmet criteria without applying
  `needs-human` or posting repeated hand-off comments. The closer's merged-PR
  listing cache key is now `prs_merged_any_v2`, as its entries carry
  `partOfRefs`. Existing-PR lookup also skips a merged PR with a `partial` or
  `missing` entry or a `Part of #N`-only body, including when a cached title
  lookup finds it, so the original issue can resume and raise its completion PR.
  The cached path reads the merged PR body live; no persisted cache shape
  changes. The claim scan's `merged-pr-permanent` gate agrees: a merged PR whose
  closure block marks a criterion `partial` or `missing`, or whose body names
  the issue only as `Part of #N`, does not block it, even though its title says
  `(Issue #N)` or its body says `Closes #N`. The next run picks the issue up
  again, and so do the issues that depend on it. Otherwise a closing keyword
  still blocks. This lookup searches the issue repository; a PR in another
  repository needs separately established governing-issue and PR identities and
  is not discovered by this lookup. A cross-repository body must not claim the
  local issue with the same number. A caller publishing for a foreign issue must
  supply trusted PR and issue repositories to `assemblePrBody` and catch
  `MissingIssueIdentityError` as a pending publication until identity is known
  (Issue #4637).

- **What counts as unmet.** Every `partial` or `missing` closure entry, matched
  to the issue's criteria by its words (Issue #3128). A scope item the closure
  block says nothing about counts too when the block assesses fewer entries than
  the issue states. A pending merge check is not unfinished work.
- **One note, then the pull request.** The unmet criteria reach the in-session
  note (`summary_rule_gate_retry.ts`). The re-run raises the pull request even
  when a criterion is still unmet, and posts what the re-run reports for the
  reviewer.
- **Degraded runs follow the same rule.** A fallback model changes nothing here.
- **Completion marks a draft ready.** Completion rewrites a draft's body, runs
  `gh pr ready` on a draft and arms squash auto-merge, even when a criterion is
  still unmet. A failed ready on a known draft releases the run as
  `interrupted`: the run outcome names the PR with the failure attached, the
  claim comment does not report it as raised ready, the PR stays an unarmed
  draft, and the next run retries. This post-PR failure skips the whole-body
  infrastructure retry, so the verifier and posted comments are not repeated.
  When the state lookup cannot read the draft state (after one retry), the ready
  step is still attempted. A failed ready then fails the run as `interrupted`
  exactly like a known draft, whatever the ready step's own head read says, so
  auto-merge is never armed after a failed ready. A successful ready on an
  unknown state arms as before, except when the head read says `isDraft` true:
  that PR is treated as a known draft and armed only once its ready-for-review
  CI has started (Issue #4952). Auto-merge on a draft waits for its
  ready-for-review CI to start; if that cannot be confirmed, the sweep arms it
  (Issue #4160). The REST fallback runs when `gh pr create` hits the primary
  GraphQL quota, and the PR it returns can be an open draft continuation on the
  branch, so its draft flag is read over the quota-exempt REST endpoint
  (`readPrDraftViaRest`) and the same ready step runs unless that read says the
  PR is ready. While the quota is latched, `gh pr view` and `gh pr ready` are
  skipped: a REST-confirmed draft that cannot be readied fails the run as
  `interrupted` (retried), a REST-confirmed ready PR is left alone, and a flag
  that cannot be read is an unknown state whose failed ready fails the run the
  same way. The body says `Closes #N` unless an entry is `partial` or `missing`,
  which keeps `Part of #N`. An orphaned draft left anyway is readied by the
  sweep self-heal (Issue #4952).

- **A timed-out run keeps a draft.** A run that times out (or is released on
  schedule) with its work preserved on the branch opens a DRAFT PR saying
  `Part of #N` — never a closing keyword, never auto-merge (the sweep skips
  drafts, Issue #1800; a continuation draft carries the marker, so the
  orphaned-draft self-heal of Issue #4952 never readies it) — via
  [`draft_continuation_pr.ts`](../../worker/deno/lib/draft_continuation_pr.ts).
  The fleet's own draft never holds its issue (`getBlockingPRForIssue`), so the
  next run re-claims it, resumes the branch and finishes.
- **Ready, and merging as soon as possible.** When the resumed run completes,
  completion rewrites the draft's body (`Closes #N`, or `Part of #N` while an
  entry is `partial` or `missing`), runs `gh pr ready` and arms squash
  auto-merge in the same step unless marking it ready fails, rather than waiting
  for the sweep (a failed ready is handled as in the bullet above).

[`degraded_delivery.ts`](../../worker/deno/lib/degraded_delivery.ts) keeps only
the pure scope assessment both this gate and `claim_freshness.ts` read.

## 🔒 Changed workflow files are checked before the PR

The changed-workflow gate remains blocking (Issue #4234). It checks the workflow
files added or changed by the branch and rejects introduced findings or checker
errors before creating the PR. Findings already present on the base belong to
the workflow audit. See [Extending the worker](../EXTENDING.md).

## Pre-PR verifier (Issue #3395)

The pre-PR verifier checks implementation, closure claims and repository-owned
review checklists. Its findings are advisory at completion (Issue #4234): the
agent receives one in-session opportunity to address them, and the PR's reviewer
note carries what the completion checks' re-run reports. Repository quality
checks, secret scanning, the security-fix gate and the changed-workflow gate
remain blocking. See [review checklists](../review-checklists.md).

## 🔍 Independent review on two axes

Independent reviewers still assess correctness and standards. Their completion
findings are advisory: one in-session correction opportunity, then the PR's
reviewer note carries what the re-run reports (Issue #4234). Rules marked
**enforced by review** still belong in the Standards review. A workflow rule
that is documented but not validated needs a validator and a negative test; its
documentation alone does not prove enforcement.

## 🐛 Reproduction status on a bug fix

Reproduce the reported fault before changing production behaviour. Reproduction
status is advisory at completion (Issue #4234); the testing standards still
apply to the implementation and to review.

Test adequacy is assessed during implementation and review of the feature being
changed. Cover positive, negative and boundary cases through the real production
paths, including affected existing callers. Unrelated features are protected by
their existing deterministic regression tests. A later defect is reproduced with
a failing test before its fix; a routine feature or repair run does not start a
mutation, fuzzing or broader test-discovery campaign.

A test named for a later step in a pipeline must reach that step: its fixture
gets past earlier steps, and a positive control shows that it did. An earlier
refusal cannot stand in for testing the later step (Issue #3666).

**Each operand of a compound condition is its own outcome (Issue #3376).** Use
discriminating inputs to cover the independent acceptance and refusal cases of a
changed compound condition. Name the relevant existing or new tests in the
current PR's review; do not require flipping operands individually or repeating
mutation proofs during later unrelated work.

**A fake mirrors the production implementation it stands in for (Issues #3224,
#3900, #5372).** The stub-contract and observe-real-tool rules cover external
callees — another repository's binary, git, `gh`, the GitHub API. Fleet PRs
instead relied on a property of the repository's own producer that only the
in-repo fake had: GRQ-AutoTrader#2546 assumed `broker.open_orders()` lists
hand-placed orders, as `FakeBroker` does, while `IbkrRest::reports` drops every
order with no `order_ref`; #2460's newest-first early stop lived only in the
DynamoDB client no test reached; and #2407's in-memory store never loses a
conditional write. Two private fleet PRs (Issue #3900) were sent back for a card
test with server-measure values the server never produces, and for a "retry
later" detection that read the error code from the wrong JSON key or from a
header the deployed CORS config does not expose. The guidelines' rule covers the
repository's own producers: when a test hands the changed code something a
producer returns or writes, the test takes it from the producer — it calls the
producer, loads output that the producer's own tests generate or verify, runs
one contract test against both the fake and the production adapter, or tests the
behaviour at the production adapter itself. Before relying on a property of what
the producer returns, the author reads the production implementation, confirms
the property and fixes whichever side is wrong; a header the client depends on
is checked against what the deployed configuration lets the client read (for
example, a CORS exposed-headers list). The issue prompt's Bugs/Enhancements
requirement makes a change whose only proof is a fake more permissive than its
production implementation, or a fixture the producer never emits, a blocking
self-review finding. Issue #5372 shortened the rule after the pattern recurred
on fleet PRs, among them three where one worker module wrote what another read
in the same process, a case neither of the rule's listed triggers (a port, a
wire format) named. It dropped those lists, the golden-file remedy and the two
PR-summary lines the rule asked for, since a summary line saying a fixture came
from the producer checked nothing.

When two inputs could supply the result, give the candidates different values
and assert the required source value in the result (Issue #3851).

## 🧾 A summary shortfall after the PR is not a failed run

The summary gates that remain — acceptance-criteria closure, independent review,
reproduction status, the placeholder-token gate and the pre-PR verifier — are
advice (Issue #4234). The first report is one in-session note. Whatever the
re-run reports is one pull-request comment. None of them fails the run or stops
the pull request. The chokepoint is not always ahead of the PR: the agent raises
its own PR from inside the execute phase often enough that the completion phase
carries a self-healing recovery path for exactly that.

On 2026-09-05 that gap cost the fleet nearly half its spend. Four of six failed
runs created their PR **25–68 seconds before** being recorded as failures, and
all four PRs merged. Nine of the day's twenty-five phase failures were summary
format rules — most of them an `unrequested` entry naming no `reviewer:`
verdict. A `failure` cools the issue down, releases the claim and returns the
issue to the claimable pool, so a sibling host redid finished work at a mean
$10.80 a run; and with nine format blocks in the channel, a genuine defect was
one signal in noise.

**The rule.** A document rule broken when the run has already raised its PR is
reported as what it is — the work is done, the summary is short:

| Outcome              | When                                                                                                   | What follows                                                                                                           |
| -------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `no_pr`              | the run failed                                                                                         | failure label, cooldown, failure streak, run-failure issue                                                             |
| `summary_incomplete` | a PR exists and the re-run after the one in-session note still reports a summary finding (Issue #4234) | PR finalised and armed for auto-merge; the re-run's findings are one comment on the PR; issue stays attached to the PR |
| `pr` + `blocked`     | a PR exists and a _defect_ gate refused                                                                | the run still fails, and the release comment names the PR and the finding (Issue #2044)                                |
| `no_pr` (`timeout`)  | the deadline was exceeded                                                                              | the timeout cooldown ladder                                                                                            |

The run's **first** summary-rule block recovers in-run before it stands, whether
or not the run's branch already carries a PR (Issue #3163) — see
[the in-run recovery](#-the-in-run-recovery-from-a-summary-rule-block) below. An
existing PR is not finalised, labelled or auto-merged across that turn; only a
block that survives the recovery (the run's second such block) on an existing-PR
branch finalises as `summary_incomplete`. That re-run's findings are one comment
on the pull request (Issue #4234). The shortfall is on the pull request rather
than only in one host's log.

A degraded run, or a healthy run with its own `partial`/`missing` gaps (Issue
#3506), on an existing-PR branch is the exception to `summary_incomplete`. When
its follow-up cannot be filed, the run fails and the PR is left unfinalised. The
outcome is `pr` + `blocked` naming that PR, so the release comment does not
report the run as having delivered nothing.

An existing-PR branch whose URL cannot be numbered is a second exception: even
once the degraded-run guard succeeds, `reportSummaryRuleBlock` fails the run
_before_ recovering or finalising that PR, so neither the body nor the labels
are rewritten and state never names `#0`. The outcome is `no_pr` (Issue #3139).

**Two gates are deliberate exceptions, and they run first.** The
changed-workflow file checks above are the second: a workflow file carrying a
finding is a defect in the change, so it stops the run PR or no PR, exactly as
the security gate does.

**An exception still has to report the PR it blocked.** Stopping the run is the
gate's call; pretending no PR exists is not. On 2026-09-12 a run's agent raised
its own PR, the changed-workflow gate refused thirty seconds later, and the
worker commented "so no PR was raised" over that live PR, recorded the failure
as category `unknown` — for a block it had written the reason for itself — and
archived the host as having delivered nothing. The PR merged unchanged three
hours later. So when the gate blocks and the run's own head already carries an
open PR:

| What       | With no PR on the head | With a PR on the head                                     |
| ---------- | ---------------------- | --------------------------------------------------------- |
| Run result | `failure`              | `failure` — the finding is still a defect                 |
| Comment    | "so no PR was raised"  | names the PR and says the finding must be fixed on it     |
| Category   | `workflow_gate`        | `workflow_gate` — never `unknown`                         |
| Outcome    | `no_pr`                | `pr` with `prNumber`, plus the block's phase and category |

The outcome kind is what downstream health reporting counts, so "delivered, one
finding outstanding" is now countable apart from "delivered nothing" (Issue
#1947). `deriveRunOutcome` attaches the block to **any** PR-then-later-step
failure, not only this gate's.

**Implementation.** `lookupBlockedGatePr` and the gate block in
[`phases/completion_phase.ts`](../../worker/deno/lib/phases/completion_phase.ts),
`buildChangedWorkflowGateMessage` in
[`changed_workflow_gate.ts`](../../worker/deno/lib/changed_workflow_gate.ts),
the `workflow_gate` category in
[`failure_diagnosis.ts`](../../worker/deno/lib/failure_diagnosis.ts), and
`PrBlockedAfterRaise` in
[`run_outcome.ts`](../../worker/deno/lib/run_outcome.ts) (Issue #2044).

**The security gate is the deliberate exception among the summary gates, and it
runs first.** A PR that closes a `security`-labelled finding without its
vulnerability-fix evidence stops the run, PR or no PR: that one is not a
documentation shortfall. Order is what enforces it — a `security` run whose
summary also broke a format rule would otherwise leave through the first summary
gate and never be asked for its evidence, so the security gate is now evaluated
ahead of all six.

**Satisfy the rule rather than fail it.** An `unrequested` entry with no
`reviewer:` is a template filled in wrongly, not a judgement the run got wrong —
`prompts/issue/` now states the verdict field on every surface that names
`unrequested` (the reviewer brief, the closure rules, the summary contents
list), not only in the example block.

**Implementation.** `reportSummaryRuleBlock` in
[`phases/completion_phase.ts`](../../worker/deno/lib/phases/completion_phase.ts),
`summaryIncompleteOutcome` in
[`run_outcome.ts`](../../worker/deno/lib/run_outcome.ts), and the
release-comment rendering in
[`heartbeat_storage.ts`](../../worker/deno/lib/heartbeat_storage.ts) (Issue
#1140).

```mermaid
flowchart TD
    A["Branch pushed, quality gate passed"] --> SEC{"Security-fix gate<br/>vulnerability-fix evidence?"}
    SEC -->|"missing"| F2["Run fails — PR or no PR<br/>a PR on the head is named,<br/>outcome pr + prNumber"]
    SEC -->|"satisfied or inactive"| WF{"Changed-workflow gate<br/>file checks clean?"}
    WF -->|"finding or unreadable"| F2
    WF -->|"clean or nothing in scope"| G{"Summary gates<br/>rule satisfied?"}
    G -->|yes| PR["gh pr create"]
    G -->|no| R{"First summary-rule block<br/>of this run?"}
    R -->|yes| RT["One agent invocation carrying<br/>the gate comment, worker-rendered<br/>closure block, commit, quality gate,<br/>completion again (Issues #2189, #2242, #3163)"]
    RT --> G
    R -->|no| N["Note what the re-run reports,<br/>then raise or finalise the PR<br/>and arm auto-merge (Issue #4234)"]
    style SEC fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
    style WF fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
    style G fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
    style R fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
    style RT fill:#d4bc7a,stroke:#6b5510,color:#1a1a1a
    style PR fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
    style N fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
    style F2 fill:#c45858,stroke:#6b2020,color:#fff
```

## 🔁 The in-run recovery from a summary-rule block

A block with no PR still ended the run, and that was the whole cost. GRQ-23's
logs for the fortnight from 2026-09-15 on one host: 12 runs reached a PR, the
acceptance-criteria closure gate blocked 4, and 3 of those were failed
`no_pr:unknown:completion`. Both overnight blocks — VibeCoder#2099
(top-priority) and VibeCoder#2156 — carried the same verdict, _the PR summary
carries no `## Acceptance Criteria` closure block_, on a branch that was pushed
and quality-gated. The next run, a whole agent session, existed only to add a
documentation block to it.

The prompt is not the lever: `prompts/issue/prompt.md` already documents the
block and its rules in full, and the agent still omits it in a quarter of the
runs that reach completion here. The gate's _response_ is. So the summary gates
now recover the way the security-fix gate does
([Issue #1575](../security-fix-gate-feedback.md#the-in-run-retry-issue-1575)):

1. the verdict is recorded on the run state and the log reads
   `PR-summary rule block — recovering once in-run`;
2. the agent is re-invoked **fresh** — never `--resume`, because the previous
   turn already concluded the work was finished — with the gate's own reason and
   remediation comment fenced as untrusted data under a per-render nonce, a
   boundary-integrity rule naming that fence's nonce, and the genuine
   review-block markers printed outside it (Issue #3152); told to edit the
   summary file and commit, and nothing else — except for a `CODE FIX` item
   (Issue #3382, below), which may also edit the cited files and add tests. When
   several gates folded their verdicts into one notice, each folded section is
   rendered as its own fenced `REQUIRED ITEM k of n`, the agent is told every
   item must be fixed before it finishes, and it must name each item by number
   with what it changed in its final message (Issue #3324) — a single combined
   notice used to let the agent fix only one of several folded sections and
   still conclude the work was done;
3. the worker renders the closure block itself when that summary still fails
   either criteria gate (Issue #2242, below);
4. whatever the recovery produced is committed on the issue branch;
5. the quality gate runs again over the changed tree, then the completion gates.

A run that satisfies the gate on the re-run raises its PR, or, when the run's
branch already carried a PR from the execute phase, updates and finalises that
same PR — no second PR is opened. A **second** block in the same run is not
recovered again. The pull request is still raised, or the existing one
finalised, and auto-merge stays armed. Whatever the re-run reports is one
comment on that pull request (Issue #4234). The same finding is not posted
twice. A recovery invocation that could not launch — a rate limit, a failed
spawn — changed nothing on the branch, and completion re-runs whatever the
failure, so a second block still raises the pull request or finalises the
existing one (Issue #1140). One refused before it started never delivered the
note, so the reviewer comment carries the first report (Issue #5659).

**Issue #3163.** Before this, a block on a branch that already carried a PR —
raised by the agent itself from inside the execute phase — skipped the recovery
turn entirely and finalised that PR as `summary_incomplete` straight from the
gate comment. VibeCoder#3155, #3158 and #3159 all shipped this way: the gate
comment landed on the issue seconds after the agent's own PR, with no chance to
fix the summary, and #3159 went out still describing the old no-changes deferral
in this manual. The run's first block now always takes the one recovery turn,
whichever kind of branch it is on; a block that survives that turn is noted on
the pull request, which is raised or finalised and armed either way (Issue
#4234).

**Issue #3382.** The recovery turn used to be told the code had already passed
the quality gate and must not change, while the Issue #3196 gate demands
`reason: fixed in this diff` for a breach on the branch's own lines.
VibeCoder#3308 and #3380 shipped with such violations recorded as "this turn may
not change code" and were sent back by review. Before the summary gates run, the
completion phase now finds each Standards `violation` left standing (no reason,
or a reason that neither records a fix nor links a filed issue) whose
`file:line` evidence lies on a line `git diff --unified=0 <base>...HEAD` adds or
changes; a cited path matches a diff path exactly or as a path suffix. A
violation whose evidence names no `path:line`, a violation none of whose cited
paths matches a diff path or a file at HEAD (read only when some violation cites
no diff file, via `git ls-tree -r --name-only HEAD`), or any standing violation
when the base ref cannot be resolved, the diff cannot be read or that HEAD
listing cannot be read, is treated as on the branch's own lines (fail closed;
the not-checked case is logged at error). A path written with spaces inside
backticks is read whole, so a reworded path such as
`worker/deno/lib/run callback telemetry.ts` stays unplaceable rather than
shrinking to a tail (Issue #3613). On the run's first summary-rule block the
recovery prompt lists those violations as fenced `CODE FIX` items: the turn may
edit the cited files and add the tests the finding or reason names, re-dispatch
the Standards reviewer over the new diff, and write `reason: fixed in this diff`
only for a breach it actually fixed. Pre-PR verifier items allow the code and
test fixes their findings request, and unmet criteria allow finishing the
implementation. The remaining `REQUIRED ITEM`s keep the documentation-shortfall
rule, "do not change the code", and "this turn cannot change code" is not a
settling reason. The quality gate re-runs over the changed tree before
completion re-runs. If a later block in the same run finalises an existing PR as
`summary_incomplete` while such a violation is still standing, the worker posts
the violation on that PR and arms auto-merge as usual; the rest of finalisation
is unchanged. PRs do not merge until they have a review approval and CI is
green, and GitHub enforces both, so no violation, finding or label withholds
arming or disarms the PR (Issue #4291). The same applies when a pre-PR verifier
block survives the recovery turn, whether it blocks alone or was folded into an
earlier gate's notice (Issue #3796). The worker posts those findings on the PR
with the leading `<!-- vibe-pre-pr-verifier-hold -->` marker. Failure to post is
logged at error level, and the PR is still armed. The feedback scan accepts this
top-level comment only through the special findings path when its author is a
fleet login. It can process the host's own findings comment, but skips one with
a fleet eyes reaction and still skips ordinary own-login comments (Issue #3798).
The Issue #3196 reason rules still cannot see the diff. This routing runs
whatever headings the linked issue uses, so an issue that states no criteria
still has its summary's `## Standards Review` read (Issue #3761, NEAT-AI#4065).

The summary gates that still run route through it: closure (#518), independent
review (#663), reproduction status (#521), the placeholder-token gate (#3124),
the pre-PR verifier (#3395) and unmet criteria (#4146). Each is advice: the
first report is one in-session note, and whatever the re-run reports is one
pull-request comment (Issue #4234). The automatic mutation check that once ran
here (Issue #3393) was retired by
[#5095](https://github.com/stSoftwareAU/VibeCoder/issues/5095), so no mutation
survivor holds or comments on a pull request; see
[Diff-scoped mutation check (retired)](../mutation-check.md). The security-fix
and changed-workflow gates do not — they report defects in the change, so they
still stop the run.

**Implementation.**
[`summary_rule_gate_retry.ts`](../../worker/deno/lib/summary_rule_gate_retry.ts)
and `reportSummaryRuleBlock` / `workOnIssueCompletion` in
[`phases/completion_phase.ts`](../../worker/deno/lib/phases/completion_phase.ts)
(Issue #2189).

### The worker renders the block, from a verdict given as data (Issue #2242)

The recovery still asked the model for a **document**. On VibeCoder#2104 that
invocation ran for eighteen minutes with the gate's comment — which quotes the
exact template — as its brief, and produced 103 lines of prose with no
`## Acceptance Criteria` block, no `## Standards Review` block and no
`reviewer:` line anywhere, though the prose asserted "the independent standards
review found…". The second block then failed the run, correctly, and the file
was left **untracked** on a detached checkout, so the next attempt started from
nothing. Two runs of an hour each, on a rule documented in the prompt and
restated in the comment.

The shape is fixed and machine-checked, so the worker owns it:

1. when the recovery's own summary still fails the closure (#518) or
   independent-review (#663) gate, the model is asked **one constrained
   question** — the verdict as JSON inside a `<closure_verdict>` block: one
   entry per stated criterion (`met` / `partial` / `missing` / `unrequested`,
   with `evidence` and `reason`), plus the Standards half. The criteria, the
   gate's problems and any re-ask shortfalls — which quote the criteria — all
   ride inside the run's own untrusted fence, with the boundary-integrity rule
   naming that fence's nonce, and the question runs with file-writing, sub-agent
   and web tools denied (`CLOSURE_VERDICT_DISALLOWED_TOOLS`, Issues #3111,
   #3133);
2. `closure_verdict.ts` renders `## Acceptance Criteria` and
   `## Standards Review` in the `REVIEW_BLOCK_TEMPLATE` shape both validators
   accept, replacing whatever stood under those headings. Every field is
   sanitised to one line (so it cannot open a third section), and any
   `evidence:` / `reason:` / `reviewer:` label at the start of the field or
   after whitespace is removed, to a fixed point (so a label rebuilt by removing
   another cannot survive), after the field is truncated. A keyword inside a
   word or path (`src/evidence-store.ts`, `docs/reviewer-guide.md`,
   `lib/reason-codes.ts`, `Xreviewer:`) is data and is kept verbatim. The
   validators (`independent_review_gate.ts`, `acceptance_criteria_gate.ts`) and
   `closure_criterion_match.ts` / `standing_violation_routing.ts` /
   `degraded_delivery.ts` (`isPendingMergeCheck`) read fields with the same
   grammar from `worker/deno/lib/closure_entry_grammar.ts` (a label is a field
   only at the start of the entry or after whitespace, and is followed by `:`;
   hyphen or dash is not a label separator), so renderer and validators cannot
   disagree. An entry with two `reviewer:` fields that differ is read as
   carrying no reviewer verdict, so the gate blocks;
3. a verdict that does not cover every criterion — or names no evidence where
   the gate requires it — is asked for **once** more with the shortfall named. A
   second short verdict is rendered as it stands and the gate blocks on it: the
   content stays the model's, so a genuine gap is reported, never papered over;
4. a reply carrying no readable verdict leaves the summary exactly as the agent
   wrote it, and the block stands.
5. after the blocks are swapped in, the worker aligns the summary's closing
   keyword for the issue with the rendered block, by the same rule
   `assemblePrBody` applies to the PR body (Issue #3177): when any rendered
   entry is `partial` or `missing`, every `Closes`/`Fixes`/`Resolves #N` for the
   issue becomes `Part of #N`; when none is, a bare `Part of #N` becomes
   `Closes #N`. Keywords for other issues are untouched. So the committed
   `pr-summary-N.md` and the PR body say the same thing
   (`alignIssueCloseWithClosure` in `missing_criterion_close_guard.ts`, Issue
   #4472).

The `reviewer:` field is the model's own status, so a rendered entry never
departs from the reviewer's verdict. Nothing is invented at any step: an
unanswerable question ends with the same block, the same comment and the same
failure as before.

**Committing what the recovery produced.** The summary the recovery wrote — or
the block the worker rendered — is committed on the issue branch before
completion re-runs, with HEAD reconciled to the branch first so a detached
checkout cannot swallow it. A still-blocked run therefore carries the work
forward instead of discarding it.

**Implementation.**
[`closure_verdict.ts`](../../worker/deno/lib/closure_verdict.ts) (pure: parse,
coverage, render),
[`closure_verdict_recovery.ts`](../../worker/deno/lib/closure_verdict_recovery.ts)
(the constrained question and the single re-ask), `commitRecoveredSummary` in
[`summary_rule_gate_retry.ts`](../../worker/deno/lib/summary_rule_gate_retry.ts)
(Issue #2242) and
[`missing_criterion_close_guard.ts`](../../worker/deno/lib/missing_criterion_close_guard.ts)
(`alignIssueCloseWithClosure`, Issue #4472).

## ⏳ A PR the content-creation throttle refused — deferred, never failed

GitHub runs **two** rate limits, and only one of them was understood here. The
primary hourly quota has a published reset and a REST way round it (Issue #42).
The **secondary** limit is a burst throttle on _content creation_: it refuses
the write, asks for "a few minutes", and refuses REST just as readily as
GraphQL.

`runGhCommand` retried a refused `gh pr create` for about fourteen seconds — 2
s, 4 s, 8 s — and gave up. The run was then recorded as a **failure** with the
branch pushed and no PR on it, and because every `rate_limit` category mapped to
`usage-limit`, a self-clearing GitHub throttle was indistinguishable in the
record from an exhausted model subscription. A week of transcripts made this the
single most common shape of "failure whose work was complete".

**The rule.** The work is finished, quality-gated and pushed; the create is the
only thing outstanding. So the run waits in minutes, and if the limit outlasts
the run it _parks_ the PR instead of failing:

| Outcome              | When                                                    | What follows                                                                                                                      |
| -------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `pr_deferred`        | the secondary limit outlasted the run                   | no failure, no cooldown, no failure streak; the branch stands, the resume state stands, and Priority 0.9 raises the PR next cycle |
| `github-abuse-limit` | any run failure whose message names the secondary limit | classified apart from `usage-limit`, so fleet records can count a GitHub throttle separately from a spent subscription            |

- **Minute-scale backoff** — 60 s / 120 s / 240 s, or the `Retry-After` GitHub
  sent when it sends one: the limit itself saying when it clears outranks our
  schedule, in either direction. Never shorter than the shared `pr_creation`
  circuit breaker's interval, so concurrent slots on one host lengthen each
  other's waits instead of piling back onto the same limit. A wait that would
  not fit inside the run's hard cap, handler deadline or cycle deadline is never
  started — it would meet the same refusal with less budget left.
- **The latch's own cool-down is not this path** — `primaryQuotaSkipMessage()`
  names both limits, and `gh api` is exempt from the latch, so that message
  still takes the Issue #42 REST fallback and opens the PR at once. Only if REST
  is refused too does the PR park.
- **Parked, not lost** — `deferred_pr_store.ts` records the branch, base, title
  and the body the run had already composed, the issue thread gets a
  `PR pending` note naming the branch, and the release comment says the same.
- **Raised with no agent run** — Priority 0.9 (`deferred_pr_drain.ts`) opens the
  PR over REST on the next cycle. A PR that turned up some other way drops the
  record; a refusal that is still the throttle leaves it parked; any other
  failure is retried five times and then abandoned **loudly**, with a comment
  naming the branch the work is still on. A throttle that never clears is
  bounded by age instead: a record parked longer than 24 h is abandoned the same
  loud way, because a content-creation throttle that has held for a day is not
  that throttle.

**Implementation.** `createPrWithSecondaryLimitBackoff` in
[`pr_creation_retry.ts`](../../worker/deno/lib/pr_creation_retry.ts),
`isSecondaryRateLimitMessage` / `planSecondaryLimitWait` in
[`secondary_rate_limit.ts`](../../worker/deno/lib/secondary_rate_limit.ts),
`deferPrCreation` in
[`phases/completion_phase.ts`](../../worker/deno/lib/phases/completion_phase.ts),
and `drainDeferredPrs` in
[`deferred_pr_drain.ts`](../../worker/deno/lib/deferred_pr_drain.ts) (Issue
#1951).

```mermaid
flowchart TD
    A["Branch pushed, gates passed"] --> C["gh pr create"]
    C -->|created| D["PR outcome"]
    C -->|"secondary rate limit"| W{"Does the next wait fit<br/>inside the run's deadline?"}
    W -->|yes| S["Wait 60s / 120s / 240s<br/>or Retry-After"] --> C
    W -->|no| P["Park the PR:<br/>branch, base, title, body<br/>comment 'PR pending'<br/>outcome pr_deferred"]
    P --> N["Next cycle — Priority 0.9"]
    N --> R["Raise the PR over REST<br/>no agent run"]
    C -->|"any other error"| F["Run fails, as before"]
    style C fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
    style W fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
    style D fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
    style R fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
    style P fill:#d4bc7a,stroke:#6b5510,color:#1a1a1a
    style F fill:#c45858,stroke:#6b2020,color:#fff
```

## 🩹 Orphaned milestone merge — self-heal, then bounce

A merged PR is not a landed change. When a child PR merges into
`milestone/<n>-…` **after** that milestone's rollup PR has already merged into
the default branch, the merge commit is unreachable from the default branch and
the work went nowhere, so
[`verifyMergeLanded`](../../worker/deno/lib/merge_landing.ts) reports `orphaned`
and the merged-PR pre-check refuses to close the issue.

Refusing is only half a fix. Reported as a _success_, the refusal made the scan
forget the issue immediately, so both pool slots re-claimed the same issue every
cycle for a whole run (GRQ#4173, 13 bounces in 40 minutes) while every other
claimable issue in the fleet went untouched. Two behaviours close the loop:

- **Self-heal.** The milestone branch is genuinely ahead of the default branch,
  so [`repairOrphanedMilestoneMerge`](../../worker/deno/lib/orphaned_rollup.ts)
  raises a fresh rollup PR (`milestone/<n>-… → <default>`) in the same cycle. It
  is idempotent — an already-open rollup PR for that branch is reported, not
  duplicated — and a branch that is not ahead raises nothing. Once the rollup
  lands, the merge commit becomes reachable and the ordinary close-on-merge path
  closes the issue with no human action.
- **Bounce, not success.** A pre-check that cannot resolve the issue returns an
  **expected skip**: the retry cooldown is recorded (so neither slot re-claims
  it until the window expires), the refusal and the self-heal outcome are stated
  at `WARNING`, no failure tracking or circuit-breaker counting occurs, and
  `WORKER_SUMMARY`'s `issues_processed` does not count the bounce.

A merged PR does not always mean the issue is finished. Two guards run before
the close is even attempted — ahead of the landing check above, so they fire on
an orphaned merge too:

- **Unpublished work (Issue #174).** An issue with commits on a pushed branch
  nobody has raised a PR for is not closed — the run resumes that branch.
- **Re-approval after the merge (Issue #1618).** The linker matches a PR by the
  issue number in its title, so a PR that merged last night can be found against
  an issue a human re-approved this morning. When an approval label still on the
  issue (`top-priority` or `work-on`) was last added by a trusted author —
  `allowed_authors` minus the fleet's own push-capable logins — **after** the
  PR's `mergedAt`, the pre-check logs
  `Merged PR pre-check: NOT closing —
  approval post-dates merge` with the
  issue, PR, label, adder and both timestamps, and continues so the run works
  the re-approved scope. #1562 was grilled to Ready and given `top-priority` at
  00:21 and closed at 00:41 on a PR merged at 22:49 the night before; re-opening
  by hand achieved nothing, because the pre-check runs on every claim. Once the
  re-approved run's own PR merges, its merge is newer than the approval and the
  ordinary close path resumes. The approval is by definition the newest label
  event, so the check reads the **complete** timeline (`fetchCompleteTimeline`),
  not the page-1 slice a busy issue outgrows. An unverifiable approval time — no
  or unparseable `mergedAt`, or a timeline read that fails or exceeds the page
  cap — is stated at `WARNING` and keeps the close.
- **The re-approval that says nothing (Issue #1862).** Honouring the re-approval
  keeps the issue open, and the #218 superseded release honours the merge — and
  nothing in between asked what the re-approval was _for_. On GRQ-AutoTrader#106
  the two combined into a per-cycle loop: `work-on` re-added 6h14m after PR #116
  merged, a fresh agent started on the original description that PR already
  satisfied, the level branch released as superseded, a success with no output
  and the label untouched, so the next scan claimed it again — three Opus
  invocations in four hours. The pre-check now records the re-approval on the
  phase state, and a run that **then** ends superseded has shown the merged PR
  already does what the issue asks, so the worker closes the issue as completed
  by that PR, with a comment naming it (Issue #4298 — it is never handed to a
  human). Anything the re-approval wanted beyond that PR belongs in a new issue.
  Both facts are required: a re-approved run that raised a PR was worked
  normally, and a superseded release with no re-approval is the ordinary #218
  stop. See
  [`reapproval_superseded_close.ts`](../../worker/deno/lib/reapproval_superseded_close.ts).

```mermaid
flowchart TD
  Pre["Merged-PR pre-check"] --> Reapp{"Trusted approval label<br/>added after mergedAt?"}
  Reapp -->|"Yes — re-approved"| Work["Continue the run:<br/>WARNING, no close"]
  Work --> Sup{"Run ended superseded?<br/>(nothing left to change)"}
  Sup -->|No| Pr["Ordinary outcome:<br/>the re-approved scope's PR"]
  Sup -->|Yes| Hand["Close as completed by the merged PR<br/>(Issues #1862, #4298)"]
  Reapp -->|No| Landed{"Merge reachable from<br/>the default branch?"}
  Landed -->|Yes| Close["Close the issue<br/>(success)"]
  Landed -->|"No — orphaned"| Heal["Raise / confirm a rollup PR<br/>milestone branch → default"]
  Heal --> Bounce["Expected skip:<br/>cooldown + WARNING,<br/>not counted as processed"]
  Bounce --> Next["Slot takes a DIFFERENT issue"]
  Heal -.->|"rollup merges"| Close
  style Pre fill:#d4bc7a,stroke:#6b5510,color:#1a1a1a
  style Close fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
  style Heal fill:#e0a050,stroke:#8b4500,color:#1a1a1a
  style Bounce fill:#7a9cc4,stroke:#2c4a6b,color:#1a1a1a
  style Work fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
  style Pr fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
  style Hand fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
```

**Implementation:**
[orphaned_rollup.ts](../../worker/deno/lib/orphaned_rollup.ts) (the repair),
[phases/merged_pr_precheck_phase.ts](../../worker/deno/lib/phases/merged_pr_precheck_phase.ts)
(detect → self-heal → bounce, and the re-approval skip),
[reapproval_superseded_close.ts](../../worker/deno/lib/reapproval_superseded_close.ts)
(the re-approved-then-superseded close), `isExpectedSkipResult` in
[issue_worker_types.ts](../../worker/deno/lib/issue_worker_types.ts) (the main
loop's skip-versus-failure classification).

## ✂️ `Prompt is too long` — one uncounted fresh-session retry

When the agent CLI refuses a run with `Prompt is too long`, the transcript the
worker chose to **resume** no longer fits the model's context window. That is
the worker's fault, not the issue's, and `/compact` cannot fix it because it
resends the same oversized transcript. Until Issue #2682 the refusal was
classified `unknown` and cost the issue `failed-once`
([NEAT-AI-Discovery#2181](https://github.com/stSoftwareAU/NEAT-AI-Discovery/issues/2181)).

After each execute attempt the phase checks the agent's output:

- **Refused on a resumed session, first time:** the worker discards that session
  and retries once on a fresh session. It deletes the session's stream slot and
  the issue's resume pointer, and logs one line naming the discarded session and
  the fresh session. No label is added, and the retry is not counted against the
  failure budget. `/compact` is not tried first.
- **Refused on a fresh session, or again after that retry:** this is a normal
  failure with category `prompt-too-long`. Each one is recorded under
  `failed-once`, and the issue stays claimable once the escalating cooldown
  ends; the worker never applies `failed` (Issue #4158). It is not an
  infrastructure failure, so the #1550 infra retry does not apply.

```mermaid
flowchart TD
  Run["Execute attempt"] --> Out{"Output is<br/>'Prompt is too long'?"}
  Out -->|No| Normal["Ordinary outcome"]
  Out -->|Yes| Resumed{"Resumed session<br/>and not yet retried?"}
  Resumed -->|Yes| Discard["Discard the session<br/>(stream slot + resume pointer)<br/>log one line"]
  Discard --> Fresh["Retry once on a fresh session<br/>no label, not counted"]
  Fresh --> Run
  Resumed -->|No| Fail["Failure: category prompt-too-long"]
  Fail --> Ladder["failed-once kept, claimable<br/>after the escalating cooldown (#4158)"]
  style Discard fill:#e0a050,stroke:#8b4500,color:#1a1a1a
  style Fresh fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
  style Fail fill:#d46a6a,stroke:#7a1f1f,color:#1a1a1a
```

The discard path is generic: a worker fault on a resumed session gets one
uncounted fresh-session retry. Sibling faults (e.g. #2689) can reuse
`discardResumedSession`.

**Implementation:**
[prompt_too_long.ts](../../worker/deno/lib/prompt_too_long.ts) (detect, decide,
discard),
[phases/execute_phase.ts](../../worker/deno/lib/phases/execute_phase.ts)
(`executeWithFreshSessionFallback`), and the `prompt_too_long` category in
[failure_diagnosis.ts](../../worker/deno/lib/failure_diagnosis.ts).

### Source-declared failure causes (Issue #3738)

The phase supplies its category before retry or failure bookkeeping. The
orchestrator and production failure handler retain it through the existing
outcome and callback, so a network error caught by a gate wrapper stays
infrastructure. The pre-push helper's existing errors now distinguish
`infrastructure` from `verdict`; both still refuse the push. Declared hand-off
pushes likewise retain their push/token-scope categories. A source scan in
`worker/deno/tests/failure_diagnosis_test.ts` ("phase failure result literals
declare causes instead of deriving them from prose") stops a result under
`worker/deno/lib/phases/` deriving its category from its own reason text; it
covers direct and assigned result objects, nested expressions, comments and
literal lookalikes.

Summary-rule folding records every category. Evidence-only findings remain
`summary_incomplete`; implementation/test findings are `quality_check`,
including mixed findings, and the existing diagnostic/event output keeps every
simultaneous cause while selecting the substantive one. These diagnostics also
stay attached to an existing PR's outcome, even when it keeps its established
PR-attached outcome kind. Verifier findings are advisory at completion, as
[Pre-PR verifier (Issue #3395)](#pre-pr-verifier-issue-3395) describes: the
agent gets one in-session opportunity to address them, and the PR's reviewer
note carries what the completion checks' re-run reports. A finding cannot
declare itself an infrastructure error, and its category annotation is not
authority to declare an outage or bypass a gate.

Raw external CLI/tool boundaries may capture the existing host classification
once. Legacy records and raw external tool/CLI output may use the existing text
adapter; choosing raw versus declared input to `classifyRunFailure` is explicit
(its `declaredCategory` argument). Retry/label decisions and emitted outcomes
retain that diagnosis rather than letting later quoted text replace it.
Worker-authored kill probes remain distinct from agent narration about billing,
crashes or memory. A scheduled handover remains `scheduled_release` and an
exhausted execution budget remains a timeout; both keep the runner's known stop
fields (raw exit status, watchdog reason/lateness, incomplete kill and
scheduled/termination flags) in the existing outcome and callback. Absent
evidence does not acquire an inferred cause, timeouts are not exempted
wholesale, and preserved work is not discarded. Existing already-landed outcomes
keep their semantics and their own provenance checks; this classification change
does not decide completion or delivery target.

The marker rules below remain the compatibility path for legacy text and posted
records. New worker-written results carry their category explicitly.

For legacy text diagnosis, a PR-summary-gate refusal is `summary_incomplete`
(display `summary-incomplete`, Issue #3431): the worker prefixes the failure
reason with its own marker, and a message that starts with it is classified
before the free-text scheduled-release, timeout, kill, rate-limit and disk-full
rules, so the gates' quotation of the agent's summary (for example a Rust
`AppError::X` path, or the words "timeout" or `TypeError:`) is not read as a
crash. It is an `agent-outcome`, not a worker defect, and the normal retry and
`failed-once` rules apply: when the run fails, the failure ladder and the in-run
host-fault check do not read the quoted text, so the failure is classified as a
non-transient ladder failure, not a timeout, a deadline handover or a host
fault. The posted `## Automated Processing Failed` comment embeds the reason
under a heading, so the two label-release sweeps that re-classify a posted body
(`host_fault_release.ts` and `milestone_branch_refusal_release.ts`) recognise
the record by its worker-written `**Category:**` line at the head of the comment
naming any registered gate category or `quality-failure`
(`isWorkerGateFailureRecord` and `isSummaryOrQualityFailureRecord`), and leave
its labels alone, however the quoted summary or verifier evidence reads. The
catch-all `Error:` rule excludes `::` paths.

A run refused by the security-fix gate is categorised `security_fix_gate`
(display `security-fix-gate`, Issue #3454) the same way: the failure reason
opens with the worker's own `SECURITY_FIX_GATE_MARKER` when the twice-blocked
in-run retry report ends the run, so quoted test declarations (for example
`TypeError:` or "timeout") are not read as a crash, timeout or rate limit. The
completion phase's first-block reason stays unmarked, because the in-run retry
always replaces it. It is an `agent-outcome` with the normal retry and
`failed-once` rules. A retry that could not be launched is not marked and keeps
its own category. The two label-release sweeps also leave its posted comment
alone, because its head
`**Category:** \`security-fix-gate\``line is a registered gate record
(`isWorkerGateFailureRecord`).

## 🔁 One run, one attempt per issue

The scan ranks a **cached** issue list (`issues_all`, TTL 600 s), and until
Issue #181 the success path recorded no local exclusion at all — only skips and
failures took a cooldown. So an idle-task wrapper that was scanned, commented
and **closed** at 02:02Z was re-claimed and "processed" again at 02:05Z and
02:08Z from the same stale list, while thirteen open wrappers in that repo were
never reached and every bounce counted in `WORKER_SUMMARY`.

Every terminal outcome — success, skip, failure — and every issue the worker
itself closes is now recorded in a per-run
[`ProcessedIssueRegistry`](../../worker/deno/lib/processed_issue_registry.ts):

- **The scan excludes it.** `findNextIssue` treats a registry entry exactly like
  a cooldown entry, across all four candidate tiers, so a free slot advances to
  the next claimable issue instead of re-reading the same stale top candidate.
- **The claim refuses it.** A claim against an issue this run closed returns
  `already_closed` before any API call — a stale "OPEN" can no longer let a
  closed issue be claimed. The claim's own state check (`fetchIssueState`)
  deliberately reads through the **uncached** `runGhCommand`.
- **The caches are dropped.** A successful `gh issue close` (or `reopen`) at the
  `gh` chokepoint invalidates that repo's `issues_all`, `issues_closed_all`,
  every per-milestone closed list (`issues_closed_milestone_<n>`) and the
  issue's own cache entries — see
  [GH-API-OPTIMISATION](../GH-API-OPTIMISATION.md) → _Issue closes are never
  left to the TTL_.

The registry is in-process and one process is one run, so an entry lives exactly
as long as the run: the next run reconsiders the issue normally, and a
`gh issue reopen` clears the entry immediately.

**Diagnosing:** an excluded candidate is logged by `ISSUE_FINDER_DEBUG=true`
with the `cooldown` skip reason; a refused claim logs
`claim_refused … reason=closed_by_this_run`.

**Implementation:**
[processed_issue_registry.ts](../../worker/deno/lib/processed_issue_registry.ts),
[issue_close_notifier.ts](../../worker/deno/lib/issue_close_notifier.ts) (the
chokepoint hook), `noteIssueProcessed` in
[run_core.ts](../../worker/deno/lib/run_core.ts).

## 📚 Further reading

- **Internals:** [Worker Internals](../INTERNALS.md) — run loop, issue
  selection, PR monitoring, milestone/dependency handling.
- **Implementation details:**
  [worker/deno/lib/run_core.ts](../../worker/deno/lib/run_core.ts),
  [worker/deno/lib/issue_worker.ts](../../worker/deno/lib/issue_worker.ts),
  [worker/deno/lib/issue_finder.ts](../../worker/deno/lib/issue_finder.ts)
  (orchestrator — refactored into sub-modules,),
  [worker/deno/lib/issue_query.ts](../../worker/deno/lib/issue_query.ts) (GitHub
  API queries),
  [worker/deno/lib/issue_filter.ts](../../worker/deno/lib/issue_filter.ts)
  (filtering, milestone occupation),
  [worker/deno/lib/issue_priority.ts](../../worker/deno/lib/issue_priority.ts)
  (candidate ranking),
  [worker/deno/lib/issue_cache.ts](../../worker/deno/lib/issue_cache.ts)
  (caching),
  [worker/deno/lib/issue_data.ts](../../worker/deno/lib/issue_data.ts) (data
  extraction),
  [worker/deno/lib/issue_dependencies.ts](../../worker/deno/lib/issue_dependencies.ts),
  [worker/deno/lib/claim_issue.ts](../../worker/deno/lib/claim_issue.ts),
  [worker/deno/lib/git_branch.ts](../../worker/deno/lib/git_branch.ts),
  [worker/deno/lib/pr_ci_checks.ts](../../worker/deno/lib/pr_ci_checks.ts).
- **User docs:** [README.md](../../README.md), [USAGE.md](../USAGE.md),
  [CONFIGURATION.md](../CONFIGURATION.md),
  [projects-and-dependencies.md](projects-and-dependencies.md),
  [resilience-and-concurrency.md](resilience-and-concurrency.md).
