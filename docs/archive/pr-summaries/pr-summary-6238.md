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

- `worker/deno/tests/host_vibecoder_install_test.ts`: 178 passed on the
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

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — A source change without a higher version cannot merge, shown by a
  test. — evidence: `worker/deno/tests/rust_version_gate_test.ts` and
  `.github/workflows/validate-scripts.yml`, delivered by PR #6321 and rerun
  here. — reviewer: met — reason: the reviewer could not confirm that branch
  protection requires the check.
- **met** — A host with the current version installed starts without running
  Cargo. A host with any other version, or none, builds first. — evidence:
  `worker/deno/tests/host_vibecoder_install_test.ts`, "matching version starts
  with Cargo unavailable", "builds first installation / 1.0.0 / 3.0.0 to
  requested version" and "installs before early commands and rebuilds after
  checkout changes version". — reviewer: met — reason: raised from this
  summary's earlier `partial` on the reviewer's verdict, with no code change;
  the build is always attempted first, but when it fails the launcher warns and
  still starts (PR #6348, already on main).
- **met** — A failed build leaves the installed program and its recorded version
  as they were, and says what failed. — evidence:
  `worker/deno/tests/host_vibecoder_install_test.ts`, the build, validation,
  unrunnable, installation and toolchain failure cases, and "preserves a
  disk-full cause after a credential-like path on the same line". — reviewer:
  met — reason: the filter no longer masks a cause after a label word inside a
  path.
- **missing** — The existing tests for each command pass against the Rust. —
  reviewer: missing — reason: no listed command is ported; the issue puts the
  build in its own PR and each command in a later pair of PRs.
- **missing** — `container-launch-plan` gives the same plan for every fixture,
  and the capability security evaluation still passes. — reviewer: missing —
  reason: this is the last port in the issue's order; no parity test exists and
  the evaluation was not run.
- **missing** — `run.sh` starts no Deno command. — reviewer: missing — reason:
  17 Deno starts remain: 16 for the 14 named commands, plus
  `worker/deno/apple_egress_launch_main.ts`. This PR removes only the
  installer's own start.
- **unrequested** — The installer is rewritten from TypeScript to Python in
  `infra/host/ensure_vibecoder.py` and its two wrappers. — reviewer: unrequested
  — reason: it must run without Deno; the parent issue #6235, which the reviewer
  did not see, allows Python for small scripts.
- **unrequested** — Python 3.11+ becomes a host prerequisite, even when the
  version matches (`README.md`, `docs/DEPLOYMENT.md`). — reviewer: unrequested —
  reason: it follows from the Python installer.
- **unrequested** — A second redaction filter in
  `infra/host/ensure_vibecoder.py`, with exceptions in `SECURITY.md` and
  `CODING-STANDARDS.md`. — reviewer: unrequested — reason: the installer prints
  build output and cannot call the Deno redactor.
- **unrequested** — `CODING-STANDARDS.md` and `docs/EXTENDING.md` allow Python
  as well as Rust for Deno-free code. — reviewer: unrequested — reason: it
  records the rule on #6235.
- **unrequested** — `docs/DEPLOYMENT.md` and `docs/EXTENDING.md` place the
  prerequisite part of #6240 before the first command port. — reviewer:
  unrequested — reason: without it, a port would stop hosts that lack the pinned
  Rust.
- **unrequested** — The architecture diagram label in `README.md` is reworded. —
  reviewer: unrequested — reason: "All business logic" is no longer true of the
  Deno directory.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — No violation found. Checked: Deno TypeScript for new logic and its
  exception, Never Fail Silently, failure reasons, log levels, KISS, dead code,
  twinned rules, staged file replacement, planned-work wording, the
  remaining-starts table, commit safety and Bash 3.2 portability (by reading).
  The standards hold no "by review only" wording; the nearest review-judged
  rules were checked: dummy tests, refusal tests, edited expectations, new
  preconditions, stubs matching the real callee and documentation-drift pins. No
  changed test expectation lost protection.

Optional notes from the reviewer, not acted on: `docs/THREAT-MODEL.md` (C24),
`docs/INTERNALS.md` and `worker/deno/README.md` do not mention the Python
exception, and the suite time recorded in
`worker/deno/lib/integration_test_manifest.ts` is stale.

## Known defects

The hidden failure cause and the quoted-value leak the reviewers reproduced
are fixed: a label counts only where it introduces a value (an assignment, a
flag or an auth scheme, a backticked label included), and a quoted value stays
masked to its closing quote, wherever it opens. Ordinary long paths can still be masked as
long runs. One defect remains open:

- **Non-ASCII install paths on Windows are unproven through `run.ps1`.** The
  wrapper decodes UTF-8, but `Invoke-HostCommand` sets no output encoding.

## Test Plan

- Passed `worker/deno/tests/host_vibecoder_install_test.ts` via targeted
  `deno test`: 178 tests. Branch outcomes: matching banner without rustc/Cargo,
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
- Final pass: reran the installer and version-gate suites with stdin from
  `/dev/null`: 127 passed. Only this summary changed in that pass.
- Review fix: added "preserves a disk-full cause after a credential-like path
  on the same line" for both wrappers, and two `DIAGNOSTIC_CASES` with
  `credential: true` whose quoted value has a line that starts like a Cargo
  message (`error:`, `warning:`), so both wrappers and `redactSecrets()` are
  checked against them. With the previous filter all six wrapper cases failed;
  with the fix the installer suite passes (132 tests, PowerShell included).
- Second review fix: a label now needs `=` or `:` unless it is a flag
  (`--token value`) or an auth scheme (`Bearer`, `Authorization: Basic`), and a
  backtick may close it. Added "preserves a build cause after a spaced
  credential-like path" and "... after a label word in prose" for both
  wrappers, and backticked `password` with `:` and `=` to `DIAGNOSTIC_CASES`
  with `credential: true`. All eight wrapper cases failed on the previous
  filter; the suite now passes (142 tests, PowerShell included).
- Third review fix: a credential flag may have other name parts before the
  word (`--registry-token`, `--client-secret`) and may follow a backtick or
  quote. Quote tracking now runs on every masked line, so a quoted value that
  opens on the next line or after a later label stays masked, and a
  backslash-escaped quote does not close it. Added six `DIAGNOSTIC_CASES` with
  `credential: true` for these shapes, including Cargo's
  ``process didn't exit successfully: `fetch --registry-token ...` `` line. All
  twelve new wrapper cases failed on the previous filter; the suite now passes
  (160 tests, PowerShell included).
- Fourth review fix: a flag name may join other letters to the word
  (`--authtoken`, `--dbpassword`), `Basic` before an encoded value counts as
  a scheme even without `Authorization:` in front, a label may close with `>`
  (`<PASSWORD>:`), and in single quotes `''` and `'\''` do not end the value.
  Added six `DIAGNOSTIC_CASES` with `credential: true` for these shapes. All
  twelve new wrapper cases failed on the previous filter; the suite now passes
  (178 tests, PowerShell included).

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

Required CI remains pending. Native macOS and Windows execution, Windows
executable replacement/locking and Windows PowerShell 5.1 were not verified;
PowerShell ran on Linux. No command port, launch-plan fixture comparison or
capability security evaluation was performed in this increment.
