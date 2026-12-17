# PR Summary — Issue #5879

## Summary

The `agent` account (uid 1001) can no longer reach the worker's credential
mounts, and the container warns at start-up when that path is open. Repository
commands already run as this account (Issue #571).

In this run's fleet container, the credential mounts under `~/.vibe-coder` are
virtiofs and ignore their guest file modes:

- `credentials/gh/hosts.yml` is 0600 `vibe:vibe`, yet `sudo -n -u agent` read
  it.
- `credentials/claude` and `run-config` are 0700 `vibe:vibe`, yet `agent` listed
  both.
- Their parent `~/.vibe-coder` was a root-owned 0755 directory that the runtime
  created on the local disk.

The image now creates `/home/vibe/.vibe-coder` owned by the worker with mode
0700. That directory is on local disk, so the kernel stops `agent` there, before
it reaches any mount beneath it. `container/entrypoint.sh` logs
`[SECURITY] [CREDENTIAL_ROOT_SHARED]` when the directory grants group or other
execute. It logs `[SECURITY] [CREDENTIAL_ROOT_UNCHECKED]` when its mode cannot
be read. Both are warnings, and the launch continues. R9, R11 and CONTAINMENT
record the measurement, the fix and what it leaves open.

Still open: the coding agent itself runs as the worker's uid 1000, so it can
still read these files by path. Moving it to `agent` is the remaining
in-repository work. Part of #5879.

## Spec

### Intent and Rationale

- The guest kernel enforces permissions on a local directory even where a
  virtiofs mount below it does not. So a 0700 parent is the one control that
  holds on every runtime, and it needs no change to the mounts themselves.
- The check lives in the image: the entrypoint runs as uid 1000 and cannot chmod
  the root-owned directory the runtime creates. The entrypoint warning reports a
  host still on an older image instead of failing silently.

### Essential Design Decisions

- The entrypoint only warns, and the launch continues. A host on an older image
  is exactly as exposed as before this change, and refusing to start would stop
  unrelated work.
- To stay inside Apple container's Containerfile request-size cap
  (`containerfile_strip_test.ts`; head had 5 bytes of escaped-request room), the
  same `RUN` block's `groupadd`, `useradd` and `usermod` calls now use their
  short options, which mean the same. The planned build-time `runuser` assertion
  was dropped for the same reason.
- Running the coding agent as `agent` is a separate change:
  - `sudo -n --preserve-env=NAMES -u agent` carries the environment without
    putting secrets in argv. In this container, a SIGTERM to the `sudo` process
    reached the command.
  - A SIGKILL to `sudo` left the agent-owned child running, and the worker got
    `EPERM` killing it. Only `sudo -u agent pkill` removed it.
  - So the kill path, the spawn-tag reapers (which read `/proc/<pid>/environ`),
    the write grants on the worktree and agent state, and the token-file grants
    must all move with the agent. That is more than one run can verify.

### Undiscoverable Facts

- Intent revalidation, first line of the record: "Intent revalidation:
  unverified — reviewed main@bb819eb4e48e — since 2026-12-09T07:07:21Z (issue
  opened) — NOT verified: `hosts.yml` is named without a directory and is not a
  file at the root of main, so it was not checked". Classification: **partially
  superseded**. PRs #5938, #5944, #5962, #5970 and #5979 already delivered the
  token pair, renewal, revocation, failing closed and the docs. `hosts.yml` is
  the staged file under `GH_CONFIG_DIR`, and nothing on main contradicts the
  issue. The worker's check was unverified.
- Measured in this container, with no file contents printed:
  - `agent` read the virtiofs `credentials/gh/hosts.yml` (READ-OK) and listed
    `credentials/claude` and `run-config`.
  - `agent` could not read the staged copy under `GH_CONFIG_DIR` (local disk,
    `2700` directory).
  - `agent` could not write the worktree or `auto-issue-work-agent-state`.
  - No GitHub App is configured here. The launch plan passes no App key or
    `GITHUB_APP_*` into containers (`credential_isolation_5849_test.ts`).
- No image was rebuilt. The fix takes effect once a host builds the new image.

## Evidence

Backend and container change; no UI file is touched.

```mermaid
flowchart LR
    A["agent account (uid 1001)"] -->|traverse| H["/home/vibe 0710 vibework"]
    H -->|before: 0755 root| V["~/.vibe-coder"]
    V --> M["virtiofs mounts: gh, claude, run-config (modes not enforced)"]
    H -.->|now: 0700 vibe, EACCES| V2["~/.vibe-coder"]
    E["entrypoint.sh"] -->|"group/other x"| W1["[SECURITY] [CREDENTIAL_ROOT_SHARED]"]
    E -->|"mode unreadable"| W2["[SECURITY] [CREDENTIAL_ROOT_UNCHECKED]"]
```

- **Security-fix regression test:**
  `worker/deno/tests/container_entrypoint_test.ts::entrypoint warns CREDENTIAL_ROOT_SHARED when ~/.vibe-coder is reachable by group or others and stays silent at 0700 (Issue #5879)`.
  Run with the base `container/entrypoint.sh` restored, it failed
  (`FAILED | 0 passed | 1 failed`). With the head version it passes.
- **Image guard (behavioural):**
  `worker/deno/tests/container_containment_test.ts::container containment - the launcher-produced container is contained > the credential root lets the worker read a mounted credential and stops the agent account (Issue #5879)`.
  It starts the launch plan's own container from the image CI builds, with
  synthetic world-readable credentials mounted beneath `~/.vibe-coder`, and
  asserts the access outcome: the worker account reads each credential and the
  `agent` account is refused. It runs in the required Container Build job
  (`VIBE_CONTAINMENT_REQUIRED=1`). Reproduced with a minimal image carrying
  only the account set-up: `agent` read both credentials without the 0700
  credential root and was refused with it. It replaces an earlier
  source-text/order test of the Containerfile, which the fleet review rejected
  under CODING-STANDARDS.md.
- **Original trigger closed.** The trigger was the `agent` account walking
  `/home/vibe` (0710 `vibework`) into the 0755 `~/.vibe-coder`, then into a
  virtiofs mount whose modes go unchecked. At the head, `~/.vibe-coder` is 0700
  and owned by uid 1000. Every mount the launch plan makes for the worker's
  credentials sits below it (`container_launch.ts`: `credentials/<provider>`,
  `run-config`), so `agent` has no other path to them. No other directory above
  them grants `agent` access.
- Provenance cited in the diff: #571: The coding agent runs as the worker's own
  uid, so file permissions separate nothing: an agent can read every credential
  the worker holds.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Actual launch boundary, using synthetic credentials: agent
  cannot read broad credentials or App key; its write token targets exactly the
  issue's repository, its read token carries only read permissions (no write
  permission on any repository), and role permissions are capped. Verify the
  agent can clone/fetch every repository in the installation (e.g. the whole
  NEAT-AI family for a NEAT-AI-examples issue) and that a push to any repository
  other than the issue's is rejected with 403. Verify normal git fetch/push,
  issue/PR operations, and permitted workflow edits; demonstrate
  other-repository writes rejected by GitHub authority using disposable
  authorised test repos where available (fixture tests otherwise, report
  unverified live evidence honestly). — evidence:
  `worker/deno/tests/container_entrypoint_test.ts::entrypoint warns CREDENTIAL_ROOT_SHARED when ~/.vibe-coder is reachable by group or others and stays silent at 0700 (Issue #5879)`,
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::one uninterrupted agent clones, pushes and calls the API with each renewed token pair across two expirations, then fails closed once the run stops (Issue #5879)`
  — reviewer: partial — reason: this PR keeps the `agent` account out of the
  credential mounts. The coding agent still runs as uid 1000 and reads the
  staged `hosts.yml` by path. Moving it to `agent` needs the kill, reaper and
  grant changes listed under Essential Design Decisions. The multi-repository
  clone and the 403 are fixture-only. external: live 403 evidence needs
  disposable GitHub repositories and an App installation, and an operator must
  run it.
- **met** — Fake clock + controlled token endpoint: one uninterrupted
  long-running agent performs successful git and gh operations across at least
  two token expirations/rotations; new invocations use the renewed token, same
  repo/role only. Exercise expiry, transient failure, revoked token, concurrent
  runs, cancellation/cleanup, and fail-closed permanent failure. No real
  credentials in fixtures and no real-hour sleeps. Verify failed renewals never
  expose a wider token or trigger unsafe duplicate writes. — evidence: this work
  landed on main in #5913, #5937 and #5944, so these tests are not in this diff.
  Re-run at this head:
  `deno test -A tests/agent_run_credential_5879_test.ts tests/agent_run_credential_transport_5879_test.ts`,
  36 passed, 0 failed (9s). The tests use a fake clock and synthetic
  `ghs_test_*` tokens. Tests for each clause:
  - **Two rotations, same repository and role:**
    `agent_run_credential_transport_5879_test.ts::one uninterrupted agent clones, pushes and calls the API with each renewed token pair across two expirations, then fails closed once the run stops (Issue #5879)`
    and
    `agent_run_credential_5879_test.ts::one uninterrupted credential rotates the token pair across two expirations, same repository and role`.
  - **Expiry:** the same transport test (the first token gets 401 after expiry)
    and
    `agent_run_credential_5879_test.ts::verifyRunToken refuses an expired token without echoing the token`.
  - **Transient failure, revoked token and permanent failure that fails
    closed:**
    `agent_run_credential_transport_5879_test.ts::a revoked token is refused at the transport until the probe replaces it, a transient refresh failure is retried, and a permanent one fails closed at expiry with no fallback (Issue #5879)`.
    Also
    `agent_run_credential_5879_test.ts::transient refresh failure is retried after the first delay and then succeeds`,
    `agent_run_credential_5879_test.ts::permanent refresh failure warns redacted, keeps the old pair to its expiry, then removes the files`
    and
    `agent_run_credential_transport_5879_test.ts::a gh call refused with 401 through the shim touches the rejected marker, and the 15-second check replaces the pair for the same agent well before the 5-minute probe (Issue #5879)`.
  - **Concurrent runs:**
    `agent_run_credential_transport_5879_test.ts::two concurrent runs for different repositories each push only to their own, rotate independently, and stopping one leaves the other working (Issue #5879)`
    and
    `agent_run_credential_5879_test.ts::concurrent credentials: stopping one revokes only its pair and leaves the other's files intact`.
  - **Cancellation and cleanup:** the `stop()` stage of the first transport test
    checks that every minted token is revoked and the files are removed. Also
    `agent_run_credential_5879_test.ts::stop() after a failed series cancels the continued retry: no mint follows once GitHub recovers, and nothing is left pending`.
  - **No wider token:**
    `agent_run_credential_5879_test.ts::a wider token at refresh is never written, the old pair stays, and the wider pair is revoked`
    and
    `agent_run_credential_5879_test.ts::a refreshed token wider than the first, though inside the role ceiling, is never written and is revoked`.
  - **No unsafe duplicate writes:** a failed agent call is never retried for the
    agent (R11). The first transport test checks that the pushed history is
    exactly `s3, s2, s1, seed`, so each push landed once. The probe tests check
    that a late probe answer or a second rejected-token marker causes no extra
    mint. — reviewer: met
- **partial** — Existing supported container runtimes and providers continue to
  function; use existing containment test harness, no parallel architecture.
  Update THREAT-MODEL R11, CONTAINMENT and authentication docs with measured
  enforcement and residual risks. A scoped token remains readable and is not a
  claim of complete credential or data-exfiltration isolation; R9 remains open.
  — evidence: `docs/THREAT-MODEL.md` R9 and R11, `docs/CONTAINMENT.md`,
  `worker/deno/tests/container_containment_test.ts::container containment - the launcher-produced container is contained > the credential root lets the worker read a mounted credential and stops the agent account (Issue #5879)`
  — reviewer: partial — reason: the new guard is verified on the image CI
  builds, not yet on a fleet host's rebuilt image. external: an operator must build the image and run one launch
  on each of Docker, Podman and Apple container. None is installed here.
  `SECURITY.md` does not list the two new start-up warnings, because it has no
  list of entrypoint warnings.
- **met** — Keep changes minimal, reviewable and deployable; no human-supervised
  acceptance step. — evidence: six files and about 195 added lines, with a check
  in the entrypoint that warns and does not block. The image rebuild is the
  fleet's normal image path, and no step needs a human to accept it. The
  short-option rewrite (see unrequested) adds churn but does not change
  behaviour, and its reason is documented. Live evidence that is still
  unverified is reported, as the issue allows; it is not a human acceptance gate
  — reviewer: met
- **partial** — Protect the target repository's default branch so the write
  token can only land changes through a PR. — evidence:
  `worker/deno/tests/agent_default_branch_check_5879_test.ts::provisioning warns AGENT_DEFAULT_BRANCH_UNPROTECTED only when the check uses the read token, and still launches (Issue #5879)`
  — reviewer: partial — reason: external. The worker warns before launch but
  does not apply the rule. An operator must run `repo-settings-harden --apply`
  with an admin token. Until then, the write token can still push to the default
  branch of a repository that has not been hardened. Measured on 16 December
  2026 with read-only `gh api repos/<repo>/rules/branches/<default>`: VibeCoder,
  NEAT-AI, NEAT-AI-core, NEAT-AI-Examples and most other NEAT-AI-* repositories
  have a `pull_request` rule. Many GRQ-* and older repositories have none, for
  example GRQ-industryV2, GRQ-logs, GRQ-skills and GRQ-VibeCoder. Refusing to
  launch, or dropping `contents: write`, on those repositories would stall all
  their issue work, so that choice is left to the owner.
- **unrequested** — `groupadd`, `useradd` and `usermod` options rewritten to
  their short forms in `container/Containerfile` — reviewer: unrequested —
  reason: same meaning, and needed to keep the stripped file under Apple
  container's request-size cap once the two `.vibe-coder` commands were added.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Every outcome of a branch needs a test: nothing reached
  `CREDENTIAL_ROOT_UNCHECKED` — evidence: `container/entrypoint.sh:475` —
  reason: fixed in this diff (new test stubs `ls` to fail and asserts the
  marker).
- **violation** — Compound condition: no fixture made other-execute the only
  reason — evidence: `container/entrypoint.sh:482` — reason: fixed in this diff
  (a 0701 case was added; 0710 covers group-only).
- **violation** — Every changed call site needs a test: nothing guarded the
  Containerfile `mkdir`/`chmod 0700` — evidence: `container/Containerfile:451` —
  reason: fixed in this diff (a behavioural containment step in
  `container_containment_test.ts` that reads mounted synthetic credentials as
  the worker and as `agent`).
- **violation** — Issue numbers cited as provenance: the `agent` account was
  attributed to #572 — evidence: `container/Containerfile:439` — reason: fixed
  in this diff (now #571).
- **violation** — A code change owes a docs change: R9 and R11's status column
  still said the drop to `agent` does not protect the mounts — evidence:
  `docs/THREAT-MODEL.md:267` — reason: fixed in this diff (both are scoped to
  the image before this change).
- **violation** — Check where you insert: the R11 sentence split the
  revocation-check narrative — evidence: `docs/THREAT-MODEL.md:269` — reason:
  fixed in this diff (moved to just before "Default-branch writes:"; the
  original wording around it is restored).
- **clean** — The reviewer checked these and found them compliant:
  - The tests are behavioural: they run the real entrypoint and assert exit
    code, markers, the reported mode, the staged copy and the driver argv.
  - The edited #515 fixture only gains a precondition; no assertion was removed.
  - The shell is bash 3.2 and BSD safe (`ls -ld` plus slicing; no `stat -c`).
  - Temporary paths stay inside each test's own directory.
  - No secrets in fixtures, Australian English, no workflow change.
  - Review-enforced rules checked: "Check where you insert",
    "Documentation-drift tests", "Dummy and how tests".

## Test Plan

- Added
  `worker/deno/tests/container_entrypoint_test.ts::entrypoint warns CREDENTIAL_ROOT_SHARED when ~/.vibe-coder is reachable by group or others and stays silent at 0700 (Issue #5879)`.
  It covers 0755 (warns, reports `drwxr-xr-x`), 0710 (group only), 0701 (other
  only) and 0700 (silent, with the staged copy and the driver launch as positive
  controls). It was red against the base entrypoint and is green at the head.
- Added
  `worker/deno/tests/container_entrypoint_test.ts::entrypoint - warns CREDENTIAL_ROOT_UNCHECKED when the mode of ~/.vibe-coder cannot be read (Issue #5879)`.
- Added
  `worker/deno/tests/container_containment_test.ts::container containment - the launcher-produced container is contained > the credential root lets the worker read a mounted credential and stops the agent account (Issue #5879)`.
  It runs only where a container runtime and the built image are present (the
  Container Build job requires it).
- Added
  `worker/deno/tests/container_containment_test.ts::containment harness - the credential-read script reports a read and a refusal per path (Issue #5879)`,
  which pins the harness's read script and refuses a report that omits a path.
- Edited
  `worker/deno/tests/container_entrypoint_test.ts::entrypoint - a launch completes with the image layer read-only (Issue #515)`.
  Its fixture `.vibe-coder` is now chmod 0700, matching the image. Without it,
  the new warning would trip the test's existing "no `Warning:`" assertion. No
  behaviour changed, and no assertion was removed.
- `deno test -A tests/container_entrypoint_test.ts tests/work_root_group_grant_test.ts tests/containerfile_strip_test.ts`
  (before the source-text Containerfile test was replaced):
  75 passed, 0 failed.
- `deno test -A tests/agent_run_credential_5879_test.ts tests/agent_run_credential_transport_5879_test.ts`
  re-run at this head, for the clause-by-clause evidence on the met
  long-running-agent criterion: 36 passed, 0 failed.
- `./quality.sh < /dev/null` on the final code commit `ad49eabc2`: Result:
  PASSED (with skipped checks). The gate itself skipped config integration and
  checkov.

## Merge verification

- CI on the pushed head: pending until observed.
- Fleet code review: pending.

Not checked or done: the full image was not built locally; the behavioural
credential-root step runs in CI's Container Build job.
The coding agent still runs as the worker's uid. No live GitHub evidence was
gathered.
