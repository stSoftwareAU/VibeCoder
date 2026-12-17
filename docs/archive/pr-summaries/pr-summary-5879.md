# PR Summary — Issue #5879

## Summary

The coding agent runs as the worker's uid. Before this change it could read, by
path, the GitHub App private key, the worker's staged `gh` config (`hosts.yml`),
and every other concurrent run's per-run token directory. This PR closes those
reads for App-mode runs on Linux where user namespaces are allowed.

- **Credential mask.** When a run holds per-run App tokens (the `provisioned`
  outcome of `provisionAgentGhCredential`), the worker launches the agent inside
  a nested user and mount namespace. Three paths are masked there:
  - the App key file reads empty (`/dev/null` is bind-mounted over it);
  - the worker's `GH_CONFIG_DIR` is covered by an empty mode-000 tmpfs;
  - `$HOME/.config/gh` is covered the same way.
- **Other runs' tokens.** Each run's token directory is now created inside one
  per-account private root, `vibe-agent-creds-uid<N>` in the system temp
  directory (`makeAgentCredentialDir`). Before, each run's directory was
  `vibe-agent-cred-*` loose in the temp directory. Inside the namespace, that
  root is covered by a mode-0711 tmpfs, and only the run's own directory is
  bind-mounted back. The agent cannot list or read any other run's tokens,
  including runs started after it. If the root is not private (another owner, or
  writable by group or others), provisioning fails closed with
  `[SECURITY] [AGENT_GH_TOKEN_MINT_FAILED]` and the agent does not launch.
- **Locked masks.** The masks are made in an outer namespace, so the agent
  cannot unmount them. It still runs as the real uid, and every step `exec`s, so
  the agent keeps its PID and the kill and reaper paths are unchanged.
- **Probe before launch.** A probe runs before each launch. It passes only when:
  - the masked paths are unreadable;
  - only the run's own directory is visible under the root, and it is still
    readable;
  - `id -u` matches the worker's uid.

  When the probe fails, the worker logs
  `[SECURITY] [AGENT_CREDENTIAL_MASK_UNAVAILABLE]` with the cause and launches
  the agent unmasked, as before. That happens where user namespaces are
  forbidden, on macOS, and in containers (which get no App key).

Still open, listed under Acceptance Criteria:

- live 403 and per-runtime evidence;
- applying the default-branch rule;
- hosts where the probe fails.

Part of #5879.

## Spec

### Intent and Rationale

- File modes cannot stop a process from reading files its own uid owns. Moving
  the agent to the `agent` account would also move the kill path, the reapers,
  the worktree and state grants, and every provider's launch. A mount namespace
  hides the paths without any of that, because the agent keeps its uid and PID.
- Landlock is not available on this host (`ENOSYS`), but unprivileged user
  namespaces are. The probe detects them, so no new runtime switch is needed.
- Hiding other runs' tokens needs one root that can be covered. A per-run
  directory loose in `/tmp` cannot be hidden without hiding `/tmp`, which is the
  agent's scratch space.

### Essential Design Decisions

- **Two namespaces, not one.** Masks made in the agent's own namespace could be
  unmounted there. Masks made in an outer namespace are locked in the inner one.
- **The kept directory is re-exposed from the subshell's cwd** with
  `mount --no-canonicalize --bind .`. A plain `--bind .` lets util-linux turn
  `.` back into the now-covered path and binds the empty tmpfs directory. This
  relies on util-linux `mount`.
- **Warn and continue when the probe fails**, as `CREDENTIAL_ROOT_SHARED` does.
  Refusing would stop every App-mode run on hosts without user namespaces. The
  agent there is exactly as exposed as on base, and the warning names the cause.
  The Spec reviewer counts this fail-open as short of the issue's "keep …
  inaccessible", so that criterion stays `partial`.
- **The ids come from `id -u` and `id -g` inside the wrapper**, not from
  `Deno.uid()`, which needs a sys grant the worker lacks. Symlinks are resolved
  before the keep check, so a mask never covers the checkout or the token
  directory.

### Undiscoverable Facts

- Intent revalidation, first line of the record: "Intent revalidation:
  unverified — reviewed main@240818c3da18 — since 2026-12-09T07:07:21Z (issue
  opened) — NOT verified: `hosts.yml` is named without a directory and is not a
  file at the root of main, so it was not checked". Classification: **partially
  superseded**:
  - PRs #5938, #5944, #5962, #5970, #5979 and #5983 already delivered the token
    pair, renewal, revocation, failing closed, the default-branch warning, the
    0700 credential root and the docs.
  - `hosts.yml` is the staged file under `GH_CONFIG_DIR`, and nothing on main
    contradicts the issue.
  - The worker's check was unverified, and I did not re-list the commits with
    `gh api`.
- Measured in this run's container only (Linux 6.18, aarch64, util-linux 2.41,
  Apple container guest), by the tests below and with synthetic files:
  - masked reads are denied, and `umount` inside is refused;
  - `/proc/<outer pid>/root` is denied from inside (by hand, not by a test).
