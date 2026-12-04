## Summary

Earlier PRs for this issue (#5737, merged) added the deployment prerequisite
gate, the deployment deadlock detector and the partial rollup for it. This PR
finishes most of the remaining scope in the milestone deadlock scan
(`raiseDeadlockPartialRollups`) and a new module,
`worker/deno/lib/milestone_deadlock_recovery.ts`:

- **Detach a lone verification issue.** A deployment deadlock whose held issue V
  is its milestone's only open issue now detaches V from the milestone
  (`gh issue edit --remove-milestone`) instead of raising a partial rollup. The
  per-milestone open listing confirms V is alone first. V's body (its
  dependencies and acceptance criteria) is untouched. The deployment gate keeps
  holding V until production deployment evidence contains the prerequisite, and
  the milestone then completes through its normal rollup.
- **Fingerprinted recovery state.** Each blocker gets a 12-hex fingerprint. The
  recovery is recorded as a first-line marker comment, trusted only from a fleet
  author, so restarts repeat nothing. A person who puts V back in the milestone
  is respected: the same blocker falls back to the partial rollup. Two racing
  scans settle to one comment.
- **No eligible next action → one owner question.** A loop of open issues
  through a `Requires deployment of #N` edge (for example V requires deployment
  of N, and N depends on V) cannot be ordered. It is reported only when work
  selection's ordering rule can release none of its members
  (`orderingReleasable`); otherwise the lowest `Depends on` member is worked
  first and the loop is checked again once it closes. The worker posts one
  question, with no label, on the lowest-numbered member and removes no
  prerequisite. It asks again only if the loop changes, and it does so whether
  or not the repo has an open milestone. The lowest-member cycle rule (Issue
  #4298) no longer releases a member held by a deployment prerequisite, so such
  a loop gets no agent runs.

True `Depends on` cycles still get only the existing ordering, with no intent
reconciliation or evidence record (see Acceptance Criteria). Part of #5725.

## Spec

### Intent and Rationale

- The owner's live case (GRQ-AutoTrader #6387 → #7914) separated deployed
  verification from its milestone by hand. Detaching the lone held issue does
  the same deterministically. Body and gate are untouched, so nothing is waived.
- A loop through a deployment edge has no order that works: the deployment edge
  is met only after the other issue closes and deploys, and that issue waits on
  the loop. Choosing which prerequisite goes is a product decision, so it is the
  one place the worker asks.

### Essential Design Decisions

- **When detach is safe.** Detach only when V is the milestone's sole open
  issue, confirmed by the per-milestone listing because the repo-wide listing is
  capped at 200. When the milestone has other open issues, the partial rollup is
  kept. When V is no longer in the milestone, nothing is done. The deployment
  prerequisite itself marks V as verification work, so no separate
  "verification-only" label is read.
- **Recovery record.** The marker comment is the persisted recovery state;
  rollups keep their existing PR-marker dedup. A marker is read only from the
  first line of a fleet-authored comment, through `fetchMarkerComments`, which
  fails loudly on a malformed page. A scan deletes only the comment whose id it
  got back from its own post.
- **Departures from existing rules.** The circular-dependency doc's "no label or
  comment asks a human" rule now names its one exception, the deployment loop
  question, which still adds no label.
- **Failure handling.** The worker verifies its trusted intent comment before removing
  the milestone. A failed check, record write or edit falls back to the partial
  rollup. If a scan stops after recording intent, the next scan preserves the
  current assignment and uses the partial rollup when the issue is still in M.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@f3bbfe5c4a11 — since
  2026-12-02T05:50:22Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable** (resumed issue; #5737
  delivered the earlier scope).
- The named `spec-reviewer` and `standards-reviewer` agents failed with "You've
  reached your Fable limit" (HTTP 429). The same briefs ran as general-purpose
  Opus sub-agents.
- `./quality.sh` fails only `completeness checks`. The cause is
  `workflow_definitions - deno-outdated template lets a configured minimumDependencyAge win over the canonical floor (Issue #5751)`,
  which needs write access that `deno task check:manifests` does not grant. It
  fails the same way on a clean `origin/main` (f3bbfe5c4) checkout: 923 passed,
  1 failed.

## Evidence

Backend and docs only; no UI files.

```mermaid
flowchart TD
  S["Milestone deadlock scan (every pass)"] --> D{"Deployment deadlock,<br/>V alone in its milestone?"}
  D -->|"yes, per-milestone listing = [V],<br/>no detach recorded for this blocker"| X["Record intent then detach V"]
  D -->|"other open issues,<br/>or detach already recorded"| R["Partial rollup (existing dedup)"]
  D -->|"listing no longer holds V"| N["Nothing"]
  S --> L{"Open issues loop through<br/>a deployment edge?"}
  L -->|"no question for this fingerprint"| Q["One owner question, no label"]
  L -->|"already asked"| W["Wait; re-check next pass"]
  X --> H["V held by the deployment gate<br/>until production evidence"]
```

Issue numbers the diff cites as provenance:

- #4298: the existing lowest-member cycle rule (cited in
  `collect_work_on_candidates.ts` and the docs).
