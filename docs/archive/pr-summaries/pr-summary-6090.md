## Summary

Each PR-feedback pass now runs under the worker's log-attribution context, so
every log line it writes, the agent turn included, starts with
`[pr owner/repo#N]`. For this hard kill, the report could not find any
`owner/repo#N` in the log tail of the frozen PR-feedback run. So the `failure`
and `always` callbacks went out as `unknown#0`, and the logs archiver kept no
worker log and no transcript for the run. The evidence for the cause never left
GRQ-3.

With the tag, the next kill during a PR-feedback pass sends its callbacks with
the PR's repository and number. The archiver's tag match then keeps that run's
worker log. The hard-kill report's **Memory guards** fact now accepts the
`[pr …]` tag as well as `[sN …]`. Without that change, a guard action logged
during the pass would be reported as "none logged in the log tail".

This PR still does not find or fix what froze the guest. That evidence is only
in GRQ-3's `~/logs/hard-kill-archive/`, and this container cannot read it.

Part of #6090.

## Spec

### Intent and Rationale

- `hardKillSource` (`worker/deno/lib/hard_kill_report.ts`) takes the last
  `owner/repo#N` in the evidence's log tail. PR feedback logs
  `Processing PR feedback {"repo":…,"prNumber":…}` and untagged
  `[agent-progress] pr_feedback:` lines, so nothing matched.
- Issue slots already tag their lines through `runInSlotContext`
  (`worker/deno/lib/slot_context.ts`), and the logger stamps the tag on every
  line. Reusing that context means no new mechanism, and every line in the
  pass's async chain is covered.

### Essential Design Decisions

- The wrap is in the exported `processPrFeedback`
  (`worker/deno/lib/pr_feedback_processor.ts`). Both the production handler and
  the CLI command call it. The existing body is now `processPrFeedbackInContext`
  and is otherwise unchanged.
- The tag id is `pr`. The archiver's tag pattern accepts any id made of
  `[A-Za-z0-9_-]+`.
- `hardKillMemoryGuards` (`worker/deno/lib/hard_kill_guest_facts.ts`) only reads
  a guard marker directly after the level or after one slot tag. Its
  `SLOT_TAG_RE` accepted only `[a-z]\d{1,3}`, so `[pr …]` hid every per-run
  guard line logged during the pass. The agent runner logs through the pass's
  logger. The pattern is now `^\[(?:[a-z]\d{1,3}|pr)(?: [^\]\n]{1,200})?\]`,
  with the same bounds. A marker quoted mid-message, or inside an agent-progress
  line, still does not count.
- `hardKillSource` and the evidence format are unchanged, so no persisted shape
  changes.
- CI-fix and merge-conflict passes are not tagged here. #6103 tracks the
  merge-conflict hard kill separately.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@1c47f05773ad — since
  2026-12-22T09:11:50Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classified **actionable**. PR #6098 merged earlier as
  `Part of #6090`. It added per-minute liveness ticks to agent-backed priority
  handlers.
- The `stSoftwareAU/GRQ-VibeCoder-logs` record
  `runs/GRQ-3/2026-12-22/unknown-0-vibe-mxyfrw49-fd1553.metadata.json` has
  `"repository": "unknown"`, `"issueNumber": 0`, and this
  `workerLog.absentReason`: "no worker log lines tagged unknown#0, and no serial
  'Processing issue unknown#0' line, were found". Older hard kills on GRQ-25 and
  GRQ-23 have the same `unknown-0` records.
- The archiver is `callbacks/always.sh` and `grq_worker_log_excerpt` in
  `callbacks/lib/common.sh` in `stSoftwareAU/GRQ-VibeCoder`. It keeps lines that
  match `^\[<date> …\] <LEVEL>: \[[A-Za-z0-9_-]+ <repository>#<issue>\]`. I read
  that pattern from the repository's default branch in this run.

## Evidence

Backend only; no UI file is touched.

```mermaid
flowchart TD
    P["processPrFeedback(repo, PR)"] --> C["runInSlotContext: slotId pr"]
    C --> L["every log line: [pr owner/repo#N] …, agent-progress included"]
    L -. guest freezes; launcher captures the log tail .-> E[hard-kill evidence]
    E --> S["hardKillSource: owner/repo#N (was unknown#0)"]
    E --> G["hardKillMemoryGuards: guard lines under [pr …] still count"]
    S --> CB["failure + always callbacks with the PR"]
    CB --> A["always.sh keeps the [pr owner/repo#N] lines"]
```

Issues cited in the diff:

- #6090: Hard kill: container wedged in pr-feedback (watchdog)

## Reproduction

- **symptom** — after a guest froze during a PR-feedback agent turn, the
  hard-kill callback went out as `unknown#0`, so the run's worker log was not
  archived