- Docker, Podman and a native Linux host were not tried, because no container
  runtime is installed here.

## Evidence

Backend change; no UI files. The launch path:

```mermaid
sequenceDiagram
    participant W as Worker (uid 1000)
    participant O as sh + unshare (outer userns, root)
    participant I as sh + unshare (inner userns, uid 1000)
    participant A as Agent
    W->>W: provisionAgentGhCredential → run dir in vibe-agent-creds-uid<N>
    W->>O: probe: masks + root mask + "id -u"
    O->>O: tmpfs/bind over App key, gh configs
    O->>O: tmpfs over creds root, bind own run dir back
    O->>I: exec (mounts locked)
    I-->>W: paths hidden, only own dir visible, uid matches → ok
    W->>O: spawn agent (same wrapper)
    O->>I: mask, exec
    I->>A: exec agent (same PID)
    Note over W,A: probe fails → AGENT_CREDENTIAL_MASK_UNAVAILABLE, launch unmasked
```

- **App key.**
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts::"on Linux, a provisioned run launches the agent with the App key masked, so the agent reads it empty (Issue #5879)"`
  runs `runClaudeWithTimeout` with a stub agent, a fake GitHub and a synthetic
  App key. Against the base-branch `claude_runner.ts` it failed (`KEY=readable`
  instead of `KEY=masked`). It passes at the head.
- **Other runs' tokens.**
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts::on Linux, a provisioned run launches the agent unable to read a sibling run's token directory (Issue #5879)`
  failed with `SIBLING=readable` when the runner's root masks were replaced by
  `[]`. It passes at the head.
  `worker/deno/tests/agent_credential_mask_5879_test.ts::the root mask hides other runs' token directories and keeps the agent's own (Issue #5879)`
  failed against the earlier mask script: it read `other:other-token` and listed
  `other-run,own`. It passes at the head.
- **Original trigger closed, with no trivial bypass.** On a provisioned Linux
  run whose probe passes, the agent's read of the App key, the staged
  `hosts.yml` or another run's token file hits a mask. It cannot remove a mask:
  the mounts are locked and `umount` is refused. A new run's directory is
  created in the real root, which the agent's namespace never shows. Reaching
  the files through `/proc/<worker>/root` was denied by hand.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Actual launch boundary, using synthetic credentials: agent
  cannot read broad credentials or App key; its write token targets exactly the
  issue's repository, its read token carries only read permissions (no write
  permission on any repository), and role permissions are capped. — evidence:
  the two spawn tests named under Evidence,
  `worker/deno/tests/agent_credential_mask_5879_test.ts::the masked agent cannot read the App key or the worker's gh config, cannot unmount the mask, and still writes the checkout as the worker's uid (Issue #5879)`
  — reviewer: partial — reason: still open:
  - the mask fails open, with a warning, where the probe fails (hosts without
    user namespaces, macOS, and containers, which get no App key);
  - the multi-repository clone and the 403 on another repository are
    fixture-only. external: live 403 evidence needs disposable GitHub
    repositories and an App installation, run by an operator.
