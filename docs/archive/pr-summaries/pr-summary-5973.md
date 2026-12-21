# Keep unselected provider credentials outside the agent container — remaining gaps (Issue #5973)

## Summary

PR #5988 (merged) staged only the selected Claude pool token and left some
criteria partial. This PR closes more of them in the host launch-plan command:

- **Every enabled provider is staged, not only token pools.**
  `stageSelectedProviderCredentials` no longer skips a provider without a pool.
  The Codex, Gemini and DeepSeek mounts now hold that provider's own
  `provider.env` plus the other regular files within the 64 KiB cap that have no
  `KEY=value` entry for the provider's credential variables and contain no pool
  token's value. A `KEY=value` second credential kept beside it
  (`codex/provider.env.bak`) stays on the host. A missing provider directory
  still refuses the launch and says it does not exist. A launch-plan test shows
  the Codex `auth.json` and Gemini `oauth_creds.json` subscription login seeds
  (and Gemini's `GEMINI_CLI_HOME` `provider.env`) reach their staged read-only
  mounts byte for byte, beside a `KEY=value` second credential that stays out.
- **The host keeps every spent pool label, not only the latest.**
  `.claude-spent.json` is now a versioned list (at most 16 entries, each clamped
  to seven days from acceptance); the previous release's single-record file is
  still read. `readHostSpentCredentials` replaces `readHostSpentCredential`.
- **The host's own budget probe outranks the container-written spent claim.**
  After staging's bounded token reads and token-file checks, the launch plan
  probes the pool; a claimed label the host measured is ranked on its measured
  budget, and the claim is used only for a label the host could not measure.

It also adds `runWorker` tests for the step that copies the spent label into the
quota-pause marker, isolates three pool-budget tests from the host's real
`pool-state.json`, and updates R9, C21 and the containment, container and setup
docs. Those docs now record the limits that remain: a credential kept in a form
other than `KEY=value` (the Codex and Gemini JSON login seeds, or a JSON or
bare-key second credential) is still staged, and concurrent runs inside one
container share the one selected token. Part of #5973.

## Spec

### Intent and Rationale

- After #5988, R9 still listed three limits: other providers' sub-directories
  were mounted whole, only the latest spent label was kept, and a forged
  quota-pause marker could hold a label out for seven days. Each is fixed on the
  host, the trusted side, reusing the existing staging, pool and probe code.
- Non-pooled providers are staged through the pool path (same bounded no-follow
  read, preflight check and content-judged copy) instead of a second copy rule.

### Essential Design Decisions

- Codex, Gemini and DeepSeek credentials are still mounted on a Claude run, as
  staged copies: the issue requires supported provider fallback, and fallback
  runs inside the container. The copy keeps their JSON login seeds
  (`codex/auth.json`, `gemini/oauth_creds.json`), which subscription login
  needs. The content check recognises only `KEY=value` entries and token values,
  so a second credential in another form is staged too. R9 records both as
  remaining limits.
- The host probe beats the claim only for a label it measured (`known`). A limit
  the budget headers do not show, such as a model cap, can therefore let the
  main loop re-select that token at the base restart cadence. This is the
  accepted price of a container-writable marker no longer being able to hold a
  measured label out.
- The spent file changed shape. The old single record is read as a list of one
  (no key bump), and a test seeds the old-shape file.
- With an injected selector (tests) the claims are recorded without a probe, as
  before.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@f91221e0b187 — since
  2026-12-15T19:18:52Z (issue opened) — NOT verified: `THREAT-MODEL.md` is named
  without a directory and is not a file at the root of main, so it was not
  checked. Classification: **partially superseded** — #5988 (`f91221e0b1`)
  delivered the earlier criteria, and this PR builds on it. The worker's check
  was unverified, so the commits were listed with `gh api` for
  `docs/THREAT-MODEL.md` and `INTENT.md` since the issue opened. Besides #5988
  there are #5879's GitHub App token PRs (#5970, #5979, #5983, #5998) and
  #5971's intake split (#5985). The issue names #5879 as owning GitHub
  authentication, and neither contradicts this issue. No commit touched
  `INTENT.md`.
- The previous attempt's pre-push block (`deno task test:unit (2174 files)`
  exit 1) came at its finish deadline: the worker log shows the agent turn
  exiting with code 143. The full `deno task test:unit` passed on this branch in
  this run.
