## Summary

The hard-kill report's **Silent before capture** line now uses the host clock as
well as the guest clock. The capture records the newest worker log's modified
time as the host sees it (`lastLogModifiedAt`). The early silent-guest reap
measures silence by that same time. When the host-clock silence and the silence
from the last line's own (guest-written) timestamp are a minute or more apart,
the line gives the host-clock figure first and says the guest's clock disagreed
with the host's.

This PR does not find or fix what wedged the container: that needs the evidence
kept only on GRQ-23. Part of #5674.

## Spec

### Intent and Rationale

- This incident's facts contradict each other unless the two clocks disagreed:
  - The log was reported silent for 40m 28s, and the guest did not answer at
    capture. Even so, the early silent-guest reap (Issue #5161), which needs 15
    minutes of silence and two failed exec probes, never fired.
  - The run lasted about 3h50m, about 40 minutes past the 11400s deadline. That
    is the guest-suspension credit run.sh grants (Issue #5544), and it matches
    the reported silence almost to the second.
- `hardKillSilentFor` subtracted a guest-clock timestamp from the host's capture
  time, while `checkGuestSilence` uses the log file's host-side modified time.
  The report could not show the difference, so a reader could not tell a frozen
  guest from a guest whose clock ran behind.
- Recording the host-side time is the smallest change that decides that question
  for the next incident. It does not change the reap, the watchdog or the early
  check.

### Essential Design Decisions

- `lastLogModifiedAt` is optional in `HardKillEvidence`. Evidence files written
  before this change lack it and are read as before, so
  `HARD_KILL_EVIDENCE_VERSION` stays 1 (the old shape is read, not a bumped
  key). A present but malformed value is rejected by `parseHardKillEvidence`
  with the field's name.
- When the clocks agree within `CLOCK_DISAGREEMENT_SECONDS` (60s), the line is
  unchanged. A log write and its modified time are milliseconds apart, so only a
  real clock difference crosses the threshold.
- A last line with no timestamp still uses the existing "(from the log file's
  modified time)" wording, unchanged.
- The line carries only fixed words and digits, never evidence text, like the
  other public fact lines.
- This changes an evidence format without a diagnosed cause for the wedge. The
  defect it fixes is separate: the report compared two clocks, and that defect
  was reproduced against the base code, so the format change is not a
  speculative fix for the wedge.

### Undiscoverable Facts

- The hard-kill archive exists only on GRQ-23. This run was on another host
  (`VIBE_HOST_ID=Mac-Ultra-M2`, with no `~/logs/hard-kill-archive/`), so the
  run's worker log, guest probes and launch log were not read.
- From the `stSoftwareAU/GRQ-VibeCoder-logs` mirror, the run
  `vibe-mx2q0b7l-6fd0df` worked three issues:
  - NEAT-AI-Forests#153 finished at 03:57.
  - NEAT-AI-core#819 raised NEAT-AI-core#825 at 04:18.
  - GRQ-AutoTrader#7405 ended in `scheduled_release` with `finishedAt` 05:55:01.
    Its callback commit was authored at 06:50:03 but only pushed at 09:34:19, by
    the next container. So the run was cut off seconds after the last logged
    line (06:50:08).
- The run id decodes to a 03:40:44 start, so the reap came about 13800s after
  launch: an 11400s deadline plus about 2400s of suspension credit. Whether the
  guest's wall clock lagged the host (the "silence" being clock skew) or the
  guest froze again after the credit is still unknown. This change makes the
  next report able to tell.

## Evidence

Backend only; no UI file is touched.

```mermaid
flowchart TD
    C[Capture: newest worker log] --> T[lastLogTimestamp: last line's own stamp, guest clock]
    C --> M[lastLogModifiedAt: file modified time, host clock]
    T --> S{Both known and at least 60s apart?}
    M --> S
    S -->|no| A["Silent line as before, e.g. 40m 28s"]
    S -->|yes| B["28s by the log file's modified time (host clock); the last line's own timestamp gives 40m 28s, ..."]
```

Issue numbers this diff cites:

- #5674: Hard kill: container wedged in completion (watchdog)
- #5161: Hard kill: container wedged in setup (watchdog). The early silent-guest
  reap came from that issue and is named in the new doc comments.

## Reproduction

- **symptom** — this incident's facts reported "Silent before capture: 40m 28s"
  from a guest-written timestamp, with no way to see the host's measure of the
  same silence, which the early reap uses
- **status** — `partial` — reason: the regression test was observed failing
  against the unfixed `hardKillSilentFor` (actual `40m 28s`) and passing after
  the fix, using this incident's capture time and last-line timestamp; the hard
  kill itself and whether this guest's clock really lagged were not reproduced,
  because the evidence is only on GRQ-23
- **regression test** —
  `worker/deno/tests/hard_kill_guest_facts_test.ts::hardKillSilentFor reports the host-clock figure when the guest clock disagrees (Issue #5674)`

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — "a container wedged and the launcher watchdog reaped it" —
  evidence: `worker/deno/lib/hard_kill_evidence.ts`,
  `worker/deno/lib/hard_kill_guest_facts.ts`,
  `worker/deno/tests/hard_kill_guest_facts_test.ts` — reviewer: partial —
  reason: the next report can now tell guest clock skew from a frozen guest, but
  the cause of this wedge is still not found or fixed. That needs the run's
  worker log, guest probes and launch log, and they are kept only on GRQ-23 in
  `~/logs/hard-kill-archive/`. This host (`Mac-Ultra-M2`) has no such directory.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — TDD: every outcome of an added branch needs a test — evidence:
  `worker/deno/tests/hard_kill_guest_facts_test.ts` — reason: fixed in this
  diff. `hardKillSilentFor uses the host clock when no log timestamp was read
  (Issue #5674)` pins the host-clock-only result that an `unknown` line
  timestamp with a valid `lastLogModifiedAt` now gives in place of `unknown`.
- **violation** — TDD: every outcome of an added branch needs a test — evidence:
  `worker/deno/tests/hard_kill_guest_facts_test.ts` — reason: fixed in this
  diff. `hardKillSilentFor rejects a modified time later than capture (Issue
  #5674)` pins the `modified > captured` fallback in `hostSilentSeconds`.
- **violation** — DRY: one owner per rule — evidence:
  `worker/deno/lib/hard_kill_evidence.ts` — reason: fixed in this diff. The
  `lastLogModifiedAt` shape is one exported pattern,
  `LAST_LOG_MODIFIED_AT_RE`, used by both `hard_kill_guest_facts.ts` and
  `parseHardKillEvidence` in `hard_kill_report.ts`.
- **violation** — A code change owes a docs change — evidence:
  `docs/TROUBLESHOOTING.md`, `worker/deno/lib/hard_kill_guest_facts.ts`
  (`hardKillSilentFor` doc comment) — reason: fixed in this diff. Both now
  say that when no usable line timestamp was read and the log's modified time
  is known, the line gives the host-clock figure alone, and that a line
  timestamp later than the capture names the disagreement.
- **clean** — Australian English spelling; KISS, with no new dependencies or
  abstractions; the persisted-data change is additive (an optional field, an
  old-shape parse test, the record-shape test updated, no version bump);
  Deno/TypeScript conventions; the parser rejects a malformed value loudly with
  the field's name; tests use realistic incident values, including both sides of
  the 60s boundary.

## Test Plan

- `worker/deno/tests/hard_kill_guest_facts_test.ts`: seven new
  `hardKillSilentFor` tests with this incident's values:
  - the two clocks disagree (red on base, `40m 28s`);
  - the clocks agree, so the line is unchanged;
  - old-shape evidence without the field, so the line is unchanged;
  - the 59s and 60s boundary (60s red on base);
  - a line timestamp later than the capture, with a known modified time (red on
    base, `unknown`) and with an unknown one (`unknown`).
  - no line timestamp read (`unknown`) with a valid modified time gives the
    host figure alone, `28s by the log file's modified time (host clock)` (red
    on base, `unknown`);
  - a modified time later than the capture is ignored: with the incident's
    line timestamp the line stays `40m 28s`, and with an `unknown` line
    timestamp it is `unknown`.
- `worker/deno/tests/hard_kill_evidence_test.ts`: `captureHardKillEvidence`
  records the newest worker log's modified time, not the older log's, and
  records `unknown` for a zero modified time. The existing happy-path expected
  record (`HAPPY_RECORD`) gained the new field: its fixture log's modified time
  is 2000 ms. Every other field it pins is unchanged, so the deep equality still
  guards them.
- `worker/deno/tests/hard_kill_report_test.ts`:
  - `parseHardKillEvidence` accepts an old-shape file and returns no field.
  - It accepts a valid time.
  - It rejects `yesterday` and an impossible date with an error naming
    `lastLogModifiedAt`. The rest of each fixture is otherwise valid.
  - The two-clock Silent line appears through `formatHardKillBody`.
- `worker/deno/tests/container_watchdog_test.ts`: the record-shape test's sorted
  key list adds `lastLogModifiedAt`. The record gains that key by design; every
  other key and assertion is unchanged.
- Targeted run (by the executor): the hard-kill tests in
  `hard_kill_guest_facts_test.ts`, `hard_kill_evidence_test.ts`,
  `hard_kill_report_test.ts`, `hard_kill_facts_backfill_4815_test.ts`,
  `run_core_hard_kill_test.ts` and `run_core_production_deps_hard_kill_test.ts`
  gave 196 passed, 0 failed. `container_watchdog_test.ts` gave 37 passed, 0
  failed (233 in all, re-run after the review fix and the merge of `main`).
- `./quality.sh`: the first run failed only on the `container_watchdog_test.ts`
  key list, which is fixed above. The re-run on the final code head passed:
  "Result: PASSED (with skipped checks)". It skipped config integration (no
  `.config.json`) and checkov (not installed).

Not checked: no live hard kill was staged, and the GRQ-23 archive was not read.
