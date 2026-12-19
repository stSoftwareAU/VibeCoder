## Summary

Generated fleet workflows no longer select Node through the floating `lts/*`
alias. They pin Node 26.15.1, the JSON.parse advisory's fixed version, and the
next step fails the job unless `node --version` matches the pin. A new
`node-runtime-pins` file-scoped check flags every `actions/setup-node` step that
does not pin an exact Node release at or above its line's patched floor. It runs
in the provisioned-template conformance test, in the pre-PR changed-workflow
gate and as github-actions-audit pre-filer 5h2c. The pre-filer is how each
affected fleet repository gets its own remediation finding. Affected
repositories are not remediated yet, and VibeCoder's own `.node-version` pin
belongs to #6016. Part of #6015.

## Spec

### Intent and Rationale

- `lts/*` resolves to whatever Node the runner's tool cache holds. Recent fleet
  CI logs show it installing 26.13.1 and 26.15.0, both affected. An exact pin
  plus a runtime assertion removes the floating selection.
- One owner for the rule: `worker/deno/lib/node_runtime_policy.ts`
  (`NODE_RUNTIME_LINES`, `FLEET_NODE_VERSION`, `assessNodeVersion`). The
  generator (`SETUP_NODE_STEPS` in `workflow_definitions.ts`) and the scanner
  (`node_runtime_pin_scanner.ts`) both read it. No other copy of the floors
  exists in code, and the prompt and docs name the module instead of restating
  the numbers.
- The audit pre-filer carries the rollout. Each repository gets its own finding
  and its own per-repo PR, under the per-repo isolation rule, rather than a
  cross-repo push this run cannot make: its `gh` writes reach only VibeCoder.

### Essential Design Decisions

- Generated workflows pin the 26 line, not 24, because `lts/*` already ran them
  on 26.x (observed in CI). Pinning 24 would be a silent downgrade. A repo that
  intentionally runs Node 24 or 22 is accepted at 24.24.0+ / 22.24.0+ and is
  never moved to 26: the finding's suggested fix says so.
- The check fails closed. A `${{ }}` expression, a matrix it cannot read
  (including `include:` entries), a step with no version and a
  `node-version-file` are all findings in the purely file-scoped callers
  (template conformance, changed-workflow gate), which cannot read the file and
  report it as unverifiable. The audit pre-filer (5h2c) runs inside the
  checkout, so it reads the named file (`readRepoTextFile`, which refuses
  absolute and `..` paths and, through `readConfinedTextFile`, a file that
  resolves through a symlink outside the checkout or is over 64 KiB) and judges
  a plain version file by its content through `assessNodeVersion`: a patched
  `.node-version` files nothing, and a finding names the value read when the
  file is missing, unreadable, not a plain exact version, or below its line's
  floor (verifier finding; tests
  `scanNodeRuntimePins - a patched node-version-file passes when the file is read`,
  `... a vulnerable, missing or non-plain node-version-file is reported naming the value`,
  `runTask - node-runtime pre-filer reads the checkout's node-version-file`
  (patched, vulnerable, missing, driven through the real reader on a temporary
  checkout) and `... refuses a node-version-file symlinked outside the checkout`
  and `readRepoTextFile - confines reads to the checkout`, from PR #6023
  review). The prompt names the existing exception: this repository's own
  workflows keep reading `.node-version`, as
  `worker/deno/tests/workflow_hardening_test.ts` requires. The changed-workflow
  gate is baseline-diffed, so that existing step does not block an unrelated PR.
- Scope: setup-node's installed runtime only. The Node a JavaScript action's
  `runs.using` embeds ships with the GitHub runner and cannot be pinned from
  workflow YAML. The finding text says so, and no action pin was changed.
