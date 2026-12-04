## Summary

The worker's `bump-deps.sh` phase now uses the repository's own configured
minimum release age, not only the fleet's 24h default. The window exported to
the script as `VIBE_BUMP_QUARANTINE_HOURS`, and checked by the worker's
release-age audit, is the fleet floor raised to the repo's
`minimumDependencyAge` from its root `deno.json` (else `deno.jsonc`), rounded up
to whole hours. A shorter configured age never lowers the floor. When that file
cannot be read or parsed, or the age is unrecognised, the window is unknown. The
bump then fails closed: the script never runs and the outcome is
`rejected_by_quarantine`, with a reason naming the file and the problem. A
too-young version's rejection reason now states its
`earliest eligibility <ISO time>`, the phrase the CI recheck parser already
reads. The docs (`SECURITY.md`, `DESIGN-PRINCIPLES.md`, `docs/DEPLOYMENT.md`,
`docs/INTERNALS.md`, `docs/TROUBLESHOOTING.md`) describe the new window.

This builds on #5755 and #5752, which already merged. Native parent and
transitive selection, per-dependency incident state and the remaining test
matrix are still open. Part of #5751.

## Spec

### Intent and Rationale

- The issue says "Use configured age, not hard-coded universal 24h". The bump
  phase audited every repo at the fleet floor, so a repo configured for `P7D`
  could take a two-day-old release. Raising the window to the configured age
  stops that without adding a second resolver. The repo's own script still
  selects versions, and the worker verifies the result.
- "Never lower the age": a configured age shorter than the fleet floor is
  ignored, so a repo setting cannot loosen the fleet policy.

### Essential Design Decisions

- Only the root `deno.json`/`deno.jsonc` is read, `deno.json` first, matching
  Deno's own precedence. Renovate `minimumReleaseAge`, pnpm and cargo age
  settings are not read yet. That remainder is recorded under criterion 1.
- An unreadable, unparseable or non-object config, or an unrecognised age,
  refuses the bump instead of falling back to the floor. Fail loud: an unknown
  window must not pass as the default window. The refusal reuses
  `rejected_by_quarantine` (no files, script not run), so the existing comment
  and log paths carry it.
- The config's `exclude` list is not applied by the worker audit. Internal
  `@stsoftware/*` packages stay exempt through the audit's existing
  internal-package skip. A repo-specific external exclusion is therefore audited
  at the full window, which is the stricter direction.
- An RFC3339 cutoff retains its timestamp as well as the age it implies at
  run time. The audit enforces that fixed timestamp even if the clock advances
  during the bump.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@139524257b6d — since
  2026-12-02T23:51:20Z (issue opened) — 4 overlapping, 0 cited by an owner, 1
  delivered by this issue. Classification: **partially superseded**. #5752
  (`3d6165ced692`) and this issue's #5755 (`f3bbfe5c4a11`) delivered the
  prompt/standards agreement, the age-only CI classification and the recheck at
  eligibility. #5696, #5760 and #5769 touch the same prompts for other issues
  and contradict nothing here. This PR implements part of the independent
  remainder.
- The `spec-reviewer` and `standards-reviewer` agents failed with HTTP 429
  ("You've reached your Fable limit", requests `req_011ChgHZFGi485AvgAwUxJ4h`
  and `req_011ChgHZUXvHEoybcSrsEcZT`). Both reviews were re-run with the same
  briefs on general-purpose Opus agents.
- `./quality.sh` failed its completeness stage on this branch because of a test
  #5755 added: `workflow_definitions_test.ts` was put in the read-only
  completeness family (see Test Plan). The same lines are on main at
  `139524257b`.

## Evidence

Backend/worker and documentation change; no UI file is touched.

```mermaid
flowchart TD
    A["bump-deps.sh present"] --> B{"root deno.json, else deno.jsonc"}
    B -->|"neither file"| C["window = VIBE_BUMP_QUARANTINE_HOURS"]
    B -->|"minimumDependencyAge readable"| D["window = ceil(max(floor, configured))"]
    B -->|"unreadable / unparseable / unrecognised age"| E["rejected_by_quarantine<br/>script not run"]
    C --> F["run script with the window"]
    D --> F
    F --> G{"age audit of bumped versions"}
    G -->|"all aged"| H["commit bump"]
    G -->|"too young"| I["revert; reason names<br/>earliest eligibility ISO"]
```

Issue numbers cited as provenance in the diff:

