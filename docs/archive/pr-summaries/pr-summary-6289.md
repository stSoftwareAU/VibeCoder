## Summary

The shared pre-push gate now runs a touched Deno root's existing
`test:impacted --base=<fork SHA>` task, including repair pushes. Babysitter
repairs run that task against a private committed snapshot of their edits. The
repository retains ownership of CI selection, setup and runtime flags.

Closes #6289. Implementation is complete; full local validation remains
unfinished because the final quality-gate attempt timed out.

## Spec

### Intent and Rationale

- Unit-task scope and `_test.ts` discovery omitted tests covered by CI's broader
  impacted selector. Calling the repository's existing task preserves its
  selection and permissions without copying that policy into the worker.
- The existing `runPrePushGate` remains the execution owner for completion,
  agent hooks, PR-feedback/CI repair pushes and babysitter repairs.

### Essential Design Decisions

- `test:impacted` must accept `--base=<SHA>` and own its setup. Unit-job
  warm-ups remain attached to unit checks. Named impacted failures use the
  repository's `test <files>` task for the existing baseline exemption; an
  unverified baseline does not exempt a failure.
- Missing capability, an unresolved base, timeout or disk shortage blocks as
  unchecked infrastructure. Established unit-budget and baseline contracts
  remain in force; failed commands are excluded from passed-check evidence.
- Snapshots reuse the borrowed-object checkout helper and the reader's path
  guard. Binary bytes and existing hidden-path exceptions are preserved. Only
  the created temporary checkout is deleted; the original index and refs are
  preserved. Local Git configuration and ignored artefacts are not copied.

### Undiscoverable Facts

- `Intent revalidation: clear — reviewed main@b23d9161864c — since 2026-12-28T02:00:44Z (issue opened) — 0 overlapping, 0 cited by an owner, 0 delivered by this issue`
  Classification: **actionable**. No tracked `INTENT.md` exists.
- Both predecessors are closed: #4624 was consolidated into #4625 rather than
  implemented independently. Their shared gate is reused.
- Authenticated reads of the current private workflow, selector, task config and
  setup action confirmed the broader selection/permissions and the existing
  task's `--base` interface. CI pinned Deno 2.9.9; this container reported the
  same version. Historical private PR jobs were not replayed.

## Evidence

Backend/CLI change; no visual surface changed.

The two normal/repair regression cases in
`worker/deno/tests/pre_push_gate_test.ts` failed against the unchanged base with
`an actual failing impacted Deno test must block`. The same cases now block the
real failing Deno command and accept the passing control.

Provenance checked: #6289 and #4624, “Shift left: fleet PRs keep failing CI on
`deno test` that a local gate could catch”; #4625, “Run repository checks
deterministically before worker and babysitter completion/repair pushes”.

```mermaid
flowchart LR
    C[Committed change] --> G[Shared pre-push gate]
    B[Uncommitted babysitter repair] --> S[Private committed snapshot]
    S --> G
    G --> T[Repository impacted task]
    T -->|success| P[Existing publication checks]
    T -->|failure or unavailable| R[Block or infrastructure retry]
```

## Test Plan

- Added behavioural cases in `worker/deno/tests/pre_push_gate_test.ts` for
  normal/repair enforcement, completion and hook entry points, uncommitted
  babysitter edits, baseline warnings, missing tools/base, timeout/disk faults,
  separate setup, unsafe paths, hidden-path exceptions and binary copies.
- Extended `worker/deno/tests/deno_test_baseline_test.ts` with a long invalid
  path and a non-unit-name control. Moved its existing baseline fixture into
  shared test scope. No existing assertions or test declarations were removed;
  existing unit baseline and budget assertions remain unchanged.
- Targeted `deno task test:unit` run: **450 passed**, covering those two files
  plus `worker/deno/tests/babysitter_tree_gate_test.ts`,
  `worker/deno/tests/git_push_preflight_test.ts`,
  `worker/deno/tests/pre_push_gate_cli_test.ts`,
  `worker/deno/tests/completion_phase_pre_push_gate_3689_test.ts` and
  `worker/deno/tests/repo_file_read_test.ts`.
- Separate real publication integration run:
  `worker/deno/tests/shellcheck_publication_test.ts`: **8 passed**, including
  the hook's `--no-config` import graph. Targeted formatting, lint and type
  checks passed. `deno task check:manifests`: **975 passed, 1 ignored**.
- No second gate implementation was added. The docs sweep covered unit and
  impacted selection, task eligibility and repair lists in the configuration and
  babysitter manuals, plus affected source comments. The new snapshot and
  extracted checkout modules are registered in the existing coverage ledger.

- `deno task pr-summary-check`: **passed**, with 0 blocked and 0 not-checked
  gates.

## Merge verification

Three full-gate attempts were made: the first expired at 180 seconds after a
completeness failure (the new modules were subsequently registered); the second
passed its Deno suites but found a scope error in the new test, subsequently
fixed and type-checked; the final `timeout 900 ./quality.sh < /dev/null` exited
**124** during full type checking. That final attempt positively reported Deno
tests, lint, completeness, Markdown, Mermaid, security scans and workflow checks
as passed. It returned no final gate verdict. Full type checking and formatting
were not confirmed by that attempt; targeted checks passed. No further full-gate
retry or PR creation was performed after the three-attempt limit.

Resume validation from the repository root with
`timeout 900 ./quality.sh < /dev/null`. CI on this branch remains unverified.

Not checked: historical private CI replays and macOS execution. Config
integration was skipped (`deno or .config.json not available`); Checkov was
skipped because no pinned binary/container image was available. No push was
assigned to this executor.
