## Summary

Replace the host installer's Deno entry point with the standard-library Python
bootstrap `infra/host/ensure_vibecoder.py`. Both launcher wrappers use it; the
TypeScript installer is removed. Preserve version-driven builds, atomic
replacement, diagnostic redaction and the launch-with-warning behaviour.

No host command is ported in this bootstrap increment. Document the prerequisite
sequence and inventory the remaining Deno starts, including Apple's direct entry
point.

Part of #6238

## Spec

### Intent and Rationale

- Finish the independent build/install increment before the prescribed command
  PR pairs. PR #6321 already delivered the CI version gate and initial
  installer.
- The bootstrap must run without Deno. The parent issue #6235 permits Python for
  small scripts, avoiding a second executable needed to build the first.

### Essential Design Decisions

- `ensure_host_vibecoder` owns installation decisions for both wrappers. Python
  3.11+ is needed even for the version check. Matching executables skip Cargo;
  builds require the Rust pin and a C linker.
- Keep PR #6348's warning contract. The issue says "On a host, `run.sh` stops
  with the command's name and error"; the newer launcher contract keeps
  installation failures non-fatal until setup supports the prerequisites and a
  command actually needs Rust. Pull setup's prerequisite portion of #6240
  forward into the next #6238 increment, between bootstrap and command ports.
  The rest of setup migration stays in #6240, outside this PR.
- The Python bootstrap cannot call the Deno redactor. Its conservative filter
  and shared credential fixtures are documented in `SECURITY.md` and
  `CODING-STANDARDS.md`; it may hide benign diagnostics.
- Retain compatibility with the previous launcher's extra Deno argument during a
  checkout update. The executable's banner remains the installed version record;
  there is no separate version file or persisted-shape change.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@33cef48ee1ed — since
  2026-12-27T02:34:02Z (issue opened) — 3 overlapping, 0 cited by an owner, 1
  delivered by this issue — INCOMPLETE: `Cargo.lock` is named without a
  directory and is not a file at the root of main, so it was not checked;
  `Cargo.toml` is named without a directory and is not a file at the root of
  main, so it was not checked; `auto-version.sh` is named without a directory
  and is not a file at the root of main, so it was not checked; `quality.yml` is
  named without a directory and is not a file at the root of main, so it was not
  checked; `runlib.sh` is named without a directory and is not a file at the
  root of main, so it was not checked
- Classification: **Partially superseded**. API commit/PR reads credit
  `ee1090af0a47` / PR #6321 for the existing gate and installer. PR #6335
  changes provider pins, and PR #6274 adds launcher recovery safeguards; neither
  supersedes this bootstrap. PR #6348's warning behaviour is preserved.
- Completed the omitted API history checks for `container/vibecoder/Cargo.toml`,
  `container/vibecoder/Cargo.lock`, `container/vibecoder/src`,
  `.github/workflows/quality.yml`, `setup.sh` and `INTENT.md`: no commits since
  issue creation. The current root tree has no `INTENT.md`. Inspected the model
  scripts in NEAT-AI-core through the API, and later changes to the actual Rust
  CI workflow `.github/workflows/validate-scripts.yml`; none changes this
  ordering.
- #6240 is open and still lists `Depends on #6238`. The recorded decision on
  #6237 ties that dependency to the first build PR, rather than every port.
  Deployment/extending documentation records pulling only prerequisite support
  forward into the next #6238 increment to avoid that cycle. GitHub dependency
  text was not changed in this increment.

## Evidence

Backend/CLI only; no visual surface changed.

```mermaid
flowchart LR
    W[Bash / PowerShell wrapper] --> P[Python bootstrap]
    P --> V{Installed version matches?}
    V -->|yes| L[Continue launch without Cargo]
    V -->|no| B[Build with pinned Rust in staging]
    B --> T[Validate candidate banner]
    T --> I[Replace executable atomically]
    I --> L
    B -->|failure| K[Keep old executable and report cause]
    T -->|failure| K
    K --> R[Launcher warns and continues]
```

- `worker/deno/tests/host_vibecoder_install_test.ts`: 124 passed on the
  implementation, including both real wrappers and launcher entry points.
- Its two "installs without starting Deno" cases were also run against an
  archived `origin/main` tree with the new test and metadata fixture. Both
  failed with actual exit 91 instead of 0 from the Deno refusal stub. Base
  production files and launcher doubles were unchanged.
- Other checkpointed red-run and review claims are historical. This run
  revalidated their passing behaviour, without claiming their earlier red runs.
- Provenance checked: #6235 — Move VibeCoder off Deno; #6238 — Move the commands
  that run.sh starts on the host to Rust; #6240 — Move the logic in setup.sh
  into the Rust program. PR #6321 supplies the earlier delivery; PR #6348
  supplies the newer warning contract.

## Acceptance Criteria

These are executor assessments. Independent reviews were not rerun because the
executor instruction prohibits delegation; previous verdicts are historical.

- **met** — A source change without a higher version cannot merge, shown by a
  test. — evidence: `worker/deno/tests/rust_version_gate_test.ts` and
  `.github/workflows/validate-scripts.yml`, delivered by PR #6321 and
  revalidated here.