- #5751: Enforce dependency minimum age at selection, not by stalling unrelated
  PRs

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Canonical security rule, coding standards, injected guidelines,
  CI-fix and reviewer prompts agree; no automatic quarantine bypass or routine
  waiting for newest release. Use configured age, not hard-coded universal 24h.
  — evidence:
  `worker/deno/tests/bump_deps_test.ts::runBumpDeps enforces configured duration, fleet floor and rounded boundary`,
  `worker/deno/tests/bump_deps_test.ts::runBumpDeps enforces configured duration, fleet floor and rounded boundary`,
  `worker/deno/tests/bump_deps_phase_test.ts::createBumpDepsRuntimeDeps.readConfiguredAge - reads a deno.jsonc object-form age`
  — reviewer: met — reason: I departed from the reviewer's verdict. It noted
  that only Deno's `deno.json`/`deno.jsonc` age is read, and that Renovate
  `minimumReleaseAge`, pnpm and cargo age settings still use the fleet floor.
  Reading those configured ages is left to do.
- **partial** — Native resolution selects eligible direct and transitive
  versions across Rust, Deno/npm, Actions and other managed ecosystems; retain
  eligible lock graph or roll back optional bumps if necessary. Never downgrade
  into a prohibited advisory or use an unverified/yanked release as a supposed
  fix. Use age-aware repo scripts and deterministic checks; avoid duplicated
  resolver logic. — evidence: `worker/deno/lib/bump_deps.ts` (the repo script
  gets the effective window, and a too-young graph is rolled back) — reviewer:
  partial — reason: no code yet searches for an older eligible parent or
  transitive version, keeps independently qualifying upgrades, or checks yanked
  releases and advisories on a replacement.
