# PR Summary — Issue #5879: keep renewing the agent token pair after a failed refresh series

## Summary

PR #5885 (merged) gave each claimed-issue agent run a verified write/read GitHub
App token pair, refreshed 15 minutes before expiry with bounded retries at 30 s,
60 s and 120 s. After that one series failed, `RunCredential` warned, removed
the token files when the pair expired, and never tried again. A GitHub outage of
about four minutes around T+45 therefore left a long-running agent with no
GitHub credential for the rest of its run (finding posted on the issue from the
PR #5885 review).

This PR, in `worker/deno/lib/agent_run_credential.ts`:

- **Keeps renewing.** A failed series still warns
  (`[SECURITY] [AGENT_GH_TOKEN_REFRESH_FAILED]`) and still schedules the
  fail-closed removal (at expiry, or at once for a revoked token). It now also
  schedules another bounded series 5 minutes after the failed one ends
  (`#scheduleContinuedRetry`, reusing the refresh timer), repeating until the
  run stops. A pair that verifies is written at once, also after the files were
  removed. The verification is unchanged: exactly one repository, and never
  wider than the first token. The warning now says when the worker tries again.
- **Serialises the expiry removal with refresh writes.** The expiry removal and
  an attempt's file writes and state update share one promise chain
  (`#serialFiles`). The removal acts only while the pair it was scheduled for is
  still held, so a pair written as the old one expires is never deleted.
- **Cancels on stop.** `stop()` and the probe's revoked path clear the continued
  retry, because it reuses the refresh timer.

`SECURITY.md`, `docs/CONTAINMENT.md` and `docs/THREAT-MODEL.md` (R11) describe
the continued retry and the serialised expiry removal. The credential tests now
wait for a whole attempt (both files and the in-memory pair) before asserting,
which removes write-before-read races that made them fail intermittently.

The existing containment harness,
`worker/deno/tests/credential_isolation_5849_test.ts`, now also runs the per-run
tokens through production provisioning (`provisionAgentGhCredential` over the
`buildClaudeChildEnv` child environment), using synthetic credentials and a fake
GitHub. It checks four things. The write mint names exactly the claimed
repository, within the issue-role ceiling. The read mint has no repository list
and only read permissions. The environment handed to the agent, spawned as
`env`, holds the write token. It holds no value of the broad `hosts.yml`
credential, the read token, the App signing key or the key path, although
`GH_CONFIG_DIR` still names the staged `hosts.yml`. The token files are 0600 in
a 0700 directory. R11 and `docs/CONTAINMENT.md` record this evidence and what it
does not cover.

This PR does not keep the App key or `hosts.yml` away from the agent's uid. It
has no live 403 evidence and no containment run per runtime or provider.

Part of #5879.

## Spec

### Intent and Rationale

- The owner requires renewal that "must work while the same LLM process remains
  alive, without restarting it". One bounded series that gives up 11 minutes
  before expiry breaks that after a short outage, so each series stays bounded
  and is repeated at a capped interval.
- Reusing `#refreshTimer` for the continued retry means `stop()` and the probe's
  revoked path cancel it with no new cancellation code.

### Essential Design Decisions

- **Fail closed is unchanged.** While no verified pair arrives, the files are
  still removed at expiry (at once for a revoked token), and the shim refuses
  with `[AGENT_GH_TOKEN_UNAVAILABLE]`. Nothing falls back to a wider or ambient
  credential.
- **Series repeat until the run stops.** Each series is bounded (one attempt and
  three retries), and series start 5 minutes after each failed one. On a
  permanent failure such as a 422, this means four mint requests and one
  redacted warning per cycle of about 8.5 minutes for the life of the run. This
  is accepted as the cost of recovering without operator interaction.
- **Only the expiry removal is serialised.** The revoked-at-once removal runs at
  the end of the only in-flight series, and `stop()` is covered by the existing
  `#stopped` re-check after the writes. Neither can race a write.
- `continuedRetryIntervalMs` (option) and `writeTokenFile` (dependency) follow
  the existing `retryDelaysMs`/`probeIntervalMs` seam pattern. Production passes
  neither, so it gets 5 minutes and the production `writeTokenFileAtomic`.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@1012d6583b17 — since
  2026-12-09T07:07:21Z (issue opened) — NOT verified: `hosts.yml` is named
  without a directory and is not a file at the root of main, so it was not
  checked. **Classification: partially superseded**: PR #5885 (merge commit
  `1012d6583`) delivered the token pair, verification, per-path routing,
  refresh, probe and revoke-on-exit. This PR implements part of the remainder.
  The worker's check was unverified. The only commit on main touching the
  credential files since the issue opened is #5885 itself, which is this issue's
  own PR.