- #5725: Self-heal dependency and milestone deadlocks that require deployed code
  for verification.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Extend the existing dependency graph and partial-rollup path
  (#2830/#2834); represent prerequisites on merge/deployment/production
  evidence, including within the same milestone. Detect direct and transitive
  cycles and the absence of an eligible next action. Prefer deterministic graph
  analysis over repeated agent calls. — evidence:
  `worker/deno/tests/milestone_deadlock_recovery_test.ts::detectDeploymentCycles - finds loops with a deployment edge only`,
  `worker/deno/tests/milestone_deadlock_recovery_test.ts::detectDeploymentCycles - a loop the ordering rule can still move is not stalled (Issue #5725)`,
  `worker/deno/tests/milestone_deadlock_recovery_test.ts::raiseDeadlockPartialRollups - no owner question while ordering can still release a loop member (Issue #5725)`,
  `worker/deno/tests/milestone_deadlock_recovery_test.ts::raiseDeadlockPartialRollups - a deployment loop is asked about even when no milestone is open (Issue #5725)`,
  `worker/deno/tests/milestone_deadlock_test.ts` — reviewer: partial — reason:
  loop detection now skips a loop that ordering can release, but
  `orderingReleasable` does not fully mirror work selection: it ignores a
  closed-but-undeployed prerequisite on the lowest member, scores all open
  issues rather than only claimable dependency-blocked candidates, and does not
  check repo, so a real stall of those shapes is not reported.
- **met** — When already-merged milestone work is necessary for a verification
  issue, automatically raise a deduplicated partial rollup through normal
  freshness, review and CI gates. Keep verification open and resume after
  required merge/deployment; do not close it or bypass protected environments.
  If a standalone verification task can safely be detached, use existing
  milestone APIs and preserve its dependencies and acceptance criteria. —
  evidence:
  `worker/deno/tests/milestone_deadlock_recovery_test.ts::raiseDeadlockPartialRollups - a lone verification issue is detached, not rolled up, and a restart changes nothing (Issue #5725)`,
  `worker/deno/tests/milestone_deadlock_recovery_test.ts::raiseDeadlockPartialRollups - the authoritative per-milestone listing vetoes a detach when another issue is open (Issue #5725)`,
  `worker/deno/tests/milestone_deadlock_rollup_test.ts` — reviewer: met
- **partial** — For true issue dependency cycles, reconcile against current
  trusted intent, break only provably unnecessary edges, or plan ordered
  independently deliverable work with evidence. Never silently remove a real
  prerequisite. If authority or a genuine product decision is missing, ask one
  focused owner question and continue unrelated work. — evidence:
  `worker/deno/tests/milestone_deadlock_recovery_test.ts::raiseDeadlockPartialRollups - a deployment loop gets one owner question and nothing is changed`,
  `worker/deno/tests/collect_work_on_candidates_escalation_test.ts::collectWorkOnCandidates - a cycle member held by a deployment prerequisite is not released by ordering (Issue #5725)`
  — reviewer: partial — reason: deployment loops get one owner question and no
  prerequisite is removed. Pure `Depends on` cycles still get only the existing
  lowest-member ordering, with no reconciliation against trusted intent, no
  pruning of provably unnecessary edges and no evidence record of the order.
- **met** — Persist recovery state and fingerprint the blocker; no repeat agent
  calls while inputs are unchanged. Automatically recheck on relevant events and
  resume. Reuse existing partial rollup, deferral, planning and deduplication
  mechanisms. — evidence:
  `worker/deno/tests/milestone_deadlock_recovery_test.ts::blockerFingerprint - 12 hex characters, stable, and sensitive to the blocker`,
  `worker/deno/tests/milestone_deadlock_recovery_test.ts::raiseDeadlockPartialRollups - a detach marker on the second comment page is still found, so the rollup applies (Issue #5725)`,
  the failed-intent-write, restart, re-attachment, failed-edit and concurrent-scan
  regressions in that file,
  `worker/deno/tests/deployment_prerequisite_gate_test.ts` (held issues get no
  agent run) — reviewer: partial — reason: the reviewer's gaps were racing scans
  posting duplicate comments and fingerprints covering only detach and question.
  2d6dbade4 settles races to one comment. Rollups keep their existing PR-marker
  dedup, which the issue asks to reuse.
- **met** — Deterministic regression tests: same-milestone deployment cycle,
  multi-issue cycle, legitimate acyclic dependency, existing partial rollup,
  restart/concurrent scan idempotency, and verification remaining open until
  actual evidence. No quality or security gate weakening. — evidence:
  `worker/deno/tests/milestone_deadlock_recovery_test.ts`,
  `worker/deno/tests/milestone_deadlock_test.ts`,
  `worker/deno/tests/milestone_deadlock_rollup_test.ts`,
  `worker/deno/tests/deployment_prerequisite_gate_test.ts::a closed prerequisite with no milestone still requires deployment evidence`
  (a detached V stays held) — reviewer: partial — reason: the reviewer found no
  concurrent-scan test for the new writes and no proof that a detached issue
  stays held. 2d6dbade4 adds the concurrent tests, and the gate test named here
  covers the milestone-less V that a detach leaves.
- **met** — Update the canonical design principles and workflow documentation to
  explicitly require this self-healing behaviour. — evidence:
  `DESIGN-PRINCIPLES.md`, `docs/workflows/projects-and-dependencies.md` —
  reviewer: met
- **unrequested** — Respecting a re-attachment: a detach already recorded for
  the same blocker falls back to the partial rollup — reviewer: unrequested —
  reason: without it the worker would fight a person who put the issue back,
  which the issue's "reconcile against current trusted intent" rules out.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — A new branch must be reachable: the owner question sat below
  the no-open-milestone early return — evidence:
  `worker/deno/lib/milestone_deadlock_rollup.ts:398` — reason: fixed in this
  diff (59a168d59)
- **violation** — Never fail silently: recovery records were parsed with a
  reader that returns `[]` on a multi-page or non-JSON payload — evidence:
  `worker/deno/lib/milestone_deadlock_recovery.ts:129` — reason: fixed in this
  diff (it now reads through `fetchMarkerComments`, 59a168d59)
- **violation** — A new case re-reads the text it reaches: detach failures
  surfaced as "could not raise a partial rollup" — evidence:
  `worker/deno/lib/milestone_deadlock_rollup.ts:530` — reason: fixed in this
  diff (each detach step now has its own warning)
- **violation** — DRY, one owner per rule: the caller recomputed the lone-issue
  rule — evidence: `worker/deno/lib/milestone_deadlock_rollup.ts:418` — reason:
  fixed in this diff (`isDetachCandidate` owns it)
- **violation** — "How" tests refused: assertions counted or pinned `gh` calls —
  evidence: `worker/deno/tests/milestone_deadlock_recovery_test.ts:414` —
  reason: fixed in this diff (assertions now read the fake's issue, comment and
  PR state)
- **clean** — Areas checked and compliant:
  - Existing-test edit: only the `deploymentGh()` fixture in
    `milestone_deadlock_rollup_test.ts` gained an unrelated open #30, so those
    tests still reach the rollup. No assertion changed.
  - The new collect test goes red without its guard.
  - Australian English.
  - Nothing exists only for a test to read.
  - No dummy tests.
  - Fixtures hold the forbidden case (recorded detach, untrusted marker, extra
    open issue).
  - Log levels.
  - Remove only what you can prove you added (only the scan's own comment id is
    deleted).
  - A code change owes a docs change.

## Test Plan

- `worker/deno/tests/milestone_deadlock_recovery_test.ts` (new) covers:
  - fingerprint stability;
  - first-line-only marker parsing, including a 50,000-space hostile input;
  - loop detection: a deployment loop, a pure `Depends on` loop (not returned),
    an acyclic chain, a three-member loop, and edges to closed issues;
  - a deployment loop the ordering rule can still move (#340/#341/#342) is not
    reported, while one whose lowest member is deployment-held or waits off the
    cycle is;
  - `isDetachCandidate` and `canDetachVerification`.

  Through the real `raiseDeadlockPartialRollups` with a stateful fake `gh`
  (paginated comment pages, comment ids, deletes), it also covers:
  - lone detach plus a restart;
  - a recorded detach falling back to the rollup;
  - an untrusted marker;
  - one owner question, with a re-ask only on a changed loop;
  - no owner question while ordering can still release a loop member;
  - unreadable or non-JSON threads;
  - the per-milestone veto, an unparseable listing, and the issue already moved;
  - a marker on the second page;
  - no open milestone;
  - edit and comment failures;
  - two concurrent scans for the question and for the detach;
  - an untrusted lower-id marker, which is neither trusted nor deleted.
- `worker/deno/tests/collect_work_on_candidates_escalation_test.ts`: new test, a
  cycle member held by a deployment prerequisite is not released. The existing
  plain-cycle test, unchanged, still selects its lowest member.
- `worker/deno/tests/milestone_deadlock_rollup_test.ts`: fixture only. The
  `deploymentGh()` open listing also returns an unrelated open #30 in M, so the
  existing rollup, second-scan and post-deployment tests still exercise the
  partial rollup rather than the new detach. Every assertion is unchanged.
- Red runs against the code before each change:
  - Lone detach, untrusted marker, owner question and unreadable thread failed
    on the base rollup module (4 of 9).
  - The cycle-member test failed (12 passed, 1 failed).
  - No-open-milestone, second-page and non-JSON tests failed before their fixes.
  - Edit-failure fallback failed (16 passed, 1 failed).
  - Already-moved issue failed (20 passed, 1 failed).
  - Concurrent tests failed with the delete step disabled (18 passed, 2 failed).
  - With the `orderingReleasable` check disabled, the two movable-loop tests
    failed (21 passed, 2 failed); with it, the recovery file gives 23 passed,
    and the recovery, deadlock and rollup files give 54 passed, 0 failed.
- Earlier final-head run, before the concurrency and already-moved commits:
  `deno task test:unit` over the recovery, rollup, deadlock, collect-escalation,
  lib-sweep-coverage and both milestone-completion test files reported
  `ok | 290 passed | 0 failed`.
- After those commits, the recovery, rollup and marker-pages files gave 38
  passed, 0 failed. The recovery and rollup files then gave 33 passed, 0 failed.
- `./quality.sh < /dev/null` on fb0408f33: Deno tests (`Deno tests: PASSED`),
  lint, type check, fmt, semgrep, gitleaks, mermaid and markdownlint passed.
  `completeness checks` failed only on the base-branch `workflow_definitions`
  test described under Undiscoverable Facts; `deno task check:manifests` on the
  head gives the same 923 passed, 1 failed as `origin/main`. Config integration
  and checkov were skipped (no `.config.json`; checkov not on PATH).
