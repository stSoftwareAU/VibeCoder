# PR Summary — Issue #5879

## Summary

The coding agent runs as the worker's uid, so before this change it could read
the GitHub App private key and the worker's staged `gh` config (`hosts.yml`) by
path. This PR closes that read for App-mode runs on Linux.

When a run holds per-run App tokens (the `provisioned` outcome of
`provisionAgentGhCredential`), the worker now launches the agent inside a nested
user and mount namespace. Inside it, three paths are masked:

- the App key file, with `/dev/null` bind-mounted over it, so it reads empty;
- the worker's `GH_CONFIG_DIR`, covered by an empty mode-000 tmpfs;
- `$HOME/.config/gh`, covered the same way.

The masks are made in an outer namespace, so the agent cannot unmount them
(`umount` is refused). It still runs as the real uid, and every step `exec`s, so
the agent keeps its PID and the existing kill and spawn-tag reaper paths are
unchanged.

A probe runs before each launch and passes only when the masked paths are
unreadable and `id -u` matches the worker's uid. When the probe fails, the
worker logs `[SECURITY] [AGENT_CREDENTIAL_MASK_UNAVAILABLE]` with the cause and
launches the agent unmasked, as before. That happens where user namespaces are
forbidden, on macOS, and in containers, which get no App key.

Still open: live 403 and runtime evidence, the default-branch rule, and the
paths the mask does not cover (listed under Acceptance Criteria). Part of #5879.

## Spec

### Intent and Rationale

- A file mode cannot stop a process from reading files its own uid owns. Moving
  the agent to the `agent` account would also move the kill path, the reapers,
  the worktree and state grants, and every provider's launch. A mount namespace
  hides the paths without any of that, because the agent keeps its uid and PID.
- On this host, Landlock is not available (`ENOSYS`), but unprivileged user
  namespaces are. They need no new runtime switch: the probe detects them.

### Essential Design Decisions

- **Two namespaces, not one.** Masks made in the agent's own namespace could be
  unmounted there. Made in an outer namespace, they are locked in the inner one.
- **The ids come from `id -u` and `id -g`, inside the wrapper.** `Deno.uid()`
  needs `--allow-sys=uid`, which neither the worker (`container/entrypoint.sh`)
  nor the unit gate grants. The probe compares the agent's uid with
  `resolveOwnUid()`, which reads the owner of `$HOME`.
- **Warn and continue when the probe fails**, as `CREDENTIAL_ROOT_SHARED` does.
  Refusing would stop every App-mode run on hosts without user namespaces. The
  agent there is exactly as exposed as on base, and the warning names the
  cause.
- **Symlinks are resolved before the keep check.** A mask that resolves to the
  checkout, the token directory or an ancestor of either is dropped, and the
  mask is applied at the real path. Non-App runs are not masked, because their
  agent's `gh` uses the staged `hosts.yml` itself.

### Undiscoverable Facts

- Intent revalidation, first line of the record: "Intent revalidation:
  unverified — reviewed main@240818c3da18 — since 2026-12-09T07:07:21Z (issue
  opened) — NOT verified: `hosts.yml` is named without a directory and is not a
  file at the root of main, so it was not checked". Classification: **partially
  superseded**. PRs #5938, #5944, #5962, #5970, #5979 and #5983 already
  delivered the token pair, renewal, revocation, failing closed, the
  default-branch warning, the 0700 credential root and the docs. `hosts.yml` is
  the staged file under `GH_CONFIG_DIR`, and nothing on main contradicts the
  issue. The worker's check was unverified, and I did not re-list the commits
  with `gh api`.
- Measured by hand in this run's container (Linux 6.18, aarch64, util-linux
  2.41, Apple container guest), with synthetic files:
  - a masked directory gives "Permission denied", and a masked file reads empty;
  - `umount` inside is refused ("must be superuser to unmount");
  - `/proc/<outer pid>/root/...` and the outer process's `environ` are denied
    from inside;
  - the worker can still signal the agent and read its `environ`, and files the
    agent writes are owned by uid 1000.
- Docker, Podman and a native Linux host were not tried. No container runtime is
  installed here.

## Evidence