- The defect was reported in an issue comment by the PR reviewer account
  (untrusted author). It was confirmed by reading `#runSeries` on main and by
  the red runs below.
- This branch was resumed after a host-disk park. Its WIP checkpoint commit and
  `docs/archive/handover/issue-5879.md` were written by the worker.

## Evidence

Backend, tests and documentation only — no UI files.

```mermaid
stateDiagram-v2
    [*] --> Held: verified pair written
    Held --> Series: expiry − 15 min
    Series --> Held: a pair verifies (files rewritten)
    Series --> Waiting: 4 attempts fail → warn, schedule removal
    Waiting --> Series: 5 min after the failed series
    Waiting --> NoFiles: expiry (serialised with writes; skipped if a newer pair is held)
    NoFiles --> Series: 5 min after the failed series
    Held --> [*]: stop() revokes every token
    Waiting --> [*]: stop() cancels the retry
    NoFiles --> [*]: stop()
```

**Security-fix evidence:**

- Regression test:
  `worker/deno/tests/agent_run_credential_5879_test.ts::a refresh outage that outlasts the bounded series is retried 5 minutes after each failed series, and a pair verified after the files were removed at expiry is written again`.
  With the base branch's `worker/deno/lib/agent_run_credential.ts` restored
  (`deno test --no-check`), it fails at
  `tests/agent_run_credential_5879_test.ts:315`. The base warning lacks "The
  worker tries again in 5 minutes…", and the base schedules no further series,
  so the files are never rewritten. At the head it passes.
- Also red on the base lib, green at the head:
  - `…::an outage that ends before expiry is ridden out by the continued retry: the pair is rewritten and not removed at T+60, and the warning says the worker tries again`
  - `…::an expiry removal that fires while a continued retry is writing the new pair leaves the new pair's files in place`
  - `worker/deno/tests/agent_run_credential_5879_test.ts::"stop() after a failed series cancels the continued retry: no mint follows once GitHub recovers, and nothing is left pending"`
  - `worker/deno/tests/agent_run_credential_probe_5879_test.ts::"a revoked token whose every refresh attempt fails is removed at once after the retries, with no probe left pending and only the continued retry scheduled"`
  - On the base lib: 5 failed, 33 passed in the two files.
- The race test was also observed failing at the head with only the
  serialisation removed (the seam kept). The write-token file was `undefined`
  instead of `"ghs_test_3\n"`.
- **The original trigger is closed, with no trivial bypass.** The trigger was a
  failed refresh series that left nothing scheduled. Every exit of `#runSeries`
  through exhaustion now calls `#scheduleContinuedRetry()`, which returns early
  only once the credential has stopped. Only `stop()`, or the probe's revoked
  path (which starts a replacement series at once), clears the timer. Every
  rewritten pair passes `verifyRunToken`, with the first token's permissions as
  the ceiling, so recovery cannot widen the token.

