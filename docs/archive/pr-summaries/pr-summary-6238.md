## Summary

Added required Rust version enforcement and staged host installation. Both
launchers install before their early commands and recheck after checkout update.
The CI gate and both installer wrappers share TypeScript metadata validation.
Command ports remain separate PR pairs, as the issue explicitly requires.

Part of #6238

## Spec

### Intent and Rationale

- Prepare the host executable in the separate build/install PR before migrating
  commands. Retain CI builds needed by existing behavioural tests.
- Reject Rust changes without a higher version instead of making version
  commits.

### Essential Design Decisions

- The executable's exact `--version` banner records its installed version;
  validated candidates replace it on the destination filesystem.
- Rust and Cargo must match `container/tools.json`; installation uses
  `--release --locked`. Prerequisite provisioning remains with #6240.
- Shell and PowerShell wrappers orchestrate a shared Deno TypeScript installer.
  The launcher passes its selected Deno executable, including one outside PATH.
  The installer and CI use one strict TOML parser and stable-version validator.
- Normal launches install before log-dir/run-mode and recheck after checkout
  update. Bash's configuration-only `upgrade` path still precedes installation.
- No Rust command source changed. Production ports and test migrations follow
  independently in the issue's prescribed order, with launch-plan last.

### Undiscoverable Facts

- #6238 requires the build/install change in its own PR, then one command per
  pair of PRs. Completing the command migrations here would collapse those
  stages.
- Independent Spec and Standards reviewers were dispatched separately and
  re-dispatched over the corrected diff. The Spec reviewer read only diff and
  issue body; the Standards reviewer read only diff and CODING-STANDARDS.md.
  Neither reviewer executed tests; execution evidence below is from this run.
- #6237 supplies the host-build decision. #6240 covers setup provisioning; this
  installer reports missing prerequisites rather than installing them.

## Evidence

CLI/orchestration change; no visual surface changed.

- `worker/deno/tests/rust_version_gate_test.ts` exercises real Git repositories
  and shallow clones, version refusal, accepted controls and workflow
  suppression.
- `worker/deno/tests/host_vibecoder_install_test.ts` drives both wrappers and
  real launcher entry points. It checks installed versions, startup with Cargo
  absent, checkout-version changes, preserved bytes and reported build failures.
- Shared metadata cases cover both TOML quote styles, table comments, invalid
  versions, wrong package names and duplicate keys through CI and both wrappers.
  Both original installers were observed failing the valid single-quoted case
  before the fix. Duplicate-key rejection also failed before selecting a strict
  parser. The passing tests retain these cases.
- `verifier-floor-scan`: removed Cargo and launcher call-recorder assertions and
  their unused plumbing. Early commands still observe 2.0.0 and subsequent
  commands observe 3.0.0 after checkout update. No build-count claim remains.
- The TOML dependency is pinned in worker and container seed lockfiles. New
  library modules are registered in the sweep ledger.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — A source change without a higher version cannot merge, shown by a
  test. — evidence: `worker/deno/tests/rust_version_gate_test.ts`; CI runs the
  refusal before building — reviewer: met
- **partial** — A host with the current version installed starts without running
  Cargo. A host with any other version, or none, builds first. — evidence:
  `worker/deno/host_vibecoder_install.ts`,
  `worker/deno/tests/host_vibecoder_install_test.ts` — reviewer: partial —
  reason: normal launches implement this; Bash's configuration-only upgrade path
  exits before installation, an exception to the unconditional wording.
- **met** — A failed build leaves the installed program and its recorded version
  as they were, and says what failed. — evidence:
  `worker/deno/tests/host_vibecoder_install_test.ts`, preserved bytes and linker
  diagnostics through wrappers and launchers — reviewer: met
- **missing** — The existing tests for each command pass against the Rust. —
  reviewer: missing — reason: command ports and corresponding test migrations
  belong to the issue's subsequent PR pairs and are absent here.
- **missing** — `container-launch-plan` gives the same plan for every fixture,
  and the capability security evaluation still passes. — reviewer: missing —
  reason: no Rust plan port or fixture parity is implemented; the separate
  trusted-fixture evaluation below does not establish this combined criterion.
- **missing** — `run.sh` starts no Deno command. — reviewer: missing — reason:
  existing host commands and the new installation helper still use Deno.
- **met** — CI builds the program when that version changes. — evidence:
  `.github/workflows/validate-scripts.yml`, unconditional build after the gate —
  reviewer: met
- **partial** — Use the Rust version pinned in `container/tools.json`. —
  evidence: `worker/deno/host_vibecoder_install.ts` — reviewer: partial —
  reason: host installation enforces the compiler and Cargo pin; the unchanged
  CI build script's implementation was outside the reviewer's diff inputs.
- **unrequested** — Stable-only validation also rejects Cargo prerelease and
  build-metadata versions. — evidence:
  `worker/deno/lib/host_vibecoder_metadata.ts` — reviewer: unrequested — reason:
  retained as an explicit limitation; the issue does not request this
  constraint.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — New parsing and version decisions were in Python and shell,
  contrary to Deno TypeScript for new logic — evidence:
  `worker/deno/lib/rust_version_gate_cli.ts`,
  `worker/deno/host_vibecoder_install.ts` — reason: fixed in this diff