- This host's credential directory holds `claude/pool-state.json`, written by
  #5988's staged launches. That made the pool test "a single-token host reads
  nothing" fail on `main`'s code too, because it read the real host state.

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
    P --> O["Codex/Gemini/DeepSeek: own token file + files with no KEY=value entry or token value"]
```

The security fix's regression tests are
`worker/deno/tests/provider_credential_stage_5973_test.ts::"Issue #5973: a non-pooled provider's second credential under a non-token name is not mounted, and its own token is"`
and
`worker/deno/tests/provider_credential_stage_5973_test.ts::"Issue #5973: with two spent labels recorded and every probe failing, the launch plan stages the third token"`.
In this run both failed against `origin/main`'s production code, run in a
scratch worktree with only the new test files copied in. The first fails because
the Codex mount is the whole host directory, `provider.env.bak` included. The
second fails because the staged token is `provider.env`, a spent label. Both
pass at the head. A third test, "a spent claim does not override a label the
host measured with the most budget", also failed on base (forged claim staged
`provider-2.env`) and passes at the head.

The subscription login model is checked by
`worker/deno/tests/provider_credential_stage_5973_test.ts::"Issue #5973: the Codex and Gemini subscription login seeds reach their staged mounts byte for byte, and a KEY=value second credential beside them does not"`.
It builds the production plan with claude, codex and gemini enabled (synthetic
values only): a codex directory holding only a ChatGPT-shaped `auth.json`, and a
gemini directory holding `provider.env` with `GEMINI_CLI_HOME=<path>` plus
`oauth_creds.json`, each beside a `provider.env.bak` `KEY=value` second
credential. Each staged read-only mount holds its seed with the same bytes, and
neither second credential appears in any mount. It pins behaviour the copy loop
must keep, so it is not red on base; with the copy loop changed to treat every
`.json` file as a credential it failed (`auth.json` not found in the codex
mount), and it passes with the code restored.

The original trigger is closed with no trivial bypass for the forms the check
covers. Every provider in the plan goes through
`stageSelectedProviderCredentials`, whose copy loop admits only:

- the provider's own token file;
- regular files with no `KEY=value` entry for its credential variables and no
  pool token's value.

An unselected pool file, a `KEY=value` second credential under any other name, a
symlink or a nested directory is therefore not staged. The plan mounts the
staged directory for every provider, and no provider falls back to the host
directory on the launch-plan path. A credential kept in another form (JSON login
seeds, a JSON or bare-key second credential) is still staged; that is recorded
in R9 as a remaining limit, not claimed as closed.

Issue numbers cited: #5973 (this issue), #5988 (the merged first PR), #5879,
#5971 and #5972 (named by the issue or by the revalidation above), #2647 and
#2002 (existing test and comment provenance, unchanged).

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Keep the provider pool under trusted worker control — evidence:
  `worker/deno/commands/container_launch_plan.ts` — reviewer: met
- **partial** — Give the agent only the selected run's necessary provider access
  — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::"Issue #5973: a non-pooled provider's second credential under a non-token name is not mounted, and its own token is"`
  — reviewer: partial — reason: concurrent runs in one container share the one
  selected token, and any non-token file with no `KEY=value` entry or pool token
  value (a JSON or bare-key second credential) is staged too; both are recorded
  in R9
- **partial** — Exclude unselected credentials and other runs' state from all
  agent-visible mounts and launch inputs — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::"Issue #5973: a non-pooled provider's second credential under a non-token name is not mounted, and its own token is"`
  — reviewer: partial — reason: unselected pool files and `KEY=value` second
  credentials are excluded. Still outstanding: detection of second credentials
  in other formats (a JSON or bare-key one under 64 KiB is staged), and
  separating concurrent runs in one container, which share its one selected
  token and would need a mount per run
- **partial** — Preserve the owner's subscription login model and supported
  rotation, fallback, retry and recovery paths — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::"Issue #5973: with two spent labels recorded and every probe failing, the launch plan stages the third token"`,
  `worker/deno/tests/host_spent_credential_5973_test.ts::"Issue #5973: an old single-record file from the previous release is still read as one entry"`,
  `worker/deno/tests/provider_credential_stage_5973_test.ts::"Issue #5973: the Codex and Gemini subscription login seeds reach their staged mounts byte for byte, and a KEY=value second credential beside them does not"`
  — reviewer: partial — reason: the login seeds now reach their staged mounts
  (tested), but a limit the budget headers do not show (a model cap) is
  overridden by the host's measurement, so the main loop can re-select that
  token