Issue numbers cited as provenance: #5879: Isolate each LLM run with a
single-repository GitHub App token and automatic renewal; #5885: the merged PR
this follows up.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Actual launch boundary, using synthetic credentials: agent
  cannot read broad credentials or App key; its write token targets exactly the
  issue's repository, its read token carries only read permissions (no write
  permission on any repository), and role permissions are capped — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts::"Issue #5879: through the containment harness, a claimed-issue agent child holds only the per-run write token for exactly its repository, its read token is read-only, and neither the broad gh credential nor the App key reaches it"`,
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts`,
  `worker/deno/tests/gh_guard_shim_test.ts` (merged in #5885) — reviewer:
  partial — reason: the token clauses are now evidenced through production
  provisioning with synthetic credentials: exact-repository write mint within
  the role ceiling, read-only read mint with no repository list, and no broad
  credential, read-token or App-key value in the agent's environment. The staged
  `hosts.yml` and the App key stay readable on disk to the agent's uid (R11). No
  container is started, and there is no live 403.
- **partial** — Fake clock + controlled token endpoint: one uninterrupted
  long-running agent performs successful git and gh operations across at least
  two token expirations/rotations; exercise expiry, transient failure, revoked
  token, concurrent runs, cancellation/cleanup, and fail-closed permanent
  failure — evidence:
  `worker/deno/tests/agent_run_credential_5879_test.ts::a refresh outage that outlasts the bounded series is retried 5 minutes after each failed series, and a pair verified after the files were removed at expiry is written again`,
  `worker/deno/tests/agent_run_credential_5879_test.ts::an expiry removal that fires while a continued retry is writing the new pair leaves the new pair's files in place`,
  `worker/deno/tests/agent_run_credential_5879_test.ts::stop() after a failed series cancels the continued retry: no mint follows once GitHub recovers, and nothing is left pending`,
  plus the #5885 rotation, transient, revoked, concurrent and wider-token tests
  in the same files and `worker/deno/tests/gh_guard_shim_test.ts` — reviewer:
  partial — reason: evidenced at the credential level with the fake clock and
  `FakeGitHub`: expiry, transient failure, revoked token, concurrent runs,
  cancellation and cleanup, fail-closed permanent failure, and, in
  `gh_guard_shim_test.ts`, one unrestarted agent whose every `gh` call and
  `git credential` request is handed the current token across two rotations.
  Not evidenced: no git transport or `gh` API call is made with a renewed token
  against a fixture that checks expiry, repository and permissions. That test's
  `gh` is a stub that prints `GH_TOKEN`, its git step is `git credential fill`,
  and it injects the mint functions instead of using the controlled token
  endpoint.
- **partial** — Existing supported container runtimes and providers continue to
  function; use existing containment test harness, no parallel architecture.
  Update THREAT-MODEL R11, CONTAINMENT and authentication docs — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts` (the existing harness,
  with its shared fixtures), `docs/THREAT-MODEL.md`, `docs/CONTAINMENT.md`,
  `SECURITY.md` — reviewer: partial — reason: the per-run tokens are now in the
  existing harness, with no parallel architecture, and R11, CONTAINMENT and
  SECURITY.md are updated. The test uses only the Claude child environment and
  starts no container, so nothing shows that every runtime and provider still
  works.
- **met** — Keep changes minimal, reviewable and deployable; no human-supervised
  acceptance step — evidence: `worker/deno/lib/agent_run_credential.ts` —
  reviewer: met
- **unrequested** — the `continuedRetryIntervalMs` option, the `writeTokenFile`
  dependency and the export of `writeTokenFileAtomic` — reviewer: unrequested —
  reason: test seams following the existing `retryDelaysMs`/`probeIntervalMs`
  pattern. Production passes neither, so it uses the 5-minute default and the
  real writer, and the race test delegates to that writer.
- **unrequested** — `#probeIntervalPhrase` generalised to `#minutesPhrase` —
  reviewer: unrequested — reason: the new warning needs the same
  minutes-as-words phrase. The probe warning text is unchanged.
- **unrequested** — widened `settle` conditions in existing credential tests —
  reviewer: unrequested — reason: those tests waited only for the write file, so
  they failed intermittently in the same files this PR changes. An earlier
  attempt on this issue stopped at the pre-push unit gate.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — doc prose said another series starts "every 5 minutes"; the
  code waits 5 minutes after each failed series ends — evidence:
  `docs/THREAT-MODEL.md:269` — reason: fixed in this diff. `SECURITY.md`,
  `docs/CONTAINMENT.md`, the module header and the test name now say "5 minutes
  after each failed one".
- **violation** — the probe test's `[5 * MINUTE]` expectation could not tell a
  leftover probe timer from the retry, because both intervals were 5 minutes —
  evidence: `worker/deno/tests/agent_run_credential_probe_5879_test.ts:298` —
  reason: fixed in this diff. The test sets
  `continuedRetryIntervalMs: 7 * MINUTE` and asserts `[7 * MINUTE]`. A stale
  comment below it was corrected.
- **violation** — the stop test read `pendingCount()` only after advancing an
  hour, so an uncancelled timer would already have fired — evidence:
  `worker/deno/tests/agent_run_credential_5879_test.ts:535` — reason: fixed in
  this diff. It now asserts `pendingCount() === 0` straight after `stop()`.
- **violation** — comments and R11 claimed every removal was serialised with
  writes; only the expiry removal is — evidence:
  `worker/deno/lib/agent_run_credential.ts:455` — reason: fixed in this diff.
  The wording is scoped to the expiry removal in the lib comments and
  `docs/THREAT-MODEL.md`.
- **violation** — the earlier PR's summary at this path no longer matched the
  head — evidence: `docs/archive/pr-summaries/pr-summary-5879.md:1` — reason:
  fixed in this diff. The summary is replaced, not appended to.
- **clean** — Review-enforced rules checked: dummy and "how" tests, a new test
  must go red without its change, a test must be able to fail on the wrong
  input, check where you insert, named tests exist, issue-number provenance, a
  new case re-reads the text it reaches (all three warning tails), DRY and
  over-engineering. Also clean: Australian English, fail loud (the chain never
  rejects), secret redaction on every warning, per-test temp directories, a fake
  clock with no wall-clock sleeps, no persisted shape changed.

## Test Plan

- New in `worker/deno/tests/agent_run_credential_5879_test.ts`:
  - Outage through expiry, then recovery: the files are removed at T+60 and
    rewritten with `ghs_test_3`/`ghs_test_4` at the next continued retry.
  - Outage that ends before expiry: the pair is rewritten at T+53.5 and not
    removed at T+60, and the warning says when the worker tries again.
  - Race: the expiry removal fires while the read file of a new pair is being
    written through the injected writer, which delegates to the production
    `writeTokenFileAtomic`. Both new files survive, and the write file is 0600
    on non-Windows hosts.
  - `stop()` cancels the continued retry: nothing is pending, and nothing is
    minted once GitHub recovers.
- New in the containment harness
  `worker/deno/tests/credential_isolation_5849_test.ts`:
  `"Issue #5879: through the containment harness, a claimed-issue agent child holds only the per-run write token for exactly its repository, its read token is read-only, and neither the broad gh credential nor the App key reaches it"`.
  It was red-checked against two production mutations, each restored afterwards.
  With the read ceiling's `contents` raised to `write`, it fails with "read
  token asked for contents". With provisioning leaving the existing `GH_TOKEN`
  in place, it fails at the `GH_TOKEN` equality. Head: `deno test -A` on that
  file plus `containment_docs_test.ts` and
  `agent_run_credential_spawn_5879_test.ts` passed 21 of 21.
- Edited expectation in
  `worker/deno/tests/agent_run_credential_probe_5879_test.ts` ("a revoked token
  whose every refresh attempt fails…"):
  - Obsolete: `pendingCount() === 0` encoded the give-up the issue's renewal
    requirement rules out ("Renewal must work while the same LLM process remains
    alive").
  - Kept: the at-once removal, the warnings, no re-probe and no double revoke.
  - Now asserted: exactly the 7-minute continued retry is pending.
- Widened settles, with no assertion removed: "one uninterrupted credential
  rotates…" and "transient refresh failure…" in the 5879 file; "a token the
  probe finds revoked…" and both `provisionAgentGhCredential` probe tests in the
  probe file. Each now waits for both files and the in-memory pair, or the next
  refresh timer, before asserting.
- Red on the base lib (`deno test --no-check`): the five tests named under
  Evidence failed, and the other 33 in the two files passed. Head:
  `deno test
  -A` on the 5879, probe, spawn and `gh_guard_shim` files passed 82
  of 82, three times in a row.
- `./quality.sh < /dev/null` was run on `2b8520871c`, before the harness test
  was added: `Result: PASSED (with skipped checks)`, exit 0, including
  `deno tests`, `deno lint`, `deno type check`, `deno fmt`, markdownlint and
  semgrep. Skipped for missing local tooling: config integration (no
  `.config.json`) and checkov. For the harness-test commit, only the following
  were run locally: `deno lint`, `deno check` and `deno fmt --check` on the test
  file, and markdownlint on the two docs. All passed. The worker re-runs the
  quality gate on the final head.

Not done or not checked:

- Uid separation of the App key and `hosts.yml`.
- A fixture or live 403 for another repository's push, and real git or gh
  operations through the run tokens.
- A containment run per runtime and provider. The harness test above starts no
  container.
- The repository-ID target.
- A 401 retry on the agent's own call.
- #5861 coordination.
- Runs with no claimed issue.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
