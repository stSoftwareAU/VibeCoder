# PR Summary — Issue #5879: per-run write/read GitHub token pair, refreshed and routed per repository

## Summary

Before this change the coding agent got one `GH_TOKEN` at spawn
(`withRunScopedGhToken`, Issue #1423). It was scoped to the run's write
allowlist, but it carried the installation's full permission set and was never
refreshed, so it went stale after an hour while the same agent kept running.

Now, on a run with a claimed issue and a configured GitHub App (`GITHUB_APP_ID`,
`GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY_PATH`), and following the
owner direction of 10 December 2026:

- **Mint a pair before launch** (`worker/deno/lib/agent_run_credential.ts`,
  `provisionAgentGhCredential`, wired in `worker/deno/lib/claude_runner.ts`).
  Just before the agent launches, the worker mints two fresh installation
  tokens, bypassing the shared token cache: a **write token** for exactly the
  claimed issue's repository, capped at `AGENT_ISSUE_ROLE_PERMISSIONS`
  intersected with the installation's own permissions, and a **read token**
  covering every repository in the installation with
  `AGENT_READ_ROLE_PERMISSIONS` (`contents`, `metadata`, `issues`: read) and no
  repository list — no write permission anywhere.
- **Verify GitHub's answer** (`verifyRunToken`): the write token reaches exactly
  the claimed repository, the read token reports no repository list (it was not
  narrowed), neither carries a permission outside or above its ceiling, and
  both expire in the future. If minting or verification fails, the agent is not
  launched. The refusal opens with `AGENT_GH_TOKEN_MINT_FAILED_MARKER`
  (`worker/deno/lib/failure_diagnosis.ts`), matched — now with the
  orchestrator's optional `Claude execution failed: ` and
  `<role> call failed after N attempt(s): ` prefixes, the form production
  classifies — before the free-text rules and classified `internal_error`, so a
  quoted "rate limit" or "timed out" in GitHub's error text cannot pick the
  category. `classifyRunFailure` (`worker/deno/lib/run_outcome_classifier.ts`)
  checks the same marker before its message rules, so the run is a
  `worker-crash` class (transient: no `failed-once`, no escalating cooldown),
  not GitHub's secondary-limit class. The refusal gets the bounded in-process
  retry (`shouldRetryInfrastructureFailure`, once per phase), and is never
  `token_scope`: no 30-day per-host workflow-scope refusal and no workflow-scope
  fleet park. A cause that persists (the App not installed on the repository)
  fails again after the retry and is released transient for the next claim.
- **Per-run token files.** The pair sits in two 0600 files in a 0700 per-run
  directory (`gh-token`, the write token; `gh-read-token`, the read token). The
  `gh` guard shim (`worker/deno/lib/gh_guard_shim.ts`) reads the write file on
  every call and exports it as `GH_TOKEN` and `GITHUB_TOKEN`, so the agent's
  original environment cannot shadow a refreshed token. A missing or empty file
  makes the shim refuse (`[SECURITY] [AGENT_GH_TOKEN_UNAVAILABLE]`) rather than
  fall back.
- **Per-path git routing.** The staged git config now sets
  `credential.https://github.com.useHttpPath true`
  (`worker/deno/lib/gh_credential_stage.ts`), so git asks its `!gh auth
  git-credential` helper per repository path. The shim wrapper answers that
  query itself: the write token for exactly the run's claimed repository, the
  read token for every other path, re-reading both files on every call. An
  issue that clones its family of repositories reads them all; a push to any
  other repository carries only read permissions, so GitHub refuses it with
  403 — there is no broader fallback.
- **Refresh while the agent runs.** 15 minutes before expiry, with bounded
  retries at 30 s, 60 s and 120 s. Every later pair (refresh or replacement) is
  verified the same way as the first, so each token is identical or narrower
  than the first of its kind; a wider one is never written and is revoked.
  After the retries fail, the worker logs
  `[SECURITY] [AGENT_GH_TOKEN_REFRESH_FAILED]` and removes the files when the
  current pair expires.
- **Revoked-token check.** Every 5 minutes a read-only
  `GET /installation/repositories` checks the held tokens. A 401 on either logs
  `[SECURITY] [AGENT_GH_TOKEN_REVOKED]` and mints replacements through the same
  bounded, verified series; if that fails the files are removed at once. A
  check that cannot answer logs `[SECURITY] [AGENT_GH_TOKEN_CHECK_FAILED]`. The
  check is a read, so no write is ever repeated.
- **Revoke on exit.** When the agent exits or is cancelled, every token the run
  issued is revoked (`DELETE /installation/token`) and the directory removed.
- **Other runs are unchanged.** A run with no claimed issue keeps the #1423
  overlay; a host with no GitHub App keeps its ambient credential.
- `worker/deno/lib/github_app_auth.ts` now owns the GitHub API headers and the
  real-fetch timeout rule (`GITHUB_API_HEADERS`, `githubApiRequest`) for both
  modules, reports the token's `repositories`, and refuses a malformed
  `repositories` field.

Not delivered: the App private key and the staged `hosts.yml` stay readable to
the agent's uid (needs uid separation in the container); an agent call that gets
a 401 is not retried; runs with no claimed issue keep the broader token; no live
checks against disposable GitHub repositories and no containment-harness run
across runtimes; #5861 is not touched.

Part of #5879.

## Spec

### Intent and Rationale

- The owner asked for a single-repository, role-capped token minted just before
  launch, with refresh transparent to a long-running agent. The shim already
  sits on every agent `gh` call and on git's credential path, so reading a
  worker-written file there refreshes both without restarting the agent — no
  proxy and no new runtime switch.
- A fresh mint per run, outside `ensureValidToken`'s shared cache, means
  revoking one run's tokens cannot revoke a token another run or the worker
  holds.

### Essential Design Decisions

- **Target repository** comes from the worker's claimed-issue guard
  (`claimedIssueGuard()?.repo`), never from agent output or a git remote. It is
  the `owner/repo` slug, not the immutable repository ID the issue prefers,
  because the installation-token API's `repositories` field takes names; the
  response is verified against that name.
- **Never wider than the first token:** the first token is checked against the
  role ceiling; every later one against the first token's granted permissions
  (`RunCredential`'s `#firstGranted`), so an installation that gains a
  permission mid-run cannot widen the agent's token.
- **Mint-failure classification** follows the `PRE_PUSH_LOOKUP_FAILED_MARKER`
  precedent: an anchored `startsWith` rule, deliberately not in
  `WORKER_GATE_MARKERS`, because a failed mint is a worker-side fault
  (`internal_error`, infrastructure, retried once in-process), not an agent
  outcome. It is deliberately not `token_scope`: that category's consumers (no
  in-process retry, the 30-day per-host refusal memory, the fleet park comment)
  are built for a missing `workflow` scope. The `token_scope` diagnosis texts
  are unchanged from the base.
- **No 401 retry inside the agent's call:** retrying a failed `gh` write could
  repeat its side effect, so revocation is found by the read-only check and the
  agent's own next call uses the replacement.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@307326938780 — since
  2026-12-09T07:07:21Z (issue opened) — NOT verified: `hosts.yml` is named
  without a directory and is not a file at the root of main, so it was not
  checked. **Classification: actionable.** The worker's check was unverified, so
  I ran
  `gh api "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=2026-12-09T07:07:21Z&path=<file>"`
  for `worker/deno/lib/github_app_auth.ts`, `INTENT.md`, `docs/THREAT-MODEL.md`,
  `docs/CONTAINMENT.md`, `SECURITY.md`, `worker/deno/lib/claude_runner.ts`,
  `worker/deno/lib/gh_guard_shim.ts` and
  `worker/deno/lib/gh_credential_stage.ts` (which stages `hosts.yml`): 0 commits
  each.
- The security-fix gate could not run the cited tests at the base: with the base
  `github_app_auth.ts` and `failure_diagnosis.ts` restored, the new
  `agent_run_credential.ts` and `worker_gate_markers_3735_test.ts` named exports
  those files lack, so each test file failed to link before any test reported.
  Both now read those exports through a namespace import. Re-run the gate's way
  (`deno test --no-check -A --filter <name>` in a clone with the base versions
  of the changed non-test files), five of the six cited tests are `FAILED` at
  the base and `ok` at the head. `a refreshed token wider than
  the first …`
  passes at both, because the first-token ceiling is only in the new file, which
  has no base version.
- The previous attempt stopped at the worker's pre-push gate
  (`deno task test:unit` exit 1, output truncated in the release comment). On
  this head the full `deno task test:unit` passed (parallel pass 12m20s, serial
  pass 4m00s), and the four new or extended credential/shim test files passed on
  three consecutive reruns, so the failure did not reproduce.
- The `spec-reviewer` and `standards-reviewer` agents failed with
  `You've reached your Fable limit` (HTTP 429). The same briefs ran as
  general-purpose sub-agents on Opus, given only the diff and the issue body or
  `CODING-STANDARDS.md`.
- This attempt changed only the mint-refusal classification (pre-PR verifier
  finding: `token_scope` sent a transient mint failure down the workflow-scope
  path). The reviewer verdicts below predate it and were not re-run before the
  finish deadline; no criterion's status was changed. The two `partial` criteria
  stay partial: uid separation of the App key and `hosts.yml`, and a
  containment-harness run across Docker, Podman and Apple, are not in this diff.
- `gh auth git-credential` passes the guard: `gh_guard_decision.ts` allows
  `auth` subcommands other than login, logout, switch, refresh, setup-git and
  the token-disclosing forms; the shim test exercises it through the real guard.

## Evidence

Backend, tests and documentation only — no UI files.

```mermaid
sequenceDiagram
    participant W as Worker (trusted)
    participant G as GitHub API
    participant F as 0600 token file
    participant S as gh shim
    participant A as Agent (same process throughout)
    W->>G: GET installation permissions (App JWT)
    W->>G: POST access_tokens {repositories:[target], permissions: capped}
    G-->>W: token, expires_at, permissions, repositories
    W->>W: verifyRunToken (one repo, ≤ ceiling, future expiry) else refuse launch
    W->>F: write token
    W->>A: spawn (GH_TOKEN, VIBE_AGENT_GH_TOKEN_FILE)
    A->>S: gh … / git push (credential helper → gh)
    S->>F: read current token on every call (missing → refuse)
    loop every 5 min
        W->>G: GET /installation/repositories (held token)
        G-->>W: 401 → mint replacement, verify ≤ first token
    end
    Note over W: expires_at − 15 min
    W->>G: mint again, verify ≤ first token, rewrite F (retries 30/60/120 s)
    A-->>W: exit
    W->>G: DELETE /installation/token for every issued token
    W->>F: remove directory
```

**Security-fix evidence:**

- Regression test:
  `worker/deno/tests/gh_guard_shim_test.ts::gh-guard-shim - the shim hands gh the token file's current value on every call, so a rotated token reaches an unrestarted caller (Issue #5879)`.
  Against the base branch's non-test files it is red (the base shim never reads
  a token file, and `agent_run_credential.ts` does not exist there); at the head
  it is green.
