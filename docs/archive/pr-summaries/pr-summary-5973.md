# Keep unselected provider credentials outside the agent container (Issue #5973)

## Summary

Up to this change, the container launch plan mounted each enabled provider's
whole credential sub-directory read-only. So a host with a Claude token pool
(`claude/provider.env`, `claude/provider-2.env`, …) exposed every pool token
inside the container, although the worker exported only one. Now the host
launch-plan command (`buildLaunchPlanForCommand`) picks one pool token per
pooled provider at launch, using the pool's own start-up selector and budget
probe. It copies only that token file, plus the sub-directory's non-token
regular files, into `~/.vibe-coder/run-credentials/<container-name>/<subdir>/`
(directories 0700, files 0600), and mounts that copy read-only in place of the
whole sub-directory. Before copying, the host runs the worker preflight's own token-file rule
(`checkProviderTokenFiles`, extracted from `checkCredentialPreflight`) over the
whole pool, because the preflight inside the container now sees only the
staged copy. A pool file that is not owner-only
(`credential-permissions-too-open`) or carries an unrecognised variable
(`provider-token-file-unrecognised`) refuses the launch, as do a failed
selection and a failed stage: the plan command exits non-zero, removes its own
staged copy, and the error names codes, paths and labels, never values. Beside
the selected token the host writes `pool-state.json`: every pool member's label
and the budget figures the selection measured, never a token value, so code in
the container that judges the whole pool still can. In the container, the Claude pool reads that state. The weekly pace gate
judges the whole pool. When the held token is spent and another host label has
budget, the run does not fall back to another provider. The health gate ends
the launch as a quota pause, a review round exits 79 and the review script
re-plans it once, and a babysitter repair parks with its quota status. Each
path lets the next launch's plan select the token that has budget. `run.sh`,
`run.ps1`, the review-round script and the babysitter remove their own
container's staged copy when they finish. #5972's unattended suite now has a
relaunch and concurrent-cleanup scenario. R9 stays open, because the selected
token is still readable inside the container. Criteria the reviewer did not
mark met are listed below. Part of #5973.

## Spec

### Intent and Rationale

