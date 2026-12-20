# Keep unselected provider credentials outside the agent container (Issue #5973)

## Summary

Before this change, the container launch plan mounted each enabled provider's
whole credential sub-directory read-only. A host with a Claude token pool
(`claude/provider.env`, `claude/provider-2.env`, …) therefore exposed every pool
token inside the container, although the worker exported only one.

Now the host launch-plan command (`buildLaunchPlanForCommand`) picks one pool
token per pooled provider at launch, with the pool's own start-up selector and
budget probe. It copies only that token file, plus the sub-directory's non-token
regular files, into `~/.vibe-coder/run-credentials/<container-name>/<subdir>/`
(directories 0700, files 0600), and mounts that copy read-only in place of the
whole sub-directory. Before copying, the host runs the worker preflight's own
token-file rule (`checkProviderTokenFiles`, extracted from
`checkCredentialPreflight`) over the whole pool. A pool file that is not
owner-only or carries an unrecognised variable refuses the launch, as do a
failed selection and a failed stage. The plan command exits non-zero, removes
its own staged copy, and names codes, paths and labels, never values.

Beside the selected token the host writes `pool-state.json`: every pool member's
label and the budget figures the selection measured, never a token value. The
weekly pace gate in the container judges the whole pool from it. When the held
token is spent and another host label has budget, the run does not fall back to
another provider: the health gate ends the launch as a quota pause, a review
round exits 79 (80 at the Opus step-down) and the review script re-plans it with
every subscription already tried for that model excluded, so the host stages an
untried one, and a babysitter repair parks with its quota status. `run.sh`,
`run.ps1`, the review runner and the babysitter remove their own container's
staged copy on exit, failure and cancellation, and warn (naming the path) when
they cannot. #5972's unattended suite has a relaunch and concurrent-cleanup
scenario. R9 stays open, because the selected token is still readable inside the
container. A run that ends so the host selects another token names its spent
label in the quota-pause marker; the host restart-backoff keeps it in
`~/.vibe-coder/run-credentials/.claude-spent.json` (outside every container
mount), and the next launch plan records it as spent before selecting, so a
failed budget probe does not re-select it. Because that marker directory is
container-writable, the label must be a credential file stem and its reset is
clamped when the host accepts it, to a fixed expiry seven days out at most. The
host reads every token file, non-token provider file, `pool-state.json` and
spent record within 64 KiB (`MAX_CREDENTIAL_INPUT_BYTES`). Four criteria are
partial (below). Part of #5973.

## Spec

### Intent and Rationale

