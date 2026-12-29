## Summary

The shared pre-push gate now runs a touched Deno root's existing
`test:impacted --base=<fork SHA>` task, including repair pushes. Babysitter
repairs run that task and every head-side serial continuation against the same
private committed snapshot of their edits, retained until failure judgement
finishes. The repository retains ownership of CI selection, setup and runtime
flags.

Closes #6289. The review correction preserves merged-in hidden files and
resolved deletions in the babysitter snapshot, and counts refused paths as
blocked repairs.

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
  unchecked infrastructure. A refused snapshot path is a blocked tree verdict.
  Established unit-budget and baseline contracts remain in force; failed
  commands are excluded from passed-check evidence.
- Snapshots reuse the borrowed-object checkout helper and the reader's path
  guard. Binary bytes and existing hidden-path exceptions are preserved. Only
  the created temporary checkout is deleted; the original index and refs are
  preserved. The shared whole-path classifier checks the repair's own paths;
  unchanged merged-in base files are copied without that check. Accepted paths
  use the private index directly, including ignored merged files; absent
  deletions need no update. The merge comparison disables automatic index
  refresh. Local Git configuration and unrelated ignored artefacts are not
  copied.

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

The verifier's serial-continuation defect was reproduced before this fix:
`babysitter impacted serial continuation retains dirty snapshot (regression)`
and its `(unavailable)` case both incorrectly returned `passed`. These tests
drive `productionBabysitterRepairDeps.treeGate`, covering the repair command's
production dependency and `runBabysitterTreeGate`'s call to `runPrePushGate`.
The fixed gate blocks the dirty serial regression, accepts the passing serial
control with a base-failure warning, and reports the unavailable continuation as
infrastructure. The original HEAD and index remain unchanged in all three cases;
the base-owned failed command is excluded from passed evidence.

PR #6337 review regressions failed against the reviewed production code at
`0098120186d53f64ca45a8ae44e8375988c6841b`: hidden merge and nested hidden
paths returned `infrastructure`, both real `DU` and `AD` deletion cases reported
`pathspec 'worker/deno/test/worker/deleted.txt' did not match any files`, and
credential, symlink and directory refusals returned `infrastructure`. The
checkout-fault control already returned infrastructure. With the correction,
the merge/deletion cases reach the real impacted task, block its failing test
and accept its passing control. The tests also check committed snapshot
contents, reject an agent edit to a merged hidden file, and preserve the
original HEAD and index bytes. Disabling `diff.autoRefreshIndex` fixed the
index refresh those real merge tests exposed.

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

- Added three real Git/Deno babysitter serial-continuation cases in
  `worker/deno/tests/pre_push_gate_test.ts`, exercising a base-owned parallel
  failure followed by a dirty serial regression, a passing serial control and an
  unavailable serial continuation.
- Added behavioural cases in `worker/deno/tests/pre_push_gate_test.ts` for
  normal/repair enforcement, completion and hook entry points, uncommitted
  babysitter edits, baseline warnings, missing tools/base, timeout/disk faults,
  separate setup, unsafe paths, hidden-path exceptions and binary copies.
- Extended `worker/deno/tests/deno_test_baseline_test.ts` with a long invalid
  path and a non-unit-name control. Moved its existing baseline fixture into
  shared test scope. No existing assertions or test declarations were removed;
  existing unit baseline and budget assertions remain unchanged.
- Added real merge, nested hidden-file, modify/delete conflict, added/deleted
  file and path-refusal/checkout-fault cases in
  `worker/deno/tests/pre_push_gate_test.ts`. The obsolete
  `nested/.hidden/value` refusal now probes `.hidden/value`, which the shared
  classifier actually refuses; nested hidden files have an acceptance test.
  Existing traversal, symlink and credential assertions remain, checking the
  same refusal messages through the returned error rather than its old
  infrastructure wrapper.
- Branch outcomes: `worker/deno/tests/pre_push_gate_test.ts` covers merged-in
  ignored and modified hidden files, changed merged-hidden refusal, ordinary
  nested-hidden edits, copied bytes, removal of a tracked snapshot file,
  deletion absent from both trees (including an empty index-update list),
  refused credentials/symlinks/directories, and checkout infrastructure failure.
  Existing binary-copy and repository re-allow cases remain. The source and
  destination share `assertRepoFilePath`; existing traversal and symlink cases
  in `worker/deno/tests/repo_file_read_test.ts` protect that guard.
- `deno task test:unit tests/pre_push_gate_test.ts
  tests/repo_file_read_test.ts tests/babysitter_tree_gate_test.ts` passed
  (**341 passed, 0 failed**). Targeted Deno formatting, lint and type checks
  passed.
- No second gate implementation was added. The docs sweep read the
  configuration manual's **Repository-owned impacted Deno tests** section and
  the babysitter manual's **Pre-push gate** section. Updated
  `docs/CONFIGURATION.md` and `docs/workflows/fleet-pr-babysitter.md` to separate
  refused tree paths from infrastructure faults and document merged files and
  no-op deletions. The snapshot and extracted checkout modules remain
  registered in the existing coverage ledger.

## Merge verification

`timeout 1200 ./quality.sh < /dev/null` passed on correction commit
`1a3c1193700dbc5f96d5d988dbaa1e82a2b1c063`: **PASSED (with skipped checks)**.
The gate passed both Deno test passes, type checking, lint, formatting,
completeness, Markdown, Mermaid, security scans and workflow checks.
Config integration was skipped (`deno or .config.json not available`);
Checkov was skipped because no pinned binary/container image was available.
These skips are not passes.

`deno task pr-summary-check --base origin/main` reported **0 blocked,
3 not checked**: closure and independent review lacked an issue-body input;
reproduction-status checking lacked labels. These are not passes.

Not checked: historical private CI replays and macOS execution. No push or
review dismissal is assigned to this run.
