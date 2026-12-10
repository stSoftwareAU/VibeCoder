## Summary

PR #5894 already landed most of #5849. This PR closes two gaps it left on what
the coding agent can reach:

- **GitHub App signing key:** a deterministic test builds the production launch
  plan with a synthetic App key at the credential directory's root. It shows the
  plan neither mounts that key nor passes any `GITHUB_APP_*` `--env`.
  THREAT-MODEL R11 and the containment gap analysis G3 now record the result,
  scoped to what the plan mounts: a key under any mounted host directory would
  still reach the container.
- **Agent reach measured live:** an optional live test reads the running
  container's mount table and file metadata. On this run it found the provider
  pool (three token files) and `hosts.yml` mounted and owned by the uid the
  coding agent runs as. It opens no credential file. Until now that reach was
  only inferred from the launch plan.

R9 and R11 now say plainly that the launch-plan evidence starts no container.
The R11 text separates the virtiofs test, which used a writable share, from the
one by-hand observation on the read-only credential share. The existing #3699
verification comment now holds the virtiofs, live-mount and App-key results and
the virtiofs remediation. R9 and R11 stay **Open**. Verifying #5879's token
launch and refresh path waits on #5879, which is still open. Part of #5849.

## Spec

### Intent and Rationale

- PR #5894's Spec review left three gaps:
  - the App signing key was not checked;
  - the coding agent's own reach was only inferred from the launch plan;
  - the #3699 record lacked the virtiofs result.

  This PR closes each from current code or the running container, without
  reading a real secret.
- The live test reads metadata (`lstat`, `readDir`) only. The issue forbids
  touching real secrets, and ownership plus mode is enough to show the coding
  agent's uid can read the file.

### Essential Design Decisions

- **App-key claim scoped to the mount sources.** The launch plan also mounts the
  checkout, logs, config stage and custom prompt directories. So the record
  claims only that a key at the credential directory's root, or outside every
  mount source, stays out. A key under any mounted directory would reach the
  container.
- **One-directional live assertion.** Pools differ between hosts, so the live
  test requires the `live mounts owned by the agent's uid (#5849)` marker only
  when it sees exposure. No test checks whether that marker has gone stale. The
  deterministic tripwire still guards `measured readable (#5849)` in both
  directions.
- **No enforcement change.** The issue forbids one, so this PR changes no `lib/`
  file.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@6c062053b76a — since
  2026-12-07T04:35:52Z (issue opened) — 0 overlapping, 0 cited by an owner, 1
  delivered by this issue. Classification: **actionable** for the remainder; PR
  #5894 (`6c062053b7`) delivered the earlier part.
- **#5879 state:** #5879 and its PR #5885 were still open on this run, and
  `worker/deno/lib/agent_run_credential.ts` is not on `origin/main`. Re-checked
  at 2026-12-10T16:00Z after `git fetch`: `origin/main` is still `6c062053b`,
  #5885 is open with changes requested, and the module is still absent. The
  rotation, scope, stale `GH_TOKEN` and PAT-fallback checks need that module to
  exist on the branch's base, so they stay **missing**.
- **Live runtime:** apple-container 1.2.2, build commit `6c062053b7`
  (`VIBE_BUILD_COMMIT`), Debian 13 (trixie), uid 1000 `vibe`. The credential
  sub-directories `credentials/claude` and `credentials/gh` are read-only
  virtiofs mounts. All three live tests ran here. CI has no credential mounts
  and no `agent` account, so they are skipped there (not checked).
