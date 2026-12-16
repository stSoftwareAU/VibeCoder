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
whole sub-directory. A selection or staging failure refuses the launch: the plan
command exits non-zero, it removes its own staged copy, and the error names
token labels, never values. `run.sh`, `run.ps1`, the review-round script and the
babysitter remove their own container's staged copy when they finish. R9 stays
open, because the selected token is still readable inside the container. Several
criteria remain partial (per-run rather than per-container isolation, in-run
rotation, cleanup tests, provider-switch scenarios), and #5972 coordination is
not done. Part of #5973.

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

- Rotation across the pool is now per launch. Inside a container the pool is one
  token, so when that token is spent the run takes the configured provider
  fallback, or else ends as a quota pause. The host restart backoff restarts
  sooner when another pool token has budget, and the next launch selects again.
  In-run rotation between Claude subscriptions (Issue #2637) no longer happens.
  The in-container log line now says so.
- The host pool is not primed from the previous run's usage-limit signal,
  because that signal lives in the work volume. A probe that fails leaves a
  budget unknown, and the ranking falls back to its order.
- The plan command is granted `--allow-net=api.anthropic.com` in every launcher,
  so the budget probe can run. No other host is granted.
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
    P->>H: discover pool, probe budgets, select one
    P->>S: copy selected token + non-token files (0700/0600)
    P-->>L: plan mounts S read-only (not H)
    L->>C: run
    C-->>L: exit (quota pause when the token is spent)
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
  `credentials.file` or matching `tokenPool.fileMatch` except the selected path,
  and does not follow symlinks or sub-directories. A failed selection or stage
  throws before any plan is returned, and nothing falls back to the whole
  directory. I found no trivial bypass on the launch-plan command path. The
  remaining exposures are listed under Essential Design Decisions.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Keep the provider pool under trusted worker control — evidence:
  `worker/deno/lib/provider_credential_stage.ts` — reviewer: met
- **partial** — Give the agent only the selected run's necessary provider access
  — evidence: `worker/deno/lib/provider_credential_stage.ts` — reviewer: partial
  — reason: per container, not per run; concurrent runs in one container share
  the token, and the selected token stays readable (R9)
- **partial** — Exclude unselected credentials and other runs' state from all
  agent-visible mounts and launch inputs — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: the launch-plan command mounts only the selected provider token and leaves the unselected pool file on the host`
  — reviewer: met — reason: departing from the reviewer, because the pool is
  excluded but other enabled providers' sub-directories and concurrent runs'
  state in the same container are still visible
- **partial** — Preserve the owner's subscription login model and supported
  rotation, fallback, retry and recovery paths — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: without an injected selector the launch-plan command stages the pool token the budget probe ranks first`
  — reviewer: partial — reason: rotation is now per launch via the restart
  backoff; in-run Claude rotation (#2637) and usage-signal priming are not
  available inside a launch
- **met** — Keep provider selection with trusted orchestration — evidence:
  `worker/deno/commands/container_launch_plan.ts` — reviewer: met
- **met** — Preserve container isolation and egress restrictions throughout —
  evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: every runtime mounts the staged claude directory read-only without the unselected file`
  — reviewer: met
- **partial** — If isolation cannot be established, pause the affected launch
  with redacted diagnostics, retain work and retry safely — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: a selector that picks nothing fails closed and leaves no staged directory`
  — reviewer: partial — reason: the refusal and redaction are tested; the
  launcher's existing retry loop after a refused plan is not exercised by a test
  here
- **met** — Never fall back to a less isolated process or expose the full pool
  to recover — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: a selector that picks nothing fails closed and leaves no staged directory`
  — reviewer: met
- **partial** — Clean up run-specific material after cancellation, exit and
  failed launch without disturbing concurrent jobs — evidence:
  `worker/deno/tests/run_sh_launcher_test.ts::run.sh - removes its own staged provider credential after a failed run and leaves a concurrent launch's copy (Issue #5973)`,
  `worker/deno/tests/run_ps1_launcher_test.ts::run.ps1 - removes its own staged provider credential after a failed run and leaves a concurrent launch's copy (Issue #5973)`
  — reviewer: partial — reason: both launchers' removal after a failed run is
  now tested with a concurrent copy left intact; the babysitter and review-round
  removal paths are not reached by a test, and a SIGKILLed launcher leaves its
  copy behind (as it does its plan file)
- **met** — Extend the existing credential isolation fixtures with synthetic
  credentials — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts::Issue #5849: the threat model records what the coding agent identity can read`
  — reviewer: met
- **partial** — Exercise the production launch plan across supported runtimes,
  provider changes, concurrent runs, restart and cleanup — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: every runtime mounts the staged claude directory read-only without the unselected file`
  — reviewer: partial — reason: the runtime loop uses the plan builder with real
  staging, not the command; there is no provider-switch scenario; restart and
  cleanup are covered at the module level only
- **partial** — Confirm the intended harmless operation still succeeds —
  evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts::Issue #5849: the threat model records what the coding agent identity can read`
  — reviewer: partial — reason: the tests assert the selected token is mounted
  by content; no worker start-up runs against a staged directory
- **met** — Fail if a second credential is exposed even through read-only
  mounts. Do not rely on file modes alone — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts::Issue #5973: the launch-plan command mounts only the selected provider token and leaves the unselected pool file on the host`
  — reviewer: met
- **met** — Use no live secrets or production mutations — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts` — reviewer: met
- **met** — Update R9 and the existing containment documentation with the
  remaining limit if the selected credential is still readable — evidence:
  `docs/THREAT-MODEL.md`, `docs/CONTAINMENT.md` — reviewer: partial — reason:
  the reviewer judged the rotation sentences inaccurate because the plan command
  had no network grant; the grant was added and the sentences were reworded in
  this diff
- **met** — Keep any operational verification separate from coding acceptance —
  evidence: `docs/THREAT-MODEL.md` — reviewer: met
- **met** — No claim of full isolation from a launch-plan test alone — evidence:
  `docs/THREAT-MODEL.md` — reviewer: met
- **missing** — Coordinate unattended regression coverage with #5972 — reviewer:
  missing — reason: blocked: stSoftwareAU/VibeCoder#5972 — its unattended
  regression suite is not on main (its PR #5980 was closed), so there is nothing
  to hook into yet
- **unrequested** — The babysitter's repair-mount allow-list now accepts the
  staged `run-credentials` path, and its snapshot creation moved inside the
  cleanup `try` — reviewer: unrequested — reason: the production plan now
  produces that mount source, and cleanup needs the `finally`
- **unrequested** — Non-token regular files of the provider sub-directory are
  copied into the stage — reviewer: unrequested — reason: keeps provider state
  files the container read before; token files other than the selected one are
  never copied
- **unrequested** — `SECURITY.md`, `docs/SETUP.md` and `docs/CONTAINER.md` edits
  — reviewer: unrequested — reason: each stated the whole pool is mounted or
  rotates in-container, which this change makes false

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Host selection could not rank by budget (the launchers gave
  the plan command no network) and no test covered the default selector —
  evidence: `worker/deno/commands/container_launch_plan.ts:432` — reason: fixed
  in this diff (`--allow-net=api.anthropic.com` in `run.sh`, `run.ps1` and the
  review script, plus the default-selector test)
- **violation** — Docs the change made false (the old `[provider-fallback]` log
  line and in-container rotation in `docs/SETUP.md`, and the review script
  comment) — evidence: `docs/SETUP.md:1200` — reason: fixed in this diff
- **violation** — Review-script failure returns skipped staged-copy cleanup, and
  no test reaches the launcher cleanup paths — evidence:
  `.claude/skills/review-fleet-prs/scripts/run.sh:769` — reason: fixed in this
  diff (both failure returns now call `remove_round_credentials`, and `run.sh`
  and `run.ps1` cleanup now have tests; the review-script and babysitter cleanup
  remain untested, as recorded under the cleanup criterion above)
- **violation** — The refusal test did not assert the rule it names — evidence:
  `worker/deno/tests/provider_credential_stage_5973_test.ts:226` — reason: fixed
  in this diff (asserts `Refusing to launch`, `Issue #5973`, both labels and the
  absence of token values, with an allowed control)
- **clean** — Review-enforced rules checked: doc-drift tests narrowed with
  `section()`, and "Check where you insert". Also clean: named tests exist,
  secret redaction (labels only), temp-dir isolation, a path-segment allow-list
  with `..`, `/`, absolute and empty cases, symlinks and directories not copied,
  Australian English, and issue-number provenance (#5973 only). Optional and not
  chased: the container-name allow-list regex is restated in three launchers and
  the module with no parity test.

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
- Targeted run at head: 198 + 14 passed, 0 failed, across the 12 container,
  credential and docs suites. The new file: 7 passed. The filtered provider,
  parity and sweep tests passed after the gate fixes.
- `./quality.sh < /dev/null` on commit `98623f21a1`: `Result: FAILED`. The
  failures were completeness checks (sweep coverage), gitleaks (the synthetic
  `TOKEN_A`/`TOKEN_B`), and 3 of 39356 deno tests (`agent_provider_test`,
  `launcher_parity_test`, `lib_sweep_coverage_test`). All five were fixed in
  `52cec540c8` and pass on targeted re-runs, and the gitleaks range scan is
  clean.

- The `./quality.sh < /dev/null` re-run on the final head had its run budget
  expire during the deno test stage. Every stage before it passed, including
  completeness checks, markdownlint, semgrep and gitleaks. Its overall `Result:`
  line was not observed.

<!-- vibe-quality-gate-skipped reason="the final-head ./quality.sh re-run ran out of run budget in the deno test stage after every earlier stage passed (completeness, markdownlint, semgrep, gitleaks); the five earlier failures were re-run individually and pass" -->