- **violation** — CI and installer metadata rules disagreed on valid TOML —
  evidence: `worker/deno/lib/host_vibecoder_metadata.ts`, shared metadata
  fixtures exercised through all three entry points — reason: fixed in this diff
- **violation** — The launcher harness copied the live version parser —
  evidence: `worker/deno/tests/fixtures/launcher_harness.ts`, now imports
  packageVersion — reason: fixed in this diff
- **violation** — The new installer entry point lacked console redaction —
  evidence: `worker/deno/host_vibecoder_install.ts`, now installs the shared
  patch and redacts forwarded Cargo diagnostics — reason: fixed in this diff
- **clean** — Final Standards reviewer found no remaining material violations
  after checking shared TypeScript ownership, harness reuse, dependency pinning
  and image seeding, observable test assertions, failure preservation, private
  staging, launcher ordering, unconditional CI builds, diagnostic redaction and
  the regenerated dependency inventory.

## Test Plan

All test commands in this pass received stdin from `/dev/null`.

- Passed 44 installer/version-gate tests, including metadata parity and selected
  Deno outside PATH. Re-ran after the final harness parser change.
- Passed 63 focused installer and console-redaction tests after adding the
  diagnostic-redaction cases. Both wrappers first failed the new tokenised-error
  tests; they now preserve the cause and installed bytes while removing tokens.
- Passed 81 babysitter and supply-chain tests after the inventory refresh and
  rerunning against a stable committed checkout.
- Passed 56 PowerShell launcher tests. After the final harness parser change,
  also passed a focused PowerShell launch and two Bash checkout-update cases.
- Passed four selected Bash recovery cases: successful/failed checkout updates,
  hung image build recovery and repeated-hang refusal.
- Passed 154 container-manifest tests and 43 sweep-ledger tests.
- Passed `deno task check:manifests`: 975 passed, zero failed, one ignored.
- Type-check, formatting, lint, ShellCheck and Markdown lint passed for the
  changed implementation and documentation.
- `deno task capability-security-eval --out /tmp/6238-capability-eval.json`
  exited zero with 14 trusted-fixture outcomes. Secure TypeScript and Rust
  controls passed both functional and security checks. Live model comparisons
  were skipped; this is neither Rust launch-plan parity nor a live comparison
  pass.

## Merge verification

- The first full `./quality.sh < /dev/null` run failed on registration,
  redaction and dependency-inventory omissions, plus one test reading a removed
  file while HEAD still tracked it. Those issues were corrected and focused
  reruns passed. The second full-gate run passed with config integration and
  Checkov skipped; Deno tests, lint, type-check and formatting all passed.
- `deno task pr-summary-check` passed with the issue body and labels: zero
  blocked gates and zero unchecked gates, including independent two-axis review.
- Independent Spec and Standards verdicts above describe the corrected diff.
- Required GitHub CI and native macOS/Windows execution remain unobserved.

## Remaining work and limits

- Command ports, Rust command-test migrations, plan fixture parity and removal
  of host Deno starts remain undone. Keep #6238 open for those prescribed
  stages.
- Bash upgrade remains configuration-only and bypasses host installation.
- Linux PowerShell tests do not establish Windows executable replacement or
  locking semantics. Native macOS and Windows execution remains unverified.
- The full gate skips config integration and Checkov in this environment.

## CI repair: launcher outcome accounting

Register the Bash outcome trap before host installation so a missing or mismatched
Rust toolchain records a scheduled launch failure. The configuration-only upgrade
path still exits before accounting. The deterministic mismatched-toolchain case in
`worker/deno/tests/container_restart_backoff_test.ts` preserves scheduled counting
and supervisor deduplication; it reproduced the CI failure (0 instead of 1).

Targeted validation: two launcher phase/accounting tests and all 47 installer and
upgrade tests passed. ShellCheck, Deno formatting and diff whitespace checks passed.

The CI repair full `./quality.sh < /dev/null` run passed, with config integration
and Checkov skipped. The summary checker reported no blockers; acceptance closure,
independent review and reproduction metadata were not checked without issue/label
inputs. Live container launches and external notifications were not checked.

## CI repair: smoke launch Rust toolchain

`run.sh` installs the host executable before runtime detection, so the
`validate (no-runtime 1/3)` smoke launch stopped on the runner's Rust 1.100.1.
The `run-mode` job now runs `.github/scripts/build-vibecoder.sh` before that
launch, selecting the pinned Rust. `auditRunModeCiCoverage` in
`worker/deno/lib/run_mode_ci_coverage.ts` counts the no-host-fallback proof only
when that build step precedes the launch.
`worker/deno/tests/run_mode_ci_coverage_test.ts` refuses a removed, late,
commented, differently conditioned or allowed-to-fail build step; its two
synthetic passing workflows gained the step.

The workflow's smoke step was run locally in a clean environment with compiler
shims reporting 1.100.1: it failed with CI's message without the build step, and
passed every assertion with it. The shims simulate `rustup`; GitHub CI on this
change is unobserved.
