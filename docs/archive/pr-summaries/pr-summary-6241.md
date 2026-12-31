## Summary

Add `vibecoder callback-conformance`, a Rust port of the `callback-conformance`
command, so the owner of a set of callbacks can check them without Deno. It
takes the same arguments, prints the same seven checks and exits 0 or 1 in the
same cases. `docs/CALLBACKS.md` shows the command and how to build it from
source with the version-driven build. The old command still works.

The output is not identical in every case: the new command masks more of what a
failing hook prints, and a few fault messages are worded differently. The docs
and release notes say so.

Closes #6241

## Spec

### Intent and Rationale

- Extension owners needed Deno only to run this check.
- The check drives the production callback runner, which is TypeScript and
  stays, because the worker uses it. The Rust command therefore carries its own
  copy of the runner. It cannot call the owner, so a comparison test holds the
  two together.

### Essential Design Decisions

- `worker/deno/lib/run_callbacks.ts` owns the callback contract.
  `container/vibecoder/src/run_callbacks.rs` is the copy, and each says "change
  both". The kill grace and the clean-up of a timed-out hook's descendants are
  not compared by a test.
- `redactSecrets()` is about 2,800 lines and was not ported.
  `container/vibecoder/src/hook_redaction.rs` is a smaller filter that prefers
  to over-mask. It covers hook stderr and the arguments quoted back. Example
  cost: a file called `/opt/hooks/MyCompanyCallbackHandler.sh` has its long name
  masked.
- A timed-out hook's descendants are found from `ps` and signalled one pid at a
  time, each checked by start time. No process group is signalled.
- Refusals and failing reports go to stdout with exit 1, as in the old command.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@6a22d5ae78fd — since
  2026-12-27T02:34:08Z (issue opened) — NOT verified:
  `callback_conformance_test.ts` is named without a directory and is not a file
  at the root of main, so it was not checked; `quality.yml` is named without a
  directory and is not a file at the root of main, so it was not checked
- Classification: **actionable**. I read the API history since that date for
  `worker/deno/tests/callback_conformance_test.ts`,
  `.github/workflows/quality.yml` and `docs/CALLBACKS.md`: no commits. The
  repository has no `INTENT.md`.
- The version goes from 0.2.1 to 0.4.0 because open PR #6362 already takes
  0.3.0.

## Evidence

Command line only; no visual surface changed.

```mermaid
flowchart LR
    A[callback-conformance arguments] --> V{Valid?}
    V -->|no| R[Masked refusal on stdout, exit 1]
    V -->|yes| C[Seven checks]
    C --> H[Rust copy of the callback runner]
    H --> K[Your hooks, or fixture hooks]
    K --> F[Filter stderr, then limit it]
    F --> P{All passed?}
    P -->|yes| Z[Exit 0]
    P -->|no| N[Exit 1]
```

- `worker/deno/tests/callback_conformance_rust_test.ts`, "runs with no Deno on
  PATH": 7/7 checks pass with only `cp`, `env`, `ps`, `sleep` and `sort` on the
  hook's PATH.
- Run by hand with a dummy token, an earlier head printed the token where the
  old command masked it, both as an argument and inside a hook path. Both are
  fixed and tested.
- Issues cited by the diff: #6241: Move the callback check to Rust; #2107: Add
  the callbacks.host_failure hook: config key, payload and host-side invoker;
  #2184: Delta security sweep: `worker/deno/commands/` and `worker/deno/setup/`
  changed since the #1612 record.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Every case in `callback_conformance_test.ts` passes against the
  Rust. — evidence: `worker/deno/tests/callback_conformance_test.ts` runs 13 of
  its 14 cases against both commands; the other injects a TypeScript seam, so
  `a_fixture_hook_that_cannot_be_spawned_names_the_spawn_error_in_its_check` in
  `container/vibecoder/src/callback_conformance.rs` makes the same assertions. —
  reviewer: met
- **met** — The command runs on a machine without Deno. — evidence:
  `worker/deno/tests/callback_conformance_rust_test.ts`, "runs with no Deno on
  PATH". — reviewer: met
- **unrequested** — `container/vibecoder/src/run_callbacks.rs` and
  `container/vibecoder/src/json.rs`. — reviewer: unrequested — reason: the
  TypeScript runner and JSON handling need Deno.
- **unrequested** — `container/vibecoder/src/hook_redaction.rs`, with entries in
  `SECURITY.md` and `CODING-STANDARDS.md`. — reviewer: unrequested — reason: the
  old command masks its console, so the new one must; the reviewer rated "same
  output" partial because this filter masks more.
- **unrequested** — `worker/deno/lib/container_image_hash.ts` and the version in
  `container/vibecoder/Cargo.toml` and `container/vibecoder/Cargo.lock`. —
  reviewer: unrequested — reason: new Rust sources must be image inputs, and a
  Rust change must raise the version.