- The host launcher already reads and budget-probes the Claude pool (the restart
  backoff's `poolHasAnotherTokenWithBudget`), so selection moved to the host at
  launch, using existing support. No broker or new service was added.
- A staged copy, rather than a single-file mount, works on every runtime: Apple
  container cannot mount a single file, which is also why the configuration is
  staged.
- A per-container staging key (`vibe-coder-$$`, `review-fleet-prs-<dir>`, the
  babysitter's container name) lets concurrent launches stage and clean up
  without touching each other.

### Essential Design Decisions

- Rotation across the pool is per launch. A staged container holds one token
  plus the non-secret `pool-state.json` (labels and launch-time budgets, parsed
  strictly, free text dropped). A spent held token with another label in budget
  ends or defers the launch for reselection instead of switching to
  `agent_provider_fallback`. With no state, or every other label spent or
  unmeasured, the provider fallback runs as before. The in-run switch between
  Claude subscriptions (Issue #2637) still runs when the container's credential
  directory holds more than one pool token (a plan built without staging, such
  as the tabletop runner); `docs/SETUP.md` now says so.
- The host judges the whole pool with the preflight's own token-file rule before
  copying, because the in-container preflight sees only the staged copy.
- The plan command is granted `--allow-net=api.anthropic.com` in every launcher
  so the budget probe can run. No other host is granted.
- Pool state is written only on the default selector path. An injected selector
  (tests) writes none and probes nothing. `pool-state.json` is versioned; a file
  carrying the removed `observedAtMs` key still parses (the parser ignores
  unknown keys), so this change reads the old shape rather than bumping the
  version.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@bb819eb4e48e — since
  2026-12-15T19:18:52Z (issue opened) — NOT verified: `THREAT-MODEL.md` is named
  without a directory and is not a file at the root of main, so it was not
  checked. Classification: **actionable**. The worker's check was unverified, so
  an earlier pass of this run listed the commits itself with
  `gh api "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=2026-12-15T19:18:52Z&path=docs/THREAT-MODEL.md"`.
  It returned only #5879's commits (`768a9a924f`, `bf4861ff38`), which change
  R11 (GitHub authentication), not R9. The same query for `INTENT.md` returned
  nothing. Main moved to `bb819eb4e48e` (#5982, the #5972 suite) since, and that
  is merged into this branch.
- No container was started and no live credential was read. All evidence comes
  from the production launch-plan command and launchers with synthetic tokens.
- The previous run's usage-limit signal lives in the work volume, which the host
  cannot read, so the spent label travels through the quota-pause marker in the
  host-shared log directory. That directory is container-writable, so the
  marker's label is accepted only as a credential file stem and its reset is
  clamped when the host accepts it, with the acceptance time kept; a forged one
  can hold at most one label out of the host's selection for at most seven days
  from acceptance, and never stage more than one token.

## Evidence

Backend and launcher change; no UI files.

```mermaid
sequenceDiagram
    participant L as run.sh / run.ps1 / review runner / babysitter (host)
    participant P as container-launch-plan (host)
    participant H as ~/.vibe-coder/credentials/claude (pool)
    participant S as ~/.vibe-coder/run-credentials/<name>/claude
    participant C as Container (worker + agent)
    L->>P: plan (--allow-net=api.anthropic.com)
    P->>H: preflight token-file rule, probe budgets, select one
    P->>S: copy selected token + non-token files + pool-state.json
    P-->>L: plan mounts S read-only (not H)
    L->>C: run
    C-->>L: exit (quota pause / exit 79 / park 43 when another label has budget)
    L->>S: remove own staged copy (exit, failure, SIGTERM, abort)
    L->>P: next launch selects again
```

- Red then green:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: the launch-plan command mounts only the selected provider token and leaves the unselected pool file on the host`.
  Run against a worktree of `origin/main` with only the new test and the new
  module copied in (`deno test --no-check`), it FAILED with `AssertionError`,
  because base mounts `credentials/claude` whole. It passes at head.
- Trigger closed: the original trigger is the whole provider sub-directory
  mounted read-only, which put the unselected `provider-2.env` inside an
  agent-visible mount. That path now mounts the staged directory, which never
  receives an unselected token file. The copy loop skips every name equal to
  `credentials.file` or matching `tokenPool.fileMatch` except the selected path,
  and any other file whose content holds a provider credential variable or a
  pool token's value, and does not follow symlinks or sub-directories. Every
  token-named entry is read before discovery through the bounded no-follow
  reader (a symlink, hard link, special file or one over 64 KiB refuses the
  launch, redacted) and the selected token is staged from those validated bytes,
  never a second dereferencing copy. A failed selection or stage throws before
  any plan is returned, and nothing falls back to the whole directory. No
  trivial bypass exists on the launch-plan command path; the remaining exposures
  are the limits listed in R9.
- Issue numbers this diff cites:
  - #5973: Keep unselected provider credentials outside the agent container
    during launch and recovery (R9)
  - #5972: Unattended holiday completion regression: prove approved batches
    finish safely without human babysitting
  - #5982: Unattended holiday completion regression: prove approved batches
    finish safely without human babysitting (Issue #5972) (merged PR)
  - #5849: Verify closed credential-isolation acceptance with disposable
    synthetic-credential tests
  - #5879: Isolate each LLM run with a single-repository GitHub App token and
    automatic renewal
  - #3699: Remove readable provider and gh credentials from the agent subprocess
  - #2637: Pace projection switches the host to DeepSeek before Claude is
    drained; fall back only on real exhaustion
  - #2647: Pace guard judges one Claude token; decide 'won't make it' across the
    whole credential pool, counting windows that reopen soon
  - #5164: review-fleet-prs runner failing on GRQ-25: round failed (exit 127):
    review round exited 127

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Keep the provider pool under trusted worker control — evidence:
  `worker/deno/lib/provider_credential_stage.ts` — reviewer: met
- **partial** — Give the agent only the selected run's necessary provider access
  — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: the launch-plan command mounts only the selected provider token and leaves the unselected pool file on the host`
  — reviewer: partial — reason: the Claude pool is cut to one token, but other
  enabled providers' single fallback credentials (Codex, Gemini, DeepSeek) are
  still mounted whole, and the token is selected per container, so concurrent
  runs in one container share it; both limits are recorded in R9
- **partial** — Exclude unselected credentials and other runs' state from all
  agent-visible mounts and launch inputs — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: concurrent stagings are independent and restaging replaces`,
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: a credential kept under a non-token name is not staged, judged by content`
  — reviewer: partial — reason: unselected Claude pool tokens are excluded, but
  other enabled providers' sub-directories (Codex, Gemini and DeepSeek single
  fallback credentials) are still mounted whole, and concurrent runs within one
  container share its one selected token and account; both limits are recorded
  in R9 and `docs/CONTAINMENT.md`
- **partial** — Preserve the owner's subscription login model and supported
  rotation, fallback, retry and recovery paths — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: the launch-plan command leaves out the label the last run found spent when every budget probe fails`,
  `worker/deno/tests/host_spent_credential_5973_test.ts::Issue #5973: the restart-backoff keeps the spent label a quota pause names on the host, outside every container's staged directory`,
  `worker/deno/tests/run_core_test.ts::run_core - a spent held credential with another host pool token in budget ends the launch as a quota pause, not a fallback (Issue #5973)`,
  `worker/deno/tests/review_fleet_prs_runner_test.ts::run.sh relaunches a capped round on each untried subscription in a three-subscription pool until one completes it (Issue #5973)`,
  `worker/deno/tests/review_fleet_prs_runner_test.ts::run.sh relaunches at the step-down with that model's own tried list (Issue #5973)`,
  `worker/deno/tests/review_round_test.ts::a relaunched round never asks again for a subscription an earlier container tried, and resumes at the step-down on an untried one (Issue #5973)`,
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: with budgets unchanged after a model cap, the production plan stages each untried subscription of a three-subscription pool in turn`,
  `worker/deno/tests/claude_relaunch_production_wiring_5973_test.ts::Issue #5973: the production run-core deps relaunch for another host pool label with budget, and not when every other label is spent`
  — reviewer: partial — reason: rotation now runs across launches rather than
  inside one container. A review round carries its tried subscriptions per
  model, so it tries every eligible one for Fable and for Opus before the
  fallback chain (bounded at eight relaunches). A worker run hands the host only
  the most recent spent label, so with several spent tokens and failing budget
  probes an earlier spent one can be selected again. No test drives the
  `run_worker.ts` step that copies `spentCredential` into the marker, though
  both sides of it are tested. Not exercised on a live fleet host
- **partial** — Keep provider selection with trusted orchestration — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: without an injected selector the launch-plan command stages the pool token the budget probe ranks first`,
  `worker/deno/tests/host_spent_credential_5973_test.ts::Issue #5973: a spent record expires seven days after the host accepted it, however often it is read, and a nearer reset is unchanged`
  — reviewer: partial — reason: the host selects, but it reads the previous
  run's spent label from the quota-pause marker in the container-writable log
  directory; the host clamps that reset when it accepts the marker and keeps the
  fixed expiry with the acceptance time, so a forged marker can still hold one
  label out of selection for up to seven days from acceptance
- **met** — Preserve container isolation and egress restrictions throughout —
  evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: every runtime mounts the staged claude directory read-only without the unselected file`
  — reviewer: met
- **met** — If isolation cannot be established, pause the affected launch with
  redacted diagnostics, retain work and retry safely — evidence:
  `worker/deno/tests/run_sh_launcher_test.ts::run.sh - refuses the launch with a redacted diagnostic when the host credential pool fails its check, starts no container and leaves no staged copy (Issue #5973)`,
  `worker/deno/tests/run_sh_launcher_test.ts::run.sh - a launch refused for a failing host credential pool records its failure for the self-heal backoff, keeps the work volumes, and the next launch retries once the pool passes (Issue #5973)`,
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: a selector that picks nothing fails closed and leaves no staged directory`
  — reviewer: met
- **met** — Never fall back to a less isolated process or expose the full pool
  to recover — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: the launch-plan command refuses a pool file with an unrecognised variable, naming provider-token-file-unrecognised`
  — reviewer: met
- **met** — Clean up run-specific material after cancellation, exit and failed
  launch without disturbing concurrent jobs — evidence:
  `worker/deno/tests/run_sh_launcher_test.ts::run.sh - removes its own staged provider credential when the launch is cancelled with SIGTERM, and leaves a concurrent launch's copy (Issue #5973)`,
  `worker/deno/tests/review_fleet_prs_runner_test.ts::run.sh removes a stopped round's staged provider credential and leaves a concurrent launch's copy (Issue #5973)`,
  `worker/deno/tests/fleet_babysitter_container_4738_test.ts::abort while the repair runs removes the repair's own staged provider credential and leaves a concurrent copy (Issue #5973)`
  — reviewer: met — reason: a SIGKILLed launcher runs no handler and leaves its
  copy on the host, like its plan file; that copy is never mounted into another
  container
- **met** — Extend the existing credential isolation fixtures with synthetic
  credentials — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts::Issue #5849: the threat model records what the coding agent identity can read`
  — reviewer: met
- **met** — Exercise the production launch plan across supported runtimes,
  provider changes, concurrent runs, restart and cleanup — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: the launch-plan command stages only the selected token on every host platform's runtime and when the enabled providers change`,
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts::Issue #5972: a relaunch after the held Claude pool token is spent mounts only the newly selected token, and ending one launch leaves a concurrent one's credentials (Issue #5973)`
  — reviewer: met
- **met** — Confirm the intended harmless operation still succeeds — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: the launch-plan command mounts only the selected provider token and leaves the unselected pool file on the host`
  — reviewer: met
- **met** — Fail if a second credential is exposed even through read-only mounts
  — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts::Issue #5849: the threat model records what the coding agent identity can read`
  — reviewer: met
- **met** — Do not rely on file modes alone — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: a credential kept under a non-token name is not staged, judged by content`
  — reviewer: met
- **met** — Use no live secrets or production mutations — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts` — reviewer: met
- **met** — Update R9 and the existing containment documentation with the
  remaining limit if the selected credential is still readable — evidence:
  `docs/THREAT-MODEL.md`, `docs/CONTAINMENT.md` — reviewer: partial — reason:
  the reviewer found `docs/SETUP.md`, `docs/CONTAINER.md`, `docs/CONTAINMENT.md`
  and R9 still saying the host selection ignores the previous run's spent label;
  those sentences were corrected in this diff (`fb5127e721`), and the remaining
  limit was already recorded
- **met** — Keep any operational verification separate from coding acceptance —
  evidence: `docs/THREAT-MODEL.md` — reviewer: met
- **met** — No claim of full isolation from a launch-plan test alone — evidence:
  `docs/THREAT-MODEL.md` — reviewer: met
- **met** — Coordinate unattended regression coverage with #5972 — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts::Issue #5972: a relaunch after the held Claude pool token is spent mounts only the newly selected token, and ending one launch leaves a concurrent one's credentials (Issue #5973)`
  — reviewer: met
- **unrequested** — The review-round relaunch protocol (exits 79 and 80,
  `--tried-labels`, `--start-phase step-down` and, on the last of at most eight
  re-plans in `round_job`, `--relaunched`; the plan command's
  `--exclude-pool-labels` and `--pool-label-out`) — reviewer: unrequested —
  reason: a round container now holds one subscription, so this is how the round
  keeps rotation across the host pool
- **unrequested** — The babysitter repair parks with exit 43 when another host
  label has budget — reviewer: unrequested — reason: the same rotation for the
  babysitter, instead of buying the paid fallback
- **unrequested** — `pool-state.json` in the container's credential mount —
  reviewer: unrequested — reason: labels and budgets only, so in-container code
  that judged the whole pool still can
- **unrequested** — The babysitter's Chromium check and preflight nest inside
  the cleanup `try`, and its repair-mount allow-list accepts the staged path —
  reviewer: unrequested — reason: cleanup needs the `finally`, and the plan now
  produces that mount source
- **unrequested** — `--allow-net=api.anthropic.com` on the host plan command in
  `run.sh`, `run.ps1` and the review `run.sh` — reviewer: unrequested — reason:
  the host selection's budget probe needs it; no other host is granted
- **unrequested** — `.github/gitleaks.toml` path allow-list and
  `docs/audits/lib-sweep-coverage/top-up-5973.json` — reviewer: unrequested —
  reason: the synthetic fixtures and the new modules need them

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Check where you insert: the pool-label pattern sat between the
  marker file name's doc comment and its constant — evidence:
  `worker/deno/lib/quota_pause.ts:43` — reason: fixed in this diff
- **violation** — Docs the diff edits contradicted the head code (the host
  selection "not primed" from the previous run's spent label) — evidence:
  `docs/SETUP.md:1194` — reason: fixed in this diff (also `docs/CONTAINER.md`,
  `docs/CONTAINMENT.md` and R9 in `docs/THREAT-MODEL.md`)
- **violation** — A doc comment did not match the parser (unknown keys are
  ignored) — evidence: `worker/deno/lib/claude_pool_state.ts:127` — reason:
  fixed in this diff
- **violation** — A stale comment said selection stays at worker start —
  evidence: `worker/deno/commands/container_restart_backoff.ts:281` — reason:
  fixed in this diff
- **violation** — Do not swallow errors: `readHostSpentCredential` dropped read
  and parse errors silently — evidence:
  `worker/deno/lib/provider_credential_stage.ts:311` — reason: fixed in this
  diff (only `NotFound` is silent; any other failure writes one warning naming
  the path and error kind)
- **violation** — DRY: the pool-label rule was written three times, and the
  copies disagreed on the 64-character cap — evidence:
  `worker/deno/lib/provider_credential_stage.ts:269` — reason: fixed in this
  diff (`POOL_LABEL_PATTERN` in `worker/deno/lib/claude_pool_state.ts`, imported
  by the other two)

- **violation** — Never fail silently: the launchers swallowed a failed removal
  of the staged credential copy (`|| true`, `-ErrorAction SilentlyContinue`) —
  evidence: `run.sh:430` — reason: fixed in this diff (`run.sh`, `run.ps1` and
  the review runner's `remove_round_credentials` now warn, naming the path; the
  runner also logs an unsafe name)
- **violation** — Change every copy of a twinned rule: the shell launchers
  restate the staging root and the safe-name check with no parity test —
  evidence: `.claude/skills/review-fleet-prs/scripts/run.sh:559` — reason: fixed
  in this diff (the runner tests build the staged path from
  `PROVIDER_CREDENTIAL_STAGE_SUFFIX`, and changing the runner's root turned all
  three runner cleanup tests red; the `run.sh` and `run.ps1` cleanup tests stage
  through the TS owner and clean up through the shell copy, so a drift in either
  copy leaves the directory and fails them)
- **violation** — "How" tests: call-count and call-argument assertions on fakes
  — evidence: `worker/deno/tests/review_round_test.ts:1024` — reason: fixed in
  this diff (removed there, in `run_core_test.ts` and in
  `claude_pool_state_5973_test.ts`; outcome assertions kept, and the tried-label
  exclusion is asserted through the production factory)
- **violation** — A skip without a stated reason — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts:387` — reason: fixed
  in this diff (Windows has no POSIX mode bits)
- **violation** — Replacing a rule deletes the old one: the summary said in-run
  switching was replaced, while the code keeps it — evidence:
  `docs/SETUP.md:1514` — reason: fixed in this diff (it is not replaced: it
  still runs when the container holds more than one pool token, and
  `docs/SETUP.md` and this summary now say so)
- **violation** — The PR summary contradicted the diff and listed own-line
  breaches as standing — evidence:
  `docs/archive/pr-summaries/pr-summary-5973.md:250` — reason: fixed in this
  diff (rewritten from the head diff)
- **violation** — Issue numbers cited as provenance were not listed with their
  titles — evidence: `docs/archive/pr-summaries/pr-summary-5973.md:1` — reason:
  fixed in this diff (listed under Evidence after `gh api` lookups)
- **violation** — Every changed call site needs a test: the runner's re-plan
  failure branch in `round_job` had none — evidence:
  `.claude/skills/review-fleet-prs/scripts/run.sh:515` — reason: fixed in this
  diff
  (`worker/deno/tests/review_fleet_prs_runner_test.ts::run.sh fails a round whose relaunch cannot be re-planned, and removes the first plan's staged credential (Issue #5973)`)
- **violation** — Every changed call site needs a test through the production
  defaults (`createProductionRunCoreDeps`, `createReviewRoundDeps`) — evidence:
  `worker/deno/lib/run_core_production_deps.ts:1176` — reason: fixed in this
  diff (`worker/deno/tests/claude_relaunch_production_wiring_5973_test.ts`)
- **violation** — Nothing exists only for a test to read (`parseClaudePoolState`
  exported for its test; `observedAtMs` read by no decision) — evidence:
  `worker/deno/lib/claude_pool_state.ts:134` — reason: fixed in this diff
  (unexported and tested through `readClaudePoolState`; the field removed, with
  an old-shape test)
- **violation** — Earlier rounds: the `REVIEW_ROUND_RELAUNCH_EXIT` twin, a
  silent invalid `pool-state.json`, a stale exhaustion log line, the babysitter
  doc rule, the babysitter's copy of the relaunch choice, and test-only
  `label`/`now` members — evidence: `worker/deno/lib/claude_pool_state.ts:181` —
  reason: fixed in this diff
- **clean** — Edited expectations in existing tests still go red without the
  change (launcher mount expectations, the #5849 R9 half, the #5164 plan test);
  check where you insert (review-only); DRY (`hasBudgetLeft` moved,
  `checkProviderTokenFiles` shared, the babysitter calls `relaunchLabel`); named
  tests exist; path confinement by allow-list; fail-closed staging; secret
  redaction; temp-dir isolation; no network in tests; Australian spelling.
  Optional items noted and not acted on: the stage's `stat` error is reported as
  "not a directory", a test overwrites `globalThis.fetch`, and
  `providerCredentialStageDir` is exported for tests as well as the launchers'
  callers.

## Test Plan

- Added `worker/deno/tests/provider_credential_stage_5973_test.ts` (18 tests at
  the head): the launch-plan command with an injected and with the default
  budget-ranked selector, every runtime and host platform with changing
  providers, concurrent and restaged containers, fail-closed refusals
  (`credential-permissions-too-open`, `provider-token-file-unrecognised`, an
  empty selection) each with an allowed control, the path-segment allow-list,
  and non-token files judged by content.
- Added `worker/deno/tests/claude_pool_state_5973_test.ts` (8 tests at the
  head): strict parsing through `readClaudePoolState`, an old-shape file
  carrying `observedAtMs`, `relaunchLabelWithBudget`, a pool over a staged
  one-token directory with and without state, a failing injected read, and the
  review-round command's exit 79 then fallback with `--relaunched`.
- `worker/deno/tests/host_spent_credential_5973_test.ts` covers the
  restart-backoff command writing the host record from a marker naming a spent
  label (control: a marker naming none writes nothing), and an unsafe label in
  the marker is dropped. It passes the host
  home through `createContainerRestartBackoffCommand(env)`, the command's
  injected env lookup (production defaults it to the real environment), so it
  changes no process-wide state and
  `worker/deno/tests/parallel_safety_cap_test.ts` passes. Added to
  `provider_credential_stage_5973_test.ts` a plan whose every budget probe
  fails: with the record it stages `provider-2`, without it (control)
  `provider`. `run_core_test.ts`'s relaunch test now asserts the result's
  `spentCredential`.
- Added `worker/deno/tests/claude_relaunch_production_wiring_5973_test.ts` (2
  tests): `createProductionRunCoreDeps` and `createReviewRoundDeps` over a
  synthetic staged pool name `provider-2`, with spent and already-tried controls
  answering null.
- Added to `worker/deno/tests/run_sh_launcher_test.ts`: cleanup after a failed
  run, after SIGTERM cancellation (with a mid-run check that the staged copy
  exists), and a refused launch (a 0644 `provider-2.env`: non-zero exit,
  `credential-permissions-too-open`, no token value in the output, no container
  run, no staged copy; control without the file launches). Its `run.ps1` twin
  for a failed run is in `worker/deno/tests/run_ps1_launcher_test.ts`.
- Added to `worker/deno/tests/review_fleet_prs_runner_test.ts`: relaunch once,
  at most once, not for another failure, the exit-79 parity test, cleanup of a
  stopped and of a finished round, and a relaunch whose re-plan fails. The last
  test proves the staged copy is gone when the round ends; `reap` would also
  remove it, so it does not isolate the removal before the re-plan.
- Added to `worker/deno/tests/fleet_babysitter_container_4738_test.ts`: an
  aborted repair removes its own staged copy and leaves a concurrent one.
- Added to `worker/deno/tests/run_core_test.ts` (2), `review_round_test.ts` (2),
  `babysitter_provider_choice_4738_test.ts` (1),
  `babysitter_repair_4738_test.ts` (1) and
  `unattended_holiday_completion_5972_test.ts` (1): the quota-pause, relaunch
  and park paths, each with a control that still falls back.
- Edited existing tests:
  - `worker/deno/tests/credential_isolation_5849_test.ts::Issue #5849: the threat model records what the coding agent identity can read`:
    its R9 half now drives `buildLaunchPlanForCommand` and checks readability by
    file content; the R11 half is unchanged.
  - `worker/deno/tests/container_launch_plan_command_test.ts::review launch plan installs Claude and Codex without mounting worker Codex credentials (Issue #5164)`:
    the whole-mount equality became targets and flags plus every non-claude
    source, because the claude source is per container; the `/codex` absence and
    build-argument checks still protect #5164.
  - `run_sh_launcher_test.ts`, `run_ps1_launcher_test.ts` and
    `launcher_parity_test.ts`: the expected claude mount source is the staged
    path, with the container name normalised; every other assertion is kept.
  - `fixtures/launcher_harness.ts` and `recovery_authority_4417_test.ts` write
    `provider.env` owner-only, as `./setup.sh` does.
  - Removed assertions, all "how" assertions on fakes: the `asked` counter in
    `run_core_test.ts`, the `asked` count and arguments (and the later
    `asked === sub-c` result of the injected relaunch helper) in
    `review_round_test.ts`, whose third container is now launched on the label
    the second relaunch named, so a repeat shows in its models and completion,
    and the read counter in `claude_pool_state_5973_test.ts`. The outcomes they
    sat beside (exit code, provider run, fallback probed) are still asserted,
    and the tried-label exclusion is asserted in
    `claude_relaunch_production_wiring_5973_test.ts`.
- Targeted runs with stdin from `/dev/null`, whole files at the head:
  `run_sh_launcher_test.ts` (137 tests), `review_fleet_prs_runner_test.ts`
  (86), `run_ps1_launcher_test.ts` (52), `review_round_test.ts` (38),
  `fleet_babysitter_container_4738_test.ts` (56), `run_core_test.ts` (84), and
  `claude_pool_state_5973_test.ts` with
  `babysitter_provider_choice_4738_test.ts` and
  `container_launch_plan_command_test.ts` (36). `bash -n` and `shellcheck` are
  clean on both shell scripts, and `run.ps1` parses with 0 errors.
- After the spent-label change, with stdin from `/dev/null`: the spent-record,
  staging and quota-pause suites; the #5973 filters of `run_core_test.ts` and
  `claude_relaunch_production_wiring_5973_test.ts`; and
  `container_restart_backoff_test.ts`, `claude_credential_pool_test.ts` and
  `container_launch_plan_command_test.ts`. The worker re-runs the quality gate
  over this head.
- After the final review round: added to `run_sh_launcher_test.ts`
  `run.sh - a launch refused for a failing host credential pool records its failure for the self-heal backoff, keeps the work volumes, and the next launch retries once the pool passes (Issue #5973)`
  (pins the launcher's existing EXIT-trap recording; it passed when added);
  added to `worker/deno/tests/host_spent_credential_5973_test.ts`
  `Issue #5973: a spent record's reset is clamped to seven days out and a nearer one is unchanged`
  (red before the clamp, green after),
  `Issue #5973: a malformed spent record answers null without throwing` and
  `Issue #5973: a 65-character spent label is refused and a 64-character one is accepted`
  (both green before and after: they pin existing behaviour through the shared
  pattern); and a 65-character member to
  `worker/deno/tests/claude_pool_state_5973_test.ts::Issue #5973: the pool state rejects unsafe labels and malformed shapes`
  (red before the shared 64-character cap, green after). The six
  spent-label/pool-state/quota-pause/restart-backoff test files passed (84), the
  docs and #5849 tests passed (30), and the #5973 filter of
  `run_sh_launcher_test.ts` passed (4).
- `./quality.sh < /dev/null` passed on `fb5127e721`, the final code head (every
  stage PASSED, including deno tests, semgrep, gitleaks and markdownlint; config
  integration and checkov SKIPPED by the gate itself).
- After fleet review 6378462402:
  - Review-round rotation: replaced the runner's relaunch tests (once, at most
    once) with
    `review_fleet_prs_runner_test.ts::run.sh relaunches a capped round on each untried subscription in a three-subscription pool until one completes it (Issue #5973)`,
    `...::run.sh relaunches at the step-down with that model's own tried list (Issue #5973)`
    and
    `...::run.sh bounds a round's relaunches and runs the last with --relaunched, failing one that still asks (Issue #5973)`.
    Their round stubs exit with the imported `REVIEW_ROUND_RELAUNCH_EXIT` and
    `REVIEW_ROUND_STEP_DOWN_RELAUNCH_EXIT`, which replaces the removed
    source-pattern parity test
    (`the runner's relaunch status matches the review round's REVIEW_ROUND_RELAUNCH_EXIT`).
    Added
    `review_round_test.ts::a relaunched round never asks again for a subscription an earlier container tried, and resumes at the step-down on an untried one (Issue #5973)`
    and the production-plan
    `provider_credential_stage_5973_test.ts::Issue #5973: with budgets unchanged after a model cap, the production plan stages each untried subscription of a three-subscription pool in turn`.
  - Spent-record expiry: replaced the clamp test with
    `host_spent_credential_5973_test.ts::Issue #5973: a spent record expires seven days after the host accepted it, however often it is read, and a nearer reset is unchanged`,
    and added a record without an acceptance time (refused) and an over-cap
    record (refused) with an at-cap control.
  - Bounded reads: added to `provider_credential_stage_5973_test.ts` an
    oversized non-token file (left on the host) with an at-cap control, an
    oversized token file (redacted refusal, staged copy removed) with a
    within-cap control, and an over-cap `pool-state.json` (judged absent) with
    an at-cap control.
  - Removed the `credentialCalls` count assertions from
    `babysitter_provider_choice_4738_test.ts::a spent held Claude token defers for reselection instead of buying DeepSeek when another host pool label has budget (Issue #5973)`;
    the deferral and the DeepSeek choice are still asserted.

## PR #5988 review round: token-file confinement

- Defect class: a token-named entry that `readDir` reports as not a regular file
  (a symlink) skipped the new required-input check, then
  `discoverProviderTokenFiles`, `checkProviderTokenFiles` and the copy followed
  it unbounded. Fixed in `worker/deno/lib/provider_credential_stage.ts` by
  `readRequiredTokenInput` (calls `readCredentialInput`, i.e.
  `readTextFileNoFollow` with the 64 KiB cap) on every non-directory token-named
  entry before discovery, and on the selected path at copy time.
- Added `worker/deno/tests/provider_credential_stage_5973_test.ts`: the
  production-plan tests "the production plan refuses an oversized token file,
  keeps a concurrent launch's staged copy, and launches at the cap" (green on
  the base size check; it pins the production-plan path with a concurrent copy)
  and "the production plan refuses a token-named symlink to a file outside the
  provider root and never stages its contents" (failed before the fix with
  "Expected function to reject", for both the primary and a pool file; passes
  with a regular in-root control, redacted refusals and the concurrent copy
  intact).
- Checks on this head: `deno task test:unit` over
  `provider_credential_stage_5973_test.ts`, `review_round_test.ts` (56 passed),
  then `credential_isolation_5849_test.ts`,
  `container_launch_plan_command_test.ts` and
  `claude_relaunch_production_wiring_5973_test.ts` (14 passed); `deno fmt`,
  `deno lint` and `deno check` clean on the three changed files. The full
  quality gate was not run in this pass.

## PR #5988 CI repair: `gate` closed by a cancelled integration job

- `validate-scripts / integration tests (not a required check)` passed all 799
  tests (19m45s) and was then cancelled by its own `timeout-minutes: 20` cap; a
  cancelled called job closes `gate` even under `continue-on-error`. Raised the
  cap to 30 in `.github/workflows/validate-scripts.yml`. No code or test change.
- Checks run: none beyond reading the job log; the gate is verified by CI.


## PR #5988 review repair — 20 December 2026

The new reselection-backoff test now asserts only the returned outcome and
sleep, retaining its ordinary-pause control. Its helper-call tracking array
and assertion were removed as requested by review.

Three behavioural regressions in `run_worker_test.ts` drive `runCoreLoop` with
the real host-pool relaunch rule, pass its result through `runWorker` and the
production quota-marker writer, then consume the file in a separate host
process running `createContainerRestartBackoffCommand`. They assert 60 seconds
when another label has 10% budget, 60 seconds when its launch-time budget is
stale and a fallback is configured, and the ordinary 3,600-second pause when
all labels were already spent. Health/budget responses and time are controlled;
credentials are synthetic and the child process uses a cleared environment.
No production behaviour is changed by this repair.

The existing run-core fixture moved unchanged into
`tests/support/run_core_fixture.ts`, shared by the original run-core suite and
the new worker tests; it is not copied into a second implementation. Removing
only the production marker's `spentCredential` propagation made both
reselection cases fail with `sleep: "3600"` instead of `"60"`; the ordinary
pause control still passed. That mutation was restored before verification.

Validation: 154 tests passed across the run-core, run-worker, host-spent,
production-relaunch and credential-stage suites. Formatting and lint passed
on all four changed TypeScript files. The unit runner correctly excluded the
backoff integration suite; its separate run passed all 51 tests. Type checks
passed, and `deno task check:manifests` passed 948 tests with one ignored.
The full repository quality gate is left to CI for this test-only review repair.
