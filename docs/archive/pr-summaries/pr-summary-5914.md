# PR Summary — Issue #5914

## Summary

The slot pool now runs every claim inside its own claimed-issue guard context,
nested beside the per-claim write-repo allowlist context in `runSlot`
(`worker/deno/lib/run_core.ts`). Before this change,
`withClaimedIssueGuardContext` had no production caller, so every concurrent
slot read and wrote the one process-wide guard. The second claim's
`seedClaimedIssueGuard` overwrote the first claim's, and the first claim to
finish cleared its sibling's with `resetClaimedIssueGuard`. Closes #5914.

## Spec

### Intent and Rationale

- The guard does three jobs for an agent. It sets the issue the `gh` shim
  protects with the Issue #222 lifecycle guard. It sets the per-run write-token
  target, and it sets the git-credential routing target (Issue #5879, via
  `agentRunTargetRepository()`). A shared guard gave one slot's agent the other
  slot's issue, and a write token for a repository it was never assigned.
- This is the same fix Issue #183 applied to the write-repo allowlist, at the
  same wrap site, so both pieces of per-claim state now have the same lifetime.

### Essential Design Decisions

- There is one fresh guard context per claim, not per slot, matching the
  allowlist context. Each claim seeds and resets its own guard, and nothing
  carries over between claims.
- The serial path (`deps.processIssue(issue, endTime, "serial")`) is unchanged.
  It runs one claim at a time on the default context, exactly as the allowlist
  does.
- Idle-task scans are fixed by the same change. Claims no longer write the
  default context, so a scan outside any claim sees no claim. It falls back to
  its own seeded allowlist for its target.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@b3cf0d3fd17e — since
  2026-12-11T19:14:09Z (issue opened). The worker's check was not verified. I
  listed the commits myself with
  `gh api "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=2026-12-11T19:14:09Z&path=<file>"`
  for `worker/deno/lib/run_core.ts`, `worker/deno/lib/issue_worker.ts`,
  `worker/deno/lib/claimed_issue_guard.ts` and `INTENT.md`. None returned any
  commit. Classification: **actionable**.

## Evidence

This change is backend-only, with no UI files. The fix is covered by the
regression test below.

```mermaid
flowchart LR
    S[runSlot claim] --> W[withWriteRepoAllowlistContext - fresh]
    W --> G[withClaimedIssueGuardContext - fresh, Issue #5914]
    G --> R[runInSlotContext -> runSlotIssue]
    R --> I[issue_worker: seedClaimedIssueGuard / resetClaimedIssueGuard]
    I --> A[agent: gh shim claim + write-token target read this claim's guard]
```

Security fix: the original trigger is closed. Each `runSlot` claim now runs
`runSlotIssue` inside
`withClaimedIssueGuardContext(createClaimedIssueGuardContext(), …)`. As a
result, `seedClaimedIssueGuard`, `resetClaimedIssueGuard`,
`claimedIssueGuard()`, `prepareGhGuardShim` and `agentRunTargetRepository()` all
resolve to the claim's own `AsyncLocalStorage` store. A concurrent sibling
cannot seed it, read it or clear it. No equivalent bypass exists in the slot
pool: the only other production seeder is `workOnIssueCore`, which runs under
this wrap. The serial path runs one claim at a time.

Issue numbers cited as provenance:

- #5914: Claimed-issue guard is shared by all concurrent slots: no production
  caller gives a claim its own guard context

## Test Plan

- Added
  `worker/deno/tests/run_core_slot_pool_test.ts::"slot pool - two concurrent claims each keep their own claimed-issue guard, shim and token target (Issue #5914)"`.
  It drives the real pool (`runCoreLoop`, two slots) with claims for `o/a#1` and
  `o/b#2`, and each seeds the guard exactly as `issue_worker.ts` does. After
  both have seeded, it asserts four things for each claim:
  - `claimedIssueGuard()` names the claim's own issue.
  - `agentRunTargetRepository()`, the write-token target, names the claim's own
    repository.
  - The wrapper `prepareGhGuardShim` installs contains the claim's own
    `repo#issue` and not the sibling's.
  - `o/b`'s claim survives `o/a` calling `resetClaimedIssueGuard()`, and the
    default context holds no claim afterwards.
- Red on base: with `run_core.ts` unfixed, the test failed at
  `assertEquals(guardSeen.get("o/a"), "o/a#1")` with actual `o/b#2` (the
  sibling's seed overwrote the claim). After the fix it passes.
- Regression runs on the head: `tests/run_core_slot_pool_test.ts` 61 passed, 0
  failed. `tests/claimed_issue_lifecycle_guard_test.ts` 20 passed.
  `tests/agent_run_credential_spawn_5879_test.ts` 5 passed.
- `./quality.sh < /dev/null`: every stage it reached passed, including
  `deno tests` (1428.3s), `deno lint`, semgrep, gitleaks and markdownlint. The
  run hit my 1,500 s command timeout before it printed the last two stages. I
  then ran those two directly on the head: `deno fmt --check` (Checked 4126
  files, exit 0) and `deno check` on the changed TypeScript files (exit 0).
- No existing test was edited.

## Not done or not checked

- The full-repository `deno check` type-check stage was not run; only the
  changed files were type-checked.
