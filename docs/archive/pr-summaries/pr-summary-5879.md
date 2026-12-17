# PR Summary — Issue #5879

## Summary

The coding agent runs as the worker's uid. On base it can read, by path, the
GitHub App private key, the worker's staged `gh` config (`hosts.yml`), and every
other concurrent run's per-run token directory. This PR closes those reads for
App-mode runs on Linux where user namespaces are allowed.

- **Credential mask.** When a run holds per-run App tokens (the `provisioned`
  outcome of `provisionAgentGhCredential`), the worker launches the agent inside
  a nested user and mount namespace
  (`worker/deno/lib/agent_credential_mask.ts`). Four paths are masked there:
  - the App key file reads empty (`/dev/null` is bind-mounted over it);
  - the worker's `GH_CONFIG_DIR` is covered by an empty mode-000 tmpfs;
  - `~/.vibe-coder/credentials/gh`, the source the staged `hosts.yml` is copied
    from, is covered the same way (added in the last pass: before it, the masked
    agent could still read the broad credential there);
  - `$HOME/.config/gh` is covered the same way.
- **Broad credential copies and `/proc`.**
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts::on Linux, a provisioned run launches the agent unable to read the broad gh credential at its source, its staged copy or ~/.config/gh, or the App key through the worker's /proc entry (Issue #5879)`
  drives `runClaudeWithTimeout` with three synthetic `hosts.yml` copies and
  asserts each, the App key through `/proc/<worker pid>/root` and the worker's
  `environ` read as masked, with the worker still reading every copy. The
  `environ` case attempts the read (procfs reports `st_size=0` for that file, so
  a size test would always say masked); a separate control test shows the same
  check reports `readable` for an unmasked process with a synthetic environment
  (`worker/deno/tests/agent_run_credential_spawn_5879_test.ts::the environ read check reports readable for an unmasked process with a synthetic environment, and masked for a path that cannot be opened (Issue #5879)`). With the
  `credentialGhDir` wiring in `claude_runner.ts` removed it fails on `SOURCE`;
  with it, it passes.
- **Other runs' tokens.** Each run's token directory is now created inside one
  per-account private root, `vibe-agent-creds-uid<N>` in the system temp
  directory (`makeAgentCredentialDir`). On base each run's directory sat loose
  in the temp directory. Inside the namespace that root is covered by a
  mode-0711 tmpfs and only the run's own directory is bind-mounted back, so the
  agent cannot list or read another run's tokens, including runs started after
  it. A root that is not private (another owner, or group/other writable) fails
  provisioning closed with `[SECURITY] [AGENT_GH_TOKEN_MINT_FAILED]`.
- **Locked masks, same PID.** The masks are made in an outer namespace, so the
  agent cannot unmount them. Every step `exec`s, so the kill and reaper paths
  are unchanged. The mask's own tools (`unshare`, `id`, `mount`) are resolved on
  one fixed system `PATH` for both the probe and the launch; the agent's own
  `PATH` is restored only for the agent command.
- **Probe before launch.** The probe passes only when the masked paths are
  unreadable, only the run's own directory shows under the root and stays
  readable, and `id -u` matches. When it fails, the worker logs
  `[SECURITY] [AGENT_CREDENTIAL_MASK_UNAVAILABLE]` with a cause naming the path,
  root or directory at fault, and launches the agent unmasked, as before.
- **Test seams.** `RunClaudeOptions` gains `agentCredentialRoot` and
  `unshareBinary` (production callers omit both), so tests keep credential roots
  in their own temp directories and can drive the probe-fails path.

Still open, listed under Acceptance Criteria: live 403 and per-runtime evidence,
applying the default-branch rule, hosts where the probe fails, and container
runs (which get no App key).

Part of #5879.

## Spec

### Intent and Rationale

- File modes cannot stop a process reading files its own uid owns. Moving the
  agent to the `agent` account would also move the kill path, the reapers, the
  worktree and state grants, and every provider's launch. A mount namespace
  hides the paths without any of that, because the agent keeps its uid and PID.
- Landlock is not available on this host (`ENOSYS`); unprivileged user
  namespaces are. The probe detects them, so no runtime switch is added.
- Hiding other runs' tokens needs one root that can be covered: a per-run
  directory loose in `/tmp` cannot be hidden without hiding `/tmp`.

### Essential Design Decisions

- **Two namespaces, not one.** Masks made in the agent's own namespace could be
  unmounted there; masks made in an outer namespace are locked in the inner one.
  The kept directory is re-exposed with `mount --no-canonicalize --bind .` from
  the subshell's cwd (relies on util-linux `mount`).
