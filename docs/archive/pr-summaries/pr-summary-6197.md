## Summary

Recover a stuck Apple runtime client after its guest has exited successfully,
using the existing launcher reaper after a 60-second shutdown grace and failed
exec probes. Report this as `runtime-shutdown` rather than attributing it to a
completed verifier or cycle summary. Closes #6197.

## Spec

### Intent and Rationale

- The archived guest completed its work and exited with status 0. Waiting for
  the ordinary 900-second silent-guest threshold delayed reclaiming the host.
- Reuse `checkGuestSilence` and `reapWedgedContainer`; no verifier, completion
  gate, launcher scheduling or process-selection policy is replaced.

### Essential Design Decisions

- The shorter path requires Apple boot-log lifecycle output for the named
  container, a successful exit at or after the worker log's modified time and at
  least 60 seconds before the check, two failed exec probes, a second boot read
  confirming exit, and a final fresh log listing. The latest recognised
  lifecycle event must be a qualifying successful exit; a later start or nonzero
  exit prevents shorter recovery. Unrecognised, oversized or unavailable boot
  output does not authorise the shorter threshold. Ordinary silence recovery
  remains available when exit reconfirmation fails, provided both the original
  and fresh silence checks qualify; it uses the ordinary silence reason. Setting
  its threshold to 0 disables both paths.
- Boot reads cost up to 30 seconds each, within the launcher's existing
  remaining-deadline bound. The next scheduled check, probe bounds, evidence
  capture and reaper grace still determine total recovery time.
- Reuse the existing marker, bounded evidence capture, container-name check,
  runtime/client/helper cleanup and survivor reporting. No persisted field or
  cache shape changes. The new reason is fixed worker text; public reports never
  include the boot output. Persisted-evidence validation accepts exactly that
  reason for watchdog records, retaining rejection of quoted, appended,
  arbitrary and pre-launch variants.
- A runtime shutdown workaround is supported by the observed exit. There is no
  evidence for changing verifier execution, reducing the ordinary silence
  threshold, or blaming host pressure for an out-of-memory failure.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@f7f5d575b116 — since
  2026-12-25T19:17:50Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: actionable. The current default head
  was independently checked and unchanged; no existing delivery was found.
- Authorised local archive: GRQ-25, run `vibe-my1xsq33-02dbbf`, container
  `vibe-coder-23813`. Both verifier checkouts were released (20:50:17Z and
  20:57:21Z), the cycle summary completed at 21:04:05Z, and the worker logged
  normal exit at 21:04:06Z on 24 December 2026. The final agent tool was a file
  write; private content is omitted. The VM recorded successful managed-process
  exit at 21:04:07.573Z.
- Capture at 21:23:12.332Z found failed guest probes, high host memory pressure
  and 103.2 GiB free disk. Boot-time memory warnings and pressure do not prove
  what stalled the runtime client. The recorded reason confirms that early
  silence recovery ran; the deployed worker revision `8af3d389c8d1` defines 900
  seconds and two probes, verified through GitHub. The archive does not identify
  the exact launcher revision.

## Evidence

Backend/CLI only. The sanitised VM lifecycle lines in
`worker/deno/tests/container_reap_command_test.ts` come from the archived boot
output. Raw worker logs and transcripts remain outside the committed tree.

```mermaid
flowchart TD
    C[Scheduled launcher check] --> E{Fresh successful Apple guest exit?}
    E -->|yes| G[60-second shutdown grace]
    E -->|no| S[Configured silence threshold]
    G --> P[Two failed exec probes]
    S --> P
    P --> B[Reconfirm exit for shutdown path]
    B --> L[Check logging has not resumed]
    L --> R[Existing evidence capture and reaper]
    R --> D[Fixed runtime-shutdown reason for exit recovery]
```

Source trace: `worker/deno/lib/pre_pr_verifier.ts` releases its disposable
checkout; `worker/deno/lib/phases/completion_phase.ts` proceeds through the
completion gates. `run.sh::watchdog_reap_on_deadline` calls `container-reap`
while its runtime client remains alive. The correction belongs in that command's
existing decision path, not the completed verifier.

Issues cited as provenance:

- #6197: Hard kill: container wedged in cycle-end-summary (watchdog).
- #5161: Hard kill: container wedged in setup (watchdog).

## Reproduction

- **symptom** — a host runtime client remained stuck after successful guest
  exit; the silent-guest watchdog recovered it about 19 minutes later and
  attributed the incident to earlier completed work.