- **unrequested** — `docs/RELEASE-NOTES.md` entry. — reviewer: unrequested —
  reason: it is the announcement the issue refers to.
- **unrequested** — `docs/EXTENDING.md` paragraph and "change both" comments in
  three TypeScript files. — reviewer: unrequested — reason: they record why the
  TypeScript stays and which copies must agree.
- **unrequested** — `worker/deno/tests/callback_conformance_rust_test.ts` and
  its helper `worker/deno/tests/fixtures/vibecoder_conformance.ts`. — reviewer:
  unrequested — reason: they prove the copies agree and drive the real binary.

The last review read commit `1d60c2315`. Only the fixes for its Standards
findings follow it, and no reviewer has read those.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Tests sent real process-group signals. — evidence:
  `container/vibecoder/src/run_callbacks.rs` — reason: fixed in this diff;
  signals now go to checked pids.
- **violation** — Every test in the new Deno file took over a second. —
  evidence: `worker/deno/tests/callback_conformance_rust_test.ts` — reason:
  fixed in this diff; refusals are a fast test of their own.
- **violation** — The timeout sentence did not match the code. — evidence:
  `docs/CALLBACKS.md` — reason: fixed in this diff.
- **violation** — A header claimed the comparison test covers more than it does.
  — evidence: `worker/deno/lib/run_callbacks.ts` — reason: fixed in this diff.
- **violation** — The standard still said one sink cannot call
  `redactSecrets()`. — evidence: `CODING-STANDARDS.md` — reason: fixed in this
  diff.
- **violation** — Argument refusals and spawn errors printed a token in full. —
  evidence: `container/vibecoder/src/callback_conformance.rs` and
  `container/vibecoder/src/run_callbacks.rs` — reason: fixed in this diff, with
  tests.
- **violation** — The two copies counted the 4,000-character limit differently.
  — evidence: `container/vibecoder/src/run_callbacks.rs` — reason: fixed in this
  diff; both count UTF-16 units.
- **violation** — A Google or `sk-` key holding `-` or `_` was shown inside an
  absolute path. — evidence: `container/vibecoder/src/hook_redaction.rs` —
  reason: fixed in this diff, with tests.
- **violation** — A non-UTF-8 argument and `ps` errors were printed raw. —
  evidence: `container/vibecoder/src/main.rs` and
  `container/vibecoder/src/run_callbacks.rs` — reason: fixed in this diff; the
  `ps` line has no test. Fixture faults still name temporary paths unmasked.
- **violation** — Docs overstated which cases run against both commands. —
  evidence: `docs/EXTENDING.md` — reason: fixed in this diff.
- **clean** — pid safety, dummy and "how" tests, fail-loud paths,
  temporary-directory isolation, twinned-rule notes, redact before truncate.

## Test Plan

- `worker/deno/tests/callback_conformance_test.ts` (edited): each case is now
  registered for TypeScript under its old name and for Rust with a `[Rust]`
  suffix. No assertion changed and no behaviour became obsolete. The spawn-seam
  case stays TypeScript only, with the Rust twin named above.
- `worker/deno/tests/callback_conformance_rust_test.ts` (new): no Deno on PATH;
  same report, refusals, environments, context documents and output limit as the
  TypeScript; the listed credential shapes masked by both redactors, including
  split keys inside a path.
- `container/vibecoder/src/` unit tests: argument rules, checks, kill selection,
  output limit, masking, with allowed controls that must stay visible.
- Rule owners: `run_callbacks.ts` (contract) and `run_callbacks_config.ts`
  (argument rules), both in `worker/deno/lib/`. Copies found:
  `container/vibecoder/src/run_callbacks.rs` and
  `container/vibecoder/src/callback_conformance.rs`. No caller of the TypeScript
  moved.
- Related existing rules checked: `CODING-STANDARDS.md` "Secret Redaction" and
  the matching `SECURITY.md` list; both now name the new filter.

<!-- vibe-quality-gate-skipped required="1831s" remaining="1280s" -->

The full gate was not run on the final head: it took about 27 minutes here and
the run had less left.

- Full `./quality.sh`, commit `1d60c2315`: passed, with config integration and
  checkov skipped.
- Final code, which adds only the fixes for the last review: `cargo fmt --check`
  and `cargo clippy` clean; `cargo test` 43 passed, 0 failed; the changed tests
  and those reading the changed docs, 397 passed, 0 failed; `deno fmt --check`
  and `deno lint` clean.
- A wider run of 324 test files hit its 10-minute limit with no failure shown,
  so it is not counted as a pass.

Not checked: macOS, and a Windows build (no Windows Rust target here).