- 26.15.1 is the advisory's named fixed version, so the release-age window does
  not hold it (SECURITY.md, Issue #5878). It was published 2026-12-17T15:17Z and
  also clears the one-day window.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@07adc3cef587 — since
  2026-12-18T21:39:53Z (issue opened). The worker's check was unverified. I
  listed the commits myself with
  `gh api
  "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=2026-12-18T21:39:53Z&path=…"`
  for `worker/deno/lib/workflow_definitions.ts` and `INTENT.md`: none.
  Classification: **actionable**.
- `nodejs.org` returned HTTP 403 from the container. The release list (26.15.1
  on 2026-12-17; 26.15.0, 24.24.0 and 22.24.0 on 2026-12-09) came from
  `gh api repos/nodejs/node/releases`.
- `gh run view --log` was refused (Forbidden). Versions were read from job logs
  via `gh api repos/stSoftwareAU/<repo>/actions/jobs/<id>/logs`, each from a
  "Found in cache @ /opt/hostedtoolcache/node/<ver>" line.
- VibeCoder's container `NODE_VERSION` and `.node-version` (both 24.22.1, below
  the 24.24.0 floor) are owned by open issue #6016, which the issue body calls
  "the companion remediation". This PR leaves them unchanged.

## Evidence

Backend and CLI change only; no UI file touched.

```mermaid
flowchart LR
    P["node_runtime_policy.ts<br/>floors + FLEET_NODE_VERSION"] --> G["workflow_definitions.ts<br/>SETUP_NODE_STEPS: pin + assert"]
    P --> S["node_runtime_pin_scanner.ts<br/>scanNodeRuntimePins"]
    S --> T["WORKFLOW_FILE_CHECKS<br/>node-runtime-pins"]
    T --> C["template conformance test"]
    T --> W["changed-workflow gate (pre-PR)"]
    S --> A["github-actions-audit 5h2c<br/>per-repo BP-NODE-RUNTIME finding"]
```

**Original trigger closed.** Before this change, the generator emitted
`node-version: "lts/*"` four times, so every provisioned or repaired workflow
floated onto whatever 26.x the runner cached. Those four sites now render
`SETUP_NODE_STEPS`, which pins `FLEET_NODE_VERSION` and asserts the runtime. A
worker PR that writes a floating, unsupported or below-floor selection back into
a workflow is now reported by the `node-runtime-pins` entry in the
changed-workflow gate. The template conformance test fails if a template
regresses. No equivalent bypass remains in the generator: every setup-node step
in a template comes from the one constant, and
`rendered templates pin the patched Node and assert the runtime` asserts all 4
of them.

**Fleet inventory** (read-only, default branches, 18 December 2026; the version
is OBSERVED from the most recent completed or successful run's job log unless
marked INFERRED):

