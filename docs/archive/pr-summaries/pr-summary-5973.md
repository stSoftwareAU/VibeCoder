# Keep unselected provider credentials outside the agent container — remaining gaps (Issue #5973)

## Summary

PR #5988 (merged) staged only the selected Claude pool token, and left four
criteria partial. This PR closes three of those gaps in the host launch-plan
command:

- **Every enabled provider is staged, not only token pools.**
  `stageSelectedProviderCredentials` no longer skips a provider without a pool,
  so the Codex, Gemini and DeepSeek mounts hold only that provider's own
  `provider.env` plus non-token files that hold no credential by content. A
  second credential kept beside it (`codex/provider.env.bak`) stays on the host.
  A missing provider directory still refuses the launch and says it does not
  exist.
- **The host keeps every spent pool label, not only the latest.**
  `.claude-spent.json` is now a versioned list (at most 16 entries, each clamped
  to seven days from acceptance); the previous release's single-record file is
  still read. `readHostSpentCredentials` replaces `readHostSpentCredential`.
- **The host's own budget probe outranks the container-written spent claim.**
  Inside selection, after staging's bounded token reads and token-file checks,
  the launch plan probes the pool; a claimed label the host measured is ranked
  on its measured budget, and the claim is used only for a label the host could
  not measure.

It also adds a `runWorker` test for the step that copies the spent label into
the quota-pause marker, isolates three pool-budget tests from the host's real
`pool-state.json`, and updates R9, C21 and the containment, container and setup
docs. Concurrent runs inside one container still share the one selected token
(below). Part of #5973.

## Spec

### Intent and Rationale

- R9's recorded limits after #5988 were: other providers' sub-directories
  mounted whole, only the latest spent label kept, and a forged quota-pause
  marker able to hold a label out for seven days. Each is fixed at the host, the
  trusted side, with the existing staging, pool and probe code.
- Staging non-pooled providers reuses the pool path (same bounded no-follow
  read, preflight check and content-judged copy) rather than adding a second
  copy rule.

### Essential Design Decisions

- Codex, Gemini and DeepSeek credentials are still mounted on a Claude run, as
  staged copies of their own token file only: the issue requires preserving
  supported provider fallback, and that fallback runs inside the container. This
  is recorded in R9 as a remaining limit.
- The host probe beats the claim only where it measured the label (`known`). A
  limit the budget headers do not show (a model cap) is still rotated through
  the review round's tried-label route, not through this claim.
- The spent file changed shape: the old single record is read as a list of one
  (no key bump), tested with a seeded old-shape file.
- With an injected selector (tests) the claims are recorded without a probe, as
  before.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@f91221e0b187 — since
  2026-12-15T19:18:52Z (issue opened) — NOT verified: `THREAT-MODEL.md` is named
  without a directory. Classification: **actionable** (partially superseded by
  #5988, which is `f91221e0b` on main and carries the earlier criteria; this PR
  builds on it). The worker's check was unverified; main's head commit is #5988
  itself, and `git log` of the shallow checkout shows no later commit, so
  nothing newer contradicts the issue. Commits were not listed with `gh api`.
