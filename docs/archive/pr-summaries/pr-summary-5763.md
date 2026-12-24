## Summary

The idle census and the idle-detect audit treated every closed same-repo
`Depends on #N` as blocked whenever any other milestone was open, so they hid
work the claim gate would release. Both now use the claim gate's own verdict on
each closed dependency: which milestone it sits in, and whether its code has
landed. Closes #5763.

- `openMilestoneHolding` (`worker/deno/lib/issue_finder_common.ts`) now owns the
  cross-milestone rule. It was extracted from `isDependencyBlocked`, which calls
  it with unchanged behaviour.
- `collectMilestoneReleasedIssues` (new
  `worker/deno/lib/milestone_released_issues.ts`) applies that rule to the open
  listing and returns the issues whose closed dependencies are all released.
- `buildIdleDecisionCensus` and `classifyIssues` take the result as
  `milestoneReleasedIssues`. `auditClaimableState` and the census block in
  `run_core_production_deps.ts` supply it.

## Spec

### Intent and Rationale

- The two instruments exist to report disagreement with the claim gate, so they
  ask the gate's rule instead of approximating it.
- The evidence is gathered before classification, as `deployedPrerequisites`
  already is, so the census and classifier stay synchronous and pure.

### Essential Design Decisions

- `openMilestones` still says whether the hold can fire. An issue absent from
  `milestoneReleasedIssues` stays held while another milestone is open, so
  missing or unreadable evidence never releases it.
- Open dependencies, cross-repo references and deployment prerequisites hold
  exactly as before; release evidence does not lift them.
- Assumption: extra `gh` reads are acceptable where the hold can fire.
  Dependency states come from the iteration cache when it holds them. The landed
  check (several `gh` calls) runs only for a dependency in another open
  milestone, but it repeats on each audit and census, and it is not limited to
  issues carrying a pickup label.
- A dependency that is still held logs at INFO, because that is the expected
  path.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@0d55237d300c — since
  2026-12-03T08:30:13Z (issue opened) — 2 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE: `unblocked.workOn` is named without a
  directory and is not a file at the root of main, so it was not checked.
- Classification: **actionable**. #5959 (backtesting label) and #5737
  (deployment hold) touch the same files, but neither changes the
  plain-dependency approximation. `unblocked.workOn` is a census field, not a
  file, so there was nothing to check.

## Evidence

Backend only, no UI files. The production wiring test failed on the unmodified
library code and passes now:

- Before: `total_open=1 claimable=0 reason=dependency_blocked` for a dependency
  in the candidate's own milestone, and for a landed one in another open
  milestone.
- After: the audit reports `claimable=1`, and the census reports
  `dependency_blocked=0` and `work_on=1`.

```mermaid
flowchart LR
    G["openMilestoneHolding<br/>(one rule)"] --> C["isDependencyBlocked<br/>claim gate"]
    G --> M["collectMilestoneReleasedIssues"]
    M --> A["classifyIssues<br/>idle-detect audit"]
    M --> I["buildIdleDecisionCensus<br/>idle census"]
```

## Test Plan

- Added `worker/deno/tests/idle_released_dependency_wiring_5763_test.ts`. It
  drives the audit and census built by `createProductionRunCoreDeps`: dependency
  in the same milestone, landed in another open milestone (both failed before
  the change), and not landed (held before and after).
- Added `worker/deno/tests/milestone_released_issues_5763_test.ts`. Nine cases
  assert one literal verdict across `isDependencyBlocked`, the census,
  `classifyIssues` and `auditClaimableState`: own milestone, no milestone,
  closed milestone, landed, not landed, open but unlisted, unreadable, mixed,
  and open and listed. Further tests cover the deployment hold, tier-3
  suppression, a cross-repo reference, no lookup when the hold cannot fire, and
  two dependants of one released dependency both being released.
- Edited `worker/deno/tests/idle_decision_census_test.ts`: one comment, and the
  fixture helper passes the new field through. No assertion changed.
- Rule owner: `openMilestoneHolding`. Call sites moved to it:
  `isDependencyBlocked` and, through the collector, the census and audit. Other
  statements of a cross-milestone rule found and left alone:
  `milestone_dependency_hold.ts` (summary-PR merge hold) and
  `crossMilestoneHeldDependencies` in `milestone_deadlock.ts` (deadlock graph).
  They answer different questions and are outside this issue.
- Docs: `docs/IDLE-TASK-FRAMEWORK.md` updated (diagram node and the
  cross-milestone paragraph).
- Registered the new module in the sweep ledger:
  `docs/audits/lib-sweep-coverage/top-up-5763.json`, written by
  `deno task lib-sweep-record`.
- `./quality.sh`: failed on one unit test out of 40,460 in the parallel pass.
  Every other stage that ran passed (lint, format, type check, semgrep,
  gitleaks, markdownlint, mermaid, completeness checks); `config integration`
  and `checkov` were skipped by the gate.
  - The failure is the live, optional test in
    `worker/deno/tests/credential_isolation_5849_test.ts`: `PermissionDenied` on
    `lstat` of the container's masked credential mount. It fails the same way on
    an unmodified copy of `main` in this container.
- The gate stopped before its serial pass, so
  `deno task test:unit --serial-only` was run separately: 1,040 passed, 0
  failed.
- The serial pass includes `worker/deno/tests/dummy_test_scan_5016_test.ts`,
  whose wall-clock growth check failed an earlier run of this branch under load.
  This diff does not touch that scanner; the flake is filed as #6136.
- Not run: the integration suites, which CI runs.