- **#3699 record:** the
  [#3699 comment](https://github.com/stSoftwareAU/VibeCoder/issues/3699#issuecomment-7545202410)
  was edited in place, last at 2026-12-10T11:36Z, instead of posting a second
  one.

## Evidence

Backend test and documentation change only; no UI file is touched.

```mermaid
flowchart LR
    P["buildContainerLaunchPlan<br/>(production)"] --> K{"mount or GITHUB_APP_* --env<br/>reaches credential-root key?"}
    K -->|no| A["R11 must record<br/>App signing key not mounted (#5849)"]
    M["/proc/mounts + lstat<br/>(running container, no file opened)"] --> O{"pool / hosts.yml owned by<br/>the agent's uid with owner read?"}
    O -->|yes| L["R9 / R11 must record<br/>live mounts owned by the agent's uid (#5849)"]
```

| Check                                                                                                                                    | Identity                | Result                                                |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | ----------------------------------------------------- |
| App signing key at the credential directory's root: no plan mount covers it, no `GITHUB_APP_*` `--env`                                   | coding agent            | pass (deterministic)                                  |
| A key under a mounted host directory (gh sub-directory, checkout, logs, config stage) would be covered                                   | coding agent            | positive control, pass                                |
| Running container's `provider.env`, `provider-2.env`, `provider-3.env` and `hosts.yml` owned by uid 1000 with owner read (metadata only) | coding agent (uid 1000) | gap: readable (live, optional, apple-container 1.2.2) |
| Where deployed hosts keep their App key                                                                                                  | n/a                     | not checked                                           |
| Docker and Podman bind-mount modes                                                                                                       | n/a                     | not checked: no such runtime here                     |
| #5879 launch and refresh: two rotations, no scope widening, no stale `GH_TOKEN`, no PAT fallback                                         | n/a                     | not checked: #5879 open, not on main                  |

- **Security-fix discrimination:** I ran it in a disposable worktree at
  `origin/main` with the head test file copied in and both docs at base. Both
  new tests failed:
  - `worker/deno/tests/credential_isolation_5849_test.ts::"Issue #5849: the threat model records whether the launch plan gives the container the GitHub App signing key"`
    failed with "the production launch plan does not mount or pass the synthetic
    App signing key but R11 does not record
    `App signing key not mounted (#5849)`".
  - The live test failed with "3 provider files readable by the agent's uid
    (provider-2.env, provider-3.env, provider.env) but R9 does not record
    `live mounts owned by the agent's uid (#5849)`".

  Both pass at head.
- **Trigger closed:** the original trigger is now closed with no trivial bypass.
  The trigger was a threat model that recorded the App signing key as unchecked
  and the agent's reach as inferred only. R11 now records the measured App-key
  result, and R9/R11 record the live result. The deterministic test fails both
  ways:
  - if the plan starts mounting a credential-root key or passing a
    `GITHUB_APP_*` variable while the marker stays;
  - if the marker is dropped while the key stays out.

  The test reads the real plan and the live variable list
  (`WORKER_ONLY_SECRET_ENV_VARS`), not a copy, so nothing bypasses it.
- Issue numbers the diff cites: #5849 (Verify closed credential-isolation
  acceptance with disposable synthetic-credential tests).

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Verify whether agent processes can read synthetic provider/worker
  credentials from their actual filesystem and environment, including unselected
  credentials; verify permitted operations still work with harmless fixtures.
  Record actual runtime/image identity and pass/fail/not checked. — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts::"Issue #5849 (live, optional): the credential files mounted in the running container belong to the coding agent's account"`,
  `worker/deno/tests/credential_isolation_5849_test.ts::"Issue #5849: the threat model records whether the launch plan gives the container the GitHub App signing key"`
  — reviewer: met
- **met** — Distinguish documented accepted platform/provider limitations,
  genuinely enforced isolation, and unverified claims; update the existing
  threat model only with supported evidence. — evidence: `docs/THREAT-MODEL.md`
  R9/R11 rows, `docs/security/agent-containment-gap-analysis.md` G3 — reviewer:
  met
- **met** — If acceptance is not met, record the exact remaining gap and propose
  the smallest compatible remediation in the existing #3699 history or a linked
  follow-up (deduplicate first). Do not mark a gap resolved just because a test
  or issue was closed. — evidence: R9/R11 stay Open; the
  [#3699 comment](https://github.com/stSoftwareAU/VibeCoder/issues/3699#issuecomment-7545202410)
  was edited in place with the virtiofs, live-mount and App-key results and the
  virtiofs remediation — reviewer: met
- **met** — No production credential migration, proxy replacement,
  subscription-login changes, runtime switching, new fleet startup gate, or
  changes to running workers in this issue. — evidence: the diff changes only
  `docs/` and one test file — reviewer: met
- **met** — Deterministic fixture regression tests and bounded optional
  live-runtime coverage; no required manual sign-off. — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts::"Issue #5849: the threat model records whether the launch plan gives the container the GitHub App signing key"`
  — reviewer: met