- **met** — Keep provider selection with trusted orchestration — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::"Issue #5973: a spent claim does not override a label the host measured with the most budget"`
  — reviewer: met
- **met** — Preserve container isolation and egress restrictions throughout —
  evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::"Issue #5973: every runtime mounts the staged claude directory read-only without the unselected file"`
  — reviewer: met
- **met** — If isolation cannot be established, pause the affected launch with
  redacted diagnostics, retain work and retry safely — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::"Issue #5973: a spent record does not send a refused pool file to the budget probe"`
  — reviewer: met
- **met** — Never fall back to a less isolated process or expose the full pool
  to recover — evidence: `worker/deno/lib/provider_credential_stage.ts` —
  reviewer: met
- **met** — Clean up run-specific material after cancellation, exit and failed
  launch without disturbing concurrent jobs — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::"Issue #5973: concurrent stagings are independent and restaging replaces"`
  — reviewer: met
- **met** — Extend the existing credential isolation fixtures with synthetic
  credentials — evidence: `worker/deno/tests/credential_isolation_5849_test.ts`
  — reviewer: met
- **met** — Exercise the production launch plan across supported runtimes,
  provider changes, concurrent runs, restart and cleanup — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::"Issue #5973: the launch-plan command stages only the selected token on every host platform's runtime and when the enabled providers change"`
  — reviewer: met
- **partial** — Confirm the intended harmless operation still succeeds —
  evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::"Issue #5973: a non-pooled provider's second credential under a non-token name is not mounted, and its own token is"`,
  `worker/deno/tests/provider_credential_stage_5973_test.ts::"Issue #5973: the Codex and Gemini subscription login seeds reach their staged mounts byte for byte, and a KEY=value second credential beside them does not"`
  — reviewer: partial — reason: the production plan builds and the selected
  token, the Codex API-key `provider.env` and the Codex and Gemini login seeds
  reach their read-only mounts byte for byte, but no test runs a harmless
  operation through a launched agent
