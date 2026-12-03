# PR Summary — Issue #5749

## Summary

The milestone merge gate no longer refuses every resolution in a tree that has a
configuration-only root Deno manifest above a nested Deno project.
`findProjectManifests` now treats a Deno manifest as covering nested Deno
projects only when it declares a `workspace`. `findTypeCheckProjects` no longer
invents a whole-tree `deno check **/*.ts` for an outer manifest that has no
`check` task when a nested Deno project sits beneath it. The nested project is
checked with its own configuration and its own `check` task. `planFastChecks`
(the PR merge-conflict fast checks) no longer throws on that tree. For the
omitted outer project it runs `fmt --check` and `lint` but no type check. Closes
#5749.

## Spec

### Intent and Rationale

- The refused tree has a root `deno.jsonc` that only configures `deno fmt`, plus
  a nested web app with its own `deno.json` (compiler options, imports, a
  `check` task). The gate treated the root manifest as covering the nested one,
  found no `check` task at the root, and ran `deno check **/*.ts` from the root.
  Deno takes its configuration from the directory it runs in, not from each
  file, so every web file was checked without its own configuration. The result
  was "Found 1352 errors", whatever the resolution contained. Repair rounds
  could change nothing, so three refused cycles became the fallback.
- I also tried excluding nested project directories from the root check, using
  `'!web/**'` globs, which Deno 2.9.8 accepts. That still fails, on root-level
  files the repository's own `quality.sh` never type-checks, one of them a
  deliberately broken fixture. Exclusion alone would have kept the milestone
  wedged, so the outer whole-tree check is dropped instead.

### Essential Design Decisions

- Deno coverage requires a top-level `workspace` key. An unreadable or
  unparseable manifest counts as not a workspace, so discovery errs towards
  finding more projects and never hides one. Cargo coverage is unchanged.
- A Deno manifest with its own `check` task is always kept. A lone manifest with
  no `check` task and no nested Deno project keeps the existing
  `deno check **/*.ts` fallback.
- Trade-off: in a tree with a non-workspace outer manifest and a nested Deno
  project, `.ts` files outside the nested project are no longer type-checked by
  the Issue #974 gate. Before the root manifest was added they were not checked
  at all, and the repository's own `quality.sh` does not check them either. A
  nested project deeper than `MERGE_GATE_MAX_DEPTH` (2) is not found, so its
  outer manifest still gets the old fallback.
