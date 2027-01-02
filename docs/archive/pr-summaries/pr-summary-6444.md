## Summary

`setup.sh` and `setup.ps1` now start with one bootstrap, before `--add-repo`,
`--remove-repo` and `--list-repos` too. It checks for Python 3.11+, the pinned
Rust and a C linker, installs or names what is missing, then builds and installs
the host `vibecoder` program.

**The entry, runnable on its own:** `./setup.sh --bootstrap [--auto-install]`
and `.\setup.ps1 -Bootstrap [-AutoInstall]`.

The TypeScript copies of these checks, their install plans and the installer
call after the probe (#6364) are deleted.

| Missing      | Linux with apt    | macOS                            | Windows                       |
| ------------ | ----------------- | -------------------------------- | ----------------------------- |
| Python 3.11+ | `python3` package | `brew install python@3.13`       | `winget` `Python.Python.3.13` |
| Pinned Rust  | `rustup` package  | named                            | `winget` `Rustlang.Rustup`    |
| C linker     | `gcc`             | named (`xcode-select --install`) | named (Build Tools)           |

A Linux host without apt gets each missing tool named.

Closes #6444

## Spec

### Intent and Rationale

- These three are the only things a script may install before the program exists
  (#6237), so their checks cannot live in Deno or in the program itself.
- The repository commands are included because they will move into the program
  (#6240), and must find it built.

### Essential Design Decisions

- One owner each: `infra/host/find-python.sh` and `infra/host/find-python.ps1`
  find Python for the scripts and the installer wrappers;
  `infra/host/bootstrap_vibecoder.py` owns Rust and the C linker;
  `infra/host/ensure_vibecoder.py` owns reading the pin and adding Cargo's bin
  directory to `PATH`.
- All bootstrap output goes to stderr, so the stdout of `--list-repos` is still
  only the list.
- All three tools are checked on every run, even when the program is current.
  The check never starts Cargo.
- `VIBE_SKIP_PREREQ_CHECK=true` skips the checks and the build, as it skipped
  the old ones.

### Undiscoverable Facts

- Windows C linker, what was tried: I read the `winget` manifests for
  `Microsoft.VisualStudio.BuildTools` 18.9.3 and
  `Microsoft.VisualStudio.2022.BuildTools` 17.9.7 and installed neither. Their
  switches are `--quiet` and `--wait --campaign "winget"`, with no workload, so
  a plain install brings no C++ tools. Adding them needs a hand-written
  `--override … --add Microsoft.VisualStudio.Workload.VCTools`, and the
  installer may ask for a reboot (1641, 3010). That is no clean package, so
  setup names it.
- Intent revalidation: review — reviewed main@cf9eb6103cfb,
  milestone/6240-setup-setup-sh-setup-ps1-setup-to-rust@5bcdb07f7965 — since
  2026-12-31T08:37:48Z (issue opened) — 14 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE: `ensure_vibecoder.py`,
  `host_vibecoder_install_test.ts` and `quality.yml` are named without a
  directory, so they were not checked. Checked by hand: since then only the test
  file has changed (#6522, #6535, #6550), and nothing there contradicts the
  issue. Classification: **actionable**.
- #6409 also edits the installer and is still open, so whichever lands second
  rebases.
- In the worker container `container_restart_program_6580_test.ts` fails
  whatever this change does, because `vibecoder` sits beside `deno` there. It is
  tracked as #6603 and left alone.

## Evidence

Scripts, Python and tests only; no UI file is touched.

```mermaid
flowchart TD
    A["setup.sh / setup.ps1"] --> B{"Python 3.11+?<br/>(script)"}
    B -->|yes| C{"Pinned Rust? C linker?<br/>(bootstrap_vibecoder.py)"}
    B -->|no| O{"Install plan and consent?"}
    C -->|missing| O
    O -->|no| X["exit 1, naming the tool"]
    O -->|"yes: install, check again"| C
    C -->|all found| E["ensure-vibecoder: build if out of date"]
    E --> R["repository commands, or the rest of setup"]
```

Issues cited as provenance in the diff:

- #6444: Build the Rust program at the top of `setup.sh` and `setup.ps1`
- #6443: Test that a second setup run changes nothing on the host
- #6364: Check for Python, the pinned Rust and a C linker in setup
- #6240: Move the logic in setup.sh into the Rust program

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — For Linux, macOS and Windows, table tests with a stub package
  manager show each of Python, Rust and the C linker being installed, or setup
  stopping with exit 1 and the tool's name. — evidence: the nine `TABLE` rows in
  `worker/deno/tests/setup_bootstrap_6444_test.ts`, such as
  `worker/deno/tests/setup_bootstrap_6444_test.ts::setup bootstrap linux: a missing Rust is installed (Issue #6444)`
  and
  `worker/deno/tests/setup_bootstrap_6444_test.ts::setup bootstrap windows: a missing C linker is named (Issue #6444)`
  — reviewer: met
- **met** — Without a terminal and without `--auto-install`, nothing is
  installed, and the message says what could have been. — evidence:
  `worker/deno/tests/setup_bootstrap_6444_test.ts::setup bootstrap linux: C linker is not installed without consent, and why is said (Issue #6444)`
  and the same case for each other installable tool — reviewer: met
- **met** — A host with all three and the current program runs no Cargo command
  and installs nothing. — evidence:
  `worker/deno/tests/setup_bootstrap_6444_test.ts::setup bootstrap linux: a complete host with a current program runs no cargo and no installer, twice (Issue #6444)`
  and its macOS and Windows cases — reviewer: met
- **met** — `./setup.sh --list-repos` on a host with no program builds it first,
  or stops and says why. — evidence:
  `worker/deno/tests/setup_bootstrap_6444_test.ts::setup linux --list-repos: the program is built first and stdout is only the answer (Issue #6444)`
  and
  `worker/deno/tests/setup_bootstrap_6444_test.ts::setup darwin --list-repos: with no C linker it stops, naming it, and deno never starts (Issue #6444)`
  — reviewer: met
- **met** — The "second run changes nothing" test still passes. — evidence:
  `worker/deno/tests/setup_repeat_run_6443_test.ts`, unchanged, run on the final
  code. It skips the bootstrap, whose own repeat run is the third criterion —
  reviewer: met
- **met** — `./quality.sh` passes. — evidence: full `./quality.sh` run on
  `70627414c`: `Result: PASSED (with skipped checks)`. Review fixes came after
  it; see the Test Plan — reviewer: partial — reason: the reviewer could not run
  the gate; it was run here with `deno` in a directory of its own, as on a CI
  runner, because of #6603

The reviewer listed three additions the issue does not spell out, all kept:

- **unrequested** — a pinned `rustc` with no `cargo` on `PATH` is refused. —
  reviewer: unrequested — reason: the build needs Cargo, so setup names it
  instead of failing later
- **unrequested** — `VIBE_SKIP_PREREQ_CHECK` covers the bootstrap. — reviewer:
  unrequested — reason: it already skipped these checks, and the repeat-run test
  relies on it
- **unrequested** — edits to documents other than `docs/DEPLOYMENT.md`. —
  reviewer: unrequested — reason: this change made their text false

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — a code change owes a docs change: "one `setup.ps1` suite" was
  out of date in three documents — evidence: `CODING-STANDARDS.md:1804`,
  `CONTRIBUTING.md:126`, `docs/CONTAINER.md:191` — reason: fixed in this diff
- **violation** — the same rule: the repository commands were still said to run
  "before any prompt, install or sync" — evidence: `docs/ADD-REPO.md:38`,
  `setup.sh:1566`, `setup.ps1:1794` — reason: fixed in this diff
- **violation** — the same rule: the redaction lists did not name
  `bootstrap_vibecoder.py` — evidence: `CODING-STANDARDS.md:2156`,
  `SECURITY.md:575` — reason: fixed in this diff; its `OSError` text is now
  redacted too
- **violation** — a "how" assertion on an internal function's name — evidence:
  `worker/deno/tests/setup_sh_config_existed_test.ts:123` — reason: fixed in
  this diff; the assertion is removed, and the bootstrap suite proves the order
  by outcome
- **violation** — branch outcomes with no test: a failed Python install, Python
  missing for `setup.ps1` off Windows, and the real `-Bootstrap` and failed
  bootstrap exits of `setup.ps1` — evidence: `setup.sh:1053`, `setup.ps1:1715`,
  `setup.ps1:1674`, `setup.ps1:1791` — reason: fixed in this diff; each has a
  test
- **violation** — an in-repo helper re-implemented in a test — evidence:
  `worker/deno/tests/setup_bootstrap_6444_test.ts:26` — reason: fixed in this
  diff; it now sources `infra/host/find-python.sh`
- **clean** — Deno TypeScript for new logic (the host installer exception); dead
  code; replacing a rule deletes the old one; nothing exists only for a test to
  read; never fail silently; dummy and refusal tests; host state; macOS shell
  portability, by reading; stub contracts; named tests exist; commit safety;
  insertion points; Australian English

## Test Plan

- **Added** `worker/deno/tests/setup_bootstrap_6444_test.ts` (68 tests, in the
  required gate). It runs the real scripts and Python against stub package
  managers, `rustup`, `cargo` and `deno`. Beyond the criteria it covers the
  `[y/N]` questions on a terminal, an install that fails or leaves the tool
  missing, a failed build, an unreadable pin, which linker each Windows Rust
  host needs, and the skip variable.
- **Deleted** `worker/deno/tests/setup_host_build_prerequisites_6364_test.ts`:
  its TypeScript is gone. Its cases moved to the new suite, except:
  - the `py` launcher and versioned Python names, covered by
    `worker/deno/tests/host_vibecoder_install_test.ts`
  - Store aliases and `python.bat`, which `Get-Command` now resolves and no test
    covers
  - `USERPROFILE\.cargo\bin`, which a Linux run cannot reach, so it is untested
- **Deleted** three cases in `worker/deno/tests/setup_command_runner_test.ts`
  for a runner option only the old Python check used.
- **Edited, with the named behaviour still protected:**
  - `worker/deno/tests/setup_prerequisites_test.ts` expects 8 probe results, not
    11, because three checks moved.
  - `worker/deno/tests/pwsh_suites_in_the_gate_test.ts` expects two named
    `setup.ps1` suites.
  - `worker/deno/tests/setup_provider_credential_flow_test.ts` shows the host
    checks passed by `Rust: ok` and `C linker: ok`, which replace the probe's
    "All host prerequisites satisfied".
  - `worker/deno/tests/setup_ps1_test.ts`,
    `worker/deno/tests/setup_ps1_update_mode_test.ts` and
    `worker/deno/tests/setup_sh_config_existed_test.ts` skip or stub the
    bootstrap, so they never build on the real host.
  - `worker/deno/tests/setup_agent_provider_gating_test.ts`,
    `worker/deno/tests/setup_prerequisite_installer_test.ts` and
    `worker/deno/tests/host_vibecoder_install_test.ts` change only their
    fixtures.
- **`./quality.sh`** passed on `70627414c`; `config integration` and `checkov`
  were skipped. An earlier run failed on #6603 and on a supply-chain finding in
  `setup.ps1`, fixed here. The full gate was not repeated after the review fixes
  (documents, comments, one redacted message, tests). The affected suites,
  format, lint, type check, `shellcheck` and markdownlint pass.
- **Not checked:** a real Windows or macOS host (both are simulated on Linux),
  Windows PowerShell 5.1, bash 3.2, and real `apt`, `brew` or `winget` installs,
  including the `PATH` refresh after `winget` installs Python.
