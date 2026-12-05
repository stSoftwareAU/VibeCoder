## Summary

A watchdog reap that follows a guest-suspension credit (Issue #5544) now says
so. `run.sh` adds `, <n>s of it credited for guest suspension` to the deadline
reason when it extended the deadline, and the filed issue's **Reason** line
becomes "The launcher's watchdog deadline expired after <n>s of guest suspension
was credited back to it (Issue #5544)." An uncredited deadline reap reads
exactly as before.

This PR does not find or fix what wedged the container: that needs the evidence
kept only in GRQ-23's `~/logs/hard-kill-archive/`, which this container cannot
read. Part of #5674.

## Spec

### Intent and Rationale

- In this incident the reap came about 2400s after the 11400s deadline, which is
  the suspension credit, and the reported silence (40m 28s) matched it. The
  filed report still said only "deadline expired", so a reader could not tell
  the deadline had been extended, or by how much.
- `run.sh` already wrote the extended deadline into the evidence reason, but
  `publicReason` in `worker/deno/lib/hard_kill_report.ts` dropped it. Recording
  the credited seconds is the smallest change that puts this confounder in the
  next report. It does not change the reap, the credit or the early check.

### Essential Design Decisions

- The reason is still validated by a strict, anchored regex
  (`CREDITED_DEADLINE_REASON`), and only its digits reach the public line.
  Anything appended after "suspension" is rejected.
- The failure-class signature does not change, so dedup of filed hard-kill
  issues is unaffected.
- The evidence format keeps `HARD_KILL_EVIDENCE_VERSION`. Old evidence (no
  credit wording) still parses and publishes the old line.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@88e3a904696e — since
  2026-11-30T09:34:08Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classified **actionable**.
- PR #5683 (merged) delivered an earlier part: the host-clock figure on the
  **Silent before capture** line.
- From the `stSoftwareAU/GRQ-VibeCoder-logs` mirror, for GRQ-AutoTrader#7405 in
  run `vibe-mx2q0b7l-6fd0df`:
  - The worker dispatched its post-run callbacks at 05:55:01 (`finishedAt`;
    category `scheduled_release`), but the `always` callback's record is dated
    06:50:03 (commit `f75f41d9a4`).
  - On the run's other issues that gap was 7 to 9 seconds.
  - Hooks are bounded at 60s by default, so most of that hour is either
    suspension or a wait before the hooks ran. The worker log is archived on
    failure only, so the mirror cannot say which.
- The `~/logs/hard-kill-archive/` this container can read holds only three older
  `.facts.json` files. None is for `vibe-coder-40620` or run
  `vibe-mx2q0b7l-6fd0df`, so the worker log, guest probes and launch log for
  this incident were not read.

## Evidence

Backend and launcher only; no UI file is touched.

```mermaid
flowchart TD
    D[Deadline passes, client alive] --> U{Guest uptime below elapsed by at least the minimum?}
    U -->|yes| C[Credit n seconds, extend deadline, keep waiting]
    C --> D
    U -->|no| R{Any credit given?}
    R -->|no| A["reason: the launcher's Ds watchdog deadline expired"]
    R -->|yes| B["reason: ... expired, ns of it credited for guest suspension"]
    A --> P1["Reason: The launcher's watchdog deadline expired."]
    B --> P2["Reason: ... expired after ns of guest suspension was credited back to it"]
```

Issue numbers this diff cites:

- #5674: Hard kill: container wedged in completion (watchdog)
- #5544: the watchdog's guest-suspension credit, already cited by the code
  around the change.

## Reproduction

- **symptom** — the filed report read "**Reason:** The launcher's watchdog
  deadline expired." for a reap that came about 2400s after the deadline, hiding
  the suspension credit that extended it
- **status** — `partial` — reason: the regression tests were observed failing
  against the unfixed code and passing after the fix (see Test Plan), but the
  hard kill itself and the cause of the wedge were not reproduced, because the
  evidence is only on GRQ-23's host archive
- **regression test** —
  `worker/deno/tests/hard_kill_report_test.ts::Issue #5674: a credited deadline reason parses and publishes the credit`

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — "a container wedged and the launcher watchdog reaped it" —
  evidence: `run.sh`, `worker/deno/lib/hard_kill_report.ts`,
  `worker/deno/tests/hard_kill_report_test.ts::Issue #5674: a credited deadline reason parses and publishes the credit`
  — reviewer: partial — reason: the next report now names the guest-suspension
  credit, but what wedged `vibe-coder-40620` in completion is still not found or
  fixed; that needs the worker log, guest probes and launch log on GRQ-23's
  `~/logs/hard-kill-archive/`, which this container cannot read (it holds only
  three older `.facts.json` files, none for this container or run).

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — Australian spelling; KISS (three-line `run.sh` append, decision
  kept in Deno); DRY (`CREDITED_DEADLINE_REASON` defined once, used by both
  `publicReason` and the parser); untrusted-string handling (anchored, bounded
  regex, only captured digits published); TDD (positive, evasion and `run.sh`
  integration tests); Deno/TS conventions; docs updated in
  `docs/TROUBLESHOOTING.md`.

## Test Plan

- `worker/deno/tests/hard_kill_report_test.ts`:
  - Added "Issue #5674: a credited deadline reason parses and publishes the
    credit". It asserts the published line, and that the failure class equals
    the uncredited control's.
  - Added "Issue #5674: a credited deadline reason with trailing text is
    rejected". This one already passed on base, because the old validator also
    refuses that string. It pins the refusal.
  - Red on base: `82 passed | 1 failed`
    (`hard-kill evidence field "reason" has
    an invalid shape`). After the
    fix: `83 passed | 0 failed`.
- `worker/deno/tests/run_sh_launcher_test.ts`:
  - "run.sh - a guest suspended for ever is still reaped after one extra
    deadline (Issue #5544)" now expects
    `the launcher's 8s watchdog deadline
    expired, 4s of it credited for guest suspension`.
    Its config credits 4s, so the old expectation is intentionally changed by
    this issue.
  - The uncredited tests (`6s watchdog deadline expired`) are unchanged and
    still pin the old wording when nothing was credited.
  - `deno test -A tests/run_sh_launcher_test.ts --filter 5544`: red on base
    (`4 passed | 1 failed`), green after (`5 passed | 0 failed`).
- `deno fmt`, `deno lint` and `shellcheck run.sh` ran clean on the changed
  files.
- `./quality.sh < /dev/null` on the head: exit 0,
  `Result: PASSED (with
  skipped checks)`. Every stage passed except two that
  were skipped in this container: config integration (no `.config.json`) and
  checkov (no checkov binary or image; the CI checkov job still runs it).