| Repository and workflow                                                                                         | Selection                                    | Version seen                                                                                 | Verdict                                       |
| --------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------- |
| VibeCoder `markdown-lint.yml`                                                                                   | `node-version-file: .node-version` (24.22.1) | INFERRED 24.22.1 (run 35023114959 log expired, HTTP 410)                                     | below 24.24.0; owned by #6016                 |
| GRQ-AutoTrader `quality.yml`                                                                                    | `lts/*`                                      | 26.13.1 (run 50398249681)                                                                    | floating, affected                            |
| GRQ-AutoTraderBackTesting `markdown-lint.yml`                                                                   | `lts/*`                                      | 26.13.1 (50405150898)                                                                        | floating, affected                            |
| GRQ-validation `a11y.yml`, `markdown-lint.yml`                                                                  | `lts/*`                                      | 26.13.1 (50063310234, 50063309885)                                                           | floating, affected                            |
| GRQ-taxation `markdown-lint.yml`                                                                                | `lts/*`                                      | 26.13.1 (49891384101)                                                                        | floating, affected                            |
| template-rust `markdown-lint.yml`                                                                               | `lts/*`                                      | 26.13.1 (49229309702)                                                                        | floating, affected                            |
| NEAT-AI, NEAT-AI-Rebase `markdown-lint.yml`                                                                     | `lts/*`                                      | 26.15.0 (50364993455, 50300444168)                                                           | floating, affected                            |
| 29 further GRQ-* / NEAT-AI-* `markdown-lint.yml` / `a11y.yml` / `accessibility.yml` steps                       | `lts/*`                                      | 26.13.1 or 26.15.0 observed; GRQ-commodities 24.20.0 (35858886145, 2026-09-23, no later run) | floating, affected                            |
| GRQ-FX-validation `accessibility.yml`, `ci.yml`; NEAT-AI-Discovery `markdown-lint.yml`, `renovate-validate.yml` | `"22"`                                       | 22.23.5, 22.24.0, 22.24.0, 22.23.4                                                           | floating; two runs below 22.24.0              |
| GRQ `markdown-lint.yml`                                                                                         | no setup-node (runner's preinstalled Node)   | not visible in logs                                                                          | out of the check's reach (no setup-node step) |

Of 44 setup-node steps, 41 have an observed version and 3 are inferred. No
composite action and no `node-version` matrix used setup-node. Apart from #6015
and #6016, no open issue or PR in the org addresses a Node version.
GRQ-WorldUncertaintyIndex, GRQ-k8s and NEAT-Integration-Testing run only
gitleaks. 23 GRQ repositories have no workflows, and GRQ-Backtesting is empty.

Provenance numbers in this diff (looked up this run):

- #6015: Security: prevent vulnerable Node.js versions in fleet CI and generated
  workflows.
- #6016: Security: update VibeCoder Node.js 24 runtime and container to patched
  24.24.0 or later (open).
- #5878: Security fixes skip the 24h dependency quarantine; only routine bumps
  wait.
- #4403: cited as the repository's existing label for the `.node-version` rule
  (`.github/workflows/markdown-lint.yml`,
  `worker/deno/tests/workflow_hardening_test.ts`). Its GitHub title, "Add
  measured Apple egress containment before worker claims", does not match that
  rule. The citation follows the existing code, not the title.
- #3239: copied from the sibling pre-filer's existing per-repo isolation
  citation (`semgrep_token_drift_scanner.ts`). Its title, "drift-pins-on-base
  reports 'absent on base' …", does not match either.

Related existing rules checked: the `prompts/issue/prompt.md` list of
file-scoped checks (the new bullet is added there), the Issue #4403
`.node-version` rule in `workflow_hardening_test.ts` (its exception is named in
the new bullet), and SECURITY.md's release-age rule (Issue #5878, which agrees).
Applied to this PR's own diff: the one workflow this repo owns that the rule
flags is `markdown-lint.yml` (`node-version-file`). It is unchanged here and is
the #6016 remediation. The test fixtures that pin Node use `26.15.1` or
`24.24.0`.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Deterministic tests for affected 26.15.0 and older 26.x, patched
  26.15.1+, unsupported versions, floating aliases and deliberately selected
  patched supported releases. Exercise actual workflow rendering and validation,
  not just a comparison helper; test tool-cache resolution or assert the
  effective runtime before inputs are processed. — evidence:
  `worker/deno/tests/node_runtime_pins_6015_test.ts::node-runtime-pins - flags unsupported and older 26.x pins in a workflow`,
  `worker/deno/tests/node_runtime_pins_6015_test.ts::rendered templates pin the patched Node and assert the runtime`,
  `worker/deno/tests/node_runtime_pins_6015_test.ts::runtime-assert validator rejects a setup-node step without the assert`,
  `worker/deno/tests/node_runtime_pins_6015_test.ts::node-runtime-pins - leaves compliant pins alone`
  — reviewer: partial — reason: the reviewer's gap (unsupported lines and older
  26.x tested only through `assessNodeVersion`) was fixed after review by the
  workflow-validation test named first. The runtime assertion is rendered into
  every generated setup-node step and checked by a validator with negative
  cases.
- **missing** — Affected repositories have either a merged safe workflow fix or
  an explicitly linked remediation PR/issue with tracked rollout; report which
  CI versions were observed versus inferred. Verify Node version on fresh
  workflow runs and keep default branches green. — reviewer: missing — reason:
  external: this run's `gh` writes reach only VibeCoder, so it cannot open
  per-repo PRs or issues. Once this PR merges and deploys, the
  github-actions-audit idle task's pre-filer 5h2c files one `BP-NODE-RUNTIME-…`
  finding in each affected repository, and fresh-run verification follows each
  per-repo fix. VibeCoder's own pin is tracked by open #6016. The
  observed-versus-inferred report is in Evidence.