Backend change; no UI files. The launch path:

```mermaid
sequenceDiagram
    participant W as Worker (uid 1000)
    participant O as sh + unshare (outer userns, root)
    participant I as sh + unshare (inner userns, uid 1000)
    participant A as Agent
    W->>W: provisionAgentGhCredential → provisioned
    W->>O: probe: masks + "id -u"
    O->>I: tmpfs / bind /dev/null over masks, exec
    I-->>W: paths unreadable, uid matches → ok
    W->>O: spawn agent (same wrapper)
    O->>I: mask, exec (locked mounts)
    I->>A: exec agent (same PID)
    Note over W,A: probe fails → AGENT_CREDENTIAL_MASK_UNAVAILABLE, launch unmasked
```

- `worker/deno/tests/agent_run_credential_spawn_5879_test.ts::on Linux, a provisioned run launches the agent with the App key masked, so the agent reads it empty (Issue #5879)`
  drives `runClaudeWithTimeout` with a stub agent, a fake GitHub and a synthetic
  App key. Against the base-branch `claude_runner.ts` (with only the new helper
  module added so the test imports), it failed with `- KEY=readable` /
  `+ KEY=masked`. At the head it passes.
- The original trigger is closed with no trivial bypass. On a provisioned Linux
  run whose probe passes, the agent's `cat` of the key or the staged
  `hosts.yml` hits the mask. It cannot remove the mask: the mounts are locked
  and `umount` is refused. It cannot reach the files through
  `/proc/<worker>/root` either, because that read is denied across the
  namespace. That last point was observed by hand, not by a test.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Actual launch boundary, using synthetic credentials: agent
  cannot read broad credentials or App key; its write token targets exactly the
  issue's repository, its read token carries only read permissions (no write
  permission on any repository), and role permissions are capped. — evidence:
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts::on Linux, a provisioned run launches the agent with the App key masked, so the agent reads it empty (Issue #5879)`,
  `worker/deno/tests/agent_credential_mask_5879_test.ts::the masked agent cannot read the App key or the worker's gh config, cannot unmount the mask, and still writes the checkout as the worker's uid (Issue #5879)`
  — reviewer: partial — reason: the reviewer judged the first commit, where
  `Deno.uid()` kept the mask from ever engaging; `9a5a6b8d3` fixed that and
  added the launch test above. Still open:
  - other concurrent runs' `vibe-agent-cred-*` token directories are not
    masked;
  - hosts without user namespaces, macOS and containers (no App key reaches
    them) run unmasked with a warning;
  - the multi-repository clone and the 403 on another repository are
    fixture-only. external: live 403 evidence needs disposable GitHub
    repositories and an App installation, run by an operator.
- **met** — Fake clock + controlled token endpoint: one uninterrupted
  long-running agent performs successful git and gh operations across at least
  two token expirations/rotations; new invocations use the renewed token, same
  repo/role only. — evidence: delivered on main by earlier PRs:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::one uninterrupted agent clones, pushes and calls the API with each renewed token pair across two expirations, then fails closed once the run stops (Issue #5879)`.
  At this head the transport, scoped-token and runner suites gave 75 passed,
  0 failed, with the gate's permission flags. — reviewer: met
- **partial** — Existing supported container runtimes and providers continue to
  function; use existing containment test harness, no parallel architecture.
  Update THREAT-MODEL R11, CONTAINMENT and authentication docs with measured
  enforcement and residual risks. — evidence: `docs/THREAT-MODEL.md` R11,
  `docs/CONTAINMENT.md` ("Linux mask for App-mode runs"), `SECURITY.md`,
  `docs/AGENT-ACCOUNTABILITY.md` — reviewer: partial — reason: the mask is
  probe-gated and falls back to the existing launch, so runtimes without user
  namespaces behave as on base. It has been measured on one Apple-container
  guest only. external: an operator must run one launch on each of Docker,
  Podman and a native Linux host. None is installed here.
- **met** — Keep changes minimal, reviewable and deployable; no
  human-supervised acceptance step. — evidence: one new module, about 50 lines
  of wiring in `claude_runner.ts`, two test files and doc updates; the full
  gate passes on `c131a904f` —
  reviewer: partial — reason: the reviewer saw the first commit, which the gate
  could not load (`NotCapable` on `Deno.uid`) and which never engaged at
  runtime. Both were fixed in `9a5a6b8d3`, and the tests now run under the
  gate's `--allow-sys=hostname` flags.
- **partial** — Protect the target repository's default branch so the write
  token can only land changes through a PR. — evidence: unchanged from main;
  `worker/deno/tests/agent_default_branch_check_5879_test.ts` — reviewer:
  partial — reason: external. The worker warns before launch but does not apply
  the rule. An operator must run `repo-settings-harden --apply` with an admin
  token.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — `Deno.uid()` needs a sys grant the worker lacks, so the mask
  never engaged and the docs overstated it — evidence:
  `worker/deno/lib/claude_runner.ts:1421` — reason: fixed in this diff (ids come
  from `id -u`/`id -g` in the wrapper; the probe uses `resolveOwnUid()`).
- **violation** — module-level `Deno.uid()` threw `NotCapable` under the gate's
  flags — evidence: `worker/deno/tests/agent_credential_mask_5879_test.ts:26`
  — reason: fixed in this diff (no module-level uid; each test declares the
  gate's permissions).
- **violation** — top-level `await` spawned a probe at import — evidence:
  `worker/deno/tests/agent_credential_mask_5879_test.ts:31` — reason: fixed in
  this diff (the check runs inside each test and warns, naming the
  prerequisite, as `untrusted_gate_spawn_test.ts` does).
- **violation** — no test drove the changed call site in `runClaudeWithTimeout`
  — evidence: `worker/deno/lib/claude_runner.ts:2029` — reason: fixed in this
  diff (the launch test in `agent_run_credential_spawn_5879_test.ts`).
- **violation** — keep-path check did not resolve symlinks — evidence:
  `worker/deno/lib/agent_credential_mask.ts:66` — reason: fixed in this diff
  (real paths on both sides, with a symlink negative test and a control).
- **clean** — Secret redaction of the probe cause; the probe reports success
  only on positive confirmation; `deno fmt` and `deno lint`; Australian
  English; no dummy or "how" assertions; the namespace test has an
  unmasked-file control; the PID and kill path are unchanged. Review-enforced
  rules checked: "Every changed call site needs a test", "Path Confinement",
  "Never expose a secret … or add test start-up code".

## Test Plan

- Added `worker/deno/tests/agent_credential_mask_5879_test.ts` (six tests):
  - path selection with literal expectations;
  - the symlink refusal, with its control;
  - the namespace read, unmount and ownership test, with a `visible-ok`
    positive control;
  - the probe's refusal when `unshare` cannot start (asserts the cause);
  - the probe's refusal when the uid is unreadable (no spawn);
  - the probe's success when the mask really hides the path.
- Added the launch test in
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts` (named under
  Evidence). It was red against the base runner and is green at the head. The
  file's existing tests are unedited, and they now run with the mask engaged on
  this host.
- With the gate's flags
  (`--no-check --allow-read --allow-env --allow-run --allow-write --allow-sys=hostname`):
  the two files above gave 16 passed, 0 failed, and none was skipped. The
  transport, scoped-token, runner and parallel-safety suites gave 75 passed,
  0 failed.
- `./quality.sh < /dev/null` on `e37f7bc55`: FAILED on one check. Completeness
  checks and `lib_sweep_coverage_test.ts` reported `agent_credential_mask.ts`
  as unclaimed by any sweep slice. Every other check passed: 39,464 tests,
  lint, type check, fmt, semgrep, gitleaks and markdownlint. `839e5ece9` claims
  the module. `deno task check:manifests` then gave 852 passed, 0 failed.
- `./quality.sh < /dev/null` on `c131a904f` (the final code and summary):
  Result: PASSED (with skipped checks). The gate skipped config integration and
  checkov.

## Merge verification

- CI on the pushed head and fleet code review: pending.

Not checked or done:

- no live GitHub 403 evidence;
- no launch on Docker, Podman or a native Linux host;
- other runs' token directories stay readable at the same uid;
- provider credentials (R9) are not masked.
