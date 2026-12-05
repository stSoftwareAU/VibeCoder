# PR Summary — Issue #5717: qualify retention of a yanked crate already on the base

## Summary

For a `Cargo.lock`, the read-only `advisory-qualify` PR gate now looks up every
crates.io crate that the base and the candidate both keep, in the crates.io
sparse index. A failed lookup, or a version the index has no record of, fails
the gate. A retained crate that the index lists as yanked passes only as a
tracked registry finding, and only when all of these hold:

- its `Cargo.lock` checksum is present and the same on the base and the
  candidate, and matches the index (a mismatch with the index fails as possible
  compromise);
- its exposure has not grown (every candidate exposure token is on the base);
- no eligible replacement exists. The versions listing must agree with the
  sparse index on every version and yank flag. Any stable unyanked release,
  newer or older, is a replacement only where the actual Cargo graph allows it
  (below) and it is past the minimum dependency age. An eligible replacement
  fails the gate, naming it; an unreadable or unavailable requirement, feature
  or dependency leaves the release unknown, which also fails.

The tracked line ends with a recheck date. It comes from the lifecycle's own
`recheckFor` rule: the too-young candidate's eligible time, otherwise one
`DEFAULT_REVIEW_INTERVAL_HOURS` (168 hours) after the scan.

This is the owner's 3 December rule for "an existing yanked-only pin". Earlier
PRs #5765, #5782 and #5794 delivered the lifecycle, the tracker, unchanged-
exposure qualification and the introduced-version check. Several criteria are
still partial or missing (see below). Part of #5717.

## Spec

### Intent and Rationale