- The host launcher already reads and budget-probes the Claude pool (the restart
  backoff's `poolHasAnotherTokenWithBudget`), so selection moved to the host at
  launch using existing support. No broker or new service was added.
- Staging a copy, rather than mounting a single file, works on every runtime:
  Apple container cannot mount a single file, which is the same reason the
  configuration is staged.
- A per-container staging key (the container name is `vibe-coder-$$` per
  launcher) lets concurrent launches stage and clean up without touching each
  other.

### Essential Design Decisions

- Rotation across the pool is now per launch. The container holds one token
  plus the host's non-secret `pool-state.json` (labels and the budget figures
  the host selection measured, parsed strictly, with free text dropped). When
  the held token is spent and the state shows another label with budget, the
  health gate ends the launch as a quota pause, a review round exits 79 (the
  review script re-plans and re-runs it once with `--relaunched`), and a
  babysitter repair parks with its quota exit 43. Each one defers to the next
  launch's selection instead of switching to `agent_provider_fallback`, Astra,
  Opus or paid DeepSeek. With no state, or with every other label spent or
  unmeasured, the provider fallback runs as before. In-run switching between
  Claude subscriptions (Issue #2637) is replaced by this relaunch.
- The host judges the whole pool with the worker preflight's own token-file
  rule (`checkProviderTokenFiles`, extracted from `checkCredentialPreflight`
  and called by both) before it copies anything. Inside the container the
  preflight sees only the staged copy, forced to 0600, so a wide or mistyped
  unselected pool file would otherwise go unreported.
- The host pool is not primed from the previous run's usage-limit signal,
  because that signal lives in the work volume. A probe that fails leaves a
  budget unknown, and the ranking falls back to its order.
- The plan command is granted `--allow-net=api.anthropic.com` in every launcher,
  so the budget probe can run. No other host is granted.
- Pool state is written only on the default selector path, whose snapshots
  are fresh, so writing it makes no extra probe. An injected selector (tests)
  writes none and probes nothing.
- Only the launch-plan command stages. `buildContainerLaunchPlan` called without
  `providerCredentialSources` (tests, the tabletop runner) still mounts the
  whole sub-directory. Other enabled providers' single-credential
  sub-directories (kept for supported provider fallback) are still mounted
  whole.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@768a9a924f4c — since
  2026-12-15T19:18:52Z (issue opened) — NOT verified: `THREAT-MODEL.md` is named
  without a directory and is not a file at the root of main, so it was not
  checked. Classification: **actionable**. The worker's check was unverified, so
  I ran
  `gh api "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=2026-12-15T19:18:52Z&path=docs/THREAT-MODEL.md"`
  myself. It lists only the #5879 commits `768a9a924f` and `bf4861ff38`, which
  change R11 (GitHub authentication), not R9. The same query for `INTENT.md`
  returns nothing.
- No container was started and no live credential was read. All evidence comes
  from the production launch-plan command with synthetic tokens.

## Evidence

Backend and launcher change; no UI files.

```mermaid
sequenceDiagram
    participant L as run.sh / run.ps1 (host)
    participant P as container-launch-plan (host)
    participant H as ~/.vibe-coder/credentials/claude (pool)
    participant S as ~/.vibe-coder/run-credentials/<name>/claude
    participant C as Container (worker + agent)
    L->>P: plan (--allow-net=api.anthropic.com)
    P->>H: preflight token-file rule, probe budgets, select one
    P->>S: copy selected token + non-token files + pool-state.json (labels, budgets)
    P-->>L: plan mounts S read-only (not H)
    L->>C: run
    C-->>L: exit (quota pause when the token is spent and another label has budget)
    L->>S: rm -rf own staged copy
    L->>P: next launch selects again
```

- Red then green:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: the launch-plan command mounts only the selected provider token and leaves the unselected pool file on the host`.
  I ran it against a worktree of `origin/main`, with only the new test and the
  new module copied in (`deno test --no-check`). It FAILED with
  `AssertionError`, because base mounts `credentials/claude` whole. It passes at
  head.
- Trigger closed: the original trigger is the whole provider sub-directory
  mounted read-only, so the unselected `provider-2.env` sat inside an
  agent-visible mount. That path now mounts the staged directory, which never
  receives an unselected token file. The copy loop skips every name equal to
  `credentials.file` or matching `tokenPool.fileMatch` except the selected path, and any other file whose content holds a provider credential variable or a pool token's value,
  and does not follow symlinks or sub-directories. A failed selection or stage
  throws before any plan is returned, and nothing falls back to the whole
  directory. I found no trivial bypass on the launch-plan command path. The
  remaining exposures are listed under Essential Design Decisions.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Keep the provider pool under trusted worker control — evidence:
  `worker/deno/lib/provider_credential_stage.ts` — reviewer: met
- **met** — Give the agent only the selected run's necessary provider access —
  evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: the launch-plan command mounts only the selected provider token and leaves the unselected pool file on the host`
  — reviewer: met
- **met** — Exclude unselected credentials and other runs' state from all
  agent-visible mounts and launch inputs — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: a credential kept under a non-token name is not staged, judged by content`,
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: concurrent stagings are independent and restaging replaces`
  — reviewer: met — reason: the reviewer's caveats are documented limits;
  other enabled providers' single fallback credentials are still mounted
  whole, and the content check matches this provider's variables and pool
  values
- **met** — Preserve the owner's subscription login model and supported
  rotation, fallback, retry and recovery paths — evidence:
  `worker/deno/tests/run_core_test.ts::run_core - a spent held credential with another host pool token in budget ends the launch as a quota pause, not a fallback (Issue #5973)`,
  `worker/deno/tests/review_fleet_prs_runner_test.ts::run.sh relaunches a round at most once, and fails one that asks again (Issue #5973)`,
  `worker/deno/tests/babysitter_repair_4738_test.ts::a provider choice deferred for another host subscription parks the repair with the quota status, not a failure (Issue #5973)`
  — reviewer: met
- **met** — Keep provider selection with trusted orchestration — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: without an injected selector the launch-plan command stages the pool token the budget probe ranks first`
  — reviewer: met
- **met** — Preserve container isolation and egress restrictions throughout —
  evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: every runtime mounts the staged claude directory read-only without the unselected file`
  — reviewer: met
- **met** — If isolation cannot be established, pause the affected launch with
  redacted diagnostics, retain work and retry safely — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: the launch-plan command refuses a pool token file that is not owner-only, naming credential-permissions-too-open`,
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: a selector that picks nothing fails closed and leaves no staged directory`
  — reviewer: met — reason: the reviewer called it weakly evidenced, because
  no test drives a staging refusal through the launcher's existing retry
  backoff
- **met** — Never fall back to a less isolated process or expose the full pool
  to recover — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: the launch-plan command refuses a pool file with an unrecognised variable, naming provider-token-file-unrecognised`
  — reviewer: met
- **partial** — Clean up run-specific material after cancellation, exit and
  failed launch without disturbing concurrent jobs — evidence:
  `worker/deno/tests/run_sh_launcher_test.ts::run.sh - removes its own staged provider credential after a failed run and leaves a concurrent launch's copy (Issue #5973)`,
  `worker/deno/tests/run_ps1_launcher_test.ts::run.ps1 - removes its own staged provider credential after a failed run and leaves a concurrent launch's copy (Issue #5973)`
  — reviewer: partial — reason: cancellation (the signal trap, the review
  runner's `stop_rounds`/`reap`, the babysitter's `discardStagedCredentials`)
  is not tested, and a SIGKILLed launcher's copy is never swept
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
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: the launch-plan command mounts only the selected provider token and leaves the unselected pool file on the host`,
  `worker/deno/tests/claude_pool_state_5973_test.ts` — reviewer: met
- **met** — Fail if a second credential is exposed even through read-only
  mounts. Do not rely on file modes alone — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: the launch-plan command mounts only the selected provider token and leaves the unselected pool file on the host`
  — reviewer: met
- **met** — Use no live secrets or production mutations — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts` — reviewer: met
- **met** — Update R9 and the existing containment documentation with the
  remaining limit if the selected credential is still readable — evidence:
  `docs/THREAT-MODEL.md`, `docs/CONTAINMENT.md` — reviewer: met
- **met** — Keep any operational verification separate from coding acceptance —
  evidence: `worker/deno/tests/credential_isolation_5849_test.ts` —
  reviewer: met
- **met** — No claim of full isolation from a launch-plan test alone — evidence:
  `docs/THREAT-MODEL.md` — reviewer: met
- **met** — Coordinate unattended regression coverage with #5972 — evidence:
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts::Issue #5972: a relaunch after the held Claude pool token is spent mounts only the newly selected token, and ending one launch leaves a concurrent one's credentials (Issue #5973)`
  — reviewer: met
- **unrequested** — The babysitter's repair-mount allow-list now accepts the
  staged `run-credentials` path, and its snapshot creation moved inside the
  cleanup `try` — reviewer: unrequested — reason: the production plan now
  produces that mount source, and cleanup needs the `finally`
- **unrequested** — The host plan command in `run.sh`, `run.ps1` and the review
  `run.sh` is granted `--allow-net=api.anthropic.com` — reviewer: unrequested
  — reason: the host selection's budget probe needs it; no other host is
  granted
- **unrequested** — `.github/gitleaks.toml` path allow-list and
  `docs/audits/lib-sweep-coverage/top-up-5973.json` — reviewer: unrequested —
  reason: the synthetic fixtures and the new modules need them

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Change every copy of a twinned rule: `run.sh` restated
  `REVIEW_ROUND_RELAUNCH_EXIT=79` with no parity test — evidence:
  `.claude/skills/review-fleet-prs/scripts/run.sh:57` — reason: fixed in this
  diff
  (`worker/deno/tests/review_fleet_prs_runner_test.ts::the runner's relaunch status matches the review round's REVIEW_ROUND_RELAUNCH_EXIT (Issue #5973)`)
- **violation** — Never fail silently: an unreadable or invalid
  `pool-state.json` became null with no log — evidence:
  `worker/deno/lib/claude_pool_state.ts:181` — reason: fixed in this diff
  (absent stays silent; an unreadable or invalid file is logged, by path,
  through the pool's log)
- **violation** — A new case re-reads the text it now reaches: the restored
  "every Claude credential is exhausted" line preceded the relaunch line —
  evidence: `worker/deno/lib/run_core_production_deps.ts:1153` — reason: fixed
  in this diff (it now says "every Claude credential in this container", in
  the code and `docs/SETUP.md`)
- **violation** — A code change owes a docs change: the babysitter's
  provider-selection rule omitted the relaunch deferral — evidence:
  `docs/workflows/fleet-pr-babysitter.md:683` — reason: fixed in this diff
- **violation** — DRY: the babysitter rebuilt the pool's relaunch choice —
  evidence: `worker/deno/lib/babysitter_provider_choice.ts:64` — reason: fixed
  in this diff (it now calls `createClaudeCredentialPool(...).relaunchLabel()`)
- **violation** — Nothing exists only for a test to read
  (`BabysitterRelaunchForCredential.label`, `relaunchLabel`'s `now` option) —
  evidence: `worker/deno/lib/claude_credential_pool.ts:264` — reason: fixed in
  this diff (both removed; the tests use the message and the pool clock)
- **violation** — Every changed call site needs a test through the production
  defaults: `createProductionRunCoreDeps` and `createReviewRoundDeps` are not
  driven through the relaunch path — evidence:
  `worker/deno/lib/run_core_production_deps.ts:1176` — reason: not fixed; the
  run_core and review_round tests inject the relaunch seam, and the pool's
  `relaunchLabel` is tested directly
- **violation** — Nothing exists only for a test to read:
  `parseClaudePoolState` is exported for its test, and `observedAtMs` is
  validated but read by no decision — evidence:
  `worker/deno/lib/claude_pool_state.ts:136` — reason: not fixed;
  `observedAtMs` records when the figures were measured, for a reader of the
  staged file
- **violation** — "How" tests (call-count assertions) — evidence:
  `worker/deno/tests/claude_pool_state_5973_test.ts:220`,
  `worker/deno/tests/run_core_test.ts:1472` — reason: not fixed
- **clean** — Australian spelling, `deno fmt --check`, `deno lint` and
  `deno check` on the changed files, temp-dir isolation, no network in tests
  (pool state is written only on the default-selector path, so injected
  selectors probe nothing), secret redaction (labels, codes and paths only,
  with free-text `detail` dropped from pool state), issue citations, a
  versioned persisted shape, bash-3.2-safe `run.sh`, 0600 fixtures matching
  `./setup.sh`, and positive controls on every refusal test.

## Test Plan

- Added `worker/deno/tests/provider_credential_stage_5973_test.ts` (7 tests):
  the launch-plan command with an injected selector; the default budget-ranked
  selector with a stubbed probe (it went red with the budgets swapped); every
  runtime; concurrent and restaged containers; fail-closed refusal with an
  allowed control; path-segment allow-list; non-token files.
- Edited
  `worker/deno/tests/credential_isolation_5849_test.ts::Issue #5849: the threat model records what the coding agent identity can read`.
  Its R9 half now drives `buildLaunchPlanForCommand` and checks readability by
  file content. It asserts R9 carries
  `unselected pool files not mounted (#5973)` exactly when the pool is not
  mounted, and `measured readable (#5849)` exactly when it is. The R11 half is
  unchanged.
- Edited
  `worker/deno/tests/container_launch_plan_command_test.ts::review launch plan installs Claude and Codex without mounting worker Codex credentials (Issue #5164)`.
  The whole-mount equality became an equality of targets and flags, plus sources
  for every non-claude mount, because the staged claude source is per container.
  The `/codex` absence check and the build-argument checks still protect #5164.
- Edited `worker/deno/tests/run_sh_launcher_test.ts`,
  `worker/deno/tests/run_ps1_launcher_test.ts` and
  `worker/deno/tests/launcher_parity_test.ts`. Their expected claude mount
  source is now the staged path, with the per-launch container name normalised.
  Every other assertion is unchanged.
- Added
  `run.sh - removes its own staged provider credential after a failed run and leaves a concurrent launch's copy (Issue #5973)`
  to `worker/deno/tests/run_sh_launcher_test.ts` and its `run.ps1` twin to
  `worker/deno/tests/run_ps1_launcher_test.ts`. Each drives a container run that
  exits 17, checks the mount source is the launch's own staged copy (a positive
  control that fails on the base branch, where the whole sub-directory is
  mounted), then asserts that copy is gone and a seeded concurrent copy is
  unchanged. Both pass at head (2 passed).
- Added to `worker/deno/tests/provider_credential_stage_5973_test.ts` (now
  11 tests):
  `Issue #5973: the launch-plan command refuses a pool token file that is not owner-only, naming credential-permissions-too-open`
  (the unselected `provider-2.env` at 0644 is refused, with a 0600 control
  that launches) and
  `Issue #5973: the launch-plan command refuses a pool file with an unrecognised variable, naming provider-token-file-unrecognised`
  (the fixed file is the control). Both went red with the host check disabled
  and pass at head. The default-selector test now also asserts the staged
  `pool-state.json` (held label, both labels, the spent figure, mode 0600).
- `worker/deno/tests/fixtures/launcher_harness.ts` now writes its
  `provider.env` owner-only, as `./setup.sh` does. At 0644 the host check
  correctly refused it.
- Added `worker/deno/tests/claude_pool_state_5973_test.ts` (7 tests). They
  cover strict parsing, `relaunchLabelWithBudget`, and a pool over a staged
  one-token directory with state for three labels (`candidateCount` 3,
  `readPoolBudgets` 3, `relaunchLabel` `provider-2`), with no state as the
  control. They also cover the review-round command returning 79 and then 1
  with `--relaunched`.
- Added 2 tests to `worker/deno/tests/run_core_test.ts`: the health gate ends
  the launch as a quota pause without probing the fallback, with a control
  that falls back. Added 2 to `worker/deno/tests/review_round_test.ts` and 3 to
  `worker/deno/tests/review_fleet_prs_runner_test.ts`, which cover the
  review-script relaunch through `round_job`, used by both `round_container`
  callers (lines 771 and 839). With the change disabled, the `run_core` and
  runner relaunch tests went red.
- Added
  `a spent held Claude token defers for reselection instead of buying DeepSeek when another host pool label has budget (Issue #5973)`
  to `worker/deno/tests/babysitter_provider_choice_4738_test.ts`, with an
  all-spent control that still overflows. It went red with the deferral
  disabled. Added
  `a provider choice deferred for another host subscription parks the repair with the quota status, not a failure (Issue #5973)`
  to `worker/deno/tests/babysitter_repair_4738_test.ts`.
- Added
  `Issue #5972: a relaunch after the held Claude pool token is spent mounts only the newly selected token, and ending one launch leaves a concurrent one's credentials (Issue #5973)`
  to `worker/deno/tests/unattended_holiday_completion_5972_test.ts`, the #5972
  unattended suite now on main (#5982). It drives `buildLaunchPlanForCommand`
  twice and reads every mount by content. `DESIGN-PRINCIPLES.md` lists it with
  the holiday scenarios.
- Added
  `Issue #5973: a credential kept under a non-token name is not staged, judged by content`
  to `worker/deno/tests/provider_credential_stage_5973_test.ts`. A
  `provider.env.bak` holding the unselected token, and a note quoting its
  value, are not staged. A harmless `notes.txt` is staged as the control. It
  went red with the content check disabled.
- Added
  `Issue #5973: the launch-plan command stages only the selected token on every host platform's runtime and when the enabled providers change`.
  It drives `buildLaunchPlanForCommand` for linux with docker and podman,
  darwin with Apple `container`, and windows with docker and podman. The probe
  finds only that runtime, and the test asserts the runtime that resolved. Each
  runs with `agent_providers` set to `["claude"]` and to
  `["claude", "codex"]`, and every mount is read by content.
- `worker/deno/tests/recovery_authority_4417_test.ts` now writes its
  `provider.env` owner-only, like the launcher fixture.
- Targeted runs at head, all with stdin from `/dev/null`, 0 failed:
  - `run_sh_launcher_test.ts`: 133 passed, 1 ignored.
  - `run_ps1_launcher_test.ts`: 52 passed.
  - 103 passed across the stage, pool-state, babysitter choice and repair,
    #5972 and #5849 suites.
  - 457 passed across the credential pool, review round, review runner,
    babysitter container, recovery authority, `run_core`, lib sweep coverage,
    week-pace pool, agent provider, credential preflight, launch-plan command
    and threat-model docs suites.
  - `launcher_parity_test.ts`: 25 passed.
  - `deno fmt --check`, `deno lint` and `deno check` are clean on the changed
    files, and markdownlint is clean on the changed docs. A gitleaks scan of
    the new and changed test files is clean.
- `./quality.sh < /dev/null` was not run on this head in this pass. The
  worker re-runs the quality gate over the changed tree.

<!-- vibe-quality-gate-skipped reason="./quality.sh was not run on this head in the completion pass; the targeted suites above pass and the worker re-runs the quality gate over the changed tree" -->
