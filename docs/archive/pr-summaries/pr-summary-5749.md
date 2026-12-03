# PR Summary — Issue #5749

## Summary

The milestone merge gate no longer refuses every resolution in a tree that
has a configuration-only root Deno manifest above a nested Deno project.
`findProjectManifests` now treats a Deno manifest as covering nested Deno
projects only when it declares a `workspace`. `findTypeCheckProjects` no
longer invents a whole-tree `deno check **/*.ts` for an outer manifest that has
no `check` task when a nested Deno project sits beneath it. The nested project
is checked with its own configuration and its own `check` task. Closes #5749.

## Spec

### Intent and Rationale

- The refused tree has a root `deno.jsonc` that only configures `deno fmt`, plus
  a nested web app with its own `deno.json` (compiler options, imports, a
  `check` task). The gate treated the root manifest as covering the nested one,
  found no `check` task at the root, and ran `deno check **/*.ts` from the root.
  Deno takes its configuration from the directory it runs in, not from each
  file, so every web file was checked without its own configuration. The
  result was "Found 1352 errors", whatever the resolution contained. Repair
  rounds could change nothing, so three refused cycles became the fallback.
- I also tried excluding nested project directories from the root check, using
  `'!web/**'` globs, which Deno 2.9.8 accepts. That still fails, on root-level
  files the repository's own `quality.sh` never type-checks, one of them a
  deliberately broken fixture. Exclusion alone would have kept the milestone
  wedged, so the outer whole-tree check is dropped instead.

### Essential Design Decisions

- Deno coverage requires a top-level `workspace` key. An unreadable or
  unparseable manifest counts as not a workspace, so discovery errs towards
  finding more projects and never hides one. Cargo coverage is unchanged.
- A Deno manifest with its own `check` task is always kept. A lone manifest
  with no `check` task and no nested Deno project keeps the existing
  `deno check **/*.ts` fallback.
- Trade-off: in a tree with a non-workspace outer manifest and a nested Deno
  project, `.ts` files outside the nested project are no longer type-checked by
  the Issue #974 gate. Before the root manifest was added they were not checked
  at all, and the repository's own `quality.sh` does not check them either. A
  nested project deeper than `MERGE_GATE_MAX_DEPTH` (2) is not found, so its
  outer manifest still gets the old fallback.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@5d2fd4e20e17 — since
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
- Red on base: 5 failed and 1 passed (the lone-root pin), with
  `--filter 5749` and the base lib files restored.
- Green at the head: `project_manifests_4413`, `milestone_merge_gate`,
  `milestone_merge_only_4326`, `heavy_build_gate_3178`,
  `milestone_sync_conflict_resolution` and `milestone_gate_repair` gave 201
  passed and 0 failed. `deno fmt --check`, `deno lint` and `deno check` are
  clean on the four changed TypeScript files.
- Executor-reported, not re-run by me:
  - `milestone_sync_gate_repair_test.ts` has one failure: "a clean merge's
    compiler failure is repaired before delivery", with "Found 1 not formatted
    file". It fails the same way with the base lib files, so this change does
    not cause it.
  - Other suites (all passed): `milestone_merge_gate_cause`,
    `milestone_gate_output_tail_5637`, `milestone_env_fault_not_charged`,
    `milestone_gate_repair_land_unverified_4326`.

<!-- vibe-quality-gate-skipped reason="./quality.sh hit its 1500 s timeout (exit 124) in the unit-test stage; every earlier stage passed" -->

`./quality.sh` did not complete. It was bounded at 1500 s and exited with 124
during the unit-test stage. Every stage before it passed: benchmark audit,
chokepoints, completeness, mermaid, markdownlint, semgrep, gitleaks and the
release-tag ruleset. The worker re-runs the gate before the PR is raised.

Not checked: a live milestone sync against the private repository; the full
unit suite; and whether the 83865 host's incident is the same tree. That last
point is inferred from this host's matching refusals.
