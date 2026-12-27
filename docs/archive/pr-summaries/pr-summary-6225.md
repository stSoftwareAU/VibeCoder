## Summary

Replaced the previous investigation summary with current access and validation
results. The container wedge remains undiagnosed; no runtime correction or new
regression test is claimed. Existing operator guidance is preserved.

Part of #6225

## Spec

### Intent and Rationale

- Diagnose the reported wedge before changing runtime behaviour. The public
  memory reading and guard summary do not identify the failed operation.
- PRs #6232 and #6251 already delivered troubleshooting guidance; this run
  preserves that work rather than adding another checklist.

### Essential Design Decisions

- Preserve process ownership, PID identity, protected-process and claim-release
  safeguards. There is no confirmed failure premise for changing them.
- Keep the launcher guest-liveness watchdog distinct from the merge-conflict
  queue watchdog. The last logged phase does not identify a blocking command.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@f0c800a135f9 — since
  2026-12-26T22:12:16Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: partially superseded. Read PRs
  #6232 and #6251 and their merge commits through GitHub: they delivered
  guidance, explicitly leaving diagnosis outstanding. The current INTENT.md
  contents API returned HTTP 404; its since-opening commit query was empty.
- The bounded SSH attempt to GRQ-3 exited 255:
  `ssh: Could not resolve hostname grq-3: Temporary failure in name resolution`.
  A depth-five directory search under `/home/vibe`, `/mnt` and `/tmp` found no
  matching archive directory; several directories were permission denied.
  This is an access/search limit, not proof that host evidence is absent.
- The final command, complete guard error, helper failures, boot logs and
  watchdog probes for 26 December 2026, 21:44:23–22:04:24 UTC remain unread.
  No private incident content was inspected or published.
- Graft tools were not exposed, and `rg` was absent. Used bounded searches
  and focused source reads. No delegation or push was performed.

## Evidence

- #6225: Hard kill: container wedged in merge-conflict (watchdog).
- PR #6232 merged as `5e1727bf527ca46021414fb45f26dfd22b236d5f`; PR #6251
  merged as `31e96ceeac7976aa5d613385f62e4b88eb5f8672`. Both change guidance
  and the historical summary, not runtime code.
- Traced `worker/deno/lib/pr_merge_conflict_processor.ts` into
  `worker/deno/lib/merge_conflict_agent.ts::runMergeConflictAgent`, which awaits
  the supplied runner and handles termination and finish-deadline outcomes.
- Read `worker/deno/lib/worker_memory_guard.ts` production wiring and
  `worker/deno/lib/spawn_free_process_tools.ts`: helpers start on a healthy
  memory reading; failed helpers fall back to commands. Read
  `worker/deno/lib/bash_line_helper.ts` answer bounds and
  `worker/deno/lib/memory_guard.ts::killMemoryGuardVictim` identity and tree
  rechecks. None establishes what failed in the incident.
- Read `worker/deno/lib/container_watchdog.ts::reapWedgedContainer` evidence
  capture before reaping, the launcher path in `run.sh`, and the separate
  `worker/deno/lib/merge_conflict_stall_watchdog.ts` queue handling. Read
  “A container that stopped answering (exit 87)” in `docs/TROUBLESHOOTING.md`;
  no behaviour change warrants an operator-guide edit.
- Backend investigation record only; no visual surface changed.

## Reproduction

- **symptom** — container `vibe-coder-48880`, run `vibe-my4w4bto-ce12f8`,
  stopped answering during or after a merge-conflict agent turn and was reaped
  without releasing its claim.
- **status** — `not-run` — reason: private evidence could not be retrieved.
  No incident-specific failing test was observed. Existing tests pass on
  unchanged production code and do not prove a correction to this incident.

## Acceptance Criteria

- **missing** — Hard kill: container wedged in merge-conflict (watchdog) —
  reason: diagnosis, an incident regression and a runtime correction remain
  outstanding; GRQ-3 DNS resolution failed before the private evidence could
  be inspected.

## Test Plan

- No tests added, removed or modified. Existing tests are expected green on
  base; they are unchanged-path validation, not incident reproduction.
- `deno task test:unit` passed: 176 passed, zero failed across
  `worker/deno/tests/spawn_free_memory_guard_6103_test.ts`,
  `worker/deno/tests/worker_memory_guard_5634_test.ts`,
  `worker/deno/tests/memory_guard_5529_test.ts`,
  `worker/deno/tests/container_watchdog_test.ts`,
  `worker/deno/tests/merge_conflict_agent_test.ts` and
  `worker/deno/tests/merge_conflict_stall_watchdog_test.ts`.
- `deno fmt --check`, `deno lint` and `deno check` passed on those six files.
- `timeout 600 ./quality.sh < /dev/null` timed out with exit 124 after
  `release-tag ruleset: PASSED`. Completeness, source targets, Mermaid,
  Markdownlint, Semgrep and Gitleaks also reported passes; config integration
  and Checkov reported skipped. No complete gate pass is claimed.
- `git diff --check` passed.
- `deno task pr-summary-check --base origin/main` with the fetched issue body
  and labels passed: zero blocked gates and zero not checked.
- Not performed: private evidence correlation, incident reproduction, runtime
  correction or push. The original wedge risk remains unresolved.