- Behaviour change for the other callers of `findProjectManifests`: below a
  non-workspace Deno root, a nested Deno project is now its own project for
  every caller, not only the type check. So the conflict-resolution gate (Issue
  #1559, `verifyResolvedTree`) and the merge fast checks (`planFastChecks`) now
  run that nested project's own tasks, as named by `resolutionTasksFor` (for
  example `web`'s `test`), in its own directory. On the incident tree the
  resolution gate runs `test` in `web` and nothing at the root. Before, the root
  hid `web`, so its suite never ran. The same applies to any fixture `deno.json`
  within depth 2 below a non-workspace root.
- `planFastChecks` relies on `findTypeCheckProjects` and `findProjectManifests`
  listing the same Deno projects. A miss is still an error, except for the one
  deliberate omission: a Deno project with no type check and a Deno project
  nested below it. That project keeps its `fmt --check`, `lint` and tasks, and
  only the type-check step is skipped.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@c126bcd1d435 — since
  2026-12-02T22:26:38Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**.
- The refusal text came from this host's `self-heal.jsonl`
  (`milestone_branch_sync` `sync_failed` entries on 2026-12-02 at 21:31, 22:06
  and 23:35 for the same private milestone). The reporting host
  (vibe-coder-83865) is not this one, and its log was not reachable here.
  Treating these entries as the same incident is an inference from the matching
  cause, branch kind and window. The private repository's identity is withheld
  (Issue #4780).
- Observed with the real Deno 2.9.8 on an extract of the private milestone tip
  (no merge needed):
  - From the root, `deno check '**/*.ts'` gives "Found 1352 errors"; a bare
    `deno check` gives 13845.
  - `deno task check` inside the nested project passes in about 24 s.
  - With `'!web/**'` added, the root check still fails with 5 errors.

## Evidence

This is a backend-only change. No UI file is touched.

```mermaid
flowchart TD
    A[Find manifests] --> B{Deno manifest declares workspace?}
    B -- yes --> C[Covers nested Deno projects]
    B -- no --> D[Nested deno.json found as its own project]
    D --> E{Outer manifest has a check task?}
    E -- yes --> F[deno task check at outer dir]
    E -- "no, nested Deno project below" --> G[Outer omitted: nested checked with own config]
    E -- "no, nothing nested" --> H["deno check **/*.ts (unchanged fallback)"]
    G --> I[Fast checks: outer fmt and lint only; nested runs its own tasks]
```

## Reproduction

- **symptom** — the merge gate refused every resolution of a private milestone
  with `deno check **/*.ts … failed (exit 1)` and "Found 1352 errors". Repair
  rounds changed nothing, so the run fell back after 3 cycles.
- **status** — `verified` — the regression tests below were run against the
  base-branch `lib/milestone_merge_gate.ts` and `lib/project_manifests.ts`. Five
  of them failed there, including the incident-shape `checkMergedTree` test
  ("deno check **/*.ts … failed (exit 1)"). All of them pass at the head. The
  real symptom was also reproduced with Deno 2.9.8 on the private tree.
- **regression test** —
  `worker/deno/tests/milestone_merge_gate_test.ts::checkMergedTree - the incident shape passes: the root config is never applied to nested files (Issue #5749)`

## Test Plan

- New tests in `worker/deno/tests/milestone_merge_gate_test.ts`:
  - The fmt-only root above a nested `check` task gets no whole-tree check.
  - A root with its own `check` task is kept above a nested project.
  - The incident-shape `checkMergedTree` test, with an injected runner that
    fails the root whole-tree check. It asserts that only the nested
    `task check` runs.
  - A lone root manifest keeps the whole-tree check. This one pins existing
    behaviour and is expected to pass on base.
- `worker/deno/tests/merge_fast_checks_test.ts::planFastChecks: an fmt-only root above a nested Deno project plans no root type check and does not throw (Issue #5749)`
  uses the incident tree: an fmt-only root `deno.jsonc` and a `web/deno.json`
  with `check` and `test` tasks. It asserts the full plan: root `fmt --check`
  and `lint`, then `web`'s `fmt --check`, `lint`, `task check` and `task test`.
  Run against the head's previous `lib/merge_fast_checks.ts`, it failed with
  `no type check resolved for <root>`, which is the verifier's reproduction.
- `worker/deno/tests/milestone_resolution_gate_test.ts::verifyResolvedTree - an fmt-only root runs the nested Deno project's own tasks there and nothing at the root (Issue #5749)`
  uses the same tree and asserts that the only task run is `test` in `web`. Run
  against the base `lib/project_manifests.ts`, it failed: there the root hides
  `web`, so nothing ran.
- New tests in `worker/deno/tests/project_manifests_4413_test.ts`:
  - A non-workspace root does not hide a nested project.
  - A workspace root covers its nested project, and an unparseable root does
    not.
- Existing tests whose fixtures changed. All assertions are unchanged; each
  fixture's root is now a real workspace, because a plain `{}` root no longer
  covers a nested project:
  - `findProjectManifests - a manifest covers nested projects of its own toolchain only`:
    root is `{"workspace":["./a"]}`.
  - `findProjectManifests - stops descending once both toolchains are covered`:
    root is `{"workspace":["./a"]}`.
  - `findProjectManifests - reports every sibling project in sorted order`:
    `a/deno.json` is `{"workspace":["./b"]}`. The test is about sibling order.
  - `findTypeCheckProjects - toolchain coverage cannot hide a nested project of the other kind (PR #4343)`:
    the outer `deno.json` is `{"workspace":["./member"]}`.
  - The `withTree` helper accepts optional per-file contents.
- Red on base: 5 failed and 1 passed (the lone-root pin), with `--filter 5749`
  and the base lib files restored.
- Green at the head: `project_manifests_4413`, `milestone_merge_gate`,
  `milestone_merge_only_4326`, `heavy_build_gate_3178`,
  `milestone_sync_conflict_resolution` and `milestone_gate_repair` gave 201
  passed and 0 failed. `deno fmt --check`, `deno lint` and `deno check` are
  clean on the four changed TypeScript files.
- `worker/deno/tests/gh_guard_shim_test.ts`: `runShim` now spawns the shim with
  `stdin: "null"`. The shim's `--body-file -` path reads stdin, so the test must
  never wait on the runner's stdin. No assertion changed. This was added after
  an earlier full gate timed out at 1500 s in the unit-test stage; that it was
  the cause is an inference, not a reproduction.
- After the verifier fixes: `merge_fast_checks*`, `milestone_resolution_gate*`,
  `milestone_merge_gate`, `project_manifests_4413`, `milestone_merge_only_4326`,
  `milestone_sync_conflict_resolution` and `milestone_gate_repair*` gave 322
  passed and 0 failed. `deno fmt --check`, `deno lint` and `deno check` are
  clean on the three files changed in that round.
- Full gate on the earlier head (after merging `origin/main` at c126bcd1d):
  `./quality.sh < /dev/null` exited 0 with "Result: PASSED (with skipped
  checks)". Config integration and checkov were skipped; deno tests, lint, type
  check and fmt all passed.

Not checked: a live milestone sync against the private repository, and whether
the 83865 host's incident is the same tree. That last point is inferred from
this host's matching refusals.
