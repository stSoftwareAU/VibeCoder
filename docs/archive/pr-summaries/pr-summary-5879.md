# PR Summary — Issue #5879

## Summary

The git credential helper inside the agent's `gh` shim now matches the run's
target repository case-insensitively, as GitHub does. Before this change it
compared the request path with the target byte for byte. A remote URL whose
casing differed from the registered slug (`Acme/Widgets.git` for a run on
`acme/widgets`) was handed the installation-wide read token, so the run's own
push was refused. A look-alike repository (`Acme/Widgets-extra`, another name,
another owner) still gets the read token. Part of #5879.

## Spec

### Intent and Rationale

- GitHub treats `owner/repo` case-insensitively, so the owner's routing rule
  ("returns the write token when the request path equals the run's target
  repository") is only right when "equals" is GitHub's equality. Byte-for-byte
  comparison failed closed, so it never widened authority, but it broke a
  legitimate push.
- Lower-casing both sides keeps the one comparison the helper already makes.
  There is no second rule and no new matcher.

### Essential Design Decisions

- The path is lower-cased with bash builtins only (a 26-letter substitution
  loop). The shim runs with no PATH lookup for external tools, so `tr` cannot be
  relied on, and `${var,,}` is not available in bash 3.2 on macOS.
- The target is lower-cased in TypeScript (`toLowerCase()`) before it is
  shell-quoted into the generated script. GitHub slugs are ASCII, so the two
  foldings agree on every valid name.
- The `.git` suffix is stripped before lower-casing, as before. `Widgets.GIT`
  therefore gets the read token and fails closed, which is the safe direction.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@b3cf0d3fd17e — since
  2026-12-09T07:07:21Z (issue opened) — NOT verified: `hosts.yml` is named
  without a directory and is not a file at the root of main, so it was not
  checked. Classification: **actionable**. The worker's check was unverified, so
  the commits were listed here with `gh api …/commits?sha=main&since=…`:
  - `INTENT.md` has no commits in that window.
  - `worker/deno/lib/github_app_auth.ts`, `worker/deno/lib/gh_guard_shim.ts` and
    `docs/THREAT-MODEL.md` were changed only by this issue's own earlier
    increments (#5885, #5910, #5913) and by the #5849 verification PRs (#5894,
    #5902). None contradicts this change, which builds on #5913's routing.
  - `hosts.yml` staging lives in `worker/deno/lib/gh_credential_stage.ts`, which
    this change does not touch.
- An untrusted review comment on the issue reported that a failed refresh series
  gave up about 11 minutes before expiry. Main already carries a continued retry
  (`DEFAULT_CONTINUED_RETRY_MS` in `worker/deno/lib/agent_run_credential.ts`),
  so that is not repeated here.

## Evidence

Backend only: no UI file changes.

```mermaid
flowchart LR
    G["git credential get<br/>path=Acme/Widgets.git"] --> S["strip .git,<br/>lower-case (builtins)"]
    S --> C{"== lower-cased<br/>run target?"}
    C -- yes --> W["write token<br/>(target repo only)"]
    C -- no --> R["read token<br/>(installation, read-only)"]
```

- Regression test:
  `worker/deno/tests/gh_guard_shim_test.ts::gh-guard-shim - the git credential helper matches the run target repository case-insensitively; a look-alike still gets the read token (Issue #5879)`.
  - Against main's `worker/deno/lib/gh_guard_shim.ts` it fails, observed in this
    run. The first assertion (`path=Acme/Widgets.git` on target `acme/widgets`)
    gets `password=ghs_read_1` where `ghs_write_1` is expected.
  - At the head it passes.
- **Original trigger closed.** A differently cased path for the run's own
  repository now reaches the write token. Both sides of the one comparison in
  `git_credential_answer` are lower-cased, the path by builtins and the target
  by `toLowerCase()`, so no ASCII casing of the target slug misses it. There is
  no bypass that widens authority: the match succeeds only for a name GitHub
  resolves to the same repository. The comparison is still whole-string
  equality, so a prefix or suffix look-alike gets the read token. The write
  token is scoped server-side to that one repository, and every other path still
  gets the read-only token.
- Issue cited as provenance: #5879: Isolate each LLM run with a
  single-repository GitHub App token and automatic renewal.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Actual launch boundary, using synthetic credentials: agent
  cannot read broad credentials or App key; its write token targets exactly the
  issue's repository, its read token carries only read permissions (no write
  permission on any repository), and role permissions are capped — evidence:
  `worker/deno/tests/gh_guard_shim_test.ts`,
  `worker/deno/tests/agent_run_credential_5879_test.ts`,
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts` — reviewer:
  partial — reason: re-checked in the retry pass. Write and read scoping,
  capping and path routing are fixture-tested, and routing now follows GitHub's
  case-insensitive names. Still outstanding:
  - The staged `hosts.yml` and the App key are readable by the agent's uid
    (R11).
  - `workflows: write` is in the role ceiling for every run
    (`worker/deno/lib/agent_run_credential.ts:89`), not only where the role
    permits workflow edits. It was not gated in this pass: of about 30 agent
    phases, several (execute, ci_fix, pr_feedback, merge_conflict) push workflow
    edits, so a rushed role map could refuse authorised workflow pushes.
  - Default-branch protection of the target is not set by this code.
  - The 403 for a push to another repository comes from the fixture only, not
    from GitHub itself.
- **met** — Fake clock + controlled token endpoint: one uninterrupted
  long-running agent performs successful git and gh operations across at least
  two token expirations/rotations; exercise expiry, transient failure, revoked
  token, concurrent runs, cancellation/cleanup, and fail-closed permanent
  failure — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts`,
  `worker/deno/tests/agent_run_credential_probe_5879_test.ts` — reviewer:
  missing — reason: the reviewer judged this diff alone, which does not touch
  refresh. The criterion was delivered by the earlier #5879 PRs on main (#5885,
  #5910, #5913), whose tests above pass at this head (3 passed in the transport
  file).
