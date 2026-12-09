# PR Summary — Issue #5717: fleet npm-audit template fails only on new advisory exposure

## Summary

On a pull request, the fleet `npm-audit` workflow template
(`worker/deno/lib/workflow_definitions.ts`, spec `npmAudit`) used to run a plain
`npm audit --audit-level=high`. That had three effects:

- It failed every pull request on advisory exposure the base branch already had.
- It let new low and moderate exposure through.
- It could not tell a registry error from findings.

The owner's 3 December clarification makes non-regression qualification
mandatory: an unchanged base exposure passes, and new or increased exposure, or
an unknown scan result, fails. The Cargo template already worked that way. The
npm template had not been changed.

This PR changes the npm template:

- **Base checkout.** On a pull request it checks out the base commit into
  `base/`, read-only and with `persist-credentials: false`.
- **Fresh scans.** It scans the candidate `package-lock.json`, and the base one
  when it exists, with `npm audit --json --package-lock-only --audit-level=low`.
- **Exposure key.** Each finding is keyed on GHSA id, package, the version the
  lockfile records, the install location, the scope (`prod` or `dev`, from the
  lockfile's `dev`/`devOptional` flags) and each package that reaches that
  install location, directly or transitively (every ancestor up to the root). A production package is keyed in both scopes, so a demotion
  to development is reduced exposure and a promotion is new exposure. Each
  package npm reports as exposed through a vulnerable dependency gets its own
  key.
- **Verdict.** The pull request fails on any key the base lacks, at any
  severity. Unchanged exposure passes, and the step summary lists it as existing
  exposure (not a clean scan).
- **Fails closed** on each of these:
  - a scan exit other than 0 or 1;
  - npm's error JSON from a registry failure;
  - exit 1 with no listed vulnerability;
  - a finding with no install location, or with an empty `via` (no advisory);
  - a finding at an install location no lockfile dependent resolves to;
  - a finding whose version the lockfile does not record (including
    `lockfileVersion` 1);
  - a lockfile without a `package.json`. Without this guard npm would audit the
    candidate in place of the base.
- **Scheduled run** is unchanged: `npm audit --audit-level=high`.

The verdict block (the `comm` comparison, the step summary and the failure) was
a copy in the Cargo template. It now has one owner, `nonRegressionVerdict`,
which both templates call. The Cargo template's rendered YAML is byte-for-byte
unchanged.

It also changes the secret-scanning config: `.github/gitleaks.toml` gains two
exact-line regex exceptions for the historical advisory constants, for the
reason given under Test Plan. There is no path allowlist.

Several criteria remain partial (see below). Part of #5717.

## Spec

### Intent and Rationale

- This brings the npm fleet pattern onto the non-regression rule that
  `advisory-qualify` and the Cargo template already follow, so an unrelated npm
  pull request is no longer held by exposure the base branch already had. The
  approach extends the existing template and does not add a new one.
- The scan reads only the lockfile (`--package-lock-only`), so the base and the
  candidate are audited the same way and no base install is needed.

### Essential Design Decisions

- **Exposure is keyed on the dependency graph, not only the install
  location.** The review of the first push showed a key of version and node
  passes a vulnerable package promoted from `devDependencies` to `dependencies`,
  or given a new dependent, as unchanged, and the second review showed that
  keying only the immediate dependents still passes a new package above an
  existing dependent (root -> feature -> consumer -> minimist). The key
  therefore adds the scope and every ancestor, resolved from the lockfile's
  `packages` map by Node's lookup up the `node_modules` tree and followed
  upward until no new package is found, so cycles end
  (`NPM_AUDIT_KEYS_JQ`). A graph the lockfile cannot establish (no version, or
  no dependent reaches the node) fails closed. A dependent that resolves to a
  different nested copy is not a path to this one. Removing a path only drops
  keys, so it is reduced exposure.
  A dependent's own scope is taken from the node's `dev` flag, which npm
  computes over the whole graph.
- **Unchanged exposure passes even when npm reports `fixAvailable`.** The
  canonical owner defines a `TrackedRisk` as "either no suitable fix exists, or
  a suitable fix exists but policy defines no remediation deadline, so it is not
  due" (`worker/deno/lib/advisory_lifecycle.ts:79-81`). The template follows
  that rule. It judges neither minimum age nor fix suitability.
- **The template gains no `track` job.** npm exposure is therefore not filed as
  a tracking issue by the template, and criterion 2 stays partial for npm.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@25a47e0cbeb3 — since
  2026-12-01T18:58:25Z (issue opened) — 7 overlapping, 0 cited by an owner, 3
  delivered by this issue — INCOMPLETE. **Classification: partially
  superseded.**
  - #5765, #5805 and #5886 (this issue) delivered earlier parts.
  - #5752 and #5755 (Issue #5751) moved minimum age to selection time.
  - The listed `CODING-STANDARDS.md` commits do not touch the npm template.
  - The record checked neither `worker/deno/commands/notify_audit_failure.ts`
    nor `worker/deno/lib/quarantine_exemption.ts`; this diff touches neither.
  - No listed commit contradicts this change.
- All the `*.audit.json` fixtures and `registry_error.json` are verbatim output
  of `npm audit --json --package-lock-only` runs, captured in this run with npm
  12.2.1 against lockfiles made by
  `npm install --package-lock-only --ignore-scripts`.
  - `registry_error.json` came from a run against an unreachable registry. That
    run exited 1 and printed `{"message", "error"}` with no
    `auditReportVersion`.
  - The fake `npm` in the test mirrors npm's documented contract
    (<https://docs.npmjs.com/cli/v10/commands/npm-audit>).
- No owner comment sets a numerical remediation deadline, so none is added.

## Evidence

Backend template, test and docs change only; no UI files.

```mermaid
flowchart TD
    PR[pull request] --> C["npm audit --json --package-lock-only<br/>candidate"]
    PR --> B["npm audit --json --package-lock-only<br/>base (if base has a lockfile)"]
    C --> V{readable report?<br/>versions in lockfile?}
    B --> V
    V -->|no| F1["fail closed (::error:: naming the cause)"]
    V -->|yes| K["keys: GHSA package@version at node (scope) from ancestor<br/>package@version at node via dep (scope) from ancestor"]
    K --> D{"nonRegressionVerdict:<br/>keys the base lacks?"}
    D -->|none| P["pass; unchanged keys listed as existing exposure"]
    D -->|some| F2["fail, naming only the new keys"]
```

- I ran `worker/deno/tests/npm_audit_template_5717_test.ts` against main's
  `workflow_definitions.ts`, keeping the test, and it failed
  (`FAILED | 0 passed | 15 failed`) on the first push's 15 tests. At head the
  file passes 22 of 22.
- Mutation checks: removing `(.nodes | length > 0)` made "a finding with no node
  fails closed" fail, and removing `(.via | length > 0)` makes "a finding with an
  empty via fails closed" fail. Both clauses are in place.
- The review's exposure cases are covered by behavioural tests:
  `npm_audit_template_5717_test.ts::promoting a vulnerable package from development to production fails`,
  `::a new dependent of an already-installed vulnerable package fails` and
  `::a new path above an existing dependent of a vulnerable package fails`. Each
  has unchanged-graph and reduced-exposure passing controls.
- The executor rendered the `cargo-audit` and `npm-audit` templates before and
  after the `nonRegressionVerdict` extraction. Both renders are identical.
- Issue numbers this diff adds as provenance: #5717 (this issue).

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Use complete inventories and fresh advisory data on every
  release-bound non-draft PR (unchanged lockfiles included). Migrate VibeCoder's
  own audit workflow and reusable fleet patterns — evidence:
  `worker/deno/tests/npm_audit_template_5717_test.ts`,
  `worker/deno/lib/workflow_definitions.ts` — reviewer: partial — reason:
  - npm now gets a fresh structured scan of base and candidate that fails
    closed.
  - Still outstanding:
    - the template audits only the root `package-lock.json`, not nested
      lockfiles;
    - its scheduled run stays at `--audit-level=high`;
    - there is no Deno fleet audit template.
- **partial** — File/reconcile one deduplicated issue per canonical upstream
  advisory and affected dependency in each affected repo — evidence:
  `worker/deno/lib/advisory_track.ts` (earlier PRs) — reviewer: partial —
  reason: tracking exists for OSV/Deno and the Cargo template's `track` job.
  Still outstanding:
  - the npm template has no `track` job;
  - the Dependabot feed still files its own `alert-feed` issues.
- **partial** — No available fix: report and create/update tracked issue, keep
  it open, defer repair execution with a recheck date — evidence:
  `worker/deno/tests/advisory_lifecycle_test.ts` (earlier PRs) — reviewer:
  partial — reason: defer, promote and close-on-fresh-evidence exist for OSV and
  Cargo only, not for npm fleet repositories.
- **partial** — Tests: repeated observations dedup, cross-feed aliases,
  unfixable finding passes advisory qualification but files issue — evidence:
  `worker/deno/tests/npm_audit_template_5717_test.ts` — reviewer: partial —
  reason: npm non-regression, malformed and empty-feed tests are added. There is
  still no demonstration on VibeCoder or on a representative Deno/Rust fleet
  repository.
- **partial** — A published patched version is not necessarily a suitable fix —
  evidence: `worker/deno/tests/advisory_fix_suitability_test.ts` (earlier PRs) —
  reviewer: partial — reason: suitability is judged for Deno and Cargo. The npm
  template judges neither fix suitability nor minimum age, so a too-young newly
  introduced npm version is not failed.
- **missing** — First reconcile the standards and agree any numerical
  remediation deadlines with the owner — reviewer: missing — reason: no owner
  comment sets a numerical deadline, and none is invented. Per the reviewer,
  `CODING-STANDARDS.md` states only the qualification rule, not a remediation
  policy.
- **partial** — Non-regression qualification is mandatory, not merely a
  recommendation — evidence:
  `worker/deno/tests/npm_audit_template_5717_test.ts::unchanged exposure passes as existing exposure`,
  `worker/deno/tests/npm_audit_template_5717_test.ts::increased exposure fails naming only the new advisories`
  — reviewer: partial — reason:
  - Now met for npm, Deno and Cargo pull-request gates.
  - Still outstanding:
    - npm does not fail a too-young newly introduced version;
    - "unrelated PRs merge while the issue stays open" is not demonstrated on a
      fleet repository.
- **partial** — Superseding owner clarification — 9 December 2026 (#5878) —
  evidence: `worker/deno/lib/quarantine_exemption.ts` (earlier PRs) — reviewer:
  partial — reason: the exemption is reused in VibeCoder's own commands. The
  Deno native-resolver young-fix limitation the clarification names is not
  addressed.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — DRY: one owner per rule; the non-regression verdict block was
  copied from the Cargo template — evidence:
  `worker/deno/lib/workflow_definitions.ts` — reason: fixed in this diff, by
  extracting `nonRegressionVerdict`, which both templates call (renders
  unchanged).
- **violation** — A stub mirrors the real callee's contract; the fake `npm`
  named no source — evidence:
  `worker/deno/tests/npm_audit_template_5717_test.ts` — reason: fixed in this
  diff. The header now links npm's `npm audit` documentation and states that the
  fixtures are verbatim npm 12.2.1 output.
- **violation** — The earlier summary for this issue contradicted the change —
  evidence: `docs/archive/pr-summaries/pr-summary-5717.md` — reason: fixed in
  this diff, which replaces the summary.
- **clean** — Areas the reviewer checked and found compliant:
  - Australian English;
  - fail loud (`set -euo pipefail`, explicit checks inside command
    substitutions, `::error::` naming the cause);
  - least privilege (`contents: read`, base checkout without credentials, no
    `pull_request_target`);
  - each refusal test asserts its specific cause, with positive controls;
  - temp directories via `Deno.makeTempDir`;
  - no GNU-only shell forms;
  - discriminating fixtures;
  - no persisted-shape change;
  - no hidden files staged.
- **Departure from the reviewer:** it also raised that unchanged exposure with
  `fixAvailable` passes untracked (`worker/deno/lib/workflow_definitions.ts`). I
  did not treat that as a breach. The canonical qualification owner passes
  unchanged exposure with a suitable fix because policy defines no deadline
  (`worker/deno/lib/advisory_lifecycle.ts:79-81`), and the template follows it.
  The missing npm `track` job is recorded as partial under criterion 2.

## Test Plan

- New `worker/deno/tests/npm_audit_template_5717_test.ts` (22 tests). It runs
  the rendered "Audit dependencies" step under bash with a fake `npm`, fed by
  real fixtures in `worker/deno/tests/fixtures/npm_audit/`. The tests cover:
  - unchanged, new, increased and reduced exposure;
  - a new dependent through a vulnerable dependency, with a same-dependent
    positive control;
  - a new version of an affected package;
  - promotion from development to production (fails), with demotion and
    unchanged-development controls (pass);
  - a new dependent of an already-installed vulnerable package (fails), with
    unchanged and dropped-dependent controls (pass);
  - a new package above an existing dependent of a vulnerable package (fails),
    with unchanged-graph and removed-path controls (pass);
  - a dependent that resolves to a different nested copy (passes);
  - a finding at a node no dependent reaches (fails closed);
  - a finding with an empty `via` (fails closed, against a clean report that
    passes);
  - no base lockfile;
  - a registry error on either side;
  - exit 1 with no vulnerabilities, and exit 3;
  - a node missing from the lockfile, a finding with no node, and no candidate
    lockfile;
  - a base lockfile without `package.json`, with a positive control;
  - the unchanged scheduled run;
  - the read-only base checkout.
- No existing test was edited.
  `worker/deno/tests/cargo_audit_template_5717_test.ts` still passes unchanged
  after the `nonRegressionVerdict` extraction. The verdict wording
  "package version, install location, scope and dependency path" replaces
  "package version and install location" in the npm step summary, and the
  first-push test constant that quotes it was updated in step; that test is this
  PR's own, so no base behaviour is replaced.
- At head:
  `deno test -A tests/npm_audit_template_5717_test.ts tests/cargo_audit_template_5717_test.ts tests/audit_template_ready_for_review_5717_test.ts tests/workflow_definitions_test.ts tests/workflow_template_audit_conformance_test.ts tests/issue_4683_cargo_install_pins_test.ts`
  gave `ok | 168 passed | 0 failed`. `deno lint`, `deno fmt --check` and
  `deno check .` pass.
- **Secret-scanning config change.** This PR changes `.github/gitleaks.toml`. It
  appends #5717 to the top-level allowlist description and adds two regex
  exceptions to the existing `[allowlist]`, each matching only one exact
  declaration (`const MINIMIST_KEY =` followed by its advisory string, and
  `const LODASH_KEY = ...`) in commit 25080d4adc, which is in the PR range.
  - Why: that commit carries `MINIMIST_KEY` and `LODASH_KEY`, each holding a
    public GHSA id, `package@version` and an install path, not a credential.
    gitleaks flags both as `generic-api-key` on name and entropy alone. At head
    the constants are named `*_EXPOSURE` and nothing in the tree is flagged, but
    the range scan still reads 25080d4adc.
  - There is no path allowlist: the whole-file exception from the first push is
    removed, so other values in the test file stay scanned.
- `gitleaks git --config .github/gitleaks.toml --log-opts=main..HEAD` (gitleaks
  8.30.1) at the working tree: `no leaks found`. Without the two regexes it
  reports 2 leaks, both `generic-api-key` in 25080d4adc at
  `worker/deno/tests/npm_audit_template_5717_test.ts:167` and `:169`. Control: a
  commit adding a synthetic `ghp_` token to that same test file, scanned with
  this config, still reports `leaks found: 1`.
- `./quality.sh` was not re-run as a whole after this round; the checks above
  were run individually.