- **status** — `partial` — reason: I watched the regression test fail on the
  base-branch `pr_feedback_processor.ts` (0 passed, 2 failed: the agent-progress
  line had no tag, and the evidence resolved to `unknown#0`) and pass after the
  fix. I did not reproduce the guest freeze itself. Its cause is unknown, and
  the evidence is only on GRQ-3.
- **regression test** —
  `worker/deno/tests/pr_feedback_log_attribution_6090_test.ts::processPrFeedback tags the agent turn with the PR so a hard kill names it (Issue #6090)`

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — a container wedged and the launcher watchdog reaped it, so the
  run never released its claim — evidence:
  `worker/deno/tests/pr_feedback_log_attribution_6090_test.ts::processPrFeedback tags the agent turn with the PR so a hard kill names it (Issue #6090)`,
  `worker/deno/tests/pr_feedback_log_attribution_6090_test.ts::a memory-guard line logged during processPrFeedback still counts in the hard-kill report (Issue #6090)`
  — reviewer: partial — reason: the next PR-feedback hard kill names its PR and
  gets its worker log archived, with its Memory guards fact intact. Nothing here
  stops a guest from wedging or finds why it froze: the cause is only in
  `~/logs/hard-kill-archive/` on GRQ-3, and the archived record for this run has
  no session log and no worker log.

## Test Plan

- New `worker/deno/tests/pr_feedback_log_attribution_6090_test.ts`. It uses the
  real `createLogger`, so `attributeToSlot` runs, and the real
  `processPrFeedback`, reaching the agent turn through a stub agent:
  - **Agent turn tagged:** after an async continuation, the stub agent logs an
    `[agent-progress] pr_feedback:` line (the form production logs). The test
    asserts that line and the `Processing PR feedback` line start with
    `[pr stSoftwareAU/GRQ-AutoTrader#9314]`. Evidence built from the tail at
    that moment gives `hardKillTerminalRun` repo `stSoftwareAU/GRQ-AutoTrader`,
    issue `9314` and phase `pr-feedback`.
  - **No leak:** a line logged after the pass returns ends in exactly
    `] INFO: next cycle`, with no `[pr` tag. The positive control asserts that
    at least one line during the pass carried the tag.
  - On the base-branch processor, these first two tests failed (0 passed, 2
    failed). After the fix, both pass.
  - **Memory guard under the tag:** the stub agent logs a `[GUEST_MEMORY_FLOOR]`
    warning (built by `guestMemoryFloorReason`) through the real logger. The
    test asserts the line carries the `[pr …]` tag, and that
    `hardKillMemoryGuards` on the tail reports
    `guest memory floor stopped
    the agent`. With the old `SLOT_TAG_RE` this
    test failed, reporting `none logged in the log tail`.
- New case in
  `worker/deno/tests/hard_kill_guest_facts_test.ts::a guard line
  under a PR-feedback pass's [pr …] tag counts; a quoted one does not (Issue
  #6090)`.
  A `[pr o/r#9] Memory guard could not kill …` line counts. A quoted marker, an
  agent-progress line and a `[prx …]` tag do not. It failed with the old pattern
  and passes now.
- No existing test was edited.
- `deno task test:unit` on 69 test files: every `pr_feedback*`, `slot_context*`
  and `hard_kill*` test, plus every test importing `pr_feedback_processor.ts` or
  `slot_context.ts`. Result: 958 passed, 0 failed. `deno fmt --check`,
  `deno lint` and `deno check` were clean on the changed files.
- After the `SLOT_TAG_RE` change: every `hard_kill*` and `pr_feedback*` test (47
  files), 542 passed, 0 failed. Every test importing `hard_kill_guest_facts.ts`
  or `slot_context.ts`, 136 passed, 0 failed. `deno fmt`, `deno lint` and
  `deno check` were clean on the three changed files.
- `./quality.sh` was stopped at my 900 s `timeout`, part-way through the
  `deno tests` stage. Every stage before it passed: completeness checks, source
  targets, mermaid, markdownlint, semgrep, gitleaks, the chokepoint and hygiene
  checks, and the release-tag ruleset. Config integration and checkov were
  skipped as usual. The rest of the gate (deno tests, lint, type check, fmt) did
  not complete in this run.

<!-- vibe-quality-gate-skipped reason="./quality.sh exceeded the 900s bound in the deno tests stage; earlier stages passed and the targeted 69-file test run passed" -->

Not checked: the guest freeze's cause; whether CI-fix and merge-conflict passes
need the same tag (#6103); the full `deno tests` stage. The branch checkout,
fetch and pull lines are logged in `run_core_production_deps.ts` before
`processPrFeedback` is called, so they carry no tag. While cleaning up scratch
files, a `rm -f /tmp/grq-*` also matched plain files in `/tmp` with that prefix
that may belong to other runs. Directories were left alone.
