# PR Summary — Issue #5660

## Summary

On a split `issue` run, an executor that the advisor resumed with `SendMessage`
was never counted as unfinished. A resumed executor runs in the background, so
an advisor that ended its turn before the executor reported back passed
`hasUnfinishedIssueExecutor` (`worker/deno/lib/issue_executor_enforcement.ts`),
and completion raised the PR with no summary. The guard now holds each
`SendMessage` continuation to an executor as unfinished until the CLI's
`task_notification` for that call reports `status: "completed"`. A refused
resume (`is_error`, or `success: false`) started nothing and is cleared.

A new module-private `ExecutorRoster` recognises continuations. It learns each
executor dispatch's agent id from the stream (`task_started.task_id`, and the
dispatch result's `tool_use_result.agentId`), so a continuation addressed by
that id is recognised as well as one addressed by the `executor` name. The
run-stats `re-tasks issued:` count uses the same roster.

The re-task sentence in `ISSUE_EXECUTOR_SPLIT_INSTRUCTIONS` now says how to
re-task: a fresh foreground `Agent` dispatch, or a `SendMessage` resume followed
by waiting for that executor's report before the turn ends. Closes #5660.

## Spec

### Intent and Rationale

- This is a bug fix to the existing guard, not a new gate. A refusal already
  goes through `UnfinishedIssueExecutorError`, which the execute phase handles
  under #5048: it keeps the work on the branch and retries.
- Recognition has one owner, `ExecutorRoster`, used by both
  `hasUnfinishedIssueExecutor` and `summariseIssueExecutorSplitRun`, so the
  guard and the re-task count cannot disagree on what a re-task is.

### Essential Design Decisions

- Only `status: "completed"` finishes a continuation. Any other status, or no
  notification, leaves it outstanding (fail closed, like a dispatch error).
- A continuation's success acknowledgement (`Resuming agent …`) is not a report.
  Only a refused or failed resume clears it, because no executor started.
- A notification clears only the continuation whose `tool_use_id` it carries. An
  executor's own Bash tasks emit notifications with their own ids, and those do
  not count.
- The prompt keeps both re-task forms. Dropping `SendMessage` would turn every
  re-task into a dispatch and leave `re-tasks issued:` reading 0, the run-stats
  measure `docs/MODEL-AND-CACHING.md` describes. The sentence rewords the
  existing re-task instruction and adds no rule; it agrees with the dispatch
  bullet's "Never end a turn while an executor you dispatched has not returned".

### Undiscoverable Facts

- The stream shapes come from a real worker stream-json log on this host:
  `GRQ-VibeCoder-logs/runs/GRQ-25/2026-11-29/stSoftwareAU-NEAT-AI-core-779-…session.jsonl`.
  In it, a `SendMessage` with `to: "a39e13729e2da952f"` (the agent id, not
  `executor`) was followed by `task_started` with `is_backgrounded: true`, then
  the ack `{"success":true,"message":"Resuming agent a39e137",…}`, and later a
  `task_notification` with the `SendMessage`'s `tool_use_id` and
  `status: "completed"`. System lines carry no `parent_tool_use_id`. That run's
  advisor kept working until the notification arrived. The run the issue reports
  ended its turn first.

## Evidence

Backend-only change: no UI file is touched.

```mermaid
sequenceDiagram
    participant A as Advisor
    participant E as Executor
    participant G as hasUnfinishedIssueExecutor
    A->>E: Agent (foreground), tool_use T1
    E-->>A: tool_result, agentId X
    A->>E: SendMessage to X, tool_use T2
    Note over E: runs in the background
    alt task_notification T2, status completed
        E-->>A: report
        G->>G: T2 cleared, invocation accepted
    else stream ends first
        G->>G: T2 outstanding, UnfinishedIssueExecutorError
    end
```

