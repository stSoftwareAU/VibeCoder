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
  comparison failed closed, so it was never a widening, but it broke a
  legitimate push.
- Lower-casing both sides keeps the one comparison the helper already makes.
  No second rule and no new matcher.

### Essential Design Decisions

- The path is lower-cased with bash builtins only (a 26-letter substitution
  loop). The shim runs with no PATH lookup for external tools, and an
  executor's first attempt with `tr` returned an empty path, and so the read
  token, wherever `tr` was not on PATH. `${var,,}` is not available in bash 3.2
  on macOS.
- The target is lower-cased in TypeScript (`toLowerCase()`) before it is
  shell-quoted into the generated script. GitHub slugs are ASCII, so the
  two foldings agree on every valid name.
- The `.git` suffix is stripped before lower-casing, as before. `Widgets.GIT`
  therefore gets the read token and fails closed, which is the safe direction.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@b75928f2c7c3 — since
  2026-12-09T07:07:21Z (issue opened) — NOT verified: `hosts.yml` is named
  without a directory. Classification: **actionable**. The merged #5879 PRs
  (#5885, #5910, #5913) are this issue's own earlier increments, and this
  change builds on #5913's shim routing. `hosts.yml` staging lives in
  `worker/deno/lib/gh_credential_stage.ts`, which this change does not touch.
- An untrusted review comment on the issue reported that a failed refresh
  series gave up about 11 minutes before expiry. Main already carries a
  continued retry (`DEFAULT_CONTINUED_RETRY_MS` in
  `worker/deno/lib/agent_run_credential.ts`), so that is not repeated here.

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
  `worker/deno/tests/gh_guard_shim_test.ts::"gh-guard-shim - git's credential helper matches the run's repository case-insensitively; a look-alike still gets the read token (Issue #5879)"`.
  - Against main's `worker/deno/lib/gh_guard_shim.ts` it fails. The first
    assertion (`path=Acme/Widgets.git` on target `acme/widgets`) gets
    `password=ghs_read_1` where `ghs_write_1` is expected.
  - At the head it passes.
- **Original trigger closed.** A differently cased path for the run's own
  repository now reaches the write token. Both sides of the one comparison in
  `git_credential_answer` are lower-cased, the path by builtins and the target
  by `toLowerCase()`, so no casing of the target slug misses it. The change
  cannot widen authority: the match only succeeds for a name GitHub resolves to
  the same repository. The write token is scoped server-side to that one
  repository, and every other path still gets the read-only token.
- #5879: Isolate each LLM run with a single-repository GitHub App token and
  automatic renewal.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Actual launch boundary, using synthetic credentials: agent
  cannot read broad credentials or App key; its write token targets exactly the
  issue's repository, its read token carries only read permissions (no write
  permission on any repository), and role permissions are capped — evidence:
  `worker/deno/tests/gh_guard_shim_test.ts`,
  `worker/deno/tests/agent_run_credential_5879_test.ts`,
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts` — reviewer:
  partial — reason: write and read scoping, capping and path routing are
  fixture-tested, and routing now follows GitHub's case-insensitive names.
  Still outstanding:
  - The staged `hosts.yml` and the App key are readable by the agent's uid
    (R11).
  - `workflows: write` is in the role ceiling for every run.
  - Default-branch protection of the target is not set by this code.
  - There is no live 403 from GitHub for another repository, only the fixture's.
- **met** — Fake clock + controlled token endpoint: one uninterrupted
  long-running agent performs successful git and gh operations across at least
  two token expirations/rotations; exercise expiry, transient failure, revoked
  token, concurrent runs, cancellation/cleanup, and fail-closed permanent
  failure — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts`,
  `worker/deno/tests/agent_run_credential_probe_5879_test.ts` — reviewer: met —
  reason: delivered by the earlier #5879 PRs already on main; this diff does
  not change it.
- **partial** — Existing supported container runtimes and providers continue to
  function; use existing containment test harness, no parallel architecture.
  Update THREAT-MODEL R11, CONTAINMENT and authentication docs — evidence:
  `docs/CONTAINMENT.md`, `SECURITY.md` — reviewer: partial — reason: the docs
  now state the case-insensitive match. No runtime or provider was run: this
  host has no Docker, Podman or Apple container runtime, and the harness starts
  no container.
- **met** — Keep changes minimal, reviewable and deployable; no human-supervised
  acceptance step — evidence: `worker/deno/lib/gh_guard_shim.ts` — reviewer:
  met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — PR summary contradicted the diff (it still described the
  earlier PR and called the path match case-sensitive) — evidence:
  `docs/archive/pr-summaries/pr-summary-5879.md:61` — reason: fixed in this
  diff; the summary was replaced to describe this head.
- **clean** — named tests exist; the stub `gh` is asserted never invoked; dummy
  and "how" tests (review-enforced) are absent, with exact stdout asserted; the
  fixture distinguishes write from read tokens and includes look-alike
  negatives; bash 3.2 compatibility (no `${var,,}`, no `tr`); temp directories
  are created per test and removed; fail-closed refusal is unchanged; doc prose
  in `SECURITY.md` and `docs/CONTAINMENT.md` matches the head (review-enforced);
  Australian English.

## Test Plan

- Added
  `worker/deno/tests/gh_guard_shim_test.ts::"gh-guard-shim - git's credential helper matches the run's repository case-insensitively; a look-alike still gets the read token (Issue #5879)"`.
  - `Acme/Widgets.git` and `ACME/WIDGETS` on target `acme/widgets` get the
    write token.
  - `acme/widgets.git` on target `Acme/Widgets` gets the write token.
  - `Acme/Widgets-extra.git`, `Acme/Gadgets` and `other/widgets` get the read
    token.
  - The real `gh` stub is never invoked.
- No existing test was edited.
- `deno task test:unit tests/gh_guard_shim_test.ts`: 44 passed, 0 failed.
- The new test against main's shim: failed as described under Evidence.
- `deno fmt`, `deno lint` and `deno check` on the changed files: clean.

Not done or not checked:

- The App key and `hosts.yml` remain readable by the agent's uid.
- No live 403 from GitHub for a push to another repository.
- No containment run per runtime or provider.
- Repository-ID targeting.
- `workflows: write` gated by role.
- Default-branch protection of the target repository.
- A 401 retry on the agent's own call.
- #5861 coordination.
- Runs with several allowed repositories or none keep the #1423 token.
- CI on the head was not observed.