- **status** — `partial` — reason: the deterministic recovery and reporting
  regressions failed against base production code and pass on this branch; the
  native Apple runtime stall itself was not recreated in this Linux container,
  and its internal cause remains unknown.
- **regression test** —
  `worker/deno/tests/container_reap_command_test.ts::container-reap recovers a stuck client after the guest exited successfully (Issue #6197)`.

## Test Plan

- Added the command regression above using the existing process/runtime seams
  and clock. It checks the completed reap, marker and cause, and that the
  bystander container and process survive. An injected environment reader avoids
  mutating process-wide state.
- Added
  `worker/deno/tests/guest_silence_watch_test.ts::successful guest exit shortens recovery only with fresh Apple lifecycle evidence (Issue #6197)`:
  25 deterministic cases cover acceptance and the grace boundary; absent, stale,
  future, nonzero, quoted, oversized and unavailable exit evidence; wrong
  container; Docker application output; disabled recovery; responsive probes;
  restarts; unavailable fresh listing; and logging resumed during probes or the
  final boot read; failed exit reconfirmation above, at and below the ordinary
  threshold; and resumed logging during that fallback. The successful exit case
  is the allowed control for the negative cases.
- Added
  `worker/deno/tests/hard_kill_report_test.ts::a stuck runtime after successful guest exit names shutdown rather than the verifier (Issue #6197)`:
  persisted pending-file reporting and recurrence, fixed signature, terminal
  callback phase, last step and public cause; secret exclusion; exact-reason
  round-trip validation and quoted, appended, arbitrary and pre-launch rejection
  controls. This exercises parsing before filing and deduplication.
- Added a persisted archive regression in
  `worker/deno/tests/hard_kill_facts_backfill_4815_test.ts` proving successful
  facts backfill under `runtime-shutdown` with the public reason and last step.
- Added three command-level cases in `container_reap_command_test.ts` for
  unavailable exit reconfirmation: ordinary silence still reaps with the
  ordinary reason; below-threshold silence and resumed logging leave the
  container running without a marker or evidence file.
- Initial implementation validation, before this retry: base production restored
  with the new tests and doubles retained: 103 passed, 3 failed (2 failed
  steps). The failed positive cases demonstrate missing early recovery and
  incorrect attribution. Restored branch code: the three edited suites plus
  existing `worker/deno/tests/guest_silence_replay_4815_test.ts` and
  `worker/deno/tests/container_watchdog_test.ts` passed: 151 tests, 21 steps.
- Removed the new mock probe-count assertion; recovery outcomes, public detail
  and the second-probe-answers control remain. The new route keeps the existing
  name validation, evidence-before-kill ordering, client/helper selection,
  survivor checks and launcher fallback; no reaper guard is excluded. Existing
  watchdog tests cover responsive guests and unrelated process selection. No
  existing test fixture needed a new precondition.
- Retry regressions against the pre-fix head: 1 passed (25 steps), 4 failed (3
  steps). Failures covered pending reporting, archive backfill, ordinary
  recovery at/above the threshold and the command caller. After the fix the six
  focused suites passed: 166 tests, 28 steps. Type checking is included in that
  test run.
- Targeted Deno type checks, lint and formatting passed.
  `deno task
  check:manifests` passed: 958 tests, 1 ignored.
- Before this verifier retry, `timeout 900 ./quality.sh < /dev/null` passed
  (exit 0): full Deno tests (562.3 seconds), type check, lint, format,
  completeness, Mermaid, Markdown, semgrep and gitleaks. Config integration was
  skipped because `.config.json` was unavailable; Checkov was skipped because
  neither its pinned binary nor a cached pinned image was available. These are
  unrun, not passed scans.
- Before this retry, `deno task pr-summary-check --base main` with the saved
  issue body and bug label passed: 0 blocked, 0 not checked. Markdown lint on
  the retry documentation passed with 0 issues.

## Merge verification

The initial pre-PR verifier found persisted-reason validation, ordinary-silence
fallback and mock-count assertion defects, including their reporting and command
callers. This retry fixes them with the regressions above. CI, the worker's
quality-gate rerun and independent re-verification of this retry are pending.

Not checked: a native Apple runtime replay, the exact deployed launcher
revision, the vendor runtime's internal shutdown cause, config integration and
Checkov. Clock disagreement or changed boot-log syntax falls back to ordinary
silence recovery.