- Also new and red on the unfixed code:
  `worker/deno/tests/agent_run_credential_5879_test.ts::a refreshed token wider than the first, though inside the role ceiling, is never written and is revoked`
  (observed failing with the first-token ceiling removed, passing with it), and
  `worker/deno/tests/worker_gate_markers_3735_test.ts::AGENT_GH_TOKEN_MINT_FAILED_MARKER - a refused mint is internal_error, not the rate limit or timeout its quoted cause names (Issue #5879)`
  (observed failing against the unmodified `failure_diagnosis.ts`).
- **The original trigger is closed, with no trivial bypass through the agent's
  `gh` and git.** On a claimed-issue run with a configured App, the credential
  those paths use is the per-run file, which only ever holds a token
  `verifyRunToken` accepted — one repository, at most the role ceiling, and
  after the first token at most that token's permissions. The shim exports it
  over any `GH_TOKEN` the agent sets, refuses when the file is gone, and no path
  falls back to a broader token.
- **Residual, stated in `docs/THREAT-MODEL.md` R11 (still Open):** a same-uid
  process can read the App key or `hosts.yml` from the filesystem, or call the
  real `gh` by absolute path with the stale environment token.

Issue numbers cited as provenance: #5879: Isolate each LLM run with a
single-repository GitHub App token and automatic renewal; #1423: the existing
allowlist-scoped token overlay cited in comments the diff edits.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Actual launch boundary, using synthetic credentials: agent
  cannot read broad credentials or App key; its write token targets exactly the
  issue's repository and its read token carries only read permissions (no write
  permission on any repository), role permissions are capped, and a push to any
  other repository carries no write permission so GitHub refuses it — evidence:
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts::a claimed-issue run with a configured App spawns the agent with the write/read token pair, and revokes both on exit (Issue #5879)`,
  `worker/deno/tests/agent_run_credential_5879_test.ts::productionRunReadTokenMinter asks for no repository list and read-only permissions, and GitHub reports none`
  — reviewer: partial — reason: the pair, the caps and the no-write read token
  are tested at the real launch and over the wire against the fake GitHub, and
  the credential helper answers the read token for every path but the issue's;
  the App key and staged `hosts.yml` stay readable to the agent's uid (needs
  uid separation), the git path is exercised through `git credential fill`
  with `useHttpPath` (not a real fetch or push), and no live other-repository
  rejection was run against GitHub.