- **partial** — All tests and CI pass. No live credentials or production data
  required. No changes to trading policy. — evidence: full `./quality.sh` passed
  at `1fb59c61a1`, and a targeted run of 8 files gave 280 passed, 0 failed; no
  credentials, production data or trading code in the diff — reviewer: partial —
  reason: CI not yet verified — remaining: merge-verification-only
- **unrequested** — the check also reports a `node-version-file`, a non-matrix
  `${{ }}` expression and a step with no version, at `severity:high` — reviewer:
  unrequested — reason: kept on purpose. The repository's gate-over-text
  standard requires input the check cannot read to fail closed, never to pass
  clean, and each of these can select an unpatched runtime.
- **unrequested** — the hostile-input (catastrophic backtracking) cases in
  `worker/deno/tests/node_runtime_pins_6015_test.ts::node-runtime-pins - hostile whitespace cannot cause backtracking`
  — reviewer: unrequested — reason: the repository's standards require one
  hostile case per regex that runs on untrusted text (workflow YAML from other
  repositories).

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — two rules left disagreeing: `node-version-file` became a
  finding while the Issue #4403 test requires this repository's workflows to
  read `.node-version` — evidence: `prompts/issue/prompt.md:828` — reason: fixed
  in this diff (the bullet now names the #4403 exception, and the
  changed-workflow gate is baseline-diffed, so the existing step never blocks a
  PR)
