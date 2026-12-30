## Summary

The host installer for the Rust `vibecoder` program no longer starts Deno. It is
now a small Python script, `infra/host/ensure_vibecoder.py`, that `run.sh` and
`run.ps1` start through their existing wrappers. It replaces
`worker/deno/host_vibecoder_install.ts`, which is deleted. When a build runs,
what is kept on failure and the launch that follows a failed install are as
before.

An installed program that cannot start at all, such as a truncated file, is now
rebuilt. Before, it made the installer fail on every launch.

No host command has moved to Rust yet, so the issue stays open.

Part of #6238

## Spec

### Intent and Rationale

- `run.sh` cannot stop starting Deno while the installer that fetches its
  replacement needs Deno. This is the last part of the issue's first step, the
  version-driven build, before the command ports.
- Python follows the rule on #6235: "Rust for serious work, Python for scripts".
  The installer cannot be Rust, because it is what builds the Rust program.

### Essential Design Decisions

- **Python 3.11 or newer is a new host prerequisite**, needed at every launch
  for the version check. The wrappers take the first interpreter on `PATH` that
  is new enough, because cron and launchd list the system Python first. A host
  without one warns and still launches.
- **A failed install stays a warning.** #6348 set the condition for changing
  that: only the change that first calls the program may stop the launch, and
  only once setup installs the toolchain (#6240).
- **The installer has its own credential filter**, because the shared
  `redactSecrets()` is TypeScript. It masks from a credential label to the next
  Cargo message line, so it hides some harmless text. One table of credential
  shapes is run through both filters. `SECURITY.md` and `CODING-STANDARDS.md`
  record the exception.
- **Both wrappers ignore extra arguments.** A launcher from before this change
  still passes Deno's path once, on the launch that updates the checkout.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@33cef48ee1ed — since
  2026-12-27T02:34:02Z (issue opened) — 3 overlapping, 0 cited by an owner, 1
  delivered by this issue — INCOMPLETE. Classification: **actionable**. #6335
  and #6274 do not touch the installer, and #6348's behaviour is kept. The files
  the record did not check were checked with `gh api`:
  `container/vibecoder/Cargo.toml`, its `Cargo.lock` and
  `.github/workflows/quality.yml` have no commit since the issue opened.
  `auto-version.sh` and `runlib.sh` are in NEAT-AI-core.
- PR #6321 already delivered the CI version gate and the first host installer.
- The remaining criteria and #6240 wait on each other. A ported command needs
  the program on every host, #6348 rules that out until #6240 installs the
  toolchain, and #6240 lists `Depends on #6238`. What #6240 needs from here, the
  version-driven build, is already on `main`.

## Evidence

No visual surface changed. `worker/deno/tests/host_vibecoder_install_test.ts`
runs the real Bash and PowerShell wrappers and both launchers.

```mermaid
flowchart LR
    L[run.sh / run.ps1] --> W[wrapper picks Python 3.11+]
    W --> V{installed version matches?}
    V -->|yes| D[launch, no Cargo]
    V -->|no, or cannot start| B[build in staging]
    B -->|valid| R[replace the program]
    B -->|fails| K[keep the old program, say why]
    R --> D
    K --> D
```

These tests were seen to fail before their fix and pass after it, for Bash and
PowerShell unless noted:

- a newer Python listed behind an older one; every Python too old; a versioned
  `python3.12` (Bash only)
- an installed program that cannot start; a new build that cannot start keeps
  its cause, `Exec format error`
- a credential value on a later line than its label, in seven shapes
- the previous launcher's stale argument
- a disk-full cause after a credential-like path; a non-ASCII install path

Issue numbers cited in the added lines:

- #6235: Move VibeCoder off Deno
- #6238: Move the commands that run.sh starts on the host to Rust
- #6240: Move the logic in setup.sh into the Rust program

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — A source change without a higher version cannot merge, shown by a
  test. — evidence: `worker/deno/tests/rust_version_gate_test.ts`, run in CI by
  `.github/workflows/validate-scripts.yml`; delivered by PR #6321 — reviewer:
  met
- **met** — A host with the current version installed starts without running
  Cargo. A host with any other version, or none, builds first. — evidence:
  `worker/deno/tests/host_vibecoder_install_test.ts::matching version starts with Cargo unavailable`
  — reviewer: met
- **met** — A failed build leaves the installed program and its recorded version
  as they were, and says what failed. — evidence:
  `worker/deno/tests/host_vibecoder_install_test.ts::build failure preserves existing state and cause`
  — reviewer: met
- **missing** — The existing tests for each command pass against the Rust. —
  reviewer: missing — reason: blocked: stSoftwareAU/VibeCoder#6240 — no command
  is ported; a launcher that needs the program would stop every host without the
  pinned Rust until setup installs it
- **missing** — `container-launch-plan` gives the same plan for every fixture,
  and the capability security evaluation still passes. — reviewer: missing —
  reason: blocked: stSoftwareAU/VibeCoder#6240 — this is the last command to
  move, after the others
- **missing** — `run.sh` starts no Deno command. — reviewer: missing — reason:
  blocked: stSoftwareAU/VibeCoder#6240 — the installer no longer starts Deno,
  but 17 command starts in `run.sh` remain until their ports land
- **unrequested** — Python 3.11 or newer as a host prerequisite — reviewer:
  unrequested — reason: the installer has to run without Deno, and #6235 sets
  Python for scripts
- **unrequested** — a separate credential filter in Python — reviewer:
  unrequested — reason: Cargo output was already redacted, and the shared filter
  needs Deno
- **unrequested** — the exception for Deno-free code in `CODING-STANDARDS.md`,
  `SECURITY.md` and `docs/EXTENDING.md` — reviewer: unrequested — reason: those
  documents would otherwise contradict #6235 and this change

The Spec review ran before the last commit, which changed the credential filter,
its tests and their documentation.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — The credential filter missed shapes that `redactSecrets()`
  masks, and no test compared the two — evidence:
  `infra/host/ensure_vibecoder.py:113` — reason: fixed in this diff; it now
  masks to the next Cargo message and both filters run the same cases
- **violation** — Interpreter arguments that only tests passed — evidence:
  `infra/host/ensure-vibecoder.sh:13` — reason: fixed in this diff; removed
- **violation** — The tests used whichever `python3` the host lists first —
  evidence: `worker/deno/tests/host_vibecoder_install_test.ts:17` — reason:
  fixed in this diff; they pick one that is new enough or fail naming the need
- **violation** — The PowerShell wrapper rejected the previous launcher's
  argument — evidence: `infra/host/ensure-vibecoder.ps1:2` — reason: fixed in
  this diff; ignored and tested
- **violation** — The cause was lost when a new build could not start —
  evidence: `infra/host/ensure_vibecoder.py:43` — reason: fixed in this diff;
  the error is reported and tested
- **clean** — The review of the final diff found no violation. It checked the
  review-enforced rules on dummy and "how" tests, refusal tests, failure causes,
  lost assertions, twinned rules, named tests and test-only members, plus macOS
  shell forms, temporary directories and spelling.

## Test Plan

- `worker/deno/tests/host_vibecoder_install_test.ts`: 124 passed, 0 failed.
- `worker/deno/tests/rust_version_gate_test.ts`: passed.
- `worker/deno/tests/run_sh_launcher_recovery_test.ts`,
  `worker/deno/tests/run_ps1_launcher_test.ts` and
  `worker/deno/tests/container_restart_backoff_test.ts`: 199 passed, 0 failed.
- `./quality.sh`: passed. It skipped config integration and Checkov, which are
  not available here. Only this summary changed afterwards.
- Changed tests in `worker/deno/tests/host_vibecoder_install_test.ts`:
  - "uses the selected Deno outside PATH" is removed because the installer no
    longer takes a Deno path. "installs without starting Deno" replaces it.
  - The missing-Cargo test now restores Cargo and requires a real build, instead
    of planting a matching program.
  - The matching-version test also removes `rustc` and compares the program's
    bytes.
  - The failure table keeps its cause and state checks and adds one case.
- `worker/deno/tests/fixtures/launcher_harness.ts` no longer passes the deleted
  installer to the real Deno.
  `worker/deno/tests/fixtures/host_vibecoder_metadata.ts` gains one malformed
  version, which both parsers refuse.

State the installer replaces: only the installed program file, by an atomic
replacement after the new one reports the expected version. Its staging
directory is one it created.

## Merge verification

CI has not run on this head. Windows and macOS were not run: PowerShell was
tested on Linux.
