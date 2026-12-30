## Summary

Replaced the host executable installer's Deno dependency with a Python
standard-library bootstrap. Both launchers retain version-driven builds,
validated replacement and checkout-update recovery. Command ports follow in the
prescribed PR pairs, starting with `log-dir`.

Part of #6238

## Spec

### Intent and Rationale

- Complete the bootstrap prerequisite before porting the first host command; the
  installer must work without the runtime being retired.
- Follow #6235's Python script policy for this bootstrap instead of requiring
  Rust to install Rust or retaining a Deno dependency.

### Essential Design Decisions

- Python 3.11+ supplies strict TOML parsing without another package. Both
  wrappers use isolated mode and retain rustup's scheduled-task PATH fallback.
- `ensure_host_vibecoder` owns installation: exact executable version matching
  skips Rust/Cargo probes; other versions build with `container/tools.json`'s
  Rust pin, `--release --locked`, private staging and validated same-filesystem
  replacement.
- Installation failures remain warnings while host commands use Deno, preserving
  PR #6348. The first command port must enforce installation before Rust while
  retaining checkout-update recovery; it must not depend on #6240, which already
  depends on this issue.
- Bootstrap diagnostics use a conservative Python filter because loading the
  Deno redactor would restore the dependency. Credential labels, URL credentials
  and long or wrapped runs are masked; benign diagnostic text can be masked too.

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
- Classification: **partially superseded**. PR #6321 delivered version gating
  and installation; PR #6348 superseded fatal installation while nothing uses
  Rust. PR #6274's image-build timeout/recovery and PR #6335's tool pins remain.
- Completed API history checks for
  `container/vibecoder/{src,Cargo.toml,Cargo.lock}`,
  `.github/workflows/{quality,validate-scripts}.yml`, the CI build script and
  both installers. The additional workflow changes in PRs #6288, #6312, #6313
  and #6333 do not conflict. No root `INTENT.md` exists (API 404);
  `auto-version.sh` and `runlib.sh` are external examples, with no tracked local
  copies.
- Independent reviewers were not dispatched: the executor explicitly says “Do
  not delegate.” Review provenance is deliberately absent.

## Evidence

CLI/bootstrap change; no visual surface changed.

- `worker/deno/tests/host_vibecoder_install_test.ts`: both new “installs without
  starting Deno” cases failed against the old wrappers with exit 91, then passed
  after replacement. They install an executable while a rejecting Deno sentinel
  remains unused.
- The same suite drives real `run.sh` and `run.ps1` entry points through failed
  builds, mismatched Rust, checkout updates that repair installation, scheduled
  success accounting and supervisor deduplication.
- Provenance: #6235 — Move VibeCoder off Deno; #6237 — Decide how a host gets
  the Rust program before the container starts; #6238 — Move the commands that
  run.sh starts on the host to Rust; #6240 — Move the logic in setup.sh into the
  Rust program. Each was read in this run.

```mermaid
flowchart TD
    L[Launcher] --> P[Python installer]
    P --> V{Installed version matches?}
    P -->|failure: preserve and warn| E
    V -->|yes: no Cargo| E[Early Deno commands]
    V -->|no| B[Build with pinned Rust]
    B --> C[Validate candidate and replace]
    C --> E
    C -->|failure: preserve and warn| E
    B -->|failure: preserve and warn| E
    E --> U[Checkout update]
    U --> R[Recheck through Python]
    R --> W[Continue launch; installation failures warn]
```

## Acceptance Criteria

These are executor assessments; independent Spec review remains unperformed.

- **met** — A source change without a higher version cannot merge, shown by a
  test. — evidence: PR #6321 and `worker/deno/tests/rust_version_gate_test.ts`,
  rerun successfully; this increment preserves the existing CI gate.
- **partial** — A host with the current version installed starts without running
  Cargo. A host with any other version, or none, builds first. — evidence:
  `infra/host/ensure_vibecoder.py` and
  `worker/deno/tests/host_vibecoder_install_test.ts` — reason: normal
  installation follows this rule; Bash's configuration-only upgrade still exits
  before it, and launcher failures still warn under the newer recovery contract.