- **Fixed `PATH` for the mask tools.** A probe that resolved `unshare`/`mount`
  on the worker's `PATH` while the launch used the agent's would not check the
  launch it gates; one fixed system `PATH` serves both.
- **Warn and continue when the probe fails**, as `CREDENTIAL_ROOT_SHARED` does.
  Refusing would stop every App-mode run on hosts without user namespaces; the
  agent there is exactly as exposed as on base, and the warning names the cause.
  The Spec reviewer counts this as short of "keep … inaccessible", so that
  criterion stays `partial`.
- **Paths resolved fully before the keep check**: normalise `..`, canonicalise
  the longest existing prefix, append the tail. A mask never covers the checkout
  or the token directory.

### Undiscoverable Facts

- Intent revalidation, first line of the record: "Intent revalidation:
  unverified — reviewed main@240818c3da18 — since 2026-12-09T07:07:21Z (issue
  opened) — NOT verified: `hosts.yml` is named without a directory and is not a
  file at the root of main, so it was not checked". Classification: **partially
  superseded** — PRs #5938, #5944, #5962, #5970, #5979 and #5983 already
  delivered the token pair, renewal, revocation, failing closed, the
  default-branch warning and the docs. `hosts.yml` is the staged file under
  `GH_CONFIG_DIR`; nothing on main contradicts the issue. The worker's check was
  unverified, and I did not re-list the commits with `gh api`.
- Measured only by this repository's tests in one development container guest
  (Apple container, Linux 6.18, aarch64, util-linux 2.41): masked reads are
  denied and `umount` is refused, and the launched agent is denied
  `/proc/<worker pid>/root` and the worker's `environ` (automated spawn test).
  Docker, Podman and a native Linux host were not tried (no container runtime
  installed here).
- The previous PR attempt was blocked by the security-fix gate ("the cited test
  did not run at the base"): the spawn test imported the new exports by name, so
  it could not load against the base `agent_run_credential.ts`. It now uses a
  namespace import.
- The defined `spec-reviewer`/`standards-reviewer` agents failed with "You've
  reached your Fable limit" (HTTP 429); both reviews ran as general-purpose
  sub-agents with the same brief and inputs.

## Evidence

Backend change; no UI files. The launch path:

```mermaid
sequenceDiagram
    participant W as Worker (uid 1000)
    participant O as sh + unshare (outer userns, root)
    participant I as sh + unshare (inner userns, uid 1000)
    participant A as Agent
    W->>W: provisionAgentGhCredential → run dir in vibe-agent-creds-uid<N>
    W->>O: probe (fixed PATH for unshare/id/mount)
    O->>O: tmpfs/bind over App key, gh configs
    O->>O: tmpfs over creds root, bind own run dir back
    O->>I: exec (mounts locked)
    I-->>W: paths hidden, only own dir visible, uid matches → ok
    W->>O: spawn agent (same wrapper)
    O->>I: mask, exec
    I->>A: exec env PATH=agent's → agent (same PID)
    Note over W,A: probe fails → AGENT_CREDENTIAL_MASK_UNAVAILABLE with cause, launch unmasked
```

- **Security regression test (red at base, green at head).**
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts::"on Linux, a provisioned run launches the agent with the App key masked, so the agent reads it empty (Issue #5879)"`
  drives `runClaudeWithTimeout` with a stub agent, a fake GitHub and a synthetic
  App key. Run the way the worker's gate runs it (head checkout, then the base
  versions of the changed production files restored): at the base it failed with
  `KEY=readable` instead of `KEY=masked`; at the head it passes.
- **Other runs' tokens.**
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts::on Linux, a provisioned run launches the agent unable to read a sibling run's token directory (Issue #5879)`
  asserts `SIBLING=hidden`, with the sibling still readable by the worker.
- **Original trigger closed, with no trivial bypass.** On a provisioned Linux
  run whose probe passes, the agent's read of the App key, the staged
  `hosts.yml` or another run's token file hits a mask it cannot remove (the
  mounts are locked in the inner namespace and `umount` is refused). A new run's
  directory is created in the real root, which the agent's namespace never
  shows. A planted `unshare` or `mount` earlier on the agent's `PATH` is not
  used, because the mask tools resolve on the fixed system `PATH`, and a symlink
  or `..` in a mask path cannot make the mask cover the checkout, because paths
  are resolved fully before the keep check.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Actual launch boundary, using synthetic credentials: agent
  cannot read broad credentials or App key; its write token targets exactly the
  issue's repository, its read token carries only read permissions (no write
  permission on any repository), and role permissions are capped. — evidence:
  the two spawn tests named under Evidence;
  `worker/deno/tests/agent_credential_mask_5879_test.ts::the masked agent cannot read the App key or the worker's gh config, cannot unmount the mask, and still writes the checkout as the worker's uid (Issue #5879)`
  and the broad-credential and `/proc` spawn test (this pass: the staging source
  `~/.vibe-coder/credentials/gh` is now masked, and `/proc` reach is tested);
  mint scopes in `worker/deno/tests/credential_isolation_5849_test.ts` —
  reviewer: partial — reason: the mask is Linux-only and fails open, with a
  warning, where the probe fails (Docker's default seccomp, Ubuntu 24.04
  AppArmor, macOS), leaving the staged `hosts.yml` and App key readable there;
  container runs get no App key, so they stay on the staged PAT and are not
  masked. external: live 403 evidence on another repository needs disposable
  GitHub repositories and an App installation, run by an operator.
