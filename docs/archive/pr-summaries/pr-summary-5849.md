## Summary

#3699 was closed automatically when PR #4293 (the egress proxy, #4046) merged.
It did not deliver credential isolation. This PR adds deterministic tests with
synthetic credentials that measure what the coding agent can reach on current
code, and records the result in THREAT-MODEL R9/R11 and the containment gap
analysis. It also removes wording in `SECURITY.md`, `docs/CONTAINMENT.md` and
doc comments that still named the closed #3699 as the pending fix, and speeds up
one unrelated lint test that broke the unit-test time budget in the pre-push
gate. Both gaps stay **Open**. A live test on this run's Apple container also
found that its virtiofs shares, which carry the mounted credentials, do not
enforce owner-only modes, so the `agent` account can read them there too. The
[#3699 comment](https://github.com/stSoftwareAU/VibeCoder/issues/3699#issuecomment-7545202410)
records the provider-pool and GitHub gaps and their remediation, but it predates
the virtiofs result and does not mention it. The virtiofs result and its
proposed remediation are recorded in
`docs/security/agent-containment-gap-analysis.md` G3 until that comment is
updated. #5879's scoped-token launch and refresh path is not on the default
branch, so it is not verified here. Part of #5849.

## Spec

### Intent and Rationale

- The docs said R9/R11 stay open "until #3699", but #3699 is closed. The
  question was whether the gap is real today, answered from production code
  rather than from issue state.
- The coding agent is spawned without a uid change; only repository commands
  drop to `agent` (`asUntrustedUser`, called from `quality_gate_phase.ts` and
  `worker_memory_guard.ts`). So "what the agent can read" is "what the
  container's single account can read", and that is decided by the production
  launch plan's mount set (`buildContainerLaunchPlan`).

### Essential Design Decisions

- The tripwire test ties the measured launch-plan mounts to the
  `measured readable (#5849)` marker in the R9 and R11 rows. The provider pool
  sets R9 and the gh credential directory sets R11. When a fix such as mounting
  only the selected token's file lands, the test fails until the row is updated.
- No enforcement change (the issue forbids it). The smallest remediation is only
  proposed: for R9, keep unselected pool files out of the agent's reach, for
  example by mounting only the selected token's file. R11's fix is #5879. The
  selected provider token stays readable either way, so R9 stays open; no risk
  acceptance is recorded.
- The launch-plan fixture (`MANIFEST`, `dockerDescriptor`, `launchInputs`) moved
  from `claude_token_isolation_test.ts` to
  `worker/deno/tests/support/container_launch_fixture.ts`, so both suites share
  it instead of copying it.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@c20b2d9070fa — since
  2026-12-07T04:35:52Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. On this run #5879 was
  still open, its PR #5885 was open and unmerged, and
  `worker/deno/lib/agent_run_credential.ts` was not on `main`. The owner
  direction (9 December 2026) adds #5879 verification "when available"; it is
  not available on the default branch yet.
- Runtime the earlier run executed on: apple-container 1.2.2, image build
  `c6c89d8b82`. This run: apple-container 1.2.2, build commit `a18e30b429`
  (`VIBE_BUILD_COMMIT`), Debian 13 (trixie), uid 1000 `vibe`, with
  `sudo -n -u agent` permitted. Both optional live tests ran here. CI runners
  have no `agent` account, so they are skipped there and are not checked.
- On this container the mounted provider pool and `gh` directory are read-only
  virtiofs shares (`/proc/mounts`). As `agent`, a zero-byte open (no content
  read) of the mounted `provider-2.env` and `hosts.yml` succeeded despite
  0600/0700 modes. The test measures this with a synthetic file, not with the
  real files. Docker and Podman bind mounts were not checked.
- `buildClaudeChildEnv` passes `GITHUB_PAT` and `VIBE_GH_PAT` through (they have
  no TOKEN/KEY/SECRET shape). No production code sets either name, so this is
  recorded as unverified, not as a measured gap.

## Evidence

Backend/test and documentation change only; no UI file is touched.

```mermaid
flowchart LR
    P["buildContainerLaunchPlan<br/>(production)"] --> M{"mount covers<br/>provider-2.env / gh hosts.yml?"}
    M -->|yes| R["THREAT-MODEL R9 / R11 must say<br/>measured readable (#5849)"]
    M -->|no, after a fix| U["test fails until the row<br/>records the new evidence"]
    E["buildClaudeChildEnv + real env spawn"] --> C["C20 enforced: only selected token + GH_TOKEN"]
    S["restageGhConfigDir (production)"] --> L["optional live: agent account<br/>cannot read staged copy"]
```

| Check                                                                                                                  | Identity                                   | Result                                                |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ----------------------------------------------------- |
| Child environment holds only the selected provider token and `GH_TOKEN`; unselected token and App key variables absent | coding agent                               | enforced, pass                                        |
| Launch plan mounts the whole provider sub-directory (unselected `provider-2.env` inside a mount)                       | coding agent (shares the worker's account) | gap, R9 open                                          |
| Launch plan mounts the gh credential directory                                                                         | coding agent (shares the worker's account) | gap, R11 open                                         |
| Production-staged `hosts.yml` (0700/0600) unreadable                                                                   | `agent` account                            | pass (live, optional)                                 |
| Synthetic owner-only credential (0600 in 0700) on a writable virtiofs share; local-disk control denied                 | `agent` account                            | gap: readable (live, optional, apple-container 1.2.2) |
| #5879 launch and refresh: two rotations, no scope widening, no stale `GH_TOKEN`, no PAT fallback                       | n/a                                        | not checked: not on main                              |
| App signing-key file                                                                                                   | n/a                                        | not checked: no fixture of its in-container location  |

- `worker/deno/tests/credential_isolation_5849_test.ts::"Issue #5849: the threat model records what the coding agent identity can read"`.
  - On the base copy of `docs/THREAT-MODEL.md` it failed: "the production launch
    plan mounts the unselected synthetic provider token but R9 does not record
    `measured readable (#5849)`".
  - It passes at head.
- **Trigger closed:** the original trigger was a threat model that cited a
  closed issue as the pending fix while the credentials stayed readable. Both
  rows now record the measured exposure from the production launch plan. The
  record cannot be marked resolved, or the marker dropped, while the plan still
  mounts the credential, because the test fails. Nothing bypasses this: the test
  reads the real plan, not a fixture copy of it.
- Issue numbers the diff cites:
  - #3699: Remove readable provider and gh credentials from the agent subprocess
  - #4046: Allowlisting CONNECT egress proxy: the one outbound proxy, shared
    with #3699
  - #4293: Allowlisting CONNECT egress proxy: the one outbound proxy, shared
    with #3699 (#4046)
  - #5879: Isolate each LLM run with a single-repository GitHub App token and
    automatic renewal
  - #920: security: keep unselected Claude tokens out of the agent subprocess
    environment
  - #5849: this issue

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Verify whether agent processes can read synthetic
  provider/worker credentials from their actual filesystem and environment,
  including unselected credentials; verify permitted operations still work with
  harmless fixtures. Record actual runtime/image identity and pass/fail/not
  checked. — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts::"Issue #5849 (live, optional): the threat model records whether the agent account can read an owner-only credential on a virtiofs share"`
  — reviewer: partial — reason: the live virtiofs test (apple-container 1.2.2,
  build `a18e30b429`, uid 1000) found the `agent` account reads a synthetic
  owner-only credential on a share, but the coding agent's own reach is still
  inferred from the launch plan, the App signing-key file is not checked, and
  Docker and Podman are not checked.
- **partial** — Distinguish documented accepted platform/provider limitations,
  genuinely enforced isolation, and unverified claims; update the existing
  threat model only with supported evidence. — evidence: `docs/THREAT-MODEL.md`
  R9/R11 rows, `docs/security/agent-containment-gap-analysis.md` G3 — reviewer:
  partial — reason: R9/R11 call launch-plan evidence "measured readable" though
  no container is started, and apply the writable-share virtiofs result to the
  read-only credential shares, which the test does not read directly (only a
  by-hand zero-byte open did).
- **partial** — If acceptance is not met, record the exact remaining gap and
  propose the smallest compatible remediation in the existing #3699 history or a
  linked follow-up (deduplicate first). Do not mark a gap resolved just because
  a test or issue was closed. — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts::"Issue #5849: the threat model records what the coding agent identity can read"`,
  R9 row, G3,
  [#3699 comment](https://github.com/stSoftwareAU/VibeCoder/issues/3699#issuecomment-7545202410)
  — reviewer: partial — reason: the #3699 comment (last edited
  2026-12-09T08:37Z) records the provider-pool and GitHub gaps but predates the
  virtiofs result, and lists `hosts.yml` as not readable by `agent`. The
  virtiofs result (apple-container 1.2.2, build `a18e30b429`) and its proposed
  remediation are recorded in G3 in this PR. The unattended run could not post
  to #3699, so the issue record still has to be updated, or a linked follow-up
  filed after a duplicate check, before this criterion is met.
- **met** — No production credential migration, proxy replacement,
  subscription-login changes, runtime switching, new fleet startup gate, or
  changes to running workers in this issue. — evidence: the only non-doc,
  non-test change is two doc comments in `worker/deno/lib/egress_proxy.ts` —
  reviewer: met
- **met** — Deterministic fixture regression tests and bounded optional
  live-runtime coverage; no required manual sign-off. — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts::"Issue #5849 (live, optional): the agent account that runs repository commands cannot read the staged gh credential"`
  — reviewer: met
- **missing** — Verify negative and positive cases against #5879's actual
  launch/refresh path when available, including at least two rotations while the
  same agent remains alive, no scope widening, no stale GH_TOKEN overriding
  refresh, and no PAT fallback. — reviewer: missing — reason: re-checked this
  run: #5879 and its PR #5885 are still open and
  `worker/deno/lib/agent_run_credential.ts` is not on `origin/main`, so the path
  is not available to verify.
- **unrequested** — moved `MANIFEST`, `dockerDescriptor` and `launchInputs` into
  `worker/deno/tests/support/container_launch_fixture.ts` — reviewer:
  unrequested — reason: the tripwire reuses the #920 suite's launch fixture
  instead of copying it ("reuse existing runtime test utilities").
- **unrequested** — `worker/deno/tests/log_level_prefix_lint_test.ts` walks and
  reads `lib/` synchronously — reviewer: unrequested — reason: the pre-push
  gate's full unit run failed because this file took 1.61s under load, over the
  1.00s per-file budget; no assertion changed.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Temp-dir cleanup: the virtiofs test created its synthetic
  credential directories before its `try` — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts:397` — reason: fixed in
  this diff (both are created inside the `try` and removed in `finally`)
- **violation** — Documentation drift: R9 cited a zero-byte open as `agent` that
  no test performs, and R11/G3 applied the writable-share result to the
  read-only credential shares without saying so — evidence:
  `docs/THREAT-MODEL.md:268` — reason: fixed in this diff (the docs now call the
  open a one-off by-hand observation and name the shares read-only; the test
  result is stated for a writable share)
- **violation** — Formatter churn: a `deno fmt` run rewrapped unrelated
  threat-model prose and broke a heading (MD018) — evidence:
  `docs/THREAT-MODEL.md:254` — reason: fixed in this diff (reverted; only the
  R9/R11 and G3 sentences change)
- **violation** — Every doc the diff edits must match the head code: G3 said the
  staged `gh` copy was measured readable by the coding agent — evidence:
  `docs/security/agent-containment-gap-analysis.md:127` — reason: fixed in this
  diff (G3 now says the exposure comes from the launch plan's mount set, and the
  live test found the `agent` account cannot read the staged copy)
- **violation** — A Code Change Owes a Docs Change: other copies still named the
  closed #3699 as the pending fix — evidence:
  `worker/deno/tests/claude_token_isolation_test.ts:33` — reason: fixed in this
  diff (also `SECURITY.md`, `docs/CONTAINMENT.md` and the
  `worker/deno/lib/egress_proxy.ts` doc comments, with the pins in
  `worker/deno/tests/containment_docs_test.ts`)
- **violation** — The Test Plan did not list the changed lint test — evidence:
  `docs/archive/pr-summaries/pr-summary-5849.md:185` — reason: fixed in this
  diff
- **clean** — Review-enforced rules checked: dummy and "how" tests (rules 1–4),
  documentation-drift conditions 1–4, avoiding over-engineering. Also compliant:
  named tests exist at head, private temp dirs with cleanup, synthetic values
  only, parallel-safe, Australian English, the R9 claim matches
  `buildContainerLaunchPlan`, and the moved fixture and the lint test keep every
  assertion.

## Test Plan

- Added `worker/deno/tests/credential_isolation_5849_test.ts`, with four tests:
  - **Environment:** a real `env` spawn of the production child environment. It
    pins existing C20 behaviour, so it is green on base too.
  - **Tripwire:** launch-plan mounts measured against the R9/R11 record. It
    failed on the base `docs/THREAT-MODEL.md` (R9 marker missing) and passes at
    head.
  - **Live and optional:** the `agent` account cannot read the staged copy that
    `restageGhConfigDir` produces, with a positive control on a harmless
    fixture. Skipped where sudo or the `agent` account is absent.
  - **Live and optional, virtiofs:** writes a synthetic owner-only credential
    onto a writable virtiofs share of the running container and reads it as
    `agent`, with the owner read as positive control and the same layout on the
    local disk as negative control. The result must match the
    `virtiofs modes not enforced (#5849)` marker in R9 and R11. Its messages
    carry the runtime kind, version, build commit, uid and share. Skipped where
    no writable virtiofs share, sudo or `agent` account exists. It reads the
    mount table with `cat /proc/mounts` (Deno refuses `/proc` to a runner
    holding only `--allow-read`, so a direct read always skipped the test under
    the standard permissions) and takes the uid from `resolveOwnUid`
    (`worker/deno/lib/private_cache_dir.ts`), because `Deno.uid()` needs
    `--allow-sys=uid`, which the standard runner does not grant (PR #5894
    review). On the earlier run (apple-container 1.2.2, build `a18e30b429`, uid
    1000, share `/home/vibe/logs`) it failed before the R9/R11 update ("the
    agent account read an owner-only synthetic credential on a virtiofs share
    ... but **R9** does not record `virtiofs modes not enforced (#5849)`") and
    passes after it.
- Added `worker/deno/tests/support/container_launch_fixture.ts`.
  `worker/deno/tests/claude_token_isolation_test.ts` imports `launchInputs` from
  it; no assertion changed, and only its header comment was reworded.
- `worker/deno/tests/log_level_prefix_lint_test.ts`: synchronous walk and reads;
  same filter, forbidden list and assertion, so it still fails on a level word
  in a `lib/` log string. 423ms to 89ms alone.
- `worker/deno/tests/containment_docs_test.ts`: two tests renamed and one pin
  list updated, because #3699 is closed. Obsolete: the doc saying #3699 "will
  extend" the proxy. Still protected: the section must name the seam, say #3699
  was closed without delivering it, keep "no second outbound proxy", and must
  not say "#3699 extends this proxy" (negative assertion kept). All results
  below are from the head after merging `main` at `c20b2d9070`.

- `deno task test:unit` on the six touched suites
  (`credential_isolation_5849_test.ts`, `claude_token_isolation_test.ts`,
  `threat_model_docs_test.ts`, `containment_docs_test.ts`,
  `egress_proxy_test.ts`, `log_level_prefix_lint_test.ts`): 65 passed, 0 failed.
- Full `deno task test:unit`, without the guard shim, as the pre-push gate runs
  it: parallel pass 38642 passed, serial pass 975 passed, 0 failed, exit 0. No
  file failed the per-file time budget.
- The worker's own `runPrePushGate` with `baseRef: origin/main`, as the
  completion phase runs it: passed. It ran `deno fmt --check`, `deno lint`, the
  2183-file `deno task test:unit`, markdownlint and gitleaks over
  `c20b2d9070..HEAD`. The previous run's block on host GRQ-23 printed no failing
  test name and did not reproduce here.
- Security-fix discrimination, re-run in a disposable worktree: with the base
  versions of the changed non-test files restored, the tripwire test failed with
  "the production launch plan mounts the unselected synthetic provider token but
  R9 does not record `measured readable (#5849)`". It passes at head.
- `./quality.sh < /dev/null` on the head: **PASSED (with skipped checks)**.
  Every stage passed, including Deno tests, lint, type check, fmt, semgrep,
  gitleaks, mermaid and markdownlint. Config integration and checkov were
  skipped on this host.
- This run, after the virtiofs test: `credential_isolation_5849_test.ts`,
  `threat_model_docs_test.ts` and `containment_docs_test.ts`: 26 passed, 0
  failed; `deno lint` and `deno check` on the new test clean; markdownlint over
  the three changed docs: 0 issues. The full gate was not re-run here; the
  worker re-runs it.
- PR #5894 review fix, on this head (apple-container 1.2.2 with
  `sudo -n -u
  agent` permitted and `/home/vibe/logs` a writable virtiofs
  share): `deno task test:unit tests/credential_isolation_5849_test.ts` with the
  standard permissions: 4 passed, 0 failed, 0 ignored, so both live cases ran
  (before the fix: 3 passed, 1 ignored, the virtiofs case skipped).
  `deno fmt --check`, `deno lint` and `deno check` on the file: clean. The full
  gate was not re-run for this fix.
- Review fix for the #3699 record, on this head: documentation only. The closure
  criterion is now `partial`, and G3 records the virtiofs result's proposed
  remediation. No code changed.
