## Summary

Added the first build/install increment: required CI rejects Rust changes
without a higher package version, and the launchers install a validated host
executable from staging when its version differs. Command ports remain separate
PR pairs.

Part of #6238

## Spec

### Intent and Rationale

- Version-driven installation prepares the host binary before migrating host
  commands, while preserving the required behavioural-test builds in CI.
- CI rejects missing version bumps rather than making automatic version commits.
  The explicit comparison fetch works in shallow checkouts and preserves a full
  checkout's existing history.

### Essential Design Decisions

- The executable's exact `--version` banner records the installed version. There
  is no sidecar that could advance before a successful executable replacement.
- Builds use the selected Rust/Cargo pin from `container/tools.json`, with
  `--release --locked`. Missing prerequisites fail with installation guidance;
  provisioning remains with #6240.
- Installation happens after checkout update. A private staging directory on the
  destination filesystem permits atomic replacement after version validation.
- Package versions use the current stable numeric `major.minor.patch` format.
  Existing required CI builds remain unconditional because Deno tests need the
  binary even when its package version has not changed.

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
- Completed API history checks for `container/vibecoder/Cargo.toml`,
  `container/vibecoder/Cargo.lock`, `container/vibecoder/src`,
  `.github/workflows/quality.yml` and `INTENT.md`: no additional overlapping
  commits. There is no current root `INTENT.md`. The two model scripts belong to
  NEAT-AI-core, and were read there through `gh`.
- #6237 is closed with the decision to build on the host when versions differ;
  its earlier dependency-hold comment is stale. Read commit `7db5851bed4d` and
  PR #6274; this increment preserves its image-build recovery controls.
- Reviewer delegation was expressly prohibited for this executor. Independent
  Spec and Standards reviews were not dispatched; no reviewer verdicts or review
  provenance markers are claimed below.

## Evidence

Backend/CLI change; no visual surface changed.

- `worker/deno/tests/rust_version_gate_test.ts` drives real Git repositories and
  fresh shallow clones. Its workflow-validator test failed against main's
  unchanged workflow and passes with this increment.
- `worker/deno/tests/host_vibecoder_install_test.ts` drives both installation
  scripts and both real launchers. Real shell and PowerShell builds also ran
  successfully on Linux with pinned Rust 1.99.1 and reported `vibecoder 0.1.0`.
- Provenance: #6238: Move the commands that run.sh starts on the host to Rust;
  #6237: Decide how a host gets the Rust program before the container starts;
  #6240: Move the logic in setup.sh into the Rust program; PR #6274: Stop a
  stuck launcher keeping a macOS host dead.

```mermaid
flowchart LR
    U[Checkout update] --> V{Installed version matches?}
    V -->|yes| L[Continue launch without Cargo]
    V -->|no| B[Build with pinned Rust in staging]
    B --> C[Check executable version]
    C --> I[Atomic installation]
    I --> L
    B -->|failure| F[Stop and preserve installation]
    C -->|failure| F
    I -->|failure| F
```

## Acceptance Criteria

These are implementation statuses, without independent reviewer verdicts because
delegation was prohibited.

- **met** — A source change without a higher version cannot merge, shown by a
  test. — evidence: `worker/deno/tests/rust_version_gate_test.ts`, including
  source, manifest, lockfile, deletion and rename refusals and an accepted
  bumped-source control; the check runs in required Validate Scripts before the
  Rust build.
- **met** — A host with the current version installed starts without running
  Cargo. A host with any other version, or none, builds first. — evidence:
  `worker/deno/tests/host_vibecoder_install_test.ts`, matching version with
  Cargo absent, first installation, upgrade and downgrade in both scripts.
- **met** — A failed build leaves the installed program and its recorded version
  as they were, and says what failed. — evidence:
  `worker/deno/tests/host_vibecoder_install_test.ts`, byte-preservation and
  linker-cause assertions through the scripts and real launchers.
- **missing** — The existing tests for each command pass against the Rust. —
  reason: command implementations and their test migrations remain the
  explicitly requested subsequent PR pairs; this is the first build/install PR.
- **missing** — `container-launch-plan` gives the same plan for every fixture,
  and the capability security evaluation still passes. — reason: the final
  command port and its fixture/evaluation verification remain in the subsequent
  sequence.