- **missing** — Verify negative and positive cases against #5879's actual
  launch/refresh path when available, including at least two rotations while the
  same agent remains alive, no scope widening, no stale GH_TOKEN overriding
  refresh, and no PAT fallback. — reviewer: missing — reason: blocked:
  stSoftwareAU/VibeCoder#5879 — #5879 and its PR #5885 are open and
  `worker/deno/lib/agent_run_credential.ts` is not on `origin/main`. The
  signing-authority part is partial: only a key at the credential directory's
  root is shown not to reach the container.
- **unrequested** — the `covers` helper moved to module level, and `readMounts`
  and `runtimeIdentity` were extracted from the virtiofs test — reviewer:
  unrequested — reason: shared by the new tests instead of copied; behaviour of
  the existing tests unchanged.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Docs must match head code: R11 and G3 said a key outside the
  `gh` and provider sub-directories stays out, but the plan also mounts the
  checkout, logs, config stage and custom prompts. The `${home}` probe and the
  key-path `runArgs` checks could never fire. — evidence:
  `docs/THREAT-MODEL.md:269` — reason: fixed in this diff (claim scoped to the
  credential root and outside every mount source, the vacuous probes removed,
  and a positive control added over the other mount sources)
- **violation** — Live source values: the test hand-typed
  `GITHUB_APP_PRIVATE_KEY` — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts:338` — reason: fixed in
  this diff (names now come from `WORKER_ONLY_SECRET_ENV_VARS`)
- **clean** — Review-enforced rules checked: documentation-drift conditions 1, 3
  and 4 (section-scoped reads, live imports, distinct pins), dummy and "how"
  tests, DRY and over-engineering. Also compliant: private temp dirs with
  cleanup, synthetic values only, no credential opened by the live test,
  Australian English, and no existing test expectation changed. Optional
  findings also addressed: `/proc/mounts` is read once, a single-file credential
  mount is accepted, `stat.mode` has no non-null assertion, and the
  one-directional comment is accurate.

## Test Plan

- `worker/deno/tests/credential_isolation_5849_test.ts`: two tests added.
  - **Deterministic App-key test.** Positive controls: a key in the gh
    sub-directory is covered, the other host mount sources exist and none covers
    the credential-root probe, and the `GITHUB_APP_*` name list is non-empty.
  - **Optional live mount-ownership test.** Uses metadata only and is skipped
    where no credential mount exists.
  - **Shared helpers.** `covers`, `readMounts` (now read once) and
    `runtimeIdentity` are shared. The existing tripwire and virtiofs tests keep
    every assertion and message.
- `docs/THREAT-MODEL.md` R9/R11 and
  `docs/security/agent-containment-gap-analysis.md` G3: the new markers are
  added, and the existing markers `measured readable (#5849)` and
  `virtiofs modes not enforced (#5849)` are kept.
- On the final head, `deno test --allow-all` over
  `credential_isolation_5849_test.ts`, `threat_model_docs_test.ts` and
  `containment_docs_test.ts` gave 28 passed, 0 failed. All six #5849 tests ran,
  with none ignored.
  `deno task test:unit tests/credential_isolation_5849_test.ts` gave 6 passed, 0
  failed.
- Red on base: see Evidence. Both new tests failed with the base docs and pass
  at head.
- `./quality.sh < /dev/null` on `69c7bbd0` (the code head; the only later commit
  changes this summary file): **PASSED (with skipped checks)**. Every stage
  passed, including Deno tests, lint, type check, fmt, semgrep, gitleaks,
  mermaid and markdownlint. Config integration and checkov were skipped on this
  host.
- Red on base re-run on this head: the App-key test, copied into a worktree at
  `origin/main` (`6c062053`) with the base docs, failed with the R11 message
  quoted in Evidence; at head it passes.
- Earlier pre-push blocks: one reported `deno task test:unit` exit 1 and kept no
  failing test name. On `6e850dc4` (the same code) the whole suite then gave
  38698 passed, 0 failed, 4 ignored (`--parallel-only`) and 975 passed, 0
  failed, 2 ignored (`--serial-only`), so it did not reproduce. The latest block
  was exit 143 (the 2115-file run was terminated by the gate's timeout), not a
  test failure.
