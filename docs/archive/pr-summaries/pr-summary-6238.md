## Summary

Added required Rust version enforcement and staged host installation. Both
launchers install before their early commands and recheck after checkout update.
Command ports remain separate PR pairs.

Part of #6238

## Spec

### Intent and Rationale

- Prepare the host executable before migrating commands, retaining CI builds
  needed by existing behavioural tests.
- Reject Rust changes without a higher version instead of making version
  commits.

### Essential Design Decisions

- The executable's exact `--version` banner records its installed version;
  validated candidates replace it atomically on the destination filesystem.
- Rust and Cargo must match `container/tools.json`. Prerequisite provisioning
  remains with #6240; installation uses `--release --locked`.
- Normal launches install before log-dir/run-mode, then recheck after checkout
  update. Bash's configuration-only `upgrade` path remains before installation
  until its own command port.
- This is the first build/install PR. No Rust source changed; command production
  ports and test migrations follow independently in the approved order.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@eaeb75952cb0 — since
  2026-12-27T02:34:02Z (issue opened) — 1 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE: `Cargo.lock` is named without a
  directory and is not a file at the root of main, so it was not checked;
  `Cargo.toml` is named without a directory and is not a file at the root of
  main, so it was not checked; `auto-version.sh` is named without a directory
  and is not a file at the root of main, so it was not checked; `quality.yml` is
  named without a directory and is not a file at the root of main, so it was not
  checked; `runlib.sh` is named without a directory and is not a file at the
  root of main, so it was not checked. Classification: **actionable**.
- Rechecked API history for `container/vibecoder` (source, manifest and
  lockfile), `.github/workflows/quality.yml` and `INTENT.md`: no additional
  overlapping commits. No root `INTENT.md` is tracked. The model scripts named
  without directories belong to NEAT-AI-core, not this repository.
- #6237 is closed with the host-build decision. Read commit `7db5851bed4d` and
  PR #6274; image-build timeout and recovery controls are preserved.
- This executor prohibits delegation. Independent Spec and Standards reviews
  were not dispatched; no reviewer verdicts or provenance markers are claimed.

## Evidence

CLI/orchestration change; no visual surface changed.

- `worker/deno/tests/rust_version_gate_test.ts` exercises real Git repositories
  and shallow clones: source/manifest/lock changes, deletions, renames,
  inconsistent metadata and failed fetches, alongside accepted controls.
- `worker/deno/tests/host_vibecoder_install_test.ts` drives both installers and
  real launcher entry points. It covers version matching, initial installation,
  upgrade/downgrade and preservation on build, validation and installation
  failures.
- Provenance: #6238: Move the commands that run.sh starts on the host to Rust;
  #6237: Decide how a host gets the Rust program before the container starts;
  #6240: Move the logic in setup.sh into the Rust program; PR #6274: Stop a
  stuck launcher keeping a macOS host dead.

```mermaid
flowchart LR
    S[Normal launch] --> V[Install matching executable]
    V --> E[Early commands]
    E --> U[Checkout update]
    U --> R[Recheck required version]
    R --> L[Remaining launch commands]
    V -->|build or validation failure| F[Stop and preserve installation]
    R -->|build or validation failure| F
```

## Acceptance Criteria

Implementation statuses only: independent reviewer verdicts are absent because
delegation was prohibited.

- **met** — A source change without a higher version cannot merge, shown by a
  test. — evidence: `worker/deno/tests/rust_version_gate_test.ts`; required
  Validate Scripts runs the refusal before its Rust build.
- **met** — A host with the current version installed starts without running
  Cargo. A host with any other version, or none, builds first. — evidence:
  `worker/deno/tests/host_vibecoder_install_test.ts`, matching version with
  Cargo unavailable, missing/older/newer installations and checkout-version
  changes through both launchers.
- **met** — A failed build leaves the installed program and its recorded version
  as they were, and says what failed. — evidence:
  `worker/deno/tests/host_vibecoder_install_test.ts`, byte preservation and
  linker-cause assertions through scripts and launchers.
- **missing** — The existing tests for each command pass against the Rust. —
  reason: the explicitly separate command-port PRs follow this build/install PR.
- **missing** — `container-launch-plan` gives the same plan for every fixture,
  and the capability security evaluation still passes. — reason: verification
  belongs to the final command port, which has not started.
- **missing** — `run.sh` starts no Deno command. — reason: command ports and
  supporting host processes, including Apple egress supervision, remain.

## Standards Review

Not run: the executor instruction says “Do not delegate.” No independent review
verdict is asserted.

## Test Plan

- Passed 43 tests across `worker/deno/tests/host_vibecoder_install_test.ts`,
  `worker/deno/tests/rust_version_gate_test.ts`,
  `worker/deno/tests/pwsh_suites_in_the_gate_test.ts` and
  `worker/deno/tests/integration_test_manifest_test.ts` through
  `deno task test:unit`.
- Passed all 56 tests in `worker/deno/tests/run_ps1_launcher_test.ts`.
- Passed four focused tests in
  `worker/deno/tests/run_sh_launcher_recovery_test.ts`: successful and failed
  checkout updates, hung image build and hung extension build. The unit runner
  correctly excludes this integration suite; an explicit filtered Deno test
  invocation exercised those four cases.
- The early-command assertion was observed failing on the checkpointed
  post-update-only installation: both launchers called early commands before
  building. It passes after moving bootstrap earlier. This is a new ordering
  requirement tested against the checkpoint, not a claimed base-branch bug
  reproduction.
- The new checkout-version test drives copied production launchers and
  installers in an isolated checkout. Early commands see version 2.0.0; checkout
  update changes the manifest and subsequent commands see 3.0.0, with exactly
  two builds. A deliberately refused plan stops before containers.
- Existing assertions were retained. The launcher harness seeds a matching
  binary so existing tests still reach their original guards; no existing test
  behaviour was removed. Required recovery controls retain their regressions.
- Formatting, lint, type checking (including `worker/deno/mod.ts`), Bash syntax,
  ShellCheck and Markdown lint passed. The version rule has one owner,
  `.github/scripts/check-rust-version.py`; CI builds remain unconditional for
  behavioural tests.
- Owned staging alone is removed. Replacement follows validation; a directory
  destination and its operator data survive refusal. No failure ledger was
  added.

## Merge verification

- `./quality.sh < /dev/null`: passed with config integration and Checkov
  skipped. Deno tests, lint, type check and format passed.
- `deno task pr-summary-check`: closure, placeholder and other applicable gates
  passed; independent two-axis review blocked because no Spec/Standards reviewer
  was dispatched. The executor prohibits delegation, so provenance markers and
  reviewer verdicts were not fabricated.
- Required GitHub CI and independent review have not been observed.

## Remaining work and limits

- [x] Version enforcement, staged installation and bootstrap ordering.
- [ ] Command ports and test migrations, beginning with log-dir, as separate
      PRs.
- [ ] Plan fixture parity, capability evaluation and removal of host Deno
      starts.
- Native macOS and Windows execution, including Windows executable locking and
  replacement, remains unverified. PowerShell installation and replacement tests
  ran on Linux; they do not establish Windows filesystem behaviour.
- Config integration and Checkov were skipped by the quality gate.
- No delegation, manual PR creation or manual push was performed.