- **missing** — `run.sh` starts no Deno command. — reason: the fourteen command
  ports and the additional Apple egress supervisor port remain; the latter must
  precede `container-launch-plan`.

## Standards Review

Independent review not run: the executor instruction says “Do not delegate.” No
independent clean or violation verdict is asserted.

## Test Plan

- Targeted `deno task test:unit` run: passed, 41 tests across
  `worker/deno/tests/host_vibecoder_install_test.ts`,
  `worker/deno/tests/rust_version_gate_test.ts`,
  `worker/deno/tests/pwsh_suites_in_the_gate_test.ts` and
  `worker/deno/tests/integration_test_manifest_test.ts`. Host outcomes cover
  matching/missing/older/newer versions, absent Cargo, ambiguous banners, paths
  with spaces, build and validation failures, directory-destination refusal,
  toolchain mismatch and launcher build-failure propagation. Gate cases include
  malformed TOML, inconsistent lockfile, failed fetch and protected-path
  changes, with accepted controls. The full-history fixture demonstrated three
  reachable commits becoming two with a depth-limited fetch; the final fetch
  preserves all three.
- Targeted launcher regressions in
  `worker/deno/tests/run_sh_launcher_recovery_test.ts` and
  `worker/deno/tests/run_ps1_launcher_test.ts`: passed, 10 tests covering
  checkout updates, failed-update continuation, builder healing and hung
  image/extension builds. The full quality gate subsequently passed its parallel
  and serial test passes, including the broader PowerShell suite.
- Existing test assertions were retained. The shared launcher harness now seeds
  a matching executable so existing tests reach their original runtime guards.
  The installer suite is explicitly retained in `IN_GATE_SCRIPT_SUITES`. No Rust
  source files were added, so the existing `CONTAINER_IMAGE_INPUTS` source list
  remains applicable.
- The version rule lives in `.github/scripts/check-rust-version.py`; its CI call
  precedes `.github/scripts/build-vibecoder.sh`. No second version-bump gate was
  found. TOML parsing is structural; shallow-clone fixtures cover the Git
  comparison. The real current checkout returned `version_changed=false`. The
  workflow corpus check rejected the unchanged main workflow and accepted the
  head workflow: zero false positives or negatives in those two cases. Archive
  prose is not an input to this gate.
- Formatter, linter, type check, shell syntax, ShellCheck, real pinned builds
  and Markdown lint passed. `./quality.sh` passed with config integration and
  Checkov skipped. Its parallel test pass took 6m18s and serial pass 4m34s on
  this host; these timings are indicative and do not gate the tests.
- Only the installed executable is replaced, after candidate validation. Owned
  staging directories are removed; a directory destination and its operator data
  survive refusal. No persistent failure ledger was introduced.

## Security self-check

- [x] Inputs: package metadata and compiler pins are checked before use.
- [x] Secrets: staged paths contain no credentials or forbidden hidden files.
- [x] Injection: Git arguments are fixed; shell paths are quoted.
- [x] Output: CLI diagnostics preserve the tool's cause; no HTML sink was added.
- [x] Authorisation: no endpoint, credential scope or GitHub permission was
      added.
- [x] Errors: failed builds and installation refusals exit non-zero.
- [x] Dependencies: the CI helper uses Python's standard library.
- [x] Paths: only owned staging is removed; no new confinement guard is claimed.

## Merge verification

- Local `./quality.sh` passed, with the two skips listed above.
- `deno task pr-summary-check` passed its other applicable gates but blocked on
  independent two-axis review. Delegation was prohibited; reviewer markers and
  verdicts were deliberately not fabricated.
- Required GitHub CI and independent review have not been observed on this head.

## Remaining work and limits

- [x] Required CI version enforcement and staged host installation.
- [ ] Command ports and test migrations in the approved order, beginning with
      `log-dir`; Apple egress supervisor before `container-launch-plan`.
- [ ] Final capability security evaluation and launcher execution without Deno.
- Native macOS and Windows execution was not performed; PowerShell was tested on
  Linux. Checkov and config integration were skipped by the local gate. No
  delegates were used. No PR was manually created. Independent review and native
  platform execution remain unchecked.