Docs: `docs/MANAGER-WORKER-CONTRACT.md` (the `ISSUE_EXECUTOR_SPLIT_INSTRUCTIONS`
bullet) now describes the continuation rule and the reworded re-task sentence.
Related existing rules checked for agreement: the dispatch bullet in
`worker/deno/lib/issue_executor_split_prompt.ts` ("Never end a turn while an
executor you dispatched has not returned"), the `issue_executor_split` row in
`docs/CONFIGURATION.md` ("re-tasks a mismatched executor at most twice"), and
the run-stats bullet in `docs/MODEL-AND-CACHING.md` (`- re-tasks issued:`). All
still agree. I applied the reworded sentence to this PR's own diff and found
nothing it would flag.

Issue numbers this diff adds as provenance: #5660: Split issue run: an executor
resumed with `SendMessage` is not counted as unfinished, so the PR is still
raised with no summary (a private fleet PR, after #4599).

## Test Plan

- `worker/deno/tests/issue_executor_enforcement_test.ts`: new tests, with
  fixtures built from the observed stream shapes above:
  - `hasUnfinishedIssueExecutor - a resumed executor that has not reported is unfinished (Issue #5660)`:
    foreground dispatch returns, advisor resumes it by agent id, stream ends →
    `true`. Positive control: the dispatch alone → `false`.
  - `… a resumed executor that reports before the stream ends is finished` →
    `false` (the opposite case the issue asked for).
  - `… another task's notification does not finish a resumed executor`: an
    executor Bash notification with a different `tool_use_id` → `true`.
  - `… a resumed executor that reports failed is unfinished` → `true`.
  - `… a refused resume started no executor and is finished` → `false`, with the
    success-ack control → `true`.
  - `… a continuation to a non-executor agent is not an executor resume`:
    `SendMessage` to a `spec-reviewer`'s agent id → `false`.
  - `split run summary - a re-task addressed by agent id counts, one to a non-executor does not (Issue #5660)`:
    1 dispatch and 1 re-task; 0 re-tasks for the reviewer stream.
  - `split runner - a resumed executor that has not reported is unfinished (Issue #5660)`:
    drives the real `runClaudeWithTimeout` call site with a fake CLI. The
    unfinished stream returns `UnfinishedIssueExecutorError` ("unfinished
    executor"), and the reported stream returns `ok`.
- Existing fixture edited: `splitRunStream()` ended with a `SendMessage` re-task
  (`t6`, `to: "executor"`) that never reported back, which the fixed guard
  correctly treats as unfinished. The fixture models a finished run, so I gave
  `t6` a resume ack and a completed `task_notification`. No assertion changed:
  `claude runner - a split run installs the guard and tallies the stream; a
  key-off run does neither (Issue #2344)`
  still asserts `ok`, and
  `split run summary - counts advisor edits, executor dispatches and re-tasks (Issue #2344)`
  still asserts 1 re-task.
- `worker/deno/tests/issue_prompt_executor_split_2343_test.ts`: the Issue #4599
  foreground test now also asserts the reworded re-task sentence and "a resumed
  executor runs in the background". It failed against the unmodified prompt and
  passes now (10 passed). No existing assertion was changed.
- Red against base: with only `worker/deno/lib/issue_executor_enforcement.ts`
  restored from the base commit,
  `deno task test:unit
  tests/issue_executor_enforcement_test.ts` gave 21
  passed, 6 failed (the six `true`/count/runner cases above). With the fix: 27
  passed, 0 failed.
- `worker/deno/tests/manager_worker_contract_3641_test.ts`: 10 passed after the
  doc edit.
- `./quality.sh < /dev/null` on the final code: exit 0, "Result: PASSED (with
  skipped checks)". The gate itself skipped config integration and checkov.
  `deno tests`, lint, type check, fmt, markdownlint, semgrep and gitleaks
  passed.

## Not done

- No live split run was observed under the fixed guard. The failing run's raw
  stream-json was not available (the issue says so too), so the regression
  fixture rebuilds that sequence from the shapes of a different real run.