- **met** — Fake clock + controlled token endpoint: one uninterrupted
  long-running agent performs successful git and gh operations across at least
  two token expirations/rotations; new invocations use the renewed token, same
  repo/role only. — evidence: delivered on main by earlier PRs:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::one uninterrupted agent clones, pushes and calls the API with each renewed token pair across two expirations, then fails closed once the run stops (Issue #5879)`
  — reviewer: met
- **partial** — Existing supported container runtimes and providers continue to
  function; use existing containment test harness, no parallel architecture.
  Update THREAT-MODEL R11, CONTAINMENT and authentication docs with measured
  enforcement and residual risks. — evidence: `docs/THREAT-MODEL.md` R11,
  `docs/CONTAINMENT.md` ("Linux mask for App-mode runs"), `SECURITY.md` —
  reviewer: partial — reason: the docs are updated and the probe falls back to
  the existing launch, but:
  - the mask's tests live in a new file, not in
    `credential_isolation_5849_test.ts`;
  - it was measured on one Apple-container guest only. external: an operator
    must run one launch on each of Docker, Podman and a native Linux host, none
    of which is installed here.
- **met** — Keep changes minimal, reviewable and deployable; no human-supervised
  acceptance step. — evidence: one new module, the root change in
  `agent_run_credential.ts`, wiring in `claude_runner.ts`, tests and doc
  updates; no runtime switch — reviewer: met
- **partial** — Protect the target repository's default branch so the write
  token can only land changes through a PR. — evidence: unchanged from main;
  `worker/deno/tests/agent_default_branch_check_5879_test.ts` — reviewer:
  partial — reason: external. The worker warns before launch but does not apply
  the rule. An operator must run `repo-settings-harden --apply` with an admin
  token.
- **unrequested** — `docs/audits/lib-sweep-coverage/top-up-5879.json` claims the
  new module — reviewer: unrequested — reason: the completeness gate fails while
  a `lib/` module is unclaimed by a sweep slice.
- **unrequested** — this summary replaces the earlier PR's copy — reviewer:
  unrequested — reason: the issue run's instructions require replacing it; the
  earlier record stays in git history and in PR #5983's description.
- **unrequested** — refusing the launch when the credential root is not private
  — reviewer: unrequested — reason: the root is what the mask hides, so an
  untrusted root would hand another account the run's tokens. The issue's "fail
  closed for authenticated operations" applies.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — namespace tests skipped by calling the function under test —
  evidence: `worker/deno/tests/agent_credential_mask_5879_test.ts:145` — reason:
  fixed in this diff (`d739cf664`: an independent
  `unshare --user --map-root-user --mount true` prerequisite, then
  `assertEquals(probe, { ok: true })`).
- **violation** — the probe's refusals were never reached — evidence:
  `worker/deno/tests/agent_credential_mask_5879_test.ts:279` — reason: fixed in
  this diff (uid mismatch, and an unreadable kept directory with a readable
  control).
- **violation** — the untrusted-root refusal had no test — evidence:
  `worker/deno/lib/agent_run_credential.ts:1387` — reason: fixed in this diff
  (`makeAgentCredentialDir refuses a group/other-writable root and creates a 0700 child of a private one`).
- **violation** — the root-mask wiring in `runClaudeWithTimeout` had no test —
  evidence: `worker/deno/lib/claude_runner.ts:1842` — reason: fixed in this diff
  (the sibling-run spawn test, which goes red without the wiring).
- **violation** — no test drives the probe-fails, warn-and-continue path in
  `runClaudeWithTimeout` — evidence: `worker/deno/lib/claude_runner.ts:1850` —
  reason: not fixed. A test needs the probe to fail inside
  `runClaudeWithTimeout`; the runner has no production seam for that, and
  setting `HOME` in the test is refused by `parallel_safety_cap_test.ts`. The
  probe's own refusals are tested in `agent_credential_mask_5879_test.ts`.
- **violation** — tests that provision through the default helper write into the
  fixed per-account root in the shared temp directory — evidence:
  `worker/deno/lib/agent_run_credential.ts:1385` — reason: partly fixed in this
  diff. `makeAgentCredentialDir` takes a root, and the refusal test uses its own
  temp root. The spawn tests still create their run directories under the
  production per-account root, because pointing `TMPDIR` elsewhere would set
  `Deno.env`, which `parallel_safety_cap_test.ts` refuses. Each run directory is
  random and removed when the run stops; the sibling-run test removes its
  sibling in `finally`.
- **clean** — Australian English; path confinement (real paths before the keep
  checks, with symlink tests); fail loud (the mask warning carries the cause,
  and a bad root is a `failed` outcome); secret redaction of the probe cause;
  docs updated. Review-enforced rules checked: dummy and "how" tests, "Every
  changed call site needs a test", "Every outcome of a branch", "A new
  precondition must not stop existing tests short", and the system-temp rule.

## Test Plan

- `worker/deno/tests/agent_credential_mask_5879_test.ts` (11 tests): path
  selection, the symlink refusal, the namespace read/unmount/ownership test,
  probe refusals (`unshare` cannot start, unreadable uid, uid mismatch,
  unreadable kept directory), the probe's success cases, the root-mask namespace
  test, `agentCredentialRootMask` cases, and the private-root refusal with its
  0700 control.
- `worker/deno/tests/agent_run_credential_spawn_5879_test.ts`: the App-key and
  sibling-run launch tests named under Evidence. The file's existing tests keep
  their expectations; on this host they now run with the mask engaged.
- Run on the final head, with
  `--no-check --allow-read --allow-env --allow-run --allow-write --allow-sys=hostname --allow-net`,
  against the two files above plus `credential_isolation_5849_test.ts`,
  `agent_run_credential_5879_test.ts` and
  `agent_run_credential_transport_5879_test.ts`: 66 passed, 0 failed, and no
  namespace test reported a skip. `deno fmt`, `deno lint` and `deno check` on
  the changed files were clean.
- `./quality.sh < /dev/null` on `7b9f375ba` was stopped by its 1700 s bound
  (exit 124) during the full test stage. Every check before that stage had
  passed, including completeness, `tmp state dir chokepoint`, semgrep, gitleaks
  and markdownlint. An earlier run passed on `c131a904f`, before the root mask.

<!-- vibe-quality-gate-skipped reason="the full gate's test stage did not finish within the 1700 s bound on this host; every earlier stage passed on 7b9f375ba, and the touched suites pass on the head" -->

## Merge verification

- CI on the pushed head and the fleet code review: pending.

Not checked or done:

- no live GitHub 403 evidence;
- no launch on Docker, Podman or a native Linux host;
- no test of the runner's probe-fails, warn-and-continue path;
- provider credentials (R9) are not masked.