- A crate both lockfiles keep is not an introduction, so the introduced-version
  check (#5794) never saw it. The owner asks that a yanked pin be retained "only
  with verified exact base identity, evidence of no eligible replacement, and no
  evidence of compromise", with unknown integrity blocking.
- Retention is judged against the crates.io sparse index
  (`worker/deno/lib/crates_sparse_index.ts`), which gives each version's
  checksum and yanked flag. The registry API used for fix suitability gives the
  yanked flag but not the checksum.

### Essential Design Decisions

- **Fail closed.** Every retained crate is looked up, so an index outage fails
  Rust PRs even when no crate is yanked. The owner says "missing/unknown
  registry or scan result … still fails".
- **An eligible replacement fails.** Retention qualifies only with "evidence of
  no eligible replacement" (owner, 3 Dec). The Spec reviewer read "a suitable
  due fix not applied" as allowing a pass here. I kept the owner's narrower
  yanked-pin wording (see the departure note under Acceptance Criteria).
- **Every candidate follows the real Cargo graph.** A lockfile records no
  requirements or features, so neither a downgrade nor an upgrade can be judged
  from it, and the pinned version's major and minor decide nothing. The gate
  reads the inputs where they are stated and keeps "unknown" distinct from
  "excluded" (`cargo_candidate_eligibility.ts`, one owner for newer and older
  candidates alike):
  - the lockfile gives each direct dependent of the retained crate
    (`dependentsByPackage` in `cargo_lock_inventory.ts`: path, crates.io or
    other);
  - a repository crate's request comes from its `Cargo.toml`, passed with the
    new `--manifest` option (`cargo_requirements.ts`; it follows
    `[workspace.dependencies]` inheritance, renamed dependencies, `features` and
    `default-features`, and the package's own `[features]` table, read over one
    or several lines: `dep/feature` reached from the default features is a
    request, while a feature off by default or a weak `dep?/feature` that names
    the retained crate leaves the request unknown);
  - a crates.io dependent's request comes from its sparse-index `deps`
    (dev-dependencies of a published crate are ignored);
  - a release must satisfy every requirement the pinned version satisfies
    (`versionMatchesRequirement` follows Cargo's caret, tilde, exact, comparison
    and wildcard rules), so `=1.6.0` excludes 1.6.1 and `>=1, <3` allows 2.0.0;
  - a release must offer every requested feature (the index's `features` and
    `features2`; an optional dependency counts as its own feature). One that
    does not is excluded whatever its version;
  - a release may need only dependencies the candidate lockfile already meets:
    its non-dev, non-optional dependencies and the optional ones that the
    requested and default features switch on. One it cannot meet is unknown,
    because replacing the crate would then add or move another package;
  - a feature the release asks of a locked dependency (its entry's
    `features = [...]`, or `dep/feature` through its enabled features, weak
    `dep?/feature` only when the dependency is on) must be offered by a locked
    version meeting the requirement, read from that version's index entry
    (fetched by the lockfile's real crate name) and followed through that
    version's own enabled dependencies. The defaults a release's edge keeps
    count as well (another dependent may have turned a locked package's
    defaults off), so a package those defaults switch on that the lockfile
    lacks makes the release unknown. Where a feature is absent the release is
    unknown, not eligible: Cargo would have to move that package. A missing
    entry or feature table is unknown too;
  - the features a crates.io dependent's own `[features]` table asks of the
    retained crate (`dep/feature`, `dep?/feature`) are requested only when that
    dependent's features are active, so they are resolved from the dependent's
    own dependents in the lockfile (their requested features and defaults,
    through the table's chains), recursively. Unrecorded dependents, an
    unreadable request or a cycle leave the release unknown; a dependent whose
    table never names the retained crate needs no such record;
  - a dependent with no manifest, no readable requirement or feature list, a
    git or other registry source, or a failed index lookup, or a release whose
    index entry lacks its dependency list or feature table, makes the release
    unknown, which fails closed with the reason;
  - a release the graph excludes does not block retention. Cargo's own resolver
    is not run, so the check can fail on a replacement the full graph would
    accept (the safe direction, never the reverse). `docs/ADVISORY-LIFECYCLE.md`
    records this limit.
- **One owner per rule.** Each rule below has a single implementation, and every
  path that needs it calls that one:
  - selection: `assessFixSuitability`;
  - compatibility of a retained yanked crate's replacement: `judgeCandidate` in
    `cargo_candidate_eligibility.ts`; the OSV fix path keeps its own
    `fixCandidateCompatible` in `osv_advisory_scan.ts`, which retention no
    longer calls, so it is no longer exported;
  - the exposure subset test: `exposureNotIncreased` in `advisory_lifecycle.ts`;
  - the recheck date: `recheckFor` and `DEFAULT_REVIEW_INTERVAL_HOURS`, both now
    in `advisory_lifecycle.ts`. The constant moved there from
    `advisory_track.ts`, because importing it from `advisory_track.ts` would
    create an import cycle through `advisory_qualify.ts`;
  - the key, de-duplication and bounded lookup: `packageKey`,
    `sortedDistinctPackages` and `lookupEach` in
    `advisory_introduced_packages.ts`.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@88e3a904696e — since
  2026-12-01T18:58:25Z (issue opened) — 7 overlapping, 0 cited by an owner, 1
  delivered by this issue — INCOMPLETE: `commands/notify_audit_failure.ts` is
  not a file at that path on main and no commit since the issue was opened
  touched it, so it was not checked. **Classification: partially superseded.**
  - #5765, #5782 and #5794 (all merged) delivered earlier parts.
    #5752/#5755/#5778 (Issue #5751) own version selection.
  - The INCOMPLETE path is `worker/deno/commands/notify_audit_failure.ts`, which
    this diff does not touch.
- This branch resumes an interrupted run (handover in
  `docs/archive/handover/issue-5717.md`). Its two commits were reviewed and
  extended in this run.
- Both reviewer agents failed on their configured model with
  `You've reached your Fable limit … (error type rate_limit, HTTP 429)`. They
  were re-dispatched on Opus with the same brief.

## Evidence

Backend and CLI only; there are no UI files.

```mermaid
flowchart TD
    R[crate kept by base and candidate] --> L{sparse index lookup}
    L -->|failed / no record| F[fail]
    L -->|not yanked| OK[nothing more]
    L -->|yanked| C{checksum same on both sides<br/>and matches index?}
    C -->|no| F
    C -->|yes| E{exposure grown?}
    E -->|yes| F
    E -->|no| S{eligible newer replacement?}
    S -->|yes| F
    S -->|unknown| F
    S -->|no| T[pass: tracked registry finding]
```

- **Red run against the base gate.** I restored `origin/main`'s
  `worker/deno/lib/advisory_qualify.ts`, kept the new tests, and ran
  `deno test --no-check -A tests/advisory_qualify_test.ts`. Result:
  `FAILED | 42 passed | 7 failed`. The seven new retention gate cases went red.
  The eighth, "a deno.lock run never consults the crates.io index", is a
  negative case and stays green on base by design. With the change, all pass.
- **Red run for the recheck date.** I restored the previous
  `worker/deno/lib/advisory_yanked_retention.ts` (from 0fdde8011) and kept the
  updated tests. Running `deno test --no-check -A` over
  `tests/advisory_yanked_retention_test.ts` and `tests/advisory_qualify_test.ts`
  gave `FAILED | 52 passed | 17 failed`: every case that asserts a tracked line
  went red. With the change, all pass.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Use complete inventories and fresh advisory data on every
  release-bound non-draft PR (unchanged lockfiles included) — evidence:
  `.github/workflows/advisory-qualification.yml`,
  `worker/deno/tests/crates_sparse_index_test.ts` — reviewer: partial — reason:
  no fleet workflow template uses the gate, and the Rust fleet `cargo-audit`
  template still runs plain `cargo audit`.
- **partial** — File/reconcile one deduplicated issue per canonical upstream
  advisory and affected dependency in each affected repo — evidence:
  `worker/deno/lib/advisory_track.ts`, `worker/deno/lib/advisory_identity.ts` —
  reviewer: partial — reason: the Dependabot feed still files its own
  high/critical-only issues, and a retained yanked finding files no issue.
- **partial** — No available fix: report and create/update tracked issue, keep
  it open, defer repair execution with a recheck date — evidence:
  `worker/deno/tests/advisory_yanked_retention_test.ts::a yanked crate with no newer version is a tracked registry finding with no-patch`
  (now carries `recheck`), `worker/deno/tests/advisory_track_test.ts` —
  reviewer: partial — reason: there is no removal/replacement proposal path and
  no remediation deadline (the policy defines none). The retained yanked
  finding's recheck date is printed only; nothing schedules or reads it.
- **partial** — Tests: repeated observations dedup, cross-feed aliases,
  unfixable finding passes advisory qualification but files issue — evidence:
  `worker/deno/tests/advisory_identity_test.ts`,
  `worker/deno/tests/advisory_track_test.ts`,
  `worker/deno/tests/advisory_qualify_test.ts` — reviewer: partial — reason: no
  test covers concurrent filing or stale results, and there is no demonstration
  on a representative Deno/Rust fleet repo (VibeCoder has no `Cargo.lock`).
- **partial** — A published patched version is not necessarily a suitable fix —
  evidence:
  `worker/deno/tests/advisory_yanked_retention_test.ts::a 1h-old compatible replacement is too young and tracked with its eligible time`
  — reviewer: partial — reason: no command reads an emergency exception, the
  existing override rules were not reconciled with the owner. An older sound
  release, or a newer one, is offered as a yanked pin's replacement only where
  the dependents' Cargo requirements, requested features and the lockfile's
  dependencies allow it (see the Test Plan for the allowed and excluded cases).
- **missing** — First reconcile the standards and agree any numerical
  remediation deadlines with the owner; then implement the scanner/lifecycle
  against that single contract — reviewer: partial — reason: the reviewer cited
  the suitable-fix wording in `CODING-STANDARDS.md`, but nothing shows an
  owner-agreed numerical deadline. The issue forbids inferring one, and only the
  owner can supply it, so I keep this missing.
- **partial** — Non-regression qualification is mandatory, not merely a
  recommendation — evidence:
  `worker/deno/tests/advisory_qualify_test.ts::a yanked crate retained unchanged with no newer version passes as a tracked registry finding`,
  `worker/deno/tests/advisory_qualify_test.ts::a retained yanked crate whose checksum differs from the index fails as possible compromise`
  — reviewer: partial — reason: the retained yanked line is printed, not filed
  as a tracking issue, and its recheck date is not scheduled. `Cargo.lock`
  feature changes are not compared. Nothing demonstrates an unrelated PR merging
  on a policy pass while the issue stays open. Departure (from the earlier
  review): an eligible replacement still fails a retained yanked pin, because
  the owner's yanked-pin rule needs "evidence of no eligible replacement".
- **unrequested** — `lookupEach`, `packageKey`, `sortedDistinctPackages` and
  `LookupResult` exported from `advisory_introduced_packages.ts`;
  `parseSemver`, `compareSemver`, `CRATE_NAME` and `CRATES_USER_AGENT` exported
  from `osv_advisory_scan.ts`;
  `DEFAULT_REVIEW_INTERVAL_HOURS` moved to `advisory_lifecycle.ts` and
  `recheckFor` exported — reviewer: unrequested — reason: shared with the
  retention check rather than copied (one owner per rule); behaviour unchanged.
- **unrequested** — every retained crate on a Rust PR now needs a successful
  index lookup, not only yanked ones — reviewer: unrequested — reason: the
  yanked flag is only known after the lookup, and an unknown registry result
  must fail.
- **unrequested** — `docs/audits/lib-sweep-coverage/top-up-5717.json` claims the
  new modules — reviewer: unrequested — reason: the completeness checks require
  every new library module to be claimed.
- **unrequested** — `docs/archive/handover/issue-5717.md` rewritten — reviewer:
  unrequested — reason: the run-process handover note for the interrupted run;
  no behaviour.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Remove unreachable dead code: a `?? "n/a"` fallback on
  `recheckFor` that cannot run inside the `no-suitable-fix` branch — evidence:
  `worker/deno/lib/advisory_yanked_retention.ts:217` — reason: fixed in this
  diff (a non-null assertion with a one-line reason).
- **violation** — DRY: file-local `errorText` copies in sibling advisory modules
  — evidence: `worker/deno/lib/advisory_qualify.ts:80`,
  `worker/deno/lib/advisory_track.ts:76` — reason: fixed in this diff (both
  import `errorText` from `worker/deno/lib/default_branch_ancestry.ts`, as the
  two new modules already do).
- **violation** — Avoid over-engineering: file-local `errorText` copies —
  evidence: `worker/deno/lib/advisory_yanked_retention.ts:64`,
  `worker/deno/lib/advisory_introduced_packages.ts:35` — reason: fixed in this
  diff (an earlier review round).
- **violation** — DRY: label built by hand beside an imported `packageKey` —
  evidence: `worker/deno/lib/advisory_yanked_retention.ts:103` — reason: fixed
  in this diff (an earlier review round).
- **violation** — A Code Change Owes a Docs Change: header said a retained crate
  "is rechecked only when it is yanked" — evidence:
  `worker/deno/lib/advisory_qualify.ts:9` — reason: fixed in this diff (an
  earlier review round).
- **clean** — re-reviewed this round, including the 76973a425 fixes:
  - one owner per rule: the recheck rule and the review interval each have one
    definition;
  - every new export has a production consumer;
  - the `advisory_qualify.ts` header matches the code;
  - expected recheck values are hand-written literals;
  - edited expectations all belong to tests that are new on this branch, and
    only gain `, recheck <r>`;
  - `docs/ADVISORY-LIFECYCLE.md` documents the new line format;
  - Australian English throughout.

## Test Plan

- Added `worker/deno/tests/advisory_yanked_retention_test.ts`. It covers:
  - `retainedCrates` selection;
  - an unyanked crate (no replacement lookup);
  - no newer version (tracked, no-patch);
  - a 48h-old replacement (fails, naming it) and a 1h-old one (tracked, with its
    eligible time);
  - a next-major-only replacement (excluded by a `"1"` requirement), a yanked
    newer version and a prerelease (none offered);
  - a missing checksum on the base or candidate, different checksums, and an
    index checksum mismatch (possible compromise);
  - a new exposure token (fails) and a subset (proceeds), and no recorded
    exposure;
  - an index rejection and a replacement-lookup rejection, each naming its
    cause, and an absent index record;
  - a non-semver pin, and an unknown publication date.
- Added `worker/deno/tests/crates_sparse_index_test.ts`. It covers:
  - the index path for 1, 2, 3 and 4+ characters, upper case, and an invalid
    name refused before any request;
  - yanked parsing;
  - HTTP 404 and 503;
  - a malformed field, and an omitted `vers`, `cksum` or `yanked`;
  - a non-JSON line, a non-object line, and an empty body.
- Added two cases to `worker/deno/tests/cargo_lock_inventory_test.ts`:
  "checksumByPackage holds crates.io checksums, null when absent, and omits path
  crates" and "dependentsByPackage names each direct dependent of a crates.io
  package and where it comes from".
- Added `worker/deno/tests/cargo_requirements_test.ts`: Cargo's caret, tilde,
  exact, comparison and wildcard rules (31 cases) and the unreadable ones
  (unknown, not false); narrowing to the pinned version's requirements; the
  sparse-index reader (normal and build kept, dev ignored, renamed by real
  name); and the manifest reader (every dependency shape, workspace inheritance,
  an unreadable entry).
- Added a case to `worker/deno/tests/crates_sparse_index_test.ts` for the
  per-version `deps`, and left a missing or malformed list as unknown rather
  than empty. The existing "parses two lines, one yanked" case now also expects
  `dependencies: []` for lines with `"deps":[]`.
- Replacement-eligibility cases in `advisory_yanked_retention_test.ts`:
  - `a newer release is unknown while no Cargo requirements are given, and is judged by the requirement once they are`
    (no evidence leaves 1.6.1 unknown; `=1.6.0` excludes it; `"1"` allows it);
  - `an older release the manifest allows is an eligible replacement; one it excludes is not`
    is the allowed and excluded pair (requirement `"1"` fails naming 1.5.1;
    `">=1.6.0, <2"` passes tracked as incompatible);
  - `an older release is judged by every dependent: a registry parent's index requirement can exclude it`;
  - `an allowed older release that is too young is tracked with its eligible time`;
  - `an older release stays unknown when a dependent's requirement is not available`
    (no manifest, no dependent, a requirement the pinned version does not meet,
    a git dependent, a failed index lookup, an index entry with no requirement).
- Added `worker/deno/tests/cargo_candidate_eligibility_test.ts` for
  `judgeCandidate`: an excluded and an unreadable requirement; a missing
  requested feature (an optional dependency counting as one), an unavailable
  feature table and an unreadable request; dependencies met, unmet and not
  locked, renamed and dev; and which optional dependencies the default,
  `dep:`, `dep/feature`, `dep?/feature`, chained and implicit features switch
  on; features asked of a locked dependency (offered, absent, a version the
  requirement excludes, no entry, no table, through the release's own feature,
  weak, and followed into the dependency's own enabled dependencies). The
  existing `an optional dependency is needed only when an enabled feature
  switches it on` case now supplies the locked version's index entry for
  `net = ["bytes/serde"]`, since that request must now be checked rather than
  assumed; it also asserts the unknown outcome without the entry.
- Two public-gate cases for the second-review findings, in
  `advisory_yanked_retention_test.ts`:
  - `a feature the repository crate's own [features] table requests of the pin can exclude an older release`
    (`default = ["smallvec/new_feature"]`, a multi-line default reaching it
    through a chain, and an off-by-default feature that stays unknown; the
    control with 1.5.1 offering the feature fails naming 1.5.1);
  - `a feature the replacement asks of a locked dependency must exist there`
    (bytes 1.5.0 locked without `new_feature`: unknown; with it, 1.5.1 fails
    naming it; without the lockfile's crate names the entry is unavailable).
  - `a feature a registry parent's [features] table asks of the pin is resolved through the parent's own activation`
    (app -> widget -> smallvec, widget's `default = ["smallvec/new_feature"]`:
    1.5.1 lacking the feature passes tracked as incompatible; the controls
    with 1.5.1 offering it, or app turning widget's defaults off, fail naming
    1.5.1; an explicitly enabled widget feature asks too; widget with no
    recorded dependents is unknown, and a table that never names smallvec needs
    none);
  - `the default features a replacement asks of a locked dependency need the packages those defaults switch on`
    (bytes locked without the `extra` its default feature enables: unknown;
    controls with the edge's defaults off or `extra` locked fail naming 1.5.1).
  `cargo_requirements_test.ts` gains the `[features]` parse (multi-line,
  unreadable) and `tableRequestedFeatures` cases.
- Gate cases through `runAdvisoryQualify` with `--manifest` in
  `advisory_qualify_test.ts`:
  - `an older release is judged by the manifest requirement: an allowed one fails, an excluded one passes`;
  - `a newer release is judged by the actual requirement: an exact pin excludes a newer patch, a broad range allows a newer major`
    (`=1.6.0` with only 1.6.1 passes tracked; `"1"` fails naming 1.6.1;
    `>=1, <3` with only 2.0.0 fails naming 2.0.0; `"1"` passes tracked);
  - `a release without a feature the dependent requests is not a replacement, whatever the version range`
    (the pin offers `new_feature`, the older 1.5.1 does not: passes tracked; the
    same listing without the feature request, or with 1.5.1 offering it, fails
    naming 1.5.1);
  - `a release whose dependency the lockfile does not meet stays unknown rather than eligible`
    (bytes 1.4.0 locked against `^1.5` is unknown; bytes 1.5.0 locked fails
    naming 1.6.1);
  - `--manifest` is refused with `deno.lock` and an unreadable manifest is
    refused.
- Added `crates_sparse_index_test.ts` cases for per-version `features` and
  `features2` (merged), a dependency's `optional`, `features` and
  `default_features`, and a malformed table left unknown. The "parses two lines"
  case now also expects `features: {}`, and the dependency case expects the
  extra fields.
- `cargo_requirements_test.ts` now covers `manifestRequests` and
  `indexRequests` with features and `default-features = false`, an inheriting
  entry's features joining the workspace entry's, and an unreadable feature list.
  These replace the string-returning `manifestRequirements`,
  `indexRequirements` and `requirementsOfPinned`, which only the retention check
  used, so the remaining behaviour (requirement matching, narrowing to the
  pinned version, renamed and inherited entries, unreadable entries as unknown)
  is covered by `cargo_requirements_test.ts::requestsOfPinned keeps the requests the pinned version meets`
  and the `manifestRequests` and `indexRequests` cases.
- Existing retention and gate cases that expected a newer release to be eligible
  from the pinned version's major and minor alone now supply `--manifest`
  evidence (or `evidenceFor('"1"')`), because that heuristic no longer decides
  eligibility. Their assertions are unchanged. Fixture index entries gain
  `dependencies: []` and `features: {}`, as the real index always carries them.
- The tracked-line expectations in both test files now end with
  `, recheck <date>`. For a too-young candidate that is its eligible time. For
  no patch or an incompatible candidate it is `2026-12-10T00:00:00.000Z`, one
  168-hour interval after the test clock. No other expectation changed.
- After the recheck change, `deno test -A` over
  `advisory_yanked_retention_test.ts`, `advisory_qualify_test.ts`,
  `advisory_lifecycle_test.ts` and `advisory_track_test.ts` (stdin from
  `/dev/null`): `ok | 139 passed | 0 failed`. `deno check` passed on the changed
  modules. After the standards fixes (`errorText` imports, the non-null
  recheck), the same four files plus `advisory_introduced_packages_test.ts` and
  `crates_sparse_index_test.ts` gave `ok | 167 passed | 0 failed`.
- Targeted run on 76973a425 (`deno task test:unit` over these four files and
  `advisory_introduced_packages_test.ts`): 97 passed, 0 failed. The wider
  advisory set (eight files) passed 226/0 before the review fixes.
- `./quality.sh < /dev/null` on head 76973a425 (before the recheck change; the
  worker re-runs the gate on the new head):
  `Result: PASSED (with skipped checks)`. Config integration was skipped (no
  `.config.json`), and checkov was skipped (not on PATH; the CI checkov job is
  authoritative).

- Graph-eligibility change (requirements, features and dependencies for newer
  and older releases): `deno test -A` over `advisory_yanked_retention_test.ts`,
  `advisory_qualify_test.ts`, `advisory_track_test.ts`,
  `advisory_lifecycle_test.ts`, `advisory_introduced_packages_test.ts`,
  `advisory_fix_suitability_test.ts`, `advisory_identity_test.ts`,
  `cargo_requirements_test.ts`, `cargo_candidate_eligibility_test.ts`,
  `cargo_lock_inventory_test.ts`, `crates_sparse_index_test.ts`,
  `osv_advisory_scan_test.ts`, `mod_test.ts` and `audit_config_test.ts`:
  `ok | 345 passed | 0 failed`. `deno fmt --check`, `deno lint` and
  `deno check` passed on the changed library and test files, and markdownlint
  passed on the edited documents. The whole-repository `./quality.sh` pass was
  not completed in this container (it exceeds the time available here); CI runs
  it on the pushed head. The previous push's local `deno task test:unit` run
  was killed (exit 143) with two failures in
  `fleet_babysitter_chromium_check_4738_test.ts` and `launcher_parity_test.ts`,
  files this PR does not touch.

- Fix for the feature-propagation review: `deno test -A` over the same fourteen
  files minus `mod_test.ts` and `audit_config_test.ts`, plus the new cases:
  `ok | 296 passed | 0 failed`. `deno fmt --check`, `deno lint` and
  `deno check` pass on the changed files.

- Fix for the registry-parent and default-feature review: the eligibility
  helper now also checks the packages a locked dependency's default features
  switch on, and the retention check resolves a crates.io parent's active
  features before counting the features its table asks of the retained crate.
  Existing eligibility and gate fixtures that gave a locked dependency no index
  entry now supply `dependencies: []` and `features: {}` (the real index always
  carries them). The helper's own test case "a request that names no feature
  of a dependency needs no entry" became "an edge that keeps the dependency's
  defaults needs its entry"; both cases were added by this PR, so no base test
  changed. The two new public-gate cases fail on the previous head and pass now.
  `deno test -A` over the twelve advisory, Cargo and index test files:
  `ok | 299 passed | 0 failed`; `deno fmt --check`, `deno lint`, `deno check`
  and markdownlint pass on the changed files.

Not done or not checked:

- The retained yanked finding files no tracking issue, so its recheck date is
  printed, not stored in an issue or scheduled. Nothing escalates a possible
  compromise beyond failing the gate.
- There is no fleet template migration, no Dependabot reconciliation, and no
  emergency-exception command.
- Cargo's resolver is not run. A candidate is judged from the direct
  dependents' requirements and requested features (including the repository
  crate's own `[features]` table), its own index dependencies against the
  candidate lockfile, the features that switch optional dependencies on, and the
  features it asks of locked dependencies, so a replacement that needs another
  package or a feature a locked package lacks is reported as unknown rather
  than eligible. The gate workflow does not
  yet pass `--manifest` (it runs `deno.lock` inventories only; there is no
  `Cargo.lock` in this repository), so a Rust fleet caller must supply it.
- No owner-agreed deadline exists.
- The production `fetchCrateIndex` wiring in
  `worker/deno/commands/advisory_qualify.ts` is a one-line pass-through that no
  command-level test reaches.