- **met** — A failed build leaves the installed program and its recorded version
  as they were, and says what failed. — evidence:
  `worker/deno/tests/host_vibecoder_install_test.ts`, preserved executable
  content, version, linker diagnostics and candidate validation through both
  wrappers.
- **missing** — The existing tests for each command pass against the Rust. —
  reason: the 14 command ports and their second-PR test migrations remain.
- **missing** — `container-launch-plan` gives the same plan for every fixture,
  and the capability security evaluation still passes. — reason: launch-plan
  porting, fixture parity and its evaluation remain for the final command pair.
- **partial** — `run.sh` starts no Deno command. — evidence:
  `infra/host/ensure_vibecoder.py`, `run.sh` and rejecting-sentinel tests —
  reason: installer paths start no Deno; the host commands still use Deno.

## Standards Review

Independent Standards review was not performed because delegation is prohibited
for this executor. No independent review verdict or provenance is claimed.

## Test Plan

- Passed 79 tests in `worker/deno/tests/host_vibecoder_install_test.ts` on
  Linux, through `deno task test:unit`, including Bash and PowerShell wrappers,
  explicit interpreter selection, `py -3` arguments, missing prerequisites,
  metadata parity, redaction, installed content preservation, staging cleanup
  and real launcher recovery/accounting.
- The Python-launcher shim follows the documented `-3`, argument forwarding,
  install-on-demand and dry-run contracts in the
  [Python Windows manual](https://docs.python.org/3/using/windows.html#python-launcher-for-windows).
  Inherited install/dry-run overrides cannot substitute for an actual installer
  run in its positive control.
- Passed all three `worker/deno/tests/rust_version_gate_test.ts` tests through
  `deno task test:unit`. The shared metadata fixture adds a long invalid-version
  case; CI and Python still agree on all nine cases. The two metadata validators
  remain necessary across the bootstrap language boundary.
- The obsolete selected-Deno override test now checks installer independence
  from Deno; an added selected-Python test protects the interpreter override.
  Removed fixture pass-through code only existed for the retired TypeScript
  installer. Existing installation, recovery and error assertions remain;
  scheduled/supervised outcome assertions were added.
- Missing-Python, missing-Rust and missing-Cargo cases restore only the absent
  tool and then build successfully. The fake builder's `mkdir`/`chmod` helpers
  now live in the shared fixture, keeping minimal-PATH controls usable. The old
  missing-Cargo control switched to a matching installed version; its
  replacement checks the actual repaired build. The separate no-Cargo
  version-match case retains fast-path coverage.
- Destructive inventory: the installed executable is replaced only after
  candidate validation; cleanup removes this invocation's new build directory.
  Directory destinations are refused and their sentinel content survives. The
  installer replaces no checkout or Git state.
- Deno formatting, lint, Python syntax, ShellCheck and diff whitespace checks
  passed. `deno task check:manifests` passed: 976 tests, zero failed, one
  ignored.
- `timeout 1500 ./quality.sh < /dev/null` passed on the final implementation:
  Deno tests, lint, type-checking, formatting, completeness, Markdown, Mermaid,
  Semgrep, gitleaks and workflow checks passed. Config integration and Checkov
  were skipped by the gate. Subsequent edits align launcher comments and write
  this summary; no executable behaviour changed.
- `deno task pr-summary-check` passed closure, prompt scrubbing and placeholder
  checks, and reported `[BLOCKED] Independent two-axis review (#663)` because
  reviewer provenance and verdicts are absent. The executor's “Do not delegate”
  instruction prevents those reviews; none was fabricated.

## Merge verification

- Required GitHub CI and independent Spec/Standards reviews remain unverified.

## Remaining work and limits

- [x] Complete the Deno-free host executable bootstrap.
- [ ] Deliver the command PR pairs, mandatory installation before the first Rust
      command, launch-plan fixture parity, capability evaluation and final
      Deno-free launcher checks. Next: `log-dir` production port, followed by
      its test-migration PR. No dependency on #6240 was added.
- Native macOS/Windows execution was not performed. Linux PowerShell tests
  exercise the Windows launcher arguments, not native executable locking or
  interpreter discovery. Python 3.11+ is a new installer prerequisite.
- Configuration integration, Checkov and independent reviews were not performed.