- This agent host's own credential directory now holds `claude/pool-state.json`
  (written by #5988's staged launches), which made
  `worker/deno/tests/claude_credential_pool_test.ts::readPoolBudgets - a single-token host reads nothing and makes no request (Issue #2647)`
  fail on `main`'s code too; it read the real host state.

## Evidence

Backend only, no UI change.

```mermaid
flowchart TD
    S["launch-plan: read host spent list"] --> P["stage each enabled provider"]
    P --> C{"token files pass bounded read + preflight?"}
    C -->|no| R["refuse launch, nothing probed"]
    C -->|yes| Q["Claude: probe pool budgets on the host"]
    Q --> M{"spent label measured by host?"}
    M -->|yes| U["rank on measured budget"]
    M -->|no| X["record claim: leave label out"]
    U --> T["stage selected token only"]
    X --> T
    P --> O["Codex/Gemini/DeepSeek: own token file only"]
```

The security fix's regression test is
`worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: a non-pooled provider's second credential under a non-token name is not mounted, and its own token is`.
Against `origin/main`'s production code it failed at the assertion that the
codex mount comes from `/run-credentials/<name>/codex` (the whole host
directory, with `provider.env.bak`, was mounted); it passes at the head.

The original trigger is closed with no trivial bypass: every provider in the
plan now goes through `stageSelectedProviderCredentials`, whose copy loop admits
only the provider's own token-name file and non-token regular files that hold no
credential entry or token value, so a second credential under any other name, a
symlink or a nested directory is not staged; the plan mounts that staged
directory for every provider, and no provider falls back to the host directory
on the launch-plan path.

Issue numbers cited: #5973 (this issue), #5988 (the merged first PR), #2647 and
#2002 (existing test and comment provenance, unchanged).

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Keep the provider pool under trusted worker control — evidence:
  `worker/deno/commands/container_launch_plan.ts` — reviewer: met
- **met** — Give the agent only the selected run's necessary provider access —
  evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: a non-pooled provider's second credential under a non-token name is not mounted, and its own token is`
  — reviewer: partial — reason: the reviewer counted the Codex, Gemini and
  DeepSeek tokens as unnecessary; they are the access the issue's own "preserve
  supported fallback" requires, since fallback runs in the container, and each
  mount now holds only that provider's own token file
- **partial** — Exclude unselected credentials and other runs' state from all
  agent-visible mounts and launch inputs — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: a non-pooled provider's second credential under a non-token name is not mounted, and its own token is`
  — reviewer: partial — reason: unselected pool files and second credentials are
  excluded, but concurrent runs inside one container still share its one
  selected token and account; separating them needs a mount per run, which one
  container's launch plan cannot give
- **met** — Preserve the owner's subscription login model and supported
  rotation, fallback, retry and recovery paths — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: with two spent labels recorded and every probe failing, the launch plan stages the third token`,
  `worker/deno/tests/host_spent_credential_5973_test.ts::Issue #5973: an old single-record file from the previous release is still read as one entry`
  — reviewer: met
- **met** — Keep provider selection with trusted orchestration — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: a spent claim does not override a label the host measured with the most budget`,
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: a spent claim for a label the host also measured as spent still leaves it out`
  — reviewer: met
- **met** — Preserve container isolation and egress restrictions throughout —
  evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: every runtime mounts the staged claude directory read-only without the unselected file`
  — reviewer: met
- **met** — If isolation cannot be established, pause the affected launch with
  redacted diagnostics, retain work and retry safely — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: a spent record does not send a refused pool file to the budget probe`
  — reviewer: met
- **met** — Never fall back to a less isolated process or expose the full pool
  to recover — evidence: `worker/deno/lib/provider_credential_stage.ts` —
  reviewer: met
- **met** — Clean up run-specific material after cancellation, exit and failed
  launch without disturbing concurrent jobs — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: concurrent stagings are independent and restaging replaces`
  — reviewer: met
- **met** — Extend the existing credential isolation fixtures with synthetic
  credentials — evidence: `worker/deno/tests/credential_isolation_5849_test.ts`
  — reviewer: met
- **met** — Exercise the production launch plan across supported runtimes,
  provider changes, concurrent runs, restart and cleanup — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: the launch-plan command stages only the selected token on every host platform's runtime and when the enabled providers change`
  — reviewer: met
- **met** — Confirm the intended harmless operation still succeeds — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: a non-pooled provider's second credential under a non-token name is not mounted, and its own token is`
  — reviewer: met
- **met** — Fail if a second credential is exposed even through read-only mounts
  — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: a non-pooled provider's second credential under a non-token name is not mounted, and its own token is`
  — reviewer: partial — reason: the reviewer counted other providers' fallback
  tokens; the tests fail on any second credential of a provider (pool file or
  other name), and each fallback provider's one token is the necessary access
  above
- **met** — Do not rely on file modes alone — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts` (reads every
  mount's contents) — reviewer: met
- **met** — Use no live secrets or production mutations — evidence:
  `worker/deno/tests/host_spent_credential_5973_test.ts` — reviewer: met
- **met** — Update R9 and the existing containment documentation with the
  remaining limit if the selected credential is still readable — evidence:
  `docs/THREAT-MODEL.md`, `docs/CONTAINMENT.md` — reviewer: met
- **met** — Keep any operational verification separate from coding acceptance —
  evidence: `docs/THREAT-MODEL.md` — reviewer: met
- **met** — No claim of full isolation from a launch-plan test alone — evidence:
  `docs/THREAT-MODEL.md` (R9 stays Open) — reviewer: met
- **met** — Coordinate unattended regression coverage with #5972 — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts` — reviewer: met
- **unrequested** — the versioned spent-label list capped at 16 entries, with
  the old single record still read — reviewer: unrequested — reason: needed so
  several spent tokens all stay out of selection, which the rotation criterion
  needs
- **unrequested** — two `runWorker` tests of the quota-pause marker's spent
  label — reviewer: unrequested — reason: #5988 left that copy step untested,
  and the host's spent list depends on it
- **unrequested** — the missing-directory refusal wording for non-pooled
  providers — reviewer: unrequested — reason: staging them now runs this check,
  and it keeps the earlier "does not exist" cause

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — a failure reason names the cause: a missing non-pooled
  provider directory said "is not a directory" — evidence:
  `worker/deno/lib/provider_credential_stage.ts:181` — reason: fixed in this
  diff (NotFound says "does not exist"; `recovery_authority_4417_test.ts` keeps
  its original expectation)
- **violation** — every outcome of a branch needs a test: the spent-list refusal
  branches were unreached — evidence:
  `worker/deno/tests/host_spent_credential_5973_test.ts:1` — reason: fixed in
  this diff (wrong version, no version and bare-array tests)
- **clean** — persisted-shape change reads the old shape with a seeded test; new
  tests go red without their change; fixtures carry the forbidden second
  credential; no host state or `/tmp` literals in new tests; named tests exist;
  no dummy or "how" tests; no test-only members; errors not swallowed;
  Australian English; docs updated with the code. `CODING-STANDARDS.md` marks no
  rule as enforced by review only.

## Test Plan

- Added, `worker/deno/tests/provider_credential_stage_5973_test.ts`: the
  non-pooled second-credential test, the two-spent-labels test, the
  measured-beats-claim test and its measured-spent control, and the
  refused-pool-file-never-probed test (it found 2 probe calls before the fix, 0
  after, with a positive control that probes once the file is fixed). The
  "enabled providers change" test's injected selector now picks codex's own
  token, since codex is staged too; its claude assertion is unchanged.
- Added, `worker/deno/tests/host_spent_credential_5973_test.ts`: list, replace,
  old-shape, malformed-entry, 16-entry cap, refused-shape and expired-drop
  tests. Existing tests now expect `[]` / `[record]` from
  `readHostSpentCredentials` for the old `null` / record; the expiry test
  removes the file before its second record, because the list correctly keeps
  the earlier label. Every behaviour assertion is kept.
- Added, `worker/deno/tests/run_worker_test.ts`: the quota-paused run passes
  `provider-2` through the real marker writer and reader, and a control without
  a spent label (both pin existing behaviour, green on base).
- Changed, `worker/deno/tests/claude_credential_pool_test.ts`: three tests now
  inject `readPoolState: () => Promise.resolve(null)` so they no longer read the
  host's real `pool-state.json`; assertions unchanged.
- Red on base: with `origin/main`'s production files, three of the new
  launch-plan tests failed (codex mount from the host directory; two-spent
  staged `provider.env`; forged claim staged `provider-2.env`).
- Targeted runs on the final code: `provider_credential_stage_5973`,
  `host_spent_credential_5973`, `recovery_authority_4417`,
  `credential_isolation_5849`, `container_launch_plan_command`,
  `unattended_holiday_completion_5972`, `claude_relaunch_production_wiring_5973`
  and `fleet_babysitter_container_4738`: 136 passed, 0 failed;
  `run_worker_test.ts` 45 passed; `claude_credential_pool_test.ts` 34 passed;
  docs tests (`threat_model_docs`, `containment_docs`,
  `credential_isolation_5849`, `agent_credential_pat_coordination_5879_docs`) 32
  passed.
- `./quality.sh < /dev/null` on the final code:
  `Result: PASSED (with skipped
  checks)` (config integration and checkov
  skipped by the script). The run before the pool-test fix failed only on that
  host-state test.
