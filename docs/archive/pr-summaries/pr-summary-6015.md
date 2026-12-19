## Summary

VibeCoder's own CI now asserts the Node runtime that `actions/setup-node`
actually installed. `markdown-lint.yml` gains an `Assert Node runtime` step
straight after setup-node. It fails the job before any Markdown is read unless
`node --version` equals `v$(cat .node-version)`. Rendered fleet templates have
carried the same assert since PR #6023.

A shared test validator, `worker/deno/tests/support/node_runtime_assert.ts`, now
checks this repository's workflows and the rendered templates alike. Each
setup-node step must be followed by an assert of the runtime it selected. The
assert step may carry only `name` and `run`, so `if:`, `continue-on-error:` or
`shell:` cannot disable it. Setup-node steps are matched through
`isSetupNodeStep` in the new `worker/deno/lib/setup_node_step.ts`, which the
scanner `worker/deno/lib/node_runtime_pin_scanner.ts` now uses too.

The fleet rollout is still outstanding: the repositories the issue names still
select `lts/*` on their default branches, and this run cannot write to them.

Part of #6015.

## Spec

### Intent and Rationale

- The issue keeps VibeCoder in scope and asks to "assert the effective runtime
  before inputs are processed". #6016 already moved `.node-version` to 24.24.0,
  but nothing in VibeCoder's own CI proved that the runner used it. setup-node
  can serve a cached Node, and an assert is the only proof made inside the job.
- The validator reuses the production setup-node match (`isSetupNodeStep`)
  rather than a second copy. The first draft's case-sensitive copy missed
  `Actions/Setup-Node@…`, which the scanner treats as setup-node.

### Essential Design Decisions

- The assert reads `.node-version` itself rather than a literal. The pin stays
  in one file, which tests already tie to the container image.
- The assert step's keys are allowlisted (`name`, `run`) and the check fails
  closed. Any other key is a problem, whether or not that key could actually
  stop the step failing.