- **partial** — Fake clock + controlled token endpoint: one uninterrupted
  long-running agent performs successful git and gh operations across at least
  two token expirations/rotations, each call using the current pair and the
  routed helper — evidence:
  `worker/deno/tests/gh_guard_shim_test.ts::gh-guard-shim - one uninterrupted agent runs gh and git across two token rotations: gh and the run's own repository use the current write token, every other path the current read token (Issue #5879, owner direction 10 December 2026)`,
  `worker/deno/tests/gh_guard_shim_test.ts::gh-guard-shim - git's credential helper is answered by the wrapper itself: the write token for exactly the run's repository, the read token for every other path, re-read per call (Issue #5879, owner direction 10 December 2026)`,
  `worker/deno/tests/agent_run_credential_5879_test.ts::one uninterrupted credential rotates the token pair across two expirations, same repository and role`,
  `worker/deno/tests/agent_run_credential_probe_5879_test.ts::a token the probe finds revoked is replaced through refresh: the file holds the new token, the warning names the repository without token text, and stop revokes only the replacement`
  — reviewer: partial — reason: the rotation, per-path routing, revoked-token
  replacement, transient failure, permanent failure, wider token, concurrent
  runs and cancellation run through the production mint path against the fake
  GitHub and the real shim handoff in one uninterrupted agent across two
  rotations; the credential helper's answer is what git consumes, but no test
  drives a real git transport (fetch/push) or gh API call through the fake
  endpoint enforcing expiry, repository and permissions, so a renewed
  credential that could not perform a real operation would still pass.
  Transient failure, permanent failure, wider token, concurrent runs and
  cancellation are covered in the same files; the reviewer noted no 401 retry
  on an agent's own call.
