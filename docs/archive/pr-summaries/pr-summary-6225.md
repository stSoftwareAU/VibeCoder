## Summary

Recorded fresh evidence-access checks and validation. The branch still changes
only this incident summary; no runtime fix or incident regression is delivered.
PRs #6232 and #6251 already supplied the operator guidance, which is preserved.

Part of #6225

## Spec

### Intent and Rationale

- Establish the failed operation before changing runtime behaviour. The public
  198 MiB reading does not distinguish guest exhaustion, a blocked guard
  operation or a runtime failure.

### Essential Design Decisions

- Preserve process ownership, PID identity checks, protected processes and
  claim-release safeguards until an incident-specific failure is established.
- Keep container liveness separate from the merge-conflict queue watchdog.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@e36cdcabaead — since
  2026-12-26T22:12:16Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: partially superseded. Read PRs #6232
  and #6251 and their merge commits through GitHub: operator guidance is
  delivered; diagnosis and runtime correction remain actionable. The current
  INTENT.md contents API returned HTTP 404, and its since-opening commit query
  returned no entries.
- Fresh bounded SSH to GRQ-3 exited 255:
  `ssh: Could not resolve hostname grq-3: Temporary failure in name resolution`.
  A depth-four search under `/home`, `/opt`, `/var` and `/tmp` found no
  accessible hard-kill archive directory; the search had unreadable paths. The
  configured `fleet_run_archive` is unset. These are access limits, not evidence
  that the GRQ-3 archive is empty.
- Searched mounted worker, launcher, core, self-heal and node log files,
  including compressed worker logs, for the exact run and container IDs. No
  run-ID match was found. Container-ID matches in two later files are
  references, not the incident's worker log or transcript. No private incident
  content was retrieved or published.
- Graft CLI queries found no matching nodes and no wiring graph; exposed MCP
  tools included no Graft tools. Used focused source reads instead. No
  delegation or push was performed.

## Evidence

- #6225: Hard kill: container wedged in merge-conflict (watchdog).
- PR #6232 merged as `5e1727bf527ca46021414fb45f26dfd22b236d5f`; PR #6251 merged
  as `31e96ceeac7976aa5d613385f62e4b88eb5f8672`. Their changes are operator
  guidance and historical summaries, not runtime corrections.
- Read `worker/deno/lib/merge_conflict_agent.ts::runMergeConflictAgent`: it
  awaits the injected runner and handles termination, finish-deadline and
  timeout outcomes. This does not establish the final incident command.
- Read `worker/deno/lib/worker_memory_guard.ts` and
  `worker/deno/lib/spawn_free_process_tools.ts`: helper failures can fall back
  to commands. `worker/deno/lib/bash_line_helper.ts` bounds helper answers;
  `worker/deno/lib/memory_guard.ts::killMemoryGuardVictim` rechecks tree
  membership and PID identities. None identifies which operation failed here.
- Read `worker/deno/lib/container_watchdog.ts::reapWedgedContainer`: evidence
  capture precedes the runtime kill and host-process escalation. The report
  establishes an unanswered guest probe, not its underlying cause.
- Read “A container that stopped answering (exit 87)” in
  `docs/TROUBLESHOOTING.md`, including its existing public correlation table. No
  operator behaviour changed. Backend investigation record only.

## Reproduction

- **symptom** — container `vibe-coder-48880`, run `vibe-my4w4bto-ce12f8`,
  stopped answering during or after a merge-conflict agent turn and was reaped
  without releasing its claim.
- **status** — `not-run` — reason: the private final agent command, complete
  guard error, helper failures, boot logs and guest probes for 26 December 2026,
  21:44:23–22:04:24 UTC could not be accessed. No incident-specific red
  regression command was established. Passing existing suites do not prove a
  correction to this incident.

## Acceptance Criteria

- **missing** — Hard kill: container wedged in merge-conflict (watchdog) —
  reason: diagnosis, deterministic incident reproduction and runtime correction
  remain outstanding. Evidence retrieval failed before the cause could be
  verified; no speculative runtime change was made.

## Test Plan

- No tests added, removed or modified. Existing tests are expected green on base
  and validate unchanged behaviour only.
- `deno task test:unit` passed: 176 passed, zero failed across
  `worker/deno/tests/spawn_free_memory_guard_6103_test.ts`,
  `worker/deno/tests/worker_memory_guard_5634_test.ts`,
  `worker/deno/tests/memory_guard_5529_test.ts`,
  `worker/deno/tests/container_watchdog_test.ts`,
  `worker/deno/tests/merge_conflict_agent_test.ts` and
  `worker/deno/tests/merge_conflict_stall_watchdog_test.ts`.
- `deno fmt --check`, `deno lint` and `deno check --frozen` passed on those six
  files and the four runtime modules named in the plan.
- `timeout 1200 ./quality.sh < /dev/null` passed with skipped checks. The Deno
  test stage passed in 776 seconds; full lint, type checking and formatting also
  passed. Config integration was skipped because the gate lacked its
  configuration; Checkov was skipped because its binary and container runtime
  were unavailable. Semgrep reported no scannable changed files.
- `deno task pr-summary-check --base origin/main` with the fetched issue body
  and labels passed: zero blocked gates and zero not checked.
- `git diff --check` passed. Every named test path is tracked.
- Not performed: private incident correlation, incident reproduction, runtime
  correction or push. The original wedge risk remains unresolved.
