## Summary

#3699 was closed automatically when PR #4293 (the egress proxy, #4046) merged.
It did not deliver credential isolation. This PR adds deterministic tests with
synthetic credentials that measure what the coding agent can reach on current
code, and records the result in THREAT-MODEL R9/R11 and the containment gap
analysis. Both gaps stay **Open**. The remaining gap and the smallest
remediation are recorded on #3699
([comment](https://github.com/stSoftwareAU/VibeCoder/issues/3699#issuecomment-7545202410)).
#5879's scoped-token launch and refresh path is not on the default branch, so it
is not verified here. Part of #5849.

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

- Intent revalidation: clear — reviewed main@307326938780 — since
  2026-12-07T04:35:52Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. On the resumed run
  #5879 was still open with no pull request, and
  `worker/deno/lib/agent_run_credential.ts` was not on `main`. The owner
  direction (9 December 2026) adds #5879 verification "when available"; it is
  not available yet.
- Runtime this run executed on: apple-container 1.2.2, image build `c6c89d8b82`,
  Debian 13 (trixie), uid 1000 `vibe`, with `sudo -n -u agent` permitted. The
  optional live test ran and passed here. CI runners have no `agent` account, so
  the test is skipped there and is not checked.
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

| Check                                                                                                                  | Identity                                   | Result                                               |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ---------------------------------------------------- |
| Child environment holds only the selected provider token and `GH_TOKEN`; unselected token and App key variables absent | coding agent                               | enforced, pass                                       |
| Launch plan mounts the whole provider sub-directory (unselected `provider-2.env` inside a mount)                       | coding agent (shares the worker's account) | gap, R9 open                                         |
| Launch plan mounts the gh credential directory                                                                         | coding agent (shares the worker's account) | gap, R11 open                                        |
| Production-staged `hosts.yml` (0700/0600) unreadable                                                                   | `agent` account                            | pass (live, optional)                                |
| #5879 launch and refresh: two rotations, no scope widening, no stale `GH_TOKEN`, no PAT fallback                       | n/a                                        | not checked: not on main                             |
| App signing-key file                                                                                                   | n/a                                        | not checked: no fixture of its in-container location |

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
  `worker/deno/tests/credential_isolation_5849_test.ts::"Issue #5849: the agent child process environment holds only the selected provider token and the GH_TOKEN of the run"`
  — reviewer: partial — reason: filesystem reach is measured from the production
  mount set, not inside a started container. The App signing-key file is not
  checked. Runtime identity is recorded in this summary, not by a test.
- **partial** — Distinguish documented accepted platform/provider limitations,
  genuinely enforced isolation, and unverified claims; update the existing
  threat model only with supported evidence. — evidence: `docs/THREAT-MODEL.md`
  R9/R11 rows — reviewer: partial — reason: the reviewer found the
  apple-container observation unsupported by the diff. It is now labelled as an
  optional live test not enforced in CI, and its run is recorded above. The
  #4293 closure comes from #3699's own auto-close comment.
- **met** — If acceptance is not met, record the exact remaining gap and propose
  the smallest compatible remediation in the existing #3699 history or a linked
  follow-up (deduplicate first). Do not mark a gap resolved just because a test
  or issue was closed. — evidence:
  [#3699 comment](https://github.com/stSoftwareAU/VibeCoder/issues/3699#issuecomment-7545202410),
  `docs/security/agent-containment-gap-analysis.md` G3 — reviewer: partial —
  reason: the reviewer could not see the #3699 comment, which is outside the
  diff. It was posted after a dedup search found no open issue for the provider
  pool (#5879 covers GitHub only). R9 and R11 stay Open.
- **met** — No production credential migration, proxy replacement,
  subscription-login changes, runtime switching, new fleet startup gate, or
  changes to running workers in this issue. — evidence: the diff touches only
  `docs/` and `worker/deno/tests/` — reviewer: met
- **met** — Deterministic fixture regression tests and bounded optional
  live-runtime coverage; no required manual sign-off. — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts::"Issue #5849 (live, optional): the agent account that runs repository commands cannot read the staged gh credential"`
  — reviewer: met
- **missing** — Verify negative and positive cases against #5879's actual
  launch/refresh path when available, including at least two rotations while the
  same agent remains alive, no scope widening, no stale GH_TOKEN overriding
  refresh, and no PAT fallback. — reviewer: missing — reason: #5879 is open and
  its launch and refresh path is not on the default branch, so there is nothing
  to verify yet.
- **unrequested** — moved `MANIFEST`, `dockerDescriptor` and `launchInputs` into
  `worker/deno/tests/support/container_launch_fixture.ts` — reviewer:
  unrequested — reason: lets the new tripwire reuse the #920 suite's launch
  fixture instead of copying it ("reuse existing runtime test utilities").

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — A test must be able to fail on the wrong input: the filesystem
  check read back files the test wrote as its own uid — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts` — reason: fixed in this
  diff (R9 and R11 are measured from `buildContainerLaunchPlan` mounts)
- **violation** — R11 ORed in an always-true staged-copy read — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts` — reason: fixed in this
  diff (R11 uses the mount measurement alone)
- **violation** — Documentation-drift test used hand-rolled slicing and generic
  `Open` pins — evidence: `worker/deno/tests/credential_isolation_5849_test.ts`
  — reason: fixed in this diff (`readRepoDoc` and `section`; generic pins
  dropped)
- **violation** — Re-implemented the launch fixture instead of reusing it —
  evidence: `worker/deno/tests/claude_token_isolation_test.ts` — reason: fixed
  in this diff (shared `worker/deno/tests/support/container_launch_fixture.ts`)
- **violation** — Negative assertion on a value never seeded (`BROAD_GH` in the
  environment) — evidence: `worker/deno/tests/credential_isolation_5849_test.ts`
  — reason: fixed in this diff
- **violation** — Live `agent`-account claim stated as observed, with no
  enforced test — evidence: `docs/THREAT-MODEL.md` — reason: fixed in this diff
  (labelled optional, not enforced in CI)
- **violation** — A Code Change Owes a Docs Change: the G3 verdict and the
  related-claims line still named #3699 as the pending fix — evidence:
  `docs/security/agent-containment-gap-analysis.md` — reason: fixed in this diff
- **clean** — Australian English; private temp dirs with cleanup; synthetic
  values with no realistic token prefixes; `ignore` with a stated reason; no
  existing assertion edited (the moved fixture is unchanged); named tests exist
  at head. The re-review also checked the review-enforced rules: dummy/"how"
  tests, documentation-drift conditions 1 and 4, and avoiding over-engineering.

## Test Plan

- Added `worker/deno/tests/credential_isolation_5849_test.ts`, with three tests:
  - **Environment:** a real `env` spawn of the production child environment.
  - **Tripwire:** launch-plan mounts measured against the R9/R11 record.
  - **Live and optional:** the `agent` account cannot read the staged copy that
    `restageGhConfigDir` produces. A positive control shows the account can read
    a harmless fixture.
- Added `worker/deno/tests/support/container_launch_fixture.ts`.
  `worker/deno/tests/claude_token_isolation_test.ts` now imports `launchInputs`
  from it. No assertion changed, and all 9 of its tests still pass.
- Red-to-green: the tripwire failed on the base `docs/THREAT-MODEL.md` (R9
  marker missing) and passes at head.
- `deno test -A` from `worker/deno` on
  `worker/deno/tests/credential_isolation_5849_test.ts`,
  `worker/deno/tests/claude_token_isolation_test.ts`,
  `worker/deno/tests/threat_model_docs_test.ts` and
  `worker/deno/tests/containment_docs_test.ts`: 34 passed, 0 failed (rerun on
  the head this run).
- `deno fmt --check` and `deno lint` are clean on the three test files, and
  `markdownlint-cli2` is clean.
- `./quality.sh < /dev/null` on the head: **PASSED (with skipped checks)**.
  Every stage passed, including Deno tests, lint, type check, fmt, semgrep,
  gitleaks, mermaid and markdownlint. Config integration and checkov were
  skipped on this host.
