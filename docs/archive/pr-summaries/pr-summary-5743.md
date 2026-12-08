## Summary

A GitHub secondary (burst) cool-down lasts about a minute, but it drained the
issue pool for the whole hour. GRQ-23 made 0 claims in the 18:15Z and 19:30Z
launches on 2026-12-02 while it held 4,900 GraphQL points. The slots' pre-claim
guard read the cool-down's rate-limit signal as "no further claims" and set
`pool.draining`, and a drained pool stays drained until the cycle ends. Now a
slot waits out a burst cool-down and claims again. Only a spent hourly quota, or
a reset that falls after the cycle deadline, still drains. The `gh` chokepoint
also runs at most four `gh` processes at once, so the per-repository sweeps
cannot set off the burst limit in the first place.

Closes #5743.

## Spec

### Intent and Rationale

- The issue asks for two fixes. First, a burst cool-down must not drain the
  pool: the slot waits for the named reset, bounded by the cycle deadline, then
  re-checks and claims. Second, the worker's own sweeps must not burst, and the
  fix must use the existing wrapper or limiter rather than a new one.
- Both fixes reuse existing mechanisms. The guard tells a burst from a spent
  quota with the same free GraphQL probe (`readGraphqlQuota`) and the same
  `QUOTA_REOPENED_MIN_REMAINING` threshold (100 points) as the Issue #1888
  stale-latch check. The chokepoint's own burst classification in `github.ts`
  (`SECONDARY_LIMIT_MIN_REMAINING`) uses the same value. The bound lives in
  `spawnGh` (`gh_spawn.ts`), which every `gh` process in the worker already
  passes through (Issue #1485).

### Essential Design Decisions

- **Wait or drain.** In `slotPreClaimGuard` (renamed from
  `slotPreClaimGuardTripped`), `burstCooldownWaitSeconds` waits out an active
  signal only when all of these hold:
  1. its kind is `github`, not a model `usage` limit;
  2. it has remaining seconds;
  3. its reset falls before the cycle's `endTime`;
  4. the probe reports at least 100 points left.

  In every other case the pool drains, exactly as before. That includes a probe
  that is missing, throws or returns `null`.
- **Re-check after the wait.** The guard returns `clear`, `tripped` or `waited`.
  On `waited` the slot `continue`s its loop, so the deadline, the claim-runway
  floor, a drain started by a sibling slot and every guard are checked again
  before it claims.
- **Telemetry.** The wait's seconds are booked with
  `recordBlockedSlotSeconds("rate_limited", …)`, so they show up as blocked
  rather than idle.
- **The bound.** `MAX_CONCURRENT_GH_PROCESSES = 4` is a constant, not an
  operator setting. Calls beyond it wait in a first-in, first-out queue, and a
  finishing call hands its place directly to the next one. A queued call's
  timeout starts only when its own process starts. `gh repo clone` is not
  counted, because it is a git transfer that can run for minutes and would
  otherwise hold a place the API calls need. The place is taken only around the
  runner itself, after the allowlist and base-change guard lookups and before
  the quota hook. This means `spawnGh` never re-enters while it holds a place.

### Undiscoverable Facts

- Intent revalidation: reviewed main@4bdb26fc183d. Since the issue was opened
  (2026-12-02T19:39:41Z),
  `gh api "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=…&path=…"`
  returned no commits for `worker/deno/lib/run_core.ts` or
  `worker/deno/lib/gh_spawn.ts`. Classification: **actionable**.
- This host's 19:30Z worker log shows the same pattern. The burst latch was
  already active at 19:31:14Z
  (`[fleet-pr-prefetch] … secondary rate limit
  cool-down … in 46s`). The
  roughly twenty `[pr-body-reconcile]` and `[close-merged-pr]` lines at
  19:33:01Z are calls the latch _skipped_ (`gh command skipped: …`). They are
  not the calls that tripped the limit. The Priority 1.x sweeps call `gh` one
  repository at a time, so a fan-out bound inside any single sweep would have
  changed nothing. Concurrency builds up across lanes instead: startup
  background passes, the maintenance lane and the slots all run at once. That is
  why the bound sits at the chokepoint.

## Evidence

Backend-only change, with no UI files. The evidence is the unit tests below.

```mermaid
flowchart TD
    G[slot pre-claim guard] --> S{rate-limit signal active?}
    S -->|no| P[GitHub preflight, then claim]
    S -->|yes| K{kind github, reset before deadline,<br/>probe shows at least 100 points?}
    K -->|yes| W[wait out the reset<br/>book rate_limited seconds]
    W --> L[back to the top of the slot loop:<br/>deadline, drain, guards re-checked]
    K -->|no, or probe unavailable| D[drain the pool, as before]
```

## Reproduction

- **symptom**:
  `[s1] Rate limit signal active — no further claims; draining
  the pool.`
  appeared right after
  `Rate limit signal active — pausing until
  reset … (in 8s)`, and then
  `fleet-summary: … claims=0` and
  `Run duration
  expired (0 issues processed in 4303s)`.
- **status**: `verified`. Against the unfixed guard, the burst test failed with
  `a burst cool-down drained the pool`, and the bound test saw 22 concurrent
  `gh` processes where 4 were expected. Both pass after the fix.
- **regression tests**:
  `worker/deno/tests/run_core_slot_pool_test.ts::slot pool - a secondary cool-down 60 s away with runway left: the slot waits it out and claims; the pool does not drain (Issue #5743)`
  and
  `worker/deno/tests/gh_spawn_test.ts::spawnGh - concurrent gh processes are bounded by MAX_CONCURRENT_GH_PROCESSES, so a per-repo sweep cannot burst (Issue #5743)`.

## Test Plan

These tests were added to `worker/deno/tests/run_core_slot_pool_test.ts`. The
first completed claim arms a GitHub signal, and the probe reports the given
balance.

- `a secondary cool-down 60 s away with runway left …` (60 s, 4,900 points): all
  six issues are claimed, no slot logs `draining the pool`, and the wait is
  named in the log. It failed on base.
- `the primary quota latched past the cycle deadline still drains the pool` (2
  h, 0 points): at most the two initial claims, and the pool drains. It passed
  on base, as expected, because it pins the existing behaviour.
- `a spent hourly quota drains the pool even when its reset falls inside the
  cycle`
  (600 s, 0 points): the pool drains and no wait is logged. It passed on base,
  as expected.
- `a cool-down whose reset is beyond the cycle's runway drains the pool` (2 h,
  4,900 points): at most the two initial claims. It passed on base, as expected.

This test was added to `worker/deno/tests/gh_spawn_test.ts`:

- `spawnGh - concurrent gh processes are bounded …`: 22 calls fired at once
  never run more than `MAX_CONCURRENT_GH_PROCESSES` processes together, and all
  22 complete as places free up. It failed on base with a peak of 22.

No existing test was changed.

Checks run:

- `deno check`, `deno lint` and `deno fmt` on the four changed `.ts` files.
- `deno test --parallel` over the 78 test files that inject a `gh` runner, drive
  `runCoreLoop` or stub `isRateLimitActive`: 1416 passed, 0 failed.
- `markdownlint-cli2` on the changed Markdown.

## Not checked

- Whether four concurrent processes is low enough to keep every host below
  GitHub's secondary limit has not been measured in production. The bound is
  pinned by its test and documented in
  [GH-API-OPTIMISATION.md](../../GH-API-OPTIMISATION.md). The next hourly runs'
  `rate_limit_waits` and `blocked_stops` figures will show it.
- `./quality.sh` was not run locally. CI runs the full gate.