- **partial** — Deterministically classify known age-only failures separately
  from unknown registry failure, scanner failures, and real test failures;
  downstream skipped-setup noise must not drive repairs. Reuse one verified
  incident/recheck state per affected dependency/constraint; no repeated model
  calls, PR churn, generic needs-human escalation, or CI reruns while no
  eligible version can change the outcome. Recheck after earliest eligibility or
  material registry/base change. Pure optional bump PRs can be
  withdrawn/recreated later; preserve substantive work. — evidence:
  `worker/deno/tests/bump_age_audit_test.ts::Issue #5751 - a too-young version's reason names its earliest eligibility`
  (the classifier and the eligibility recheck came from #5755) — reviewer:
  partial — reason: there is still no deduplicated per-dependency incident
  state, no recheck on a material registry or base change, and no withdrawal of
  optional bump PRs.
- **partial** — Best-practices/workflow audit finds violations fleet-wide and
  files deduplicated issues; normal reviewed rollout, no direct protected-branch
  edits. Test too-young latest with aged predecessor, transitive/parent
  downgrade, no suitable version/yanked graph, older eligible fix, unknown age,
  different configured ages, threshold crossing, and no repeated paid repair.
  Preserve all quality and security gates. — evidence:
  `worker/deno/tests/bump_deps_test.ts::runBumpDeps refuses unreadable configured age without changing files`,
  `worker/deno/tests/bump_age_audit_test.ts::Issue #5751 - a too-young version's reason names its earliest eligibility`
  (24h and 168h windows) — reviewer: partial — reason: there are still no tests
  for too-young latest with an aged predecessor, a transitive or parent
  downgrade, a yanked graph, or an older eligible fix. Fleet-wide deduplicated
  issue filing is not shown.
- **met** — This issue owns age-selection and retry mechanics; #5717 owns
  advisory qualification and CVE issue lifecycle. — evidence: no file in the
  diff touches advisory qualification or the CVE issue lifecycle — reviewer: met
- **unrequested** — an unreadable or unparseable root `deno.json`/`deno.jsonc`,
  or an unrecognised `minimumDependencyAge`, refuses the bump without running
  the script — reviewer: unrequested — reason: an unknown window must fail loud
  instead of falling back to the shorter fleet floor.
- **unrequested** — an RFC3339 `minimumDependencyAge` cutoff is turned into
  hours of age while retaining the absolute cutoff — reviewer: unrequested —
  reason: Deno accepts that form, and the cutoff must not drift during a bump.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Prose about the PR's own change: the docs said the bump fails
  closed only when `minimumDependencyAge` "is present but cannot be read", but
  an unreadable or unparseable config file triggers it whether or not the key is
  present — evidence: `SECURITY.md`, `docs/TROUBLESHOOTING.md`,
  `worker/deno/lib/bump_deps.ts` — reason: fixed in this diff (74bb6e7376: the
  docs now name the real trigger)
- **clean** — Australian English; check where you insert (the new helpers and
  paragraphs sit outside other items' doc comments); tests don't inherit host
  state (`Deno.makeTempDir`, injected clock); fail loud (the read error and
  parse message are quoted); adding a member owes a docs change
  (`readConfiguredAge` and the new `rejected_by_quarantine` use are documented);
  DRY (`parseMinimumDependencyAgeHours` and `stripJsonc` reused,
  `effectiveQuarantineHours` owns the window rule); no dummy or "how" tests. The
  optional notes were also fixed in 74bb6e7376: the "reverted or refused"
  symptom, the `VIBE_BUMP_QUARANTINE_HOURS` floor wording, the
  `docs/INTERNALS.md` caveat and the quoted parse error.

## Test Plan

- `worker/deno/tests/deno_minimum_dependency_age_test.ts`: ten new
  `readConfiguredMinimumDependencyAge - …` tests. They cover an absent key, ISO
  duration, object-form age, minutes as a number, JSONC, an RFC3339 cutoff
  (injected clock), invalid JSON, a non-object top level, an unrecognised age
  (quoted), and an object without an age.
- `worker/deno/tests/bump_deps_test.ts`: outcome tests run the real audit
  with fake registry times and a simulated working tree. They verify the
  configured duration, fleet floor, fractional boundary, fixed cutoff across
  different read/audit clocks, absent and invalid configuration, and that
  rejected changes are rolled back rather than committed. The existing
  `effectiveQuarantineHours` test remains. The new tests have not been run
  locally; the updated head must pass CI.
- `worker/deno/tests/bump_deps_phase_test.ts`: production
  `createBumpDepsRuntimeDeps().readConfiguredAge` against a temp directory
  (deno.jsonc object form, `deno.json` precedence, neither file, unparseable).
  The end-to-end
  `workOnIssueBumpDeps - an unreadable configured age refuses the bump and says so`
  checks the status, that the script never ran, and the reworded warning.
- `worker/deno/tests/bump_age_audit_test.ts`: new
  `Issue #5751 - a too-young version's reason names its earliest eligibility`.
  It uses 24h and 168h windows, and an aged version as the negative control. It
  failed against the unfixed `evaluateSpecifierAge` and passes after. The
  `runBumpDeps`/reader tests were first red as type errors (the new members did
  not exist) before the implementation.
- Existing tests edited: `bump_deps_test.ts`, `bump_deps_phase_test.ts` and
  `deno_path_docs_test.ts` fakes only gained `readConfiguredAge` returning
  absent. No assertion was removed or changed.
- `worker/deno/tests/workflow_definitions_test.ts` (#5755's deno-outdated test):
  `'tests/**.bats'` earlier in the file opened a fake block comment for the
  gate's comment stripper (`stripComments`), and the `deno.jsonc` fixture's
  literal `*/` closed it. The test's temp directory and subprocess were
  therefore hidden, and the gate ran the file under `--allow-read --allow-env`.
  There it failed with `NotCapable: Requires write access`. The block-comment
  fixture is kept, but its comment is now spelled with `\u002a` escapes, so the
  source holds no literal comment marker and the runtime string is unchanged. A
  new line-comment case sits beside it. All other assertions are unchanged. The
  file is no longer in the derived completeness family
  (`deriveCompletenessTestFiles` excludes it), and it passes: 73 passed.
  Mutation check: with the template's block-comment branch removed from the
  comment-stripping regex in `lib/workflow_definitions.ts`, the test fails with
  `SyntaxError: Expected property name or '}'`. With the branch restored, it
  passes.
- The touched suites (`software_updates`, `bump_age_audit`, `bump_deps_phase`,
  `bump_deps`, `deno_minimum_dependency_age`, `deno_path_docs`) passed on the
  final code: 147 passed, 0 failed for the four core files after the review
  fixes, and 272 passed for the six before them. `deno lint`, `deno fmt --check`
  (lib, tests) and `deno task check` passed.
- `./quality.sh < /dev/null` on b3a841f2be:
  `Result: PASSED (with skipped
  checks)`. Config integration was skipped.
  Every other stage passed, among them completeness checks (after the fixture
  fix), deno tests (1617s), lint, type check, fmt, markdownlint, mermaid,
  semgrep and gitleaks. Two earlier runs stopped at the `semgrep --version`
  probe, which hit its 10s timeout under host load. Only this summary file
  changed after that commit.