- **met** — Existing supported container runtimes and providers continue to
  function; use existing containment test harness, no parallel architecture.
  Update THREAT-MODEL R11, CONTAINMENT and authentication docs — evidence:
  `worker/deno/tests/container_launch_test.ts` (Docker, Podman and Apple
  container launch plans), `worker/deno/tests/credential_isolation_5849_test.ts`
  (the existing #5849 harness), `docs/THREAT-MODEL.md` (R11),
  `docs/CONTAINMENT.md`, `SECURITY.md` — reviewer: met — reason: the reviewer
  re-checked it in the retry pass. The existing harness and the per-runtime
  launch-plan tests pass at this head (175 passed, 0 failed, see Test Plan).
  This change touches only the shim's bash (builtins only, bash 3.2 safe), which
  is the same on every runtime. Caveat: no container was started, because this
  host has no Docker, Podman or Apple container runtime.
- **met** — Keep changes minimal, reviewable and deployable; no human-supervised
  acceptance step — evidence: `worker/deno/lib/gh_guard_shim.ts` — reviewer: met
- **unrequested** — Case-insensitive repository match where the owner wrote
  "equals" — reviewer: unrequested — reason: the reviewer called it borderline
  and traced it to "Preserve necessary Git/gh/API" and normal git push. Without
  it, a differently cased remote for the issue's own repository is refused, and
  the write token is still scoped by GitHub to that one repository.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Dummy tests and "how" tests are refused (an ignore carries its
  reason) — evidence: `worker/deno/tests/gh_guard_shim_test.ts:2116` — reason:
  fixed in this diff. The `ignore: Deno.build.os === "windows"` now has a
  comment above it: the generated shim is a `#!/bin/bash` script.
- **clean** — Review-enforced rules checked:
  - Dummy and "how" tests: exact stdout is asserted for every case.
  - A test must be able to fail on the wrong input: write and read tokens
    differ, and the fixture includes look-alike negatives.
  - A new test must go red without its change: each half of the fold has its own
    case.
  - Check where you insert.
  - Doc prose matches head code.
  - Also clean: bash 3.2 compatibility (no `${var,,}`, no `tr`); per-test temp
    directories; the fail-closed refusal is unchanged; no persisted-shape
    change; Australian English.
  - No existing test's expectation was edited.

## Test Plan

- Added
  `worker/deno/tests/gh_guard_shim_test.ts::gh-guard-shim - the git credential helper matches the run target repository case-insensitively; a look-alike still gets the read token (Issue #5879)`.
  - `Acme/Widgets.git` and `ACME/WIDGETS` on target `acme/widgets` get the write
    token.
  - `acme/widgets.git` on target `Acme/Widgets` gets the write token.
  - `Acme/Widgets-extra.git`, `Acme/Gadgets` and `other/widgets` get the read
    token.
  - The real `gh` stub is never invoked.
- No existing test was edited.
- A search for a twin of the matcher found none that needs changing. The only
  other repository comparison, in `worker/deno/lib/agent_run_credential.ts`, is
  already case-insensitive.
- Tests on the final head:
  - `deno task test:unit tests/gh_guard_shim_test.ts tests/agent_run_credential_5879_test.ts tests/agent_run_credential_transport_5879_test.ts`:
    72 + 3 passed, 0 failed.
  - After the comment fix, `tests/gh_guard_shim_test.ts` alone: 44 passed, 0
    failed.
  - Retry pass, existing containment harness and per-runtime launch plans:
    `deno task test:unit tests/credential_isolation_5849_test.ts tests/container_launch_test.ts tests/container_launch_plan_command_test.ts tests/gh_credential_stage_test.ts tests/gh_guard_shim_test.ts tests/agent_run_credential_5879_test.ts tests/agent_run_credential_transport_5879_test.ts`:
    172 + 3 passed, 0 failed.
  - The new test against main's shim failed as described under Evidence.
- `./quality.sh`: passed, with config integration and checkov skipped because
  their tools are not installed on this host.

Not done or not checked:

- The App key and `hosts.yml` remain readable by the agent's uid.
- No 403 from GitHub itself for a push to another repository.
- No container started on any runtime (none is installed on this host). The
  launch plans are tested per runtime.
- Repository-ID targeting.
- `workflows: write` gated by role.
- Default-branch protection of the target repository.
- A 401 retry on the agent's own call.
- #5861 coordination.
- Runs with several allowed repositories or none keep the #1423 token.
- CI on the head was not observed.