- **partial** — Fail if a second credential is exposed even through read-only
  mounts — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::"Issue #5973: a non-pooled provider's second credential under a non-token name is not mounted, and its own token is"`
  — reviewer: partial — reason: the tests fail when an unselected pool token or
  a `KEY=value` second credential appears in any mount, read-only ones included;
  a JSON or bare-key second credential is not detected, is staged, and has no
  test
- **met** — Do not rely on file modes alone — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts` (reads every
  mount's contents) — reviewer: met
- **met** — Use no live secrets or production mutations — evidence:
  `worker/deno/tests/host_spent_credential_5973_test.ts` — reviewer: met
- **met** — Update R9 and the existing containment documentation with the
  remaining limit if the selected credential is still readable — evidence:
  `docs/THREAT-MODEL.md`, `docs/CONTAINMENT.md`, `docs/CONTAINER.md` — reviewer:
  partial — reason: the reviewer found the staged login seeds and the content
  check's format limit unrecorded; commit `770b1172f2` adds both to R9, C21,
  CONTAINMENT and CONTAINER after that review
- **met** — Keep any operational verification separate from coding acceptance —
  evidence: `docs/THREAT-MODEL.md` — reviewer: met
- **met** — No claim of full isolation from a launch-plan test alone — evidence:
  `docs/THREAT-MODEL.md` (R9 stays Open) — reviewer: met
- **met** — Coordinate unattended regression coverage with #5972 — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts` — reviewer: met
- **unrequested** — the versioned spent-label list capped at 16 entries, with
  the old single record still read — reviewer: unrequested — reason: needed so
  several spent tokens all stay out of selection, which rotation needs
- **unrequested** — the pool-test isolation (`readPoolState` stubbed in
  `claude_credential_pool_test.ts`) — reviewer: unrequested — reason: those
  tests read the host's real `pool-state.json` that #5988's launches now write
- **unrequested** — two `runWorker` tests of the quota-pause marker's spent
  label — reviewer: unrequested — reason: #5988 left that copy step untested,
  and the host's spent list depends on it

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — a claim about a security control must match the code: docs and
  comments said each provider mount holds only its own token file, but JSON
  login seeds and JSON or bare-key second credentials are staged — evidence:
  `docs/THREAT-MODEL.md:267` — reason: fixed in this diff (R9, C21,
  `docs/CONTAINMENT.md`, `docs/CONTAINER.md`,
  `worker/deno/lib/container_launch.ts` and
  `worker/deno/lib/provider_credential_stage.ts` now state the `KEY=value` and
  token-value rule and the remaining limit)
- **violation** — a test must be able to fail on the wrong input: "a spent claim
  for a label the host also measured as spent still leaves it out" was decided
  by ranking alone — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts:1150` — reason:
  fixed in this diff (test removed; "a spent claim does not override a label the
  host measured with the most budget" covers the measured-beats-claim rule and
  went red on base)
- **clean** — persisted-shape change reads the old shape with a seeded test;
  edited expectations in `host_spent_credential_5973_test.ts` still go red
  without their code; fixtures carry the forbidden second credential; no host
  state or `/tmp` literals in new tests; no test-only members; errors not
  swallowed and the missing-directory refusal names its cause; Australian
  English; review-enforced rules checked: claim verification, the test-adequacy
  rules, change only what the issue changes, spelling. The reviewer's optional
  notes on stale comments (`container_launch_plan.ts` "pooled provider") and
  test names ("answers null") are also fixed in this diff.

## Test Plan

- Added, `worker/deno/tests/provider_credential_stage_5973_test.ts`: the
  non-pooled second-credential test, the two-spent-labels test, the
  measured-beats-claim test, and the refused-pool-file-never-probed test (2
  probe calls before the fix, 0 after, with a positive control that probes once
  the file is fixed). The "enabled providers change" test's injected selector
  now picks codex's own token, since codex is staged too; its claude assertion
  is unchanged.
- Added, `worker/deno/tests/provider_credential_stage_5973_test.ts`: the Codex
  and Gemini login-seed test described under Evidence (failed under a mutation
  that drops `.json` files from the copy, passes at the head). The whole file
  ran 23 passed, 0 failed.
- Added, `worker/deno/tests/host_spent_credential_5973_test.ts`: list, replace,
  old-shape, malformed-entry, 16-entry cap, refused-shape and expired-drop
  tests. Existing tests now expect `[]` / `[record]` from
  `readHostSpentCredentials` instead of the old `null` / record. Two of them are
  renamed from "answers null" to "answers an empty list" to match. The expiry
  test removes the file before its second record, because the list correctly
  keeps the earlier label. Every behaviour assertion is kept.
- Added, `worker/deno/tests/run_worker_test.ts`: the quota-paused run passes
  `provider-2` through the real marker writer and reader, plus a control without
  a spent label. Both pin existing behaviour and are green on base.
- Changed, `worker/deno/tests/claude_credential_pool_test.ts`: three tests now
  inject `readPoolState: () => Promise.resolve(null)` so they no longer read the
  host's real `pool-state.json`; assertions unchanged.
- Red on base (this run): with `origin/main`'s production files and the head's
  test files, the non-pooled, two-spent-labels and measured-beats-claim tests
  failed (3 failed, 0 passed); all pass at the head.
- `deno task test:unit` over every unit test, on the code before the final
  comment/doc commit: parallel pass PASSED in 14m24s, serial pass PASSED in
  5m04s. After the final commit, `provider_credential_stage_5973`,
  `host_spent_credential_5973`, `container_launch_plan_command`,
  `recovery_authority_4417` and `credential_isolation_5849` ran 67 passed, 0
  failed. The docs tests (`threat_model_docs`, `containment_docs`,
  `credential_isolation_5849`, `agent_credential_pat_coordination_5879_docs`)
  ran 32 passed, 0 failed.
- `./quality.sh < /dev/null` on the final code:
  `Result: PASSED (with skipped
  checks)`.

## Merge verification

- CI on the pushed head and the routine code review: pending.

## Not done

- A second credential in a form other than `KEY=value` (JSON, bare key) is not
  detected and is staged.
- Concurrent runs inside one container still share the one selected token.
- A model cap that the budget headers do not show can let the main loop
  re-select the capped token, because the host's measurement now outranks the
  run's claim.
- No test runs a harmless operation through a launched agent; the evidence is
  the production launch plan and its staged mounts.
- The reviewers ran as general-purpose agents because the dedicated
  `spec-reviewer` and `standards-reviewer` agents returned HTTP 429 (Fable
  limit).
