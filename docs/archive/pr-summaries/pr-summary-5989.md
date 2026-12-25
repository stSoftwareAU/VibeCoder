# Drive two unattended weeks through the real worker loop

## Summary

Closes #5989

The holiday test from #5972 checked the worker's decisions one at a time. A new
test drives them together: the real worker loop claims approved issues and
carries each to a merged, reviewed, green pull request, or to a recorded reason
it cannot get there. The PR completion report gains a census that says what is
finished and which kind of wait holds the rest.

The test found one worker defect, fixed here: an owner-only repository setting
the worker had already recorded as blocked was claimed again every ten minutes.
It is now re-checked about daily.

## Spec

### Intent and Rationale

- An owner returning from leave wants finished work first, then an honest split
  between fleet faults, outside waits and decisions only they can make.
- A `needs-human` label alone is reported as `unknown`, because a label says that
  something asked for a person and not why.
- The skipped re-claim fix uses the cooldown ladder the worker already has; no
  new repair mechanism, setting or gate is added.

### Essential Design Decisions

- Real code: the worker loop, issue selection, CI fix, review feedback,
  abandon-and-restart, auto-merge sweep and arming, close-out, admin repair and
  cooldown. Faked: GitHub's state, the agent, CI, the reviewer and the clock.
- The fake GitHub merges only an armed, green, approved, up-to-date and
  conflict-free pull request, so a lane that skips a step leaves the test red.
- The census is part of `pr-completion-report` and reads evidence that report
  already collects, plus open approved issues behind `--issue-throughput`.
- A listing the census cannot read is an error, never a shorter list.

### Undiscoverable Facts

- A setting the owner fixes by hand may now take up to a day, not ten minutes,
  for the worker to notice and close its finding.
- The git merge inside conflict resolution, the scans that pick a PR for the CI
  and feedback lanes, and the reviewer are not driven here; their own suites
  cover them.

## Evidence

Backend, test and documentation change only.

```mermaid
flowchart LR
    I[Approved issues] --> L[Worker loop]
    L --> P[Pull request]
    P -->|red| C[CI fix, at most 3] --> P
    P -->|changes asked| F[Feedback round] --> P
    P -->|behind| U[Branch update] --> P
    C -->|cap spent| R[Close PR, keep branch, restart issue]
    P -->|conflict, 3 failed merges| R --> L
    P -->|armed, green, approved| M[Merged, issue closed]
    L --> B[Owner-only setting: recorded, checked daily]
```

| Baseline gap from PR #5982 | Now |
| --- | --- |
| CI failure and recovery | one fix recovers; a check that never passes stops after three fixes and restarts |
| Review findings, no-progress repeat | a round that changes nothing is asked again, then fixed |
| Conflicts and stale base | three failed merges restart the issue with the branch kept; a stale armed PR is updated and re-reviewed |
| Interruption and restart | a crashed run's saved commit is finished by another host on the same branch |
| Correct PRs stay armed; merged, reviewed, green | asserted at the moment of each merge |
| Blockers park only themselves | both blocked issues head the queue; eight others finish |
| Census; auditable outstanding items | `census` in the completion report |
| Renewal failure and safe restart | access ends at expiry, work is kept, the restart asks for the same single repository |

Isolation refusal, missing runtime, over-wide and refused mints, and revocation
were already covered by the #5972, #5849 and #5879 suites; an unenforced egress
policy is covered by `egress_selfcheck_test.ts`. Split successors and
post-release evidence are #5990.

Removing the daily re-check makes the holiday test fail at 104 claims of the
blocked issue, even with three simulated hours between scans. Removing the
abandon's close step, or the sweep's branch update, also fails it.

## Test Plan

- `tests/unattended_holiday_orchestration_5989_test.ts` (2 tests, about 1 s).
- `tests/completion_census_5989_test.ts` (5 tests).
- `tests/coding_failure_ladder_test.ts` and `tests/issue_worker_test.ts`: the
  skip carries its cooldown without stepping the failure ladder.
- Changed base test: `tests/pr_completion_report_command_test.ts` now passes a
  full default configuration, because the command reads its label names, and
  also asserts the census.
