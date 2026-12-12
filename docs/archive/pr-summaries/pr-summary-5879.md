# PR Summary — Issue #5879

## Summary

This increment records how the default branch is kept from the agent's per-run
write token, and makes the worker react to a 401 the agent's git sees instead of
waiting for the next 5-minute check. Earlier increments for this issue are
already merged.

- **Rule of Two record.** `docs/AGENT-ACCOUNTABILITY.md` (Theme 3, "Current Vibe
  Coder behaviour") now says that GitHub, not the worker, keeps the issue-role
  write token off the default branch, through a `pull_request` rule.
  `repo-settings-harden` adds that rule to a PR-only default branch
  (GHA-PERM-004, Issue #2680), the Actions audit reports a default branch
  without one, and VibeCoder's committed `infra/rulesets/main.json` carries one
  with no bypass actors.
- **What the rule leaves uncovered.** The same text, and a new sentence in R11
  of `docs/THREAT-MODEL.md`, name the gaps:
  - a branch that takes direct pushes, or has opted out;
  - a repository `repo-settings-harden` has not been run on (it needs an admin
    token);
  - a ruleset whose bypass actors let the GitHub App through, which neither
    `repo-settings-harden` nor the audit checks;
  - no check of the branch's rules before launch.
- **Docs-drift test.** A new test pins that record and checks the facts it cites
  against their live sources.
- **Rejected-token fast path.** Git sends its credential helper `erase` when
  GitHub refuses the token it supplied. The `gh` shim
  (`worker/deno/lib/gh_guard_shim.ts`) now touches a `gh-token-rejected` marker
  in the run's credential directory. `RunCredential`
  (`worker/deno/lib/agent_run_credential.ts`) looks for that marker every 15
  seconds and, when it is there, probes the held tokens at once. Only the
  probe's 401 mints replacements, through the existing bounded refresh retry (30
  s, 60 s, 120 s). `claude_runner.ts` passes the marker path to the shim.
  `SECURITY.md`, `docs/CONTAINMENT.md` and R11 describe the new path. The
  agent's own failed call is still not retried. At most one probe runs at a
  time, and a marker the worker cannot remove is warned about once.

Part of #5879.

## Spec

### Intent and Rationale

- The merged summary recorded "Protect the target repository's default branch"
  as `missing`, saying a launch-time check would undo the direct-push carve-out.
  Reading the code showed the protection already exists:
  `planDefaultBranchPullRequest` in `worker/deno/lib/repo_settings_harden.ts`
  adds a `pull_request` rule with one approving review to every PR-only default
  branch it is run on. It skips direct-push and opted-out branches, and the
  owner decides those.
- A second `pull_request` rule in the default-branch ruleset sync
  (`worker/deno/lib/default_branch_ruleset.ts`) would make two owners of one
  rule (CODING-STANDARDS.md, "DRY: one owner per rule"). So this increment
  records the existing control and its gaps instead of adding a parallel one.

### Essential Design Decisions

- **The marker triggers a check, not a mint.** The agent runs as the worker's
  uid, so it can touch the marker itself. Touching it buys at most one read-only
  probe per 15 seconds. Only a 401 from GitHub on the held token mints anything.
- **No retry of the agent's call.** Re-running a failed command could repeat a
  write it had already made. The agent sees the failure and the next call reads
  the replaced token from the file.

- **No launch-time refusal.** Runs on a branch without a `pull_request` rule
  still launch. Refusing them would strand direct-push repositories, which Issue
  #2680's design leaves to the owner.
- **Docs are scoped to the issue role.** Only `AGENT_ISSUE_ROLE_PERMISSIONS`
  carries `contents: write`. Discussion roles cap `contents` at read, so they
  cannot push at all.
- **GitHub's refusal is not verified live.** The claim that GitHub refuses a
  direct push under a `pull_request` rule comes from GitHub's documentation of
  the rule. The docs say so.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@2b3026e0954f — since
  2026-12-09T07:07:21Z (issue opened) — NOT verified: `hosts.yml` is named
  without a directory and is not a file at the root of main, so it was not
  checked. Classification: **actionable**.
  - The worker's check was unverified, so this run listed the commits since the
    issue opened with `gh api …/commits?sha=main&since=…&path=…`. The files were
    `INTENT.md` (none), `worker/deno/lib/agent_run_credential.ts`,
    `worker/deno/lib/github_app_auth.ts`,
    `worker/deno/lib/gh_credential_stage.ts`, `docs/THREAT-MODEL.md`,
    `docs/CONTAINMENT.md`, `docs/AGENT-ACCOUNTABILITY.md`,
    `worker/deno/lib/repo_settings_harden.ts` and
    `worker/deno/lib/default_branch_ruleset.ts` (none).
  - The hits are this issue's own merged increments (#5885, #5910, #5913, #5918,
    #5920, #5923, #5932, #5933, #5937), #5849's verification (#5894, #5902),
    #5905's egress-proxy fix (#5906) and #5860's Environments change to
    `repo_settings_harden.ts` (#5928). None contradicts this issue.
- The reviewer comment about renewal giving up about 11 minutes before expiry is
  already fixed on main. After a failed bounded series, `RunCredential` starts
  another every `DEFAULT_CONTINUED_RETRY_MS` (5 minutes)
  (`#scheduleContinuedRetry` in `worker/deno/lib/agent_run_credential.ts`).
- Whether every fleet repository has had `repo-settings-harden --apply` run is
  not visible from this repository. It needs an admin token, and this run did
  not read any other repository's rulesets.

## Evidence

Worker code, docs and tests: no UI file changes.

- **Rejected-token fast path.**
  `worker/deno/tests/agent_run_credential_rejected_marker_5879_test.ts`:
  - `"a rejected marker makes the credential probe at once, and a 401 replaces the pair well before the 5-minute probe (Issue #5879)"`
  - `"a rejected marker whose probe answers valid leaves the tokens unchanged and mints nothing (Issue #5879)"`
  - `"with no rejected marker the checks over three intervals probe and mint nothing, and a marker written then is probed at the next interval (Issue #5879)"`
  - `"after stop, the rejected marker is no longer checked (Issue #5879)"`
  - `"a rejected marker found while a refresh is in flight is taken without a probe, since the refresh replaces the pair anyway (Issue #5879)"`
  - `"a rejected marker that cannot be removed warns once with the cause, probes nothing, and the checks continue (Issue #5879)"`
  - `"once a failed refresh removes the pair the marker checks stop, and the next written pair starts them again (Issue #5879)"`
  - `"a rejected marker taken while the 5-minute probe is pending adds no second probe, so a 401 is reported once (Issue #5879)"`

  `worker/deno/tests/gh_guard_shim_test.ts`:
  - `"gh-guard-shim - git's credential erase touches the run's rejected-token marker and get still answers the token; without the marker option erase creates nothing (Issue #5879)"`,
    which also checks that `erase` prints nothing once the run's directory is
    gone;
  - `"gh-guard-shim - the rejected-token marker path given to prepareGhGuardShim reaches the shim: git's credential erase creates that marker (Issue #5879)"`.

  `worker/deno/tests/agent_run_credential_5879_test.ts::"provisionAgentGhCredential provisions GH_TOKEN, the token files and the rejected-token marker path, overwrites GITHUB_TOKEN only when present, and stop removes the directory"`
  now also checks the marker path on the outcome (renamed from its earlier
  title).

  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts::"a claimed-issue run hands the guard shim its rejected-token marker: the agent's credential erase leaves the marker beside its token file (Issue #5879)"`
  drives the real runner. It failed (`Actual "no" / Expected "yes"`) with the
  `claude_runner.ts` argument removed.

  Red evidence: the first four marker tests failed before the change
  (`0 passed | 4 failed`), and so did the first shim test
  (`0 passed | 1 failed`). Its "directory gone" step failed with
  `gh: line 35: …/gone/gh-token-rejected: No such file or directory` on stderr
  before the brace fix. The "cannot be removed" test failed against the old
  warning wording, and then with `Actual 3 / Expected 1` warnings before the
  warn-once fix. The "probe is pending" test failed without the in-flight guard:
  `probed` was `["ghs_test_1","ghs_test_1"]`. The "checks stop" test failed with
  the pair-removal `#clearRejectedCheck()` call deleted.

  Not red-checked: the "refresh in flight" test passes with the `#inFlight`
  condition removed, because `#probeHeld` already returns early during a
  refresh. The shim and provision wiring tests were not red-checked; the runner
  spawn test was.
- **Not shown:** git's sending of `erase` after a 401 is git's documented
  credential-helper behaviour. The tests feed `erase` to the shim directly; the
  transport fixture does not drive a real git 401 through it.

```mermaid
flowchart LR
    A[agent push to default branch<br/>with issue-role write token] --> B{pull_request rule<br/>on the branch?}
    B -- "yes, App not a bypass actor" --> C[GitHub refuses the push<br/>change lands only through a PR]
    B -- "no: direct-push or opted-out branch,<br/>repo not hardened" --> D[push can land directly<br/>residual named in R11]
    B -- "yes, but App is a bypass actor" --> D
```

- **Docs-drift test (security-fix regression test).**
  `worker/deno/tests/agent_write_token_default_branch_5879_docs_test.ts::"the Rule of Two section and R11 record that GitHub, not the worker, keeps the agent write token off the default branch, and name the gaps (Issue #5879)"`.
  - It pins the record inside the "Theme 3 — Rule of Two (capability
    concentration)" section of `docs/AGENT-ACCOUNTABILITY.md`. A negative
    control checks the record appears nowhere else in that file.
  - It pins the R11 risk cell, read from the "⚖️ Residual risks" section of
    `docs/THREAT-MODEL.md` through `assertPins`.
  - The audit control id it pins is imported as
    `DEFAULT_BRANCH_REVIEW_CONTROL_ID` from
    `worker/deno/lib/repo_settings_scanner.ts`, which uses the same constant in
    its finding, so a renamed or dropped control fails the test.
  - Red against the base branch's two docs: `1 passed | 1 failed`, with
    `AssertionError: section is missing pin "Default-branch protection for the
    agent's write token"`.
    Green at the head.
- **Live-source test.**
  `worker/deno/tests/agent_write_token_default_branch_5879_docs_test.ts::"the cited facts hold: the VibeCoder ruleset requires a pull request with no bypass actors, and no agent token ceiling grants administration (Issue #5879)"`.
  - It parses `infra/rulesets/main.json`: a `pull_request` rule is present and
    `bypass_actors` is empty.
  - It imports `AGENT_ISSUE_ROLE_PERMISSIONS`,
    `AGENT_DISCUSSION_ROLE_PERMISSIONS` and `AGENT_READ_ROLE_PERMISSIONS`. None
    grants `administration`, and the issue role grants `contents: write`.
  - Green on base and head: it guards the facts, not the new text.
- **Claims checked against the head code.**
  - `APPROVAL_PULL_REQUEST_RULE`, `holdForPushPolicy` and
    `planDefaultBranchPullRequest` are in
    `worker/deno/lib/repo_settings_harden.ts`. That file's ruleset PUT keeps the
    existing `bypass_actors` unchanged.
  - GHA-PERM-004 is in `worker/deno/lib/repo_settings_scanner.ts`. It reads
    `rules/branches/…`, which does not show bypass actors.
  - No agent launch path reads `rules/branches`.
- **Trigger closure.** The trigger is the agent's write token landing a change
  on the target repository's default branch without a pull request.
  - **Closed** by GitHub's `pull_request` rule wherever that rule applies and
    the App is not a bypass actor.
  - **Not closed** on direct-push or opted-out branches, on repositories not
    hardened, or where a bypass actor admits the App. Each case is named in R11
    and in the Rule of Two record rather than claimed closed.
  - This diff changes no default-branch enforcement, so it opens no new bypass
    there. The marker path only triggers a read-only probe; replacement tokens
    are still minted and verified as before, never wider.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — "agent cannot read broad credentials or App key" — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts::Issue #5879: through the containment harness, a claimed-issue agent child holds only the per-run write token for exactly its repository, its read token is read-only, and neither the broad gh credential nor the App key reaches it`
  — reviewer: partial — reason: the agent's environment holds no broad
  credential, but the agent runs as the worker's uid, so the staged `hosts.yml`
  and the App key stay readable from disk; closing that needs a separate account
  for the agent.
- **met** — "its write token targets exactly the issue's repository, its read
  token carries only read permissions (no write permission on any repository),
  and role permissions are capped" — evidence:
  `worker/deno/tests/agent_run_credential_5879_test.ts::verifyRunToken accepts a token scoped to exactly the requested repository, ignoring case, and refuses another`,
  `worker/deno/tests/agent_run_credential_5879_test.ts::productionRunReadTokenMinter asks for no repository list and read-only permissions, and GitHub reports none`,
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts::the write mint follows the run's role: a question run gets no workflows or push permission, an execute run keeps workflows: write (Issue #5879)`
  and
  `worker/deno/tests/agent_run_credential_repo_id_5879_test.ts::a refresh whose write token reaches a different repository ID under the same name is refused and revoked, and the first token stays in use (Issue #5879)`
  — reviewer: met
- **met** — "Verify the agent can clone/fetch every repository in the
  installation (e.g. the whole NEAT-AI family for a NEAT-AI-examples issue) and
  that a push to any repository other than the issue's is rejected with 403" —
  evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::two concurrent runs for different repositories each push only to their own, rotate independently, and stopping one leaves the other working (Issue #5879)`
  — reviewer: met — reason: fixture evidence only.
- **met** — "Verify normal git fetch/push, issue/PR operations, and permitted
  workflow edits" — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::a write token carrying workflows: write pushes a workflow edit and opens a pull request on its own repository, and one without it has the same push refused while its plain push still lands (Issue #5879)`
  — reviewer: met — reason: fixture evidence only.
- **missing** — "demonstrate other-repository writes rejected by GitHub
  authority using disposable authorised test repos where available (fixture
  tests otherwise, report unverified live evidence honestly)" — reviewer:
  missing — reason: external: this needs disposable GitHub repositories and App
  credentials, which this run does not have. The fixture shows the 403, and R11
  and CONTAINMENT say live verification was not done. (The first Spec pass
  judged this met through the criterion's fixture fallback. The final pass said
  missing, and this entry follows the stricter verdict.)
- **met** — "Fake clock + controlled token endpoint: one uninterrupted
  long-running agent performs successful git and gh operations across at least
  two token expirations/rotations" — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::one uninterrupted agent clones, pushes and calls the API with each renewed token pair across two expirations, then fails closed once the run stops (Issue #5879)`
  — reviewer: met
- **met** — "Exercise expiry, transient failure, revoked token, concurrent runs,
  cancellation/cleanup, and fail-closed permanent failure. No real credentials
  in fixtures and no real-hour sleeps. Verify failed renewals never expose a
  wider token or trigger unsafe duplicate writes." — evidence:
  `worker/deno/tests/agent_run_credential_5879_test.ts::a wider token at refresh is never written, the old pair stays, and the wider pair is revoked`
  and
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::a revoked token is refused at the transport until the probe replaces it, a transient refresh failure is retried, and a permanent one fails closed at expiry with no fallback (Issue #5879)`
  — reviewer: met
- **partial** — "Existing supported container runtimes and providers continue to
  function" — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts::Issue #5879: on every supported runtime and provider the launch plan keeps the gh and provider mounts read-only, mounts no GitHub App key at the credential root and passes no GITHUB_APP_* env`
  — reviewer: partial — reason: external: no container runtime (docker or
  podman) is installed on this host, so only the launch plan is checked per
  runtime and provider. A host with each runtime must run one agent launch. (The
  final Spec pass folded this into a combined `met`; this entry keeps the first
  pass's `partial`, because no container was started.)
- **met** — "Update THREAT-MODEL R11, CONTAINMENT and authentication docs with
  measured enforcement and residual risks" — evidence: `docs/THREAT-MODEL.md`
  R11, `docs/CONTAINMENT.md`, `SECURITY.md` and `docs/AGENT-ACCOUNTABILITY.md`,
  pinned by
  `worker/deno/tests/agent_write_token_default_branch_5879_docs_test.ts::the Rule of Two section and R11 record that GitHub, not the worker, keeps the agent write token off the default branch, and name the gaps (Issue #5879)`
  — reviewer: met
- **met** — "Keep changes minimal, reviewable and deployable; no
  human-supervised acceptance step" — evidence: no new runtime switch and no
  manual step — reviewer: met
- **partial** — "Protect the target repository's default branch so the write
  token can only land changes through a PR." — evidence:
  `worker/deno/tests/agent_write_token_default_branch_5879_docs_test.ts::the cited facts hold: the VibeCoder ruleset requires a pull request with no bypass actors, and no agent role ceiling grants administration (Issue #5879)`
  and `worker/deno/lib/repo_settings_harden.ts` (`planDefaultBranchPullRequest`,
  Issue #2680) — reviewer: partial — reason: external: the protection is
  GitHub's `pull_request` rule, which `repo-settings-harden` applies with an
  admin token. An operator must run
  `deno run -A worker/deno/mod.ts repo-settings-harden --repo <owner/repo> --apply`
  per repository. The owner decides each direct-push branch, and a repository
  admin must remove any ruleset bypass entry for the App. The worker does not
  check the branch's rules at launch, and the refusal was not verified live.
- **met** — "handle expiration/401 with a bounded safe retry where appropriate"
  — evidence:
  `worker/deno/tests/agent_run_credential_rejected_marker_5879_test.ts::a rejected marker makes the credential probe at once, and a 401 replaces the pair well before the 5-minute probe (Issue #5879)`,
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts::a claimed-issue run hands the guard shim its rejected-token marker: the agent's credential erase leaves the marker beside its token file (Issue #5879)`
  and
  `worker/deno/tests/agent_run_credential_probe_5879_test.ts::a token the probe finds revoked is replaced through refresh: the file holds the new token, the warning names the repository without token text, and stop revokes only the replacement`
  — reviewer: met — reason: expiry is renewed ahead through the 30/60/120 s
  series. A 401 is found by the 5-minute probe, or within about 15 s when git
  reports it through the new marker, and it is replaced through the same series.
  The agent's own call is deliberately not retried, which the reviewer accepted
  as "where appropriate" because the issue asks to avoid duplicate side effects.
  Reviewer's noted limit: a `gh` call's 401 sends no `erase`, so on its own it
  waits for the 5-minute probe.
- **met** — "Coordinate #5861 worker PAT retirement, but do not wait on its
  Actions workflow migration (#5860); separate CI credentials from agent
  credentials" — evidence:
  `worker/deno/tests/agent_credential_pat_coordination_5879_docs_test.ts::the identity section records that the agent's per-run credential is separate from the worker PAT and from CI secrets, and names what still reaches the PAT (Issue #5879)`
  — reviewer: met — reason: both Spec passes judged it met. The coordination is
  recorded and noted on #5861, which is open. The criterion asks for
  coordination without waiting, and retiring the PAT is #5861's own work.
- **unrequested** — the default-branch docs test's negative control, which
  requires the record to appear only in the Rule of Two section — reviewer:
  unrequested — reason: the repository's documentation-drift rule asks for a
  section-scoped pin with an absence check outside it.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — A code change owes a docs change: `SECURITY.md` still said a
  revoked token fails for up to 5 minutes between checks — evidence:
  `SECURITY.md:2145` — reason: fixed in this diff. It now describes the marker
  path as R11 and CONTAINMENT do.
- **violation** — A new argument reaches every caller, each with a test that
  goes red without it: `rejectedMarkerFile` through `prepareGhGuardShim`,
  `provisionAgentGhCredential` and `claude_runner.ts` — evidence:
  `worker/deno/lib/claude_runner.ts:1851` — reason: fixed in this diff. There is
  a shim test, a provision-outcome assertion and a spawn test through the real
  runner. The spawn test failed with the runner argument removed.
- **violation** — Every outcome of a new branch needs a test (`#checkRejected`:
  a marker during a refresh, a marker that cannot be removed, and the checks
  stopping and restarting with the pair) — evidence:
  `worker/deno/lib/agent_run_credential.ts` — reason: fixed in this diff, with
  three tests.
- **violation** — Nothing exists only for a test: the `takeRejectedMarker` seam
  — evidence: `worker/deno/lib/agent_run_credential.ts` — reason: fixed in this
  diff. The seam is removed, and the tests drive the real marker file.
- **violation** — A failure reason names the cause ("could not read" for a
  failed remove), and the test names lacked the "(Issue #5879)" suffix —
  evidence: `worker/deno/lib/agent_run_credential.ts`,
  `worker/deno/tests/agent_run_credential_rejected_marker_5879_test.ts` —
  reason: fixed in this diff.
- **violation** — Never fail silently: the shim discarded a failed marker write
  without saying why, and a failed redirect still printed a bash error —
  evidence: `worker/deno/lib/gh_guard_shim.ts:466` — reason: fixed in this diff.
  The redirect is braced, and the comment names the 5-minute fallback.
- **violation** — Concurrent probes logged one 401 twice; a marker that cannot
  be removed warned every 15 s — evidence:
  `worker/deno/lib/agent_run_credential.ts` — reason: fixed in this diff, with
  an in-flight-probe guard and one warning per credential.
- **violation** (optional, open) — Every new branch is tested: the
  `#clearRejectedCheck()` call on the unrevoked expiry-removal path has no
  dedicated test (the revoked path does) — evidence:
  `worker/deno/lib/agent_run_credential.ts:744` — reason: not fixed. It is
  harmless, because `#checkRejected` returns early with no pair held.
- **violation** (optional, open) — KISS: `#removeRejectedMarker(path)` keeps a
  parameter with one caller, and `#warnMarkerFailed` could be inlined —
  evidence: `worker/deno/lib/agent_run_credential.ts:904` — reason: not fixed.
  These are left over from removing the seam.
- **clean** — Docs claims in `SECURITY.md`, `docs/CONTAINMENT.md` and R11 match
  the shim and `RunCredential`: `erase` only, the 15-second check, a probe at
  once, a mint only on the probe's 401, and no retry of the agent's call.
  Australian English. `[SECURITY]` messages go through `#scrub`. Timers are
  cleared on stop. The default-branch drift test is section-scoped, with
  live-source checks.

The first Standards pass and the first Spec pass reviewed the first marker
commit `1a58b809ea`. Their findings are fixed in `760fe8a289` and `2aff419a69`.
The final Standards pass reviewed `760fe8a289`; its open blocking item, the
runner wiring test, is fixed in `2aff419a69`. The final Spec pass reviewed
`760fe8a289`. Neither reviewed `2aff419a69`, which adds the runner test, the
warn-once fix, the probe-cost sentence and a lint fix. The first pass's
correctness findings are fixed: the braced redirect and the single in-flight
probe. So are the final Spec pass's: the warning repeating every 15 s, and the
missing probe cost in the docs.

## Test Plan

- Added `worker/deno/tests/agent_write_token_default_branch_5879_docs_test.ts`
  (two tests). On the final docs:
  `deno test --allow-read worker/deno/tests/agent_write_token_default_branch_5879_docs_test.ts worker/deno/tests/agent_credential_pat_coordination_5879_docs_test.ts`
  gave `4 passed | 0 failed`. With the base branch's two docs restored, it gave
  `1 passed | 1 failed`. The red is the first test, on its first pin.
- Added `worker/deno/tests/agent_run_credential_rejected_marker_5879_test.ts`
  (eight tests) and two tests in `worker/deno/tests/gh_guard_shim_test.ts`, and
  extended one provision test in
  `worker/deno/tests/agent_run_credential_5879_test.ts`. The marker, probe,
  credential, spawn, transport, shim and #5849 isolation suites, plus every test
  that reads `SECURITY.md`, were run with `deno test --allow-all … < /dev/null`
  on head `760fe8a289`. Result: `1114 passed | 0 failed`. On head `2aff419a69`,
  the marker, spawn, credential, probe, transport, shim and #5849 isolation
  suites gave `116 passed | 0 failed`.
- The docs tests that read `docs/THREAT-MODEL.md` or `docs/CONTAINMENT.md` gave
  `57 passed | 0 failed | 1 ignored` after the R11 and CONTAINMENT edits.
- `deno check`, `deno lint` and `deno fmt --check` are clean on the changed
  TypeScript files.
- The provision test is the only existing test edited. It keeps its old
  assertions and adds the marker path.
- `npx markdownlint-cli2` on `docs/AGENT-ACCOUNTABILITY.md`,
  `docs/THREAT-MODEL.md`, `docs/CONTAINMENT.md` and `SECURITY.md`: 0 issues.
- The docs tests that read `docs/THREAT-MODEL.md` or `docs/CONTAINMENT.md`:
  `57 passed | 0 failed | 1 ignored`.
- `./quality.sh < /dev/null` on the code head `2aff419a69`:
  `Result: PASSED (with
  skipped checks)`.
  - All other stages passed: deno tests, deno lint, type check, fmt,
    markdownlint, mermaid, semgrep and gitleaks.
  - `config integration` was skipped ("deno or .config.json not available").
  - `checkov` was skipped (no checkov on PATH, and no docker or podman). The CI
    checkov job stays authoritative.

## Merge verification

- Pending: CI on the head.

Not done or not checked:

- the `partial` and `missing` entries above;
- live GitHub verification of the `pull_request` rule's refusal, or of any fleet
  repository's live rulesets;
- container launches per runtime;
- CI on the head, which was not observed;
- a real git 401 driven through the shim's `erase` (the tests feed `erase`
  directly).

🤖 Generated with [Claude Code](https://claude.com/claude-code)
