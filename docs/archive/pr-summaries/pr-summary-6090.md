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

- Intent revalidation: clear — reviewed main@aaf9472ab684 — since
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
- **status** — `partial` — reason: the regression tests were observed failing
  against the base-branch `pr_feedback_processor.ts` and
  `hard_kill_guest_facts.ts` (58 passed, 4 failed) and passing on the head (62
  passed, 0 failed), so the `unknown#0` attribution is reproduced and fixed. The
  guest freeze itself was not reproduced: its cause is unknown and the evidence
  is only on GRQ-3.
- **regression test** —
  `worker/deno/tests/pr_feedback_log_attribution_6090_test.ts::processPrFeedback tags the agent turn with the PR so a hard kill names it (Issue #6090)`

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — a container wedged and the launcher watchdog reaped it, so the
  run never released its claim — evidence:
  `worker/deno/tests/pr_feedback_log_attribution_6090_test.ts::processPrFeedback tags the agent turn with the PR so a hard kill names it (Issue #6090)`
  — reviewer: partial — reason: the next PR-feedback hard kill now names its
  PR, gets its worker log archived and keeps its Memory guards fact. What froze
  the guest is not found or fixed, and the unreleased claim is not handled. The
  evidence for the freeze is only in `~/logs/hard-kill-archive/` on GRQ-3, and
  this container cannot read it.

## Test Plan

- New `worker/deno/tests/pr_feedback_log_attribution_6090_test.ts`. It uses the
  real `createLogger`, so `attributeToSlot` runs, and the real
  `processPrFeedback`, reaching the agent turn through a stub agent:
  - `processPrFeedback tags the agent turn with the PR so a hard kill names it
    (Issue #6090)`:
    after an async continuation the stub agent logs an
    `[agent-progress] pr_feedback:` line, the form production logs. The test
    asserts that line and the `Processing PR feedback` line start with
    `[pr stSoftwareAU/GRQ-AutoTrader#9314]`. Evidence built from the tail at
    that moment gives `hardKillTerminalRun` repo `stSoftwareAU/GRQ-AutoTrader`,
    issue `9314` and phase `pr-feedback`.
  - `a line logged after processPrFeedback returns carries no PR tag (Issue
    #6090)`:
    a line logged after the pass ends in exactly `] INFO: next cycle`, with no
    `[pr` tag. Its positive control asserts that at least one line during the
    pass carried the tag.
  - `a memory-guard line logged during processPrFeedback still counts in the
    hard-kill report (Issue #6090)`:
    the stub agent logs a `[GUEST_MEMORY_FLOOR]` warning (built by
    `guestMemoryFloorReason`) through the real logger. The test asserts the line
    carries the `[pr …]` tag and that `hardKillMemoryGuards` reports the guest
    memory floor stopping the agent, not `none logged in the log tail`.
- New case in `worker/deno/tests/hard_kill_guest_facts_test.ts`:
  `a guard line
  under a PR-feedback pass's [pr …] tag counts; a quoted one does not (Issue
  #6090)`.
  A `[pr o/r#9] Memory guard could not kill …` line counts. A quoted marker, an
  agent-progress line and a `[prx …]` tag do not.
- Red/green on the final head: with the base-branch `pr_feedback_processor.ts`
  and `hard_kill_guest_facts.ts` restored, the two test files gave 58 passed, 4
  failed (all four tests above). On the head: 62 passed, 0 failed.
- No existing test was edited.
- The 31 test files that call `processPrFeedback` or touch the slot context,
  plus the logger, callback-doc, hard-kill and slot-pool tests: 478 passed, 0
  failed.
- Full `deno task test:unit` on the head: 40254 passed, 1 failed, 8 ignored
  (15m18s). The one failure is the live probe
  `Issue #5849 (live, optional):
  the credential files mounted in the running container belong to the coding
  agent's account`
  (`PermissionDenied … lstat
  '/home/vibe/.vibe-coder/credentials/gh'`). It
  only runs inside an agent container, does not touch this diff, and is tracked
  by open issues #6082 and #6099.
- `deno fmt --check`, `deno lint` and `deno check` were clean on the five
  changed source and test files.

<!-- vibe-quality-gate-skipped reason="./quality.sh runs the whole test suite sequentially inside the container, longer than the run budget left; the full parallel test:unit run was done instead (40254 passed, 1 failed: the agent-container-only live probe tracked by #6082)" -->

Not checked: the guest freeze's cause; whether CI-fix and merge-conflict passes
need the same tag (#6103 tracks the merge-conflict hard kill); the full
`./quality.sh` gate. The branch checkout, fetch and pull lines are logged in
`run_core_production_deps.ts` before `processPrFeedback` is called, so they
carry no tag.
