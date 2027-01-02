## Summary

Every non-draft pull request now builds and tests the host `vibecoder` program
on Linux, macOS and Windows runners. The new `host-program.yml` runs three steps
on each system:

1. setup's bootstrap (`./setup.sh --bootstrap`, or `.\setup.ps1 -Bootstrap` in
   Windows PowerShell 5.1), then a check of the installed version
2. `cargo test --locked` with the pinned Rust
3. the bootstrap again with Rust and the C linker hidden, which must exit 1,
   name both and install nothing

`quality.yml` calls it and its required `gate` needs it, so a failure on any
system blocks the merge.

The first run passed on Linux and macOS and failed one Rust test on Windows,
which is fixed here. The installer needed no change.

Part of #6445

**Owner step:** a code owner reviews the `.github/` changes, as `CODEOWNERS`
requires.

## Spec

### Intent and Rationale

- Each port moves more host logic into Rust, so a step that only works on Linux
  should fail on its own pull request, not on a Mac or Windows host.

### Essential Design Decisions

- The bootstrap checks are in `.github/scripts/host-program-check.sh`, one Bash
  script for all three systems (Git Bash on Windows), so a unit test can prove
  they fail when they should.
- Windows uses PowerShell 5.1, the version every Windows host has.
- "Hidden from the search path" is not enough on two counts, so the script also
  redirects `CARGO_HOME` (the bootstrap looks in Cargo's own directory) and, for
  Windows, `ProgramFiles(x86)` (Rust finds the MSVC linker there, not on
  `PATH`).
- The tests use the Rust pinned in `container/tools.json`, which the bootstrap
  installs, not the runner's own.

### Undiscoverable Facts

- Git for Windows checks the repository out with CRLF on the hosted runner. Git
  Bash ran the script regardless, but the Rust test that reads
  `container/Containerfile` did not join its continued lines.
- Intent revalidation: review — reviewed main@c03251704f50,
  milestone/6240-setup-setup-sh-setup-ps1-setup-to-rust@253bde7624f9 — since
  2026-12-31T08:37:52Z (issue opened) — 25 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE: `Cargo.lock` was not checked. Checked by
  hand: the same 12 commits touch `container/vibecoder/Cargo.lock` as
  `Cargo.toml`. They move commands to Rust, and #6651 adds the bootstrap entry
  this uses; nothing contradicts the issue. Classification: **actionable**.
- In the worker container `container_restart_program_6580_test.ts` fails whatever
  this change does, because `vibecoder` sits beside `deno` there. The base branch
  fails the same way. It is tracked as #6603 and left alone.

## Evidence

CI, one Rust test and documents only; no UI file is touched.

```mermaid
flowchart LR
    Q["quality.yml<br/>(pull request)"] --> H["host-program.yml"]
    H --> L["ubuntu-latest"]
    H --> M["macos-latest"]
    H --> W["windows-latest"]
    L & M & W --> S["bootstrap installs → cargo test →<br/>bootstrap names what is hidden"]
    S --> G["gate (required)"]
```

Runs on this branch, through a temporary push trigger that is now removed:

| Run                                                                                                | Linux | macOS | Windows                 |
| -------------------------------------------------------------------------------------------------- | ----- | ----- | ----------------------- |
| [53239756699](https://github.com/stSoftwareAU/VibeCoder/actions/runs/53239756699), before the fix | pass  | pass  | 130 passed, 1 failed    |
| [53240812618](https://github.com/stSoftwareAU/VibeCoder/actions/runs/53240812618), after the fix  | pass  | pass  | pass (each test binary) |

In the second run each system printed `installed vibecoder 0.15.1`, then
`stopped with exit 1, naming Rust and the C linker`. Windows named the "Visual
Studio C++ build tools" as the linker. The jobs took under a minute each.

Windows runs fewer Rust tests than Linux (131 unit tests against 170), because
tests of Unix-only behaviour were already marked `#[cfg(unix)]` or Linux-only.

Issues cited as provenance in the diff:

- #6445: Build and test the program on Linux, macOS and Windows runners in CI

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — On each system, the bootstrap installs the program at the version in
  `container/vibecoder/Cargo.toml`, and `cargo test --locked` passes. —
  evidence: `.github/workflows/host-program.yml`, all three jobs of run
  53240812618 — reviewer: met
- **met** — On each system, with the toolchain and linker hidden, the bootstrap
  stops with exit 1 and names them. — evidence:
  `.github/scripts/host-program-check.sh`, all three jobs of run 53240812618 —
  reviewer: met
- **met** — The job runs on this PR and passes. — evidence: all three
  `host-program` jobs of
  [run 53249011601](https://github.com/stSoftwareAU/VibeCoder/actions/runs/53249011601)
  on `62261744f`, called by `.github/workflows/quality.yml` — reviewer: partial
  — reason: the reviewer saw only the diff; the jobs passed on this PR after it
- **partial** — `./quality.sh` passes. — evidence: one full run here failed on
  #6603 alone — reviewer: partial — reason: CI not yet verified — remaining:
  merge-verification-only

The reviewer listed three additions the issue does not spell out, all kept:

- **unrequested** — the `workflow_dispatch` trigger. — reviewer: unrequested —
  reason: a manual run, as `aws-emulator.yml` and `container-build.yml` allow
- **unrequested** — `worker/deno/tests/host_program_workflow_6445_test.ts`. —
  reviewer: unrequested — reason: `CODING-STANDARDS.md` asks a workflow change
  to extend the workflow validator
- **unrequested** — edits to `CONTRIBUTING.md`, `docs/DEPLOYMENT.md` and
  `docs/EXTENDING.md`. — reviewer: unrequested — reason: they describe CI and
  how to port a command, which this changes

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — the workflow's no-concurrency rule was documented but not
  validated — evidence:
  `worker/deno/tests/host_program_workflow_6445_test.ts:58` — reason: fixed in
  this diff, with a case for the workflow and one for the job
- **violation** — a suite that spawns repository scripts was not placed in the
  test manifest — evidence:
  `worker/deno/tests/host_program_workflow_6445_test.ts:19` — reason: fixed in
  this diff; it is named in `IN_GATE_SCRIPT_SUITES`
- **violation** — "every pull request" was too broad, as drafts and other base
  branches are skipped — evidence: `docs/DEPLOYMENT.md:103`,
  `docs/EXTENDING.md:179` — reason: fixed in this diff
- **clean** — named tests exist; stub contracts; dummy, "how" and refusal tests;
  shell portability; temp directories and host state; fail loud; workflow
  security; gate wiring; commit safety; Australian English

## Test Plan

- **Added** `worker/deno/tests/host_program_workflow_6445_test.ts`, in the
  required gate:
  - Workflow shape: the real files pass, and 21 one-change copies each give
    exactly one problem, such as a dropped system, a soft failure, an unpinned
    action, a wider token or a gate that does not need the job.
  - The real `host-program-check.sh`, with stub setup scripts. `install` fails
    for a wrong version, a failed bootstrap and a `Cargo.toml` with no version.
    `missing` fails for exit 0, exit 2, either tool not named, a program that was
    installed, a toolchain that is still findable, and a runner with no Python or
    no `uname`. Each has its own message.
  - `missing` also runs against the real `setup.sh`, so the messages it looks for
    cannot drift from the real ones.
- **Edited**
  `container/vibecoder/src/start_process.rs::every_group_passes_on_the_settings_the_image_bakes_in`:
  it reads the Containerfile with either line ending. Its assertions are
  unchanged. It failed on `windows-latest` before the fix and passes after.
- **`./quality.sh`:** one full run on `c61670b9a` passed every check that ran except
  `deno tests`, which failed on #6603 alone and so did not start its second,
  serial pass. `config integration` and `checkov` were skipped. Two other runs
  hit my time limit during the Deno tests, on a host shared with other builds.
  CI's `validate` shards run both passes.
- **Not checked:** the `[y/N]` offers and real installs by `apt`, `brew` or
  `winget` (a runner has no terminal), an Intel Mac, Windows on ARM, and a clean
  machine with no Rust or C linker, because hosted runners ship both.