- **partial** — Existing supported container runtimes and providers continue to
  function; use existing containment test harness, no parallel architecture.
  Update THREAT-MODEL R11, CONTAINMENT and authentication docs — evidence:
  `docs/THREAT-MODEL.md`, `docs/CONTAINMENT.md`, `SECURITY.md` — reviewer:
  partial — reason: the docs record the measured enforcement and residual risks
  with R11 and R9 still open, but no containment-harness run across Docker,
  Podman or Apple was added.
- **met** — Keep changes minimal, reviewable and deployable; no human-supervised
  acceptance step — evidence: `worker/deno/lib/agent_run_credential.ts` —
  reviewer: met
- **unrequested** — `getInstallationToken` refuses a malformed `repositories`
  field for every caller — reviewer: unrequested — reason: the run token's scope
  check needs a trustworthy `repositories` list; dropping malformed entries
  would have let a mis-scoped token pass.
- **unrequested** — `GITHUB_API_HEADERS`, `githubApiRequest` and the
  `VIBE_AGENT_GH_TOKEN_FILE` registry entry — reviewer: unrequested — reason:
  plumbing; the helpers give the headers and timeout rule one owner, and the
  variable must be registered like every other worker env var.
- **unrequested** — the 5-minute revoked-token check and its two log markers —
  reviewer: unrequested — reason: it is how the "revoked token" case in the
  second criterion is handled without retrying a write.