- The runtime-assert validator stays in test support, not in the fleet-wide
  `node-runtime-pins` check. Adding it to that check would file a new finding in
  every fleet repository, which the issue does not ask for.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@910b284aa21a — since
  2026-12-18T21:39:53Z (issue opened) — 1 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **partially superseded**. #6029
  (Issue #6016) delivered VibeCoder's patched 24.24.0 `.node-version` and
  container pin (`main@8632765fbabc`, which touches `SECURITY.md`). This PR
  builds on that pin and changes neither it nor `SECURITY.md`. The record's
  INCOMPLETE entries (`26.x`, `Node.js`) are version names, not files, so there
  was nothing further to list.
- Observed on a fresh run: VibeCoder quality run 50525066867 (19 December 2026,
  18:41Z, head `7f61e818c6`), job `markdown-lint / markdownlint`, logged
  `Resolved .node-version as 24.24.0` and
  `Found in cache @ /opt/hostedtoolcache/node/24.24.0/x64`. Read through
  `gh api repos/stSoftwareAU/VibeCoder/actions/jobs/155898746582/logs`.
- Re-checked on 19 December 2026 through `gh api …/contents/.github/workflows`:
  the default branches of NEAT-AI, NEAT-AI-Rebase, GRQ-taxation (each
  `markdown-lint.yml`), GRQ-AutoTrader (`quality.yml`),
  GRQ-AutoTraderBackTesting, GRQ-validation (`a11y.yml`, `markdown-lint.yml`)
  and template-rust still say `node-version: "lts/*"`.
  `gh search issues "Node runtime not pinned to a patched release" --owner stSoftwareAU`
  returned nothing, so the audit pre-filer has not filed its per-repo findings
  yet.
- The spec and standards reviewer agents returned HTTP 429 ("You've reached your
  Fable limit"). Both reviews were re-run as general-purpose agents on Opus with
  the same brief and only the diff.

## Evidence

Backend, CI and test change only; no UI file is touched.

```mermaid
flowchart LR
    NV[".node-version (24.24.0)"] --> SN["setup-node<br/>node-version-file"]
    SN --> AS["Assert Node runtime<br/>node --version = v$(cat .node-version)"]
    AS -->|mismatch| F["job fails before any input"]
    AS -->|match| ML["markdownlint-cli2"]
    V["tests/support/node_runtime_assert.ts"] -.checks.-> AS
    S["isSetupNodeStep<br/>(setup_node_step.ts)"] --> V
```

**Original trigger closed.** On the base branch, VibeCoder's `markdown-lint.yml`
let setup-node pick a runtime and went straight on to install and run
markdownlint-cli2. Nothing in the job checked which Node it got. The new step
fails the job unless the installed runtime is exactly the patched
`.node-version` pin. The validator test fails the gate in four cases:

- a setup-node step without that assert;
- an assert of a different file or version;
- an assert step carrying `if:`, `continue-on-error:` or `shell:`;
- a setup-node step written in another letter case.

No equivalent bypass remains. VibeCoder has one setup-node step and no composite
actions, and the self-test reads every workflow file under `.github/workflows/`.
Its positive control fails the test if no setup-node step is found.

Security-fix regression test:
`worker/deno/tests/node_runtime_self_6015_test.ts::VibeCoder workflows assert the effective Node runtime after setup-node`.

- In a fresh clone at code head `33af8c0c`, with the changed non-test files that
  exist at base (`.github/workflows/markdown-lint.yml` and
  `worker/deno/lib/node_runtime_pin_scanner.ts`) restored to merge-base
  `a7408b69`, the test loaded and failed on its assertion
  (`markdownlint step 1: next step does not assert test "$(node --version)" = "v$(cat .node-version)"`;
  `FAILED | 0 passed | 1 failed`). `worker/deno/lib/setup_node_step.ts` is new,
  so it has no base version.
- At the head it passes (`ok | 1 passed | 0 failed`).

**Fleet inventory**, default branches. OBSERVED means the version was read from
a job log; INFERRED means it was not.

| Repository and workflow                                                      | Selection                                    | Version seen                                       | State                                        |
| ---------------------------------------------------------------------------- | -------------------------------------------- | -------------------------------------------------- | -------------------------------------------- |
| VibeCoder `markdown-lint.yml`                                                | `node-version-file: .node-version` (24.24.0) | OBSERVED 24.24.0 (run 50525066867, 19 Dec)         | patched (#6016); runtime asserted by this PR |
| GRQ-AutoTrader `quality.yml`                                                 | `lts/*`                                      | OBSERVED 26.13.1 (run 50398249681, 18 Dec)         | floating, affected; unremediated on 19 Dec   |
| GRQ-AutoTraderBackTesting `markdown-lint.yml`                                | `lts/*`                                      | OBSERVED 26.13.1 (50405150898, 18 Dec)             | floating, affected; unremediated on 19 Dec   |
| GRQ-validation `a11y.yml`, `markdown-lint.yml`                               | `lts/*`                                      | OBSERVED 26.13.1 (50063310234, 50063309885)        | floating, affected; unremediated on 19 Dec   |
| GRQ-taxation `markdown-lint.yml`                                             | `lts/*`                                      | OBSERVED 26.13.1 (49891384101)                     | floating, affected; unremediated on 19 Dec   |
| template-rust `markdown-lint.yml`                                            | `lts/*`                                      | OBSERVED 26.13.1 (49229309702)                     | floating, affected; unremediated on 19 Dec   |
| NEAT-AI, NEAT-AI-Rebase `markdown-lint.yml`                                  | `lts/*`                                      | OBSERVED 26.15.0 (50364993455, 50300444168)        | floating, affected; unremediated on 19 Dec   |
| 29 further GRQ-\* / NEAT-AI-\* setup-node steps                              | `lts/*`                                      | OBSERVED 26.13.1 or 26.15.0 (PR #6023's inventory) | not re-checked in this run                   |
| GRQ-FX-validation `accessibility.yml`, `ci.yml`; NEAT-AI-Discovery two files | `"22"`                                       | OBSERVED 22.23.5, 22.24.0, 22.24.0, 22.23.4        | not re-checked in this run                   |
| GRQ `markdown-lint.yml`                                                      | no setup-node (the runner's own Node)        | INFERRED (not visible in logs)                     | outside setup-node's reach                   |

Provenance numbers this diff adds: only #6015 ("Security: prevent vulnerable
Node.js versions in fleet CI and generated workflows"). #4403 already appears in
the workflow's existing comment.

Related existing rules checked: the `node-runtime-pins` bullet in
`prompts/issue/prompt.md`, which still says this repository's workflows keep
reading `.node-version` (still true), and the Issue #4403 `.node-version` rule
in `worker/deno/tests/workflow_hardening_test.ts` (unchanged and passing). This
PR adds no rule to a prompt or standard.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Deterministic tests for affected 26.15.0 and older 26.x, patched
  26.15.1+, unsupported versions, floating aliases and deliberately selected
  patched supported releases. Exercise actual workflow rendering and validation,
  not just a comparison helper; test tool-cache resolution or assert the
  effective runtime before inputs are processed. — evidence:
  `worker/deno/tests/node_runtime_pins_6015_test.ts::rendered templates pin the patched Node and assert the runtime`,
  `worker/deno/tests/node_runtime_pins_6015_test.ts::node-runtime-pins - flags unsupported and older 26.x pins in a workflow`,
  `worker/deno/tests/node_runtime_self_6015_test.ts::VibeCoder workflows assert the effective Node runtime after setup-node`
  — reviewer: met
- **partial** — Affected repositories have either a merged safe workflow fix or
  an explicitly linked remediation PR/issue with tracked rollout; report which
  CI versions were observed versus inferred. Verify Node version on fresh
  workflow runs and keep default branches green. — evidence: the inventory table
  in Evidence (observed versus inferred); VibeCoder's fresh run 50525066867
  observed 24.24.0; `.github/workflows/markdown-lint.yml` asserts it — reviewer:
  partial — reason: external: VibeCoder's own pin and runtime assert are done.
  The named fleet repositories still select `lts/*`, and this run's `gh` writes
  reach only VibeCoder. Each repository needs its own PR, which the
  github-actions-audit pre-filer 5h2c (`BP-NODE-RUNTIME-…`) files as a finding
  once the merged PR #6023 code is deployed and the audit runs. Fresh runs in
  those repositories are checked after each fix lands.
- **partial** — All tests and CI pass. No live credentials or production data
  required. No changes to trading policy. — evidence: `./quality.sh` passed at
  code head `2cb4e37f`; the diff has no credentials, production data or trading
  code — reviewer: partial — reason: CI not yet verified — remaining:
  merge-verification-only

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Writing a gate over text: an assert step with `if: false`,
  `continue-on-error: true` or `shell: python {0}` passed the validator —
  evidence: `worker/deno/tests/support/node_runtime_assert.ts:49` — reason:
  fixed in this diff. The assert step may now carry only `name` and `run`. Tests
  `runtime-assert validator rejects an assert step guarded by if: false`,
  `… with continue-on-error` and `… run by another shell` cover the three keys,
  and `… accepts a named assert written as a run block` covers the `run: |`
  layout.
- **violation** — DRY, one owner per rule: the setup-node match was restated
  case-sensitively and missed `Actions/Setup-Node@…` — evidence:
  `worker/deno/tests/support/node_runtime_assert.ts:32` — reason: fixed in this
  diff. `isSetupNodeStep` lives in `worker/deno/lib/setup_node_step.ts`; the
  scanner's `collectSteps` uses it, and both test helpers import it. Test
  `runtime-assert validator matches setup-node case-insensitively, like the scanner`.
- **clean** — Australian English; a workflow behaviour change extends the
  validator, with positive and negative tests; no dummy or "how" tests; the new
  test goes red without its change and has a positive control; unreadable input
  fails closed; nothing exists only for a test to read (`isSetupNodeStep` is
  used by the production `collectSteps`); "A Code Change Owes a Docs Change" (no
  doc statement made false). The edited `node_runtime_pins_6015_test.ts` tests
  still fail with the validator broken. Optional: the different-file test
  asserts only the problem count.

## Test Plan

- New `worker/deno/tests/node_runtime_self_6015_test.ts`, 11 tests:
  - `VibeCoder workflows assert the effective Node runtime after setup-node`
    reads every workflow under `.github/workflows/`, with a positive control
    that at least one setup-node step exists.
  - `VibeCoder .node-version is a patched release under the fleet Node policy`
    runs `assessNodeVersion` on the real file. It is expected green on base,
    since #6016 already set 24.24.0, and pins that state.
  - Validator cases for a `node-version-file` step. Accepted: the single-line
    assert and a named `run: |` block. Rejected with an exact message: a missing
    assert, no exact selection, `if: false`, `continue-on-error`,
    `shell: python {0}`, and a mixed-case setup-node step with no assert. That
    last case also counts one setup-node step. An assert of a different version
    file is checked by its problem count (one).
- New support module `worker/deno/tests/support/node_runtime_assert.ts`
  (`setupNodeRuntimeAssertProblems`, `countSetupNodeSteps`).
- Edited `worker/deno/tests/node_runtime_pins_6015_test.ts`: the file-local
  `setupNodeStepsLackingRuntimeAssert` keeps its `26.15.1` pin check. Its inline
  next-step check (`!== ASSERT_RUN`) is replaced by the shared validator, which
  is now stricter: allowlisted keys and a case-insensitive match. No test
  assertion or expected count changed.
  `rejects a setup-node step without the
  assert` (1),
  `rejects an assert naming a different version` (1),
  `accepts a
  step followed by the assert` ([]) and the rendered-template test
  (4 steps, no problems) still pass, and each still fails with the validator
  broken.
- New `worker/deno/lib/setup_node_step.ts` holds `isSetupNodeStep`, moved there
  so the test support module does not depend on the scanner's base version.
  Edited `worker/deno/lib/node_runtime_pin_scanner.ts`: `collectSteps` now calls
  it, with the same condition as before. The scanner suites below pass
  unchanged.
- Corpus run over this repository's workflow files. One file has setup-node. On
  base the validator reports it (`markdown-lint.yml`, a true positive); at head
  it reports nothing. The rendered templates have 4 setup-node steps and 0
  problems. That gives 0 false positives and 0 false negatives. The archive
  corpora do not apply, because the validator reads workflow YAML only.
- Red against base: shown under Evidence.
- At code head `869acb83`, from `worker/deno`:
  - `deno test -A --no-check` over `tests/node_runtime_self_6015_test.ts`,
    `tests/node_runtime_pins_6015_test.ts`,
    `tests/workflow_file_checks_test.ts`, `tests/changed_workflow_gate_test.ts`,
    `tests/workflow_template_audit_conformance_test.ts`,
    `tests/github_actions_audit_template_test.ts` and
    `tests/workflow_hardening_test.ts` gave 221 passed, 0 failed.
  - The two 6015 files alone, after the red-on-base restore, gave 38 passed, 0
    failed.
- At commit `12d8241b`, before the review fix, a run over the tests that read
  `markdown-lint.yml` gave 322 passed, 0 failed: `ci_container_parity_6017`,
  `issue_3642_ci_install_pin`, `issue_3332_markdown_lint_pr_only`,
  `masked_instructions`, `workflow_auditor`, `workflow_definitions` and others.
  `actionlint` on `markdown-lint.yml` exited 0.
- Full `./quality.sh < /dev/null` at code head `2cb4e37f`:
  `Result: PASSED (with skipped checks)`. The gate skipped config integration
  and checkov by default.

## Merge verification

- CI on the head: pending.
- Code review: pending.

## Not done in this run

- No fleet repository was remediated, and no per-repo PR or issue was opened.
  This run's writes reach only VibeCoder, and the 5h2c audit findings have not
  been filed yet. Node versions on fresh runs in those repositories are not yet
  verified.
- The 29 further fleet steps and the four `"22"` selections were not re-checked.
  Their rows come from PR #6023's inventory of 18 December.
- The new assert step has not run in CI yet; it first runs on this PR.
- Runtimes embedded in actions (`runs.using`) and the GRQ workflow that has no
  setup-node step stay outside setup-node's reach.
