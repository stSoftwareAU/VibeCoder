## Summary

A run whose agent was stopped by the guest memory floor now reports the provider
that served it, and its usage or `usage_not_reported`. It used to report
`agent_not_invoked` with no provider, which reports count as zero cost.
Closes #6070.

## Spec

### Intent and Rationale

- `runClaudeWithTimeout` built the stopped agent's run stats, then returned a
  `GuestMemoryFloorError` without them. The execute phase recorded no
  invocation, and the launch tracker recorded one with no provider.
- The error now carries the stopped invocation's result, as the turn-cap and
  split-refusal errors already do. `billedResultOfError` reads it, so its
  existing callers need no change.

### Essential Design Decisions

- `HostDiskParkError` lost the result in the same few lines, so a park that
  stopped a running agent is fixed the same way. A park before the spawn still
  carries no result.
- The orchestration gate adds the stats of the run's earlier role calls to the
  stopped call's result, so usage those calls billed is reported.

### Undiscoverable Facts

None.

## Evidence

Worker-only change, so no screenshot. Manual section read and updated: "A
running agent stops at the guest memory floor" in `docs/CONTAINER.md`. The
callback schema and its version are unchanged.

## Reproduction

- **symptom** — callback `telemetryAbsentReason: agent_not_invoked` and no
  `provider` after a guest-memory-floor stop.
- **status** — `verified` — before the fix the direct and orchestrated tests
  failed with `agent_not_invoked` where `usage_not_reported` was expected, and
  the billed-usage test failed with provider `undefined`. All pass with it.
- **regression test** —
  `worker/deno/tests/callback_guest_memory_floor_6070_test.ts::guest memory floor callback - an orchestrated run reports its provider and usage_not_reported (Issue #6070)`

## Test Plan

- New `worker/deno/tests/callback_guest_memory_floor_6070_test.ts`: the real
  runner stops a stub agent at the floor, and the result goes through the real
  execute phase, scan loop and callback document. Cases: direct run,
  orchestrated run, orchestrated run whose manager call reported usage, and a
  run that never launched an agent (still `agent_not_invoked`, green before and
  after).
- Extended `worker/deno/tests/lifecycle_billed_failure_5029_test.ts` and
  `worker/deno/tests/claude_runner_host_disk_4390_test.ts` for the errors'
  carried result.
- Fixed an unrelated flake that failed this PR's first CI run:
  `worker/deno/tests/provider_credential_stage_5973_test.ts` searched the log
  for `bbbb`, which the random temp directory name in the logged path can
  contain. The check now removes that path first. Running the old test under a
  temp root named `xbbbbx` failed the same way; the new one passes there.
- `./quality.sh` was not run locally; CI does the wide run.

## Remaining risk

An orchestrated run that ends in an error with no carried result (a role call
that keeps failing, or a host-disk park before a later role starts) still drops
its earlier calls' stats. That is outside this issue.