- **unrequested** — the THREAT-MODEL R1 cell and SECURITY.md operator row were
  reworded — reviewer: unrequested — reason: they said a per-run token was
  future work, which is no longer true for claimed-issue runs with an App.
- **unrequested** — `docs/archive/handover/issue-5879.md` and
  `docs/audits/lib-sweep-coverage/top-up-5879.json` — reviewer: unrequested —
  reason: the worker's handover note from the interrupted run, and the lib-sweep
  coverage ledger entry the coverage test requires for a new lib module.

Implementation bullets (Spec reviewer verdicts, for the record): trusted target
and pre-launch mint — partial (slug, not repository ID; claimed-issue runs
only); agent obtains only its own tokens — partial (App key and `hosts.yml`
readable; the pair itself is the agent's own by design); refresh never wider,
bounded retry — met after this diff's first-token ceilings (no 401 retry on
the agent's own call); fail closed — met; read-everywhere write-one routing —
met through the staged `useHttpPath` and the shim's per-path answer, with the
other-repository push refused by the read token's permissions; #5861
coordination — missing.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — a refusal quoting GitHub's error text did not open with a
  worker-written marker the classifier checks first — evidence:
  `worker/deno/lib/claude_runner.ts:1771` — reason: fixed in this diff.
  `AGENT_GH_TOKEN_MINT_FAILED_MARKER` in `worker/deno/lib/failure_diagnosis.ts`
  is matched with `startsWith` before the free-text rules; covered by
  `worker/deno/tests/worker_gate_markers_3735_test.ts` and the spawn test's
  `detectFailureCategory` assertion on the real refusal.
- **violation** — DRY: `GITHUB_HEADERS` and `githubRequest` copied rules
  `github_app_auth.ts` owns — evidence:
  `worker/deno/lib/agent_run_credential.ts:95` — reason: fixed in this diff.
  Both modules now use `GITHUB_API_HEADERS` and `githubApiRequest` from
  `worker/deno/lib/github_app_auth.ts`, and `GITHUB_API_TIMEOUT_MS` is private
  again.
- **violation** — an interface with a single implementation — evidence:
  `worker/deno/lib/agent_run_credential.ts:146` — reason: fixed in this diff.
  The class is exported as `RunCredential`.
- **clean** — Review-enforced rules checked: DRY, avoiding over-engineering,
  "Check where you insert", dummy and "how" tests. Also clean: Australian
  English, secret redaction on every warn and reason, fail-closed parsing, no
  persisted shape changed, docs updated, temp dirs per test, no real sleeps,
  bash 3.2-safe shim builtins, refusal tests reach their step, no existing test
  expectation edited.

## Test Plan

- `worker/deno/tests/agent_run_credential_5879_test.ts` (22 tests, fake clock,
  fake GitHub endpoint, synthetic `ghs_test_*` tokens): two rotations, transient
  and permanent failure, removal at expiry, a wider token refused at start and
  at refresh, a refreshed token wider than the first (new), concurrent
  credentials, `capRolePermissions` and `verifyRunToken` refusals, the
  production minter's request, revocation, and every
  `provisionAgentGhCredential` outcome.
- `worker/deno/tests/agent_run_credential_probe_5879_test.ts`: revoked token
  replaced, valid and unknown checks, a revoked token whose refresh fails is
  removed at once, a stale probe answer is ignored, `probeInstallationToken`'s
  mapping, and the production probe default.
- `worker/deno/tests/agent_run_credential_spawn_5879_test.ts`: the real
  `runClaudeWithTimeout` with `support/agent_stub.ts` — the agent sees the
  single-repository token, which is revoked with the file gone after exit; a 422
  mint refuses the launch, the agent never ran, and `detectFailureCategory` of
  the real refusal is `internal_error`.
- `worker/deno/tests/worker_gate_markers_3735_test.ts`: two new tests — the
  marker-prefixed refusal (a quoted secondary rate limit and timeout, a 503, a
  422 "not accessible to the installation") is `internal_error` (not a
  registered gate) while the same quoted cause without the marker is `timeout`;
  and each refusal driven through `classifyCodingFailure`, `planCodingFailure`
  and `shouldRetryInfrastructureFailure` is the `worker-crash` class, transient,
  never `token-scope` (so the release path records no workflow-scope refusal),
  and gets the one in-process retry, with a control that a real `token_scope` is
  still not retried.
- `worker/deno/tests/gh_guard_shim_test.ts`: new tests for rotation, the
  missing/empty file refusal, a no-file control, `gh auth git-credential`
  through the real guard, and one long-running process across two rotations.
  `worker/deno/tests/github_app_installation_permissions_4572_test.ts`: three
  new `repositories` parsing tests. No existing expectation was edited in either
  file.
- The `token_scope` category and diagnosis text are unchanged from the base; its
  existing tests (`worker/deno/tests/token_scope_refusal_bound_2689_test.ts`,
  `worker/deno/tests/token_scope_release_2689_test.ts`,
  `worker/deno/tests/workflow_scope_1475_test.ts`,
  `worker/deno/tests/workflow_scope_push_refusal_1952_test.ts`,
  `worker/deno/tests/completion_phase_workflow_refusal_1952_test.ts`,
  `worker/deno/tests/declared_handoff_phase_3088_test.ts`) pass unchanged.
- Targeted runs on the head: the credential, probe, spawn, shim, 4572, 1423,
  env-registry and lib-sweep files — 136 passed, 0 failed before the review
  fixes; after them, the files above plus every `github_app_auth` importer — 235
  passed, 0 failed; the `token_scope` and marker files — 107 passed, 0 failed.
- After the mint-refusal reclassification: every test file importing
  `failure_diagnosis`, `run_outcome_classifier`, `coding_failure_ladder` or
  `infra_retry` (65 files, including the spawn and marker tests) — 1157 passed,
  0 failed; `deno lint`, `deno fmt` and `deno check` clean on the changed files.
- `./quality.sh < /dev/null` on the final head (re-run this attempt):
  `Result:
  PASSED (with skipped checks)`, exit 0; deno tests, lint, type
  check, fmt, semgrep and gitleaks passed. `deno task test:unit` (the pre-push
  gate's command) also passed in full on this head. Skipped for missing local
  tooling: config integration (no `.config.json`) and checkov (no checkov
  binary; the CI checkov job stays authoritative).

Not done or not checked: uid separation of the App key and `hosts.yml`; a 401
retry on an agent's own call; the repository-ID target; live checks against
disposable GitHub repositories; a containment-harness run across runtimes and
providers; #5861 coordination; runs with no claimed issue.