- **met** — Fake clock + controlled token endpoint: one uninterrupted
  long-running agent performs successful git and gh operations across at least
  two token expirations/rotations; new invocations use the renewed token, same
  repo/role only. — evidence: delivered on main by earlier PRs:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::one uninterrupted agent clones, pushes and calls the API with each renewed token pair across two expirations, then fails closed once the run stops (Issue #5879)`
  — reviewer: met
- **met** — Existing supported container runtimes and providers continue to
  function; use existing containment test harness, no parallel architecture.
  Update THREAT-MODEL R11, CONTAINMENT and authentication docs with measured
  enforcement and residual risks. — evidence: `docs/THREAT-MODEL.md` R11,
  `docs/CONTAINMENT.md` ("Linux mask for App-mode runs"), `SECURITY.md`;
  `worker/deno/tests/credential_isolation_5849_test.ts` (every runtime and
  provider launch plan) and the spawn tests through `runClaudeWithTimeout` —
  reviewer: met — reason: tests extend the existing harness with no parallel
  architecture, and the docs state the measured enforcement and residual risks.
  Caveat from the reviewer: no test starts a Docker or Podman container; those
  runtimes keep working because the mask falls back to not applied, and the mask
  was measured on one Apple-container guest only.
- **met** — Keep changes minimal, reviewable and deployable; no human-supervised
  acceptance step. — evidence: one new module, the root change in
  `agent_run_credential.ts`, wiring in `claude_runner.ts`, tests and doc
  updates; no runtime switch — reviewer: met
- **partial** — Protect the target repository's default branch so the write
  token can only land changes through a PR. — evidence: unchanged from main;
  `worker/deno/tests/agent_default_branch_check_5879_test.ts` — reviewer:
  partial — reason: external. The worker warns before launch
  (`AGENT_DEFAULT_BRANCH_UNPROTECTED`/`UNCHECKED`) but still launches and does
  not apply the rule; an operator must run `repo-settings-harden --apply` with
  an admin token. Classic branch protection reads as unprotected and bypass
  actors are not checked. Only stSoftwareAU/VibeCoder was checked live (its
  `main` carries `pull_request` rules).
- **unrequested** — `RunClaudeOptions.agentCredentialRoot` and `unshareBinary` —
  reviewer: unrequested — reason: injected seams with production defaults, like
  `agentBinaryPath`, so tests keep credential roots in their own temp
  directories and reach the probe-fails path without setting `Deno.env`.
- **unrequested** — `docs/audits/lib-sweep-coverage/top-up-5879.json` claims the
  new module — reviewer: unrequested — reason: the completeness gate fails while
  a `lib/` module is unclaimed by a sweep slice.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — tests inherited host state: provisioning wrote into the fixed
  per-account root in the shared temp directory — evidence:
  `worker/deno/lib/claude_runner.ts:1830` — reason: fixed in this diff (every
  spawn test passes `agentCredentialRoot` inside its own temp directory;
  `credential_isolation_5849_test.ts` passes `makeDir`).
- **violation** — the probe resolved the mask tools on a different `PATH` from
  the launch it gates — evidence: `worker/deno/lib/agent_credential_mask.ts:258`
  — reason: fixed in this diff (one fixed system `PATH` for both; the agent's
  `PATH` restored via `env` for the agent command only).
- **violation** — probe exit 3/4 gave no cause — evidence:
  `worker/deno/lib/agent_credential_mask.ts:265` — reason: fixed in this diff
  (the probe prints the path, root or directory at fault).
- **violation** — the probe's exit-3 and exit-4 branches were unreached, and the
  "ok only when the mask really hides the path" test asserted only `ok` —
  evidence: `worker/deno/tests/agent_credential_mask_5879_test.ts:281` — reason:
  fixed in this diff (a stub `unshare` that turns the mask mounts into no-ops
  reaches both refusals, with the real `unshare` as the allowed control).
- **violation** — refusal tests asserted no cause — evidence:
  `worker/deno/tests/agent_credential_mask_5879_test.ts:468` — reason: fixed in
  this diff (unreadable-directory cause and the `hardenStateDir` mode cause).
- **violation** — path confinement fell back to a lexical resolve, with no `..`
  tests — evidence: `worker/deno/lib/agent_credential_mask.ts:85` — reason:
  fixed in this diff (normalise, canonicalise the longest existing prefix,
  append the tail; `..`, combined and missing-tail tests).
- **violation** — a test helper copied between test files — evidence:
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts:739` — reason:
  fixed in this diff (`worker/deno/tests/support/user_namespaces.ts`).
- **violation** — no test drove the probe-fails, warn-and-continue path in
  `runClaudeWithTimeout` — evidence: `worker/deno/lib/claude_runner.ts:1850` —
  reason: fixed in this diff (the `unshareBinary` seam and the probe-fails spawn
  test).
- **clean** — Australian English; secret redaction of the probe cause; log
  levels; `@std/assert` only and no `Deno.env.set`; no test-only production
  members (seams have production defaults); docs follow the code.
  Review-enforced rules checked: dummy and "how" tests, every changed call site,
  every outcome of a branch, a new precondition must not stop existing tests
  short, the system-temp rule.

## Test Plan

- `worker/deno/tests/agent_credential_mask_5879_test.ts`: path selection with
  symlink, `..`, combined `<dir>/missing/../link` and missing-tail cases; the
  namespace read/unmount/ownership test; probe refusals (`unshare` cannot start,
  unreadable uid, uid mismatch, unreadable kept directory with its cause, a mask
  that does not hide, a root that shows a sibling), each with an allowed
  control; the root-mask namespace test; `agentCredentialRootMask` cases; the
  private-root refusal with its cause and its 0700 control. Existing assertions
  are kept; two refusal tests gained cause assertions.
- `worker/deno/tests/agent_run_credential_spawn_5879_test.ts`: the App-key and
  sibling-run launch tests, and
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts::on Linux, when the credential mask probe fails, the run warns with the cause and launches the agent unmasked (Issue #5879)`
  (asserts one `[AGENT_CREDENTIAL_MASK_UNAVAILABLE]` warning naming the missing
  binary, and `KEY=readable`). The file's existing tests keep their names and
  assertions; they now pass `agentCredentialRoot` inside their own temp
  directory, which base ignores.
- The broad-credential and `/proc` spawn test named under Evidence, the environ
  read-check control test named there, and an
  `agentCredentialMaskPaths` case placing `credentialGhDir` after the staged
  config.
- `worker/deno/tests/credential_isolation_5849_test.ts`: the direct provisioning
  call passes `makeDir` with its own root; expectations unchanged.
- On the final head: the two files above plus
  `credential_isolation_5849_test.ts`, `agent_run_credential_5879_test.ts`,
  `agent_run_credential_transport_5879_test.ts`, `parallel_safety_cap_test.ts`,
  `containment_docs_test.ts` and `threat_model_docs_test.ts`: 97 passed, 0
  failed, no namespace test reported a skip (on `0cf9e5858`; after the environ
  read-check change, `agent_run_credential_spawn_5879_test.ts` alone: 14 passed,
  0 failed); `deno lint`,
  `deno check` and `deno fmt --check` clean on the changed files.
- Read-only live check
  (`gh api repos/stSoftwareAU/VibeCoder/rules/branches/main`): this repository's
  default branch carries two rulesets with a `pull_request` rule. Bypass actors
  were not read.
- `./quality.sh < /dev/null` on `a19536d57` (not re-run on `0cf9e5858`; the
  worker re-runs the gate): `Result: PASSED (with skipped
  checks)` — config
  integration skipped (no `.config.json`), checkov skipped (not installed; CI's
  checkov job is authoritative); deno tests, lint, type check, fmt, semgrep,
  gitleaks and markdownlint passed.

## Merge verification

- CI on the pushed head and the fleet code review: pending.

Not checked or done:

- no live GitHub 403 evidence; no launch on Docker, Podman or a native Linux
  host;
- the namespace tests return early (pass) where user namespaces are refused, so
  on such a CI host they check nothing;
- a root mask that cannot be built (`agentCredentialRootMask` returns null) is
  logged at INFO as "0 root(s)", not as a warning;
- provider credentials (R9) are not masked.