- **partial** — A host with the current version installed starts without running
  Cargo. A host with any other version, or none, builds first. — evidence:
  `worker/deno/tests/host_vibecoder_install_test.ts` — reason: installer
  checks/builds are covered, but PR #6348 intentionally allows launch after an
  installation failure until setup's prerequisite support precedes the first
  command port. The configuration-only Bash upgrade path bypasses installation.
- **met** — A failed build leaves the installed program and its recorded version
  as they were, and says what failed. — evidence:
  `worker/deno/tests/host_vibecoder_install_test.ts`, the build failure,
  tokenised-error and disk-full preservation cases through both wrappers and the
  launcher warning cases.
- **missing** — The existing tests for each command pass against the Rust. —
  reason: command logic and test migrations remain the separately prescribed PR
  pairs, after setup prerequisite support; this PR finishes bootstrap only.
- **missing** — `container-launch-plan` gives the same plan for every fixture,
  and the capability security evaluation still passes. — reason: the last
  command port, fixture comparison and security evaluation remain outstanding.
- **missing** — `run.sh` starts no Deno command. — reason: its 14 named commands
  still have 16 invocation sites, including three reap paths, plus
  `worker/deno/apple_egress_launch_main.ts`. See the deployment inventory.

## Standards Review

Independent Spec and Standards reviews were not dispatched under this run's
no-delegation instruction. No current independent-review provenance is claimed.

Executor checks covered argument-array subprocess calls, strict metadata
validation, failure preservation, isolated test directories, diagnostic
redaction, shell portability and preservation of existing launcher guards. The
documented Deno-free exception was checked against both overlapping TypeScript
rules in `CODING-STANDARDS.md` and the extending guide; the bootstrap redaction
exception agrees with `SECURITY.md`. No matching rule was found in
`prompts/coding_guidelines/prompt.md`. Applied these exceptions to this diff:
Python is confined to bootstrap, tests/CI retain Deno, and no Node tooling was
introduced.

## Test Plan

- Passed `worker/deno/tests/host_vibecoder_install_test.ts` via targeted
  `deno test`: 124 tests. Branch outcomes: matching banner without rustc/Cargo,
  first install, upgrade, rollback, malformed metadata, absent/old Python,
  absent/wrong toolchain, failed build, unrunnable candidate, wrong candidate
  version and a destination directory that contains operator data. Also covered
  Unicode output, stale arguments, credential masking and checkout-update
  recovery.
- Passed `worker/deno/tests/rust_version_gate_test.ts` and
  `worker/deno/tests/run_mode_ci_coverage_test.ts` via `deno task test:unit`: 17
  tests.
- Passed targeted `deno test` for
  `worker/deno/tests/run_sh_launcher_recovery_test.ts`,
  `worker/deno/tests/run_ps1_launcher_test.ts` and
  `worker/deno/tests/container_restart_backoff_test.ts`: 199 tests. These retain
  checkout-update recovery, hung-build healing, restart limits and
  scheduled/supervised failure accounting.
- Passed targeted `deno fmt --check`, `deno lint`, ShellCheck and Markdown lint.
  Installer test execution also type-checked the changed TypeScript.
- Passed `timeout 1800 ./quality.sh < /dev/null`: the gate reported
  `PASSED (with skipped checks)`. Config integration and Checkov were skipped;
  the Deno tests, lint, type check, formatting and other registered stages
  passed. Only documentation changed after this run.
- `deno task pr-summary-check --base main` with the issue body and labels exited
  1: independent two-axis review is blocked on missing current review provenance
  and verdicts, because delegation is prohibited in this executor. Closure,
  prompt-scrubbed Markdown, result placeholders and Part-of checks passed; zero
  gates were unchecked.

Existing test changes preserve version checks, failure causes, executable bytes,
staging cleanup and launcher outcomes. The obsolete "uses the selected Deno
outside PATH" cases are replaced by "installs without starting Deno"; no
installer caller selects Deno now. The missing-Cargo test restores Cargo and
requires a build, and the matching-version test additionally removes rustc and
checks unchanged bytes. The failure table retains its assertions and adds an
unrunnable candidate.

The launcher fixture drops delegation to the deleted TypeScript installer.
Metadata fixtures check Python and TypeScript parser parity, including the long
malformed version; credential fixtures check both the bootstrap filter and
`redactSecrets()`. The copies cannot call each other without reintroducing Deno
into bootstrap.

Replacement inventory: only the executable file is replaced, after candidate
validation; its bytes include the version record. A destination directory is
refused and its operator data survives. Cleanup is confined to the staging
directory created by this invocation. No failure ledger or shared label is
introduced. Named test paths were checked with `git ls-files`.

## Merge verification

Required CI and independent review remain pending. Native macOS and Windows
execution, Windows executable replacement/locking and Windows PowerShell 5.1
were not verified; PowerShell ran on Linux. No command port, launch-plan fixture
comparison or capability security evaluation was performed in this increment.