- **violation** — gate-over-text corpus run missing, and this repository's own
  workflow runs a Node below the declared floor — evidence:
  `.github/workflows/markdown-lint.yml:54` — reason: pre-existing, filed #6016
  (the corpus counts are now recorded in the Test Plan; the 24.22.1 pin predates
  this diff and is #6016's remediation)
- **violation** — a matrix `include:` entry or an empty matrix list let a
  floating Node pass with no finding — evidence:
  `worker/deno/lib/node_runtime_pin_scanner.ts:160` — reason: fixed in this diff
  (include values are read; an empty, non-list or non-scalar matrix is
  unverifiable; tests
  `node-runtime-pins - flags a floating value added by matrix include` and
  `node-runtime-pins - flags an empty matrix list`)
- **violation** — the rendered `Assert Node runtime` step had no validator with
  a negative test — evidence: `worker/deno/lib/workflow_definitions.ts:125` —
  reason: fixed in this diff (`setupNodeStepsLackingRuntimeAssert` in
  `worker/deno/tests/node_runtime_pins_6015_test.ts` validates every rendered
  template, with rejecting cases for a missing assert and a wrong version)
- **violation** — PR summary absent at review time — evidence:
  `docs/archive/pr-summaries/pr-summary-6015.md:1` — reason: fixed in this diff
  (this file)
- **clean** — one owner for the version rule (`assessNodeVersion`), used by the
  scanner, the check table and the audit template; literal expected values;
  negative cases with allowed controls; fail-loud handling (the empty `catch {}`
  the first draft had was removed before review); anchored bounded regexes;
  Australian English; docs counts updated (`docs/EXTENDING.md` now says twelve
  pre-filers, fourteen ids); and "Check where you insert" and the
  documentation-drift rules checked as review-enforced rules.

## Test Plan

- New: `worker/deno/tests/node_runtime_pins_6015_test.ts`, 25 tests:
  - `assessNodeVersion` verdicts: vulnerable 26.x, patched releases per line,
    unsupported lines, floating aliases.
  - The `node-runtime-pins` check through `WORKFLOW_FILE_CHECKS`. Every flagged
    case asserts the value and its cause: quoted and re-wrapped `lts/*`, a YAML
    number, 26.15.0, a version list, matrix list and `include:`, an empty
    matrix, an expression, `node-version-file`, no `with`, odd YAML shapes, a
    composite action, unparseable YAML, unsupported and older 26.x. The
    look-alikes that must not fire are `setup-python`, `lts/*` inside a `run:`
    script, a YAML comment, and exact patched pins.
  - Hostile-input cases.
  - The rendered-template pin and runtime-assert validator, with negative cases.
- Red against base: with `worker/deno/lib/workflow_definitions.ts` restored to
  `07adc3cef5` and the new modules kept,
  `worker/deno/tests/node_runtime_pins_6015_test.ts::rendered templates pin the patched Node and assert the runtime`
  failed (18 passed, 1 failed). With every changed non-test file restored to
  base, the test file cannot import the new modules and fails. It passes at the
  head.
- Edited existing tests, all additive (no assertion removed):
  - `worker/deno/tests/workflow_template_audit_conformance_test.ts`:
    `node-runtime-pins` added to `EXPECTED_CHECK_IDS` and to the header list.
  - `worker/deno/tests/workflow_file_checks_test.ts` and
    `worker/deno/tests/changed_workflow_gate_test.ts`: a `node-runtime-pins`
    fixture or seed row each, so their every-family loops cover the new check.
  - `worker/deno/tests/github_actions_audit_template_test.ts`: new `runTask`
    tests drive the production audit path. A floating `lts/*` step files the
    finding and a 26.15.1 control files nothing. A `node-version-file` is read
    through the real reader from a temporary checkout (patched files nothing;
    vulnerable and missing each file one finding naming `.node-version`), and a
    `.node-version` symlinked outside the checkout files an "unreadable" finding
    without the outside content, whether that content is a clean version or a
    secret. `readRepoTextFile - confines reads to the checkout` has an
    in-repository control plus `..`, absolute, file-symlink, directory-symlink
    and missing-then-`..` refusals. The Issue #5051 stale-lockfile test's
    fixture step gained `node-version: '26.15.1'` so it stays about the
    lockfile. Its assertions are unchanged, and it still goes red without the
    #5051 code because `setup-node@v4` stays tag-pinned and unlocked.
  - Red on the earlier head (`df1cf3a5cf`, before the review fix): the two
    symlink `runTask` tests and the `readRepoTextFile` confinement test fail
    there and pass now.
- Corpus run of `scanNodeRuntimePins` over this repository's 16 workflow files
  (identical on base and head; no workflow changed): 1 finding,
  `.github/workflows/markdown-lint.yml:50` (`node-version-file`), a true
  positive (the file holds 24.22.1, #6016). 0 false positives, 0 false
  negatives. Rendered templates: 4 setup-node steps, 0 findings.
- Final head (`dae244b1ae`): `deno test -A` over
  `tests/node_runtime_pins_6015_test.ts`, `tests/workflow_file_checks_test.ts`,
  `tests/changed_workflow_gate_test.ts`,
  `tests/workflow_template_audit_conformance_test.ts`,
  `tests/github_actions_audit_template_test.ts`,
  `tests/issue_prompt_workflow_files_test.ts`,
  `tests/workflow_definitions_test.ts` and `tests/workflow_hardening_test.ts`:
  288 passed, 0 failed (re-run after the PR #6023 review fix; the count rose
  with the new `node-version-file` tests). `deno task check:manifests`: 852
  passed, 0 failed (run before that fix).
- Full `./quality.sh < /dev/null` at `1fb59c61a1` (before the PR #6023 review
  fix to `readRepoTextFile` and its tests; not re-run since):
  `Result: PASSED (with skipped checks)`. The gate itself skipped config
  integration and checkov.

## Merge verification

- CI on the head: pending.
- Code review: pending.

## Not done in this run

- No per-repository PR or issue was opened (this run's writes reach only
  VibeCoder). The audit pre-filer files them after deployment, and Node versions
  on fresh runs are not yet verified.
- VibeCoder's own `.node-version` and container pin stay at 24.22.1 under #6016.
- A workflow that runs Node without setup-node (GRQ `markdown-lint.yml`) cannot
  be pinned by this check.
- Action-embedded runtimes (`runs.using`) were not changed.
