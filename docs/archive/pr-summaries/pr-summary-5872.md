## Summary

The pre-push gate re-runs a repository's CI cargo commands with CI's
`RUSTFLAGS`, but not the workflow step that installs the linker those flags
name. Every link then failed in the repair container, and the babysitter counted
that as a failed code repair. The scanner (`worker/deno/lib/ci_cargo_checks.ts`)
now drops CI's choice of linker from the environment it keeps, and keeps every
other flag, such as `-D warnings`. Closes #5872.

## Spec

### Intent and Rationale

- The linker decides how a binary is linked, not what clippy reports or whether
  the test targets compile, so the local run can use the container's default.
- Installing one linker in the image would leave the next repository, with a
  different linker, refused in the same way. What the gate blocks, the attempt
  and handoff limits, and host-fault detection are unchanged.

### Essential Design Decisions

- Dropped: `CARGO_TARGET_<TRIPLE>_LINKER` keys and, from `RUSTFLAGS`,
  `CARGO_ENCODED_RUSTFLAGS`, `CARGO_BUILD_RUSTFLAGS` and
  `CARGO_TARGET_<TRIPLE>_RUSTFLAGS`, the options `linker=`, `link-arg=-fuse-ld=`
  and its `link-args` form, under `-C` or `--codegen`, joined or separate.
- Assumption: `-C linker-flavor=` and `link-arg=--ld-path=` are not named in the
  issue but are also CI's choice of linker, and failed the same way when run
  here (`linker lld not found`; `unrecognized command-line option`), so they go
  too.
- A value left empty stays set to `""`: a set `RUSTFLAGS` overrides the
  repository's `.cargo/config.toml` rustflags, as it does in CI (checked with
  cargo 1.99.1).
- Trade-off: a CI job that links test targets for another architecture through
  `CARGO_TARGET_<TRIPLE>_LINKER` is now linked with the default linker here, as
  the issue asks. A linker set in the repository's own `.cargo/config.toml` is
  not touched.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@a953ecb7ffbd — since
  2026-12-08T23:25:25Z (issue opened) — 16 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE: `ci_cargo_checks.ts` is named without a
  directory and is not a file at the root of main, so it was not checked;
  `pre_push_gate.ts` is named without a directory and is not a file at the root
  of main, so it was not checked. Classification: **actionable**. Both bare
  names are files under `worker/deno/lib/`: the API lists no commit to
  `ci_cargo_checks.ts` or `INTENT.md` since the issue was opened, and the record
  covers `pre_push_gate.ts` by its full path. None of the listed subjects
  concerns linker flags; the changes were judged by subject, and by file list
  for #5999, #5897 and #5729.
- The issue's step 1 was confirmed in this run's worker container, not on a
  babysitter host. The issue's 14 PRs were not re-run.

## Evidence

Backend change only, so no screenshot. A scratch crate with a `build.rs` and a
workflow setting `RUSTFLAGS: "-D warnings -C link-arg=-fuse-ld=mold"` was
scanned, and the resulting check was run with the container's cargo 1.99.1:

| Scanner     | Crate                 | Result                                                                                    |
| ----------- | --------------------- | ----------------------------------------------------------------------------------------- |
| base branch | clean                 | exit 101: `collect2: fatal error: cannot find 'ld'`, `could not compile t (build script)` |
| this branch | clean                 | exit 0                                                                                    |
| this branch | unused variable added | exit 101, on the lint itself                                                              |

```mermaid
flowchart LR
    W["CI workflow env"] --> S["ci_cargo_checks scan"]
    S -->|"drops linker choice"| X["not carried"]
    S -->|"keeps -D warnings etc."| G["pre-push gate / babysitter tree gate"]
    G --> V["clippy judges the code"]
```

Issue numbers the diff cites as provenance: `#5872`: Babysitter repairs on a
Rust repo are refused as code failures when CI's RUSTFLAGS name a linker the
repair container lacks.

## Test Plan

The owner of the rule is `resolveEnv` in `worker/deno/lib/ci_cargo_checks.ts`;
the worker gates, the babysitter tree gate and the pre-push hook all read its
scan. No second copy of the rule was found.

The five new tests were run before the fix and failed on the missing behaviour;
after it, both files pass (270 passed, 0 failed).

- `worker/deno/tests/ci_cargo_checks_test.ts` (four new tests):
  - a per-target linker key is dropped, even as an expression, and the env
    beside it is kept;
  - each spelling of the linker choice is dropped, and look-alikes
    (`-Wl,-z,relro`, `link-dead-code`, `--cfg linker="x"`, a lone `-C`) are kept
    verbatim;
  - the other rustflags keys, including the encoded separator;
  - rustflags set inline on the step.
- `worker/deno/tests/pre_push_gate_test.ts` (one new test): `runPrePushGate`,
  with the real scanner and a runner that fails like the container when asked
  for mold, passes and runs clippy with only `-D warnings`.
- Edited expectation: in "every cargo-relevant env key is kept and an unrelated
  key is dropped", `CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER` became
  `..._RUNNER`. The issue makes the old one untrue ("drop the
  `CARGO_TARGET_*_LINKER` keys"). `..._RUNNER` still covers the `CARGO_TARGET_`
  prefix, and the first new test covers the dropped key.

Gate results on this branch:

- `./quality.sh`: **failed**, on `deno tests` only. Lint, type check, format,
  markdownlint, semgrep, gitleaks and the other checks passed; config
  integration and checkov were skipped. In the parallel unit pass 40,459 tests
  passed and 1 failed: `worker/deno/tests/credential_isolation_5849_test.ts`,
  with `PermissionDenied: lstat '/home/vibe/.vibe-coder/credentials/gh'`. That
  directory is masked inside agent runs. The same test fails on an unmodified
  copy of the base branch, and #6082 (open) tracks it.
- The gate stops before the serial unit pass when the parallel one fails, so
  that pass was run on its own: 1,038 passed, 2 failed, both wall-clock growth
  checks in `worker/deno/tests/dummy_test_scan_5016_test.ts`, a module this
  change does not touch. #6136 (open) tracks that flake. It was not re-run on
  the base branch.
- The scanner's own tests and those of its consumers (gate, gate CLI, hook, push
  target, babysitter tree gate, agent pre-push): 395 passed, 0 failed.
- An earlier gate run was cut off by a 15-minute limit and gave no result.
