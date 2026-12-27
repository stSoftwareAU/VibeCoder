## Summary

Added a timestamped evidence checklist to the hard-kill operator guide and
replaced the earlier investigation summary with this run's findings. The runtime
wedge remains undiagnosed; no production behaviour changed.

Part of #6225

## Spec

### Intent and Rationale

- Preserve PR #6232's troubleshooting guidance and distinguish reported facts
  from evidence inspected during this run.
- A memory reading of 198 MiB does not identify the blocking command or prove
  why the guard could not act. A speculative replacement of the existing
  spawn-free helpers would not establish a fix.

### Essential Design Decisions

- Keep PID identity checks, process-tree ownership, protected agent processes
  and claim-release behaviour unchanged until a failure premise is confirmed.
- No new regression test: without the final command and full guard error, there
  is no evidence-backed failing scenario to encode.
- The launcher container-liveness watchdog and merge-conflict queue stall
  watchdog are distinct; a last logged phase does not locate the fault.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@b893a18da97c — since
  2026-12-26T22:12:16Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: partially superseded. PR #6232,
  merged as `5e1727bf527ca46021414fb45f26dfd22b236d5f`, delivered investigation
  guidance but explicitly left the runtime cause unverified. Read its merge
  commit and PR through `gh`; the current main tip contains it. The INTENT.md
  contents API returned HTTP 404; the since-opening commit query for that path
  was empty.
- This run's bounded SSH attempt to GRQ-3 exited 255:
  `ssh: Could not resolve hostname grq-3: Temporary failure in name resolution`.
  No matching hard-kill archive or incident transcript was found in the local
  locations searched. Local worker and launcher logs searched for the run id
  returned no match. This is an access/search limit, not proof of absence on
  GRQ-3; the prior summary's private metadata claims were not reverified. The
  completion-retry executor repeated the bounded SSH attempt with the same DNS
  failure. Its searches found no hard-kill archive directory under `/home/vibe`,
  `/mnt` or `/tmp` through depth five, or matching incident transcript in the
  local log/session locations searched. A later launcher summary quoting this
  issue is not incident evidence.
- Missing for 26 December 2026, 21:44:23–22:04:24 UTC: final agent command,
  complete memory-guard error, helper availability/fallback results, boot logs
  and detailed guest-probe results. The guide's table contains public issue
  facts only. No private incident evidence was inspected or published.
- Graft tools were not exposed in this execution environment; `rg` was also
  absent. Used bounded file searches and direct source reads instead.

## Evidence

- #6225: Hard kill: container wedged in merge-conflict (watchdog).
- Read `worker/deno/lib/pr_merge_conflict_processor.ts`'s ordinary agent call
  into `worker/deno/lib/merge_conflict_agent.ts::runMergeConflictAgent`, which
  awaits the supplied agent runner and handles terminated/deadline outcomes.
  This trace does not establish which command was last run in the incident.
- Read `worker/deno/lib/worker_memory_guard.ts` production wiring,
  `worker/deno/lib/spawn_free_process_tools.ts` and
  `worker/deno/lib/bash_line_helper.ts`: existing helpers list processes, read
  start tokens and signal; failures can fall back to subprocesses.
  `worker/deno/lib/memory_guard.ts::killMemoryGuardVictim` rechecks membership
  and both identities before signalling. Helper failure in this incident could
  not be verified.
- Backend/operator documentation only; no visual surface changed.
- Read and updated `docs/TROUBLESHOOTING.md`, “A container that stopped
  answering (exit 87)”, with the public correlation table. This summary is the
  only other changed file.

## Reproduction

- **symptom** — container `vibe-coder-48880` stopped answering during or after a
  merge-conflict agent turn and the launcher reaped it without claim release.
- **status** — `not-run` — reason: private incident evidence could not be
  retrieved. No failing regression was observed and no runtime fix is claimed.
  Existing tests pass on unchanged base production code.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **missing** — Hard kill: container wedged in merge-conflict (watchdog) —
  reviewer: missing — reason: the independent Spec reviewer confirmed the diff
  adds investigation guidance only; the runtime cause, deterministic
  reproduction and correction remain outstanding. The executor could not
  retrieve the last command, full guard failure or guest probes from GRQ-3.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Name the manual section read and the documentation updated —
  evidence: `docs/archive/pr-summaries/pr-summary-6225.md` Evidence section —
  reason: fixed in this diff
- **violation** — Keep delegation evidence accurate — evidence:
  `docs/archive/pr-summaries/pr-summary-6225.md` Test Plan — reason: fixed in
  this diff
- **clean** — Standards re-review confirmed both corrections and found no
  remaining material breaches in the scoped operator guidance, Australian
  English, public/private evidence separation or truthful missing criterion.

## Test Plan

- No tests added, removed or modified. Existing tests were expected green on
  base and do not reproduce the original incident.
- `deno task test:unit` with stdin redirected from `/dev/null`: 176 passed, zero
  failed across `worker/deno/tests/spawn_free_memory_guard_6103_test.ts`,
  `worker/deno/tests/worker_memory_guard_5634_test.ts`,
  `worker/deno/tests/memory_guard_5529_test.ts`,
  `worker/deno/tests/container_watchdog_test.ts`,
  `worker/deno/tests/merge_conflict_agent_test.ts` and
  `worker/deno/tests/merge_conflict_stall_watchdog_test.ts`. Repeated during
  completion retry: 176 passed, zero failed. These are unchanged-path checks,
  not a reproduction of the reported incident.
- `deno fmt --check`, `deno lint` and `deno check` on the same six test files:
  passed. No TypeScript changed.
- `git diff --check`: passed.
- `timeout 600 ./quality.sh < /dev/null`: timed out, exit 124. Last reported
  stage: `release-tag ruleset: PASSED`. Completeness, source targets, Mermaid,
  Markdownlint, Semgrep and Gitleaks also reported passes; config integration
  and Checkov reported skipped. No complete gate pass is claimed.
- `deno task pr-summary-check --base origin/main` with the saved issue body and
  labels: passed, zero blocked gates and zero not checked.
- Completion retry dispatched an executor, an independent Spec reviewer and an
  independent Standards reviewer. The executor found no evidence-backed runtime
  fix; the Spec verdict is missing. No code or tests changed.
- Completion-retry validation: Markdownlint passed; the summary was formatted
  with `deno fmt`; `git diff --check` passed. Re-ran `pr-summary-check` against
  `origin/main` with the fetched issue body and labels: zero blocked gates and
  zero not checked. This validates the summary, not the missing runtime fix.
- Not performed: private evidence inspection, incident reproduction or runtime
  correction. No push was assigned or performed. The full quality-gate and
  summary-check results above were recorded before this completion retry.
