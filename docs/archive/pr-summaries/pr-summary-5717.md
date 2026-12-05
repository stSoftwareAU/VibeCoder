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
- no eligible newer replacement exists (strictly newer, non-prerelease,
  compatible, past the minimum dependency age). An eligible replacement fails
  the gate, naming it.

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
- **Newer replacements only.** `Cargo.toml` requirements are not read, so a
  downgrade could break them. The limit is marked `SIMPLE-ON-PURPOSE` in
  `advisory_yanked_retention.ts`, and `docs/ADVISORY-LIFECYCLE.md` ("Not done
  yet") records it.
- **One owner per rule.** Each rule below has a single implementation, and
  every path that needs it calls that one:
  - selection: `assessFixSuitability`;
  - compatibility: `fixCandidateCompatible`, moved out of
    `osv_advisory_scan.ts`;
  - the exposure subset test: `exposureNotIncreased` in
    `advisory_lifecycle.ts`;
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

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Use complete inventories and fresh advisory data on every
  release-bound non-draft PR (unchanged lockfiles included) — evidence:
  `worker/deno/tests/crates_sparse_index_test.ts` — reviewer: partial — reason:
  the fleet `cargo-audit` template still runs plain `cargo audit`, and no Rust
  fleet template calls `advisory-qualify` or `advisory-track`.
- **partial** — File/reconcile one deduplicated issue per canonical upstream
  advisory and affected dependency in each affected repo — evidence:
  `worker/deno/tests/advisory_lifecycle_test.ts` — reviewer: partial — reason:
  the Dependabot feed still files its own high/critical-only issues, and a
  retained yanked finding is printed, not filed as a tracking issue.
- **partial** — No available fix: report and create/update tracked issue, keep
  it open, defer repair execution with a recheck date — evidence:
  `worker/deno/lib/advisory_track.ts` — reviewer: partial — reason: there is no
  escalation path for active exploitation, no verified removal/replacement
  proposal, and no recheck date for a retained yanked finding.
- **partial** — Tests: repeated observations dedup, cross-feed aliases,
  unfixable finding passes advisory qualification but files issue — evidence:
  `worker/deno/tests/advisory_yanked_retention_test.ts` — reviewer: partial —
  reason: there is no demonstration on a representative Deno/Rust fleet repo.
- **partial** — A published patched version is not necessarily a suitable fix —
  evidence:
  `worker/deno/tests/advisory_yanked_retention_test.ts::a 1h-old compatible replacement is too young and tracked with its eligible time`
  — reviewer: partial — reason: no command reads the authorised emergency
  exception, and an older sound release is never offered as a yanked pin's
  replacement.
- **missing** — First reconcile the standards and agree any numerical
  remediation deadlines with the owner; then implement the scanner/lifecycle
  against that single contract — reviewer: partial — reason: the reviewer found
  the suitable-fix wording in `CODING-STANDARDS.md`. No owner-agreed numerical
  deadline exists, and the issue forbids inferring one, so I keep this missing.
- **partial** — Non-regression qualification is mandatory, not merely a
  recommendation — evidence:
  `worker/deno/tests/advisory_qualify_test.ts::a yanked crate retained unchanged with no newer version passes as a tracked registry finding`,
  `worker/deno/tests/advisory_qualify_test.ts::a retained yanked crate whose checksum differs from the index fails as possible compromise`
  — reviewer: partial — reason: the yanked-pin clause is implemented, but the
  finding files no issue and nothing escalates a possible compromise beyond
  failing the gate. `Cargo.lock` feature changes are not compared. An unrelated
  PR merging is not demonstrated on a fleet repo. Departure: the reviewer said a
  yanked pin with an eligible replacement should pass as tracked, because only
  "a suitable **due** fix not applied" fails. I kept the failure, because the
  owner's yanked-pin sentence allows retention only with "evidence of no
  eligible replacement".
- **unrequested** — `lookupEach`, `packageKey`, `sortedDistinctPackages` and
  `LookupResult` exported from `advisory_introduced_packages.ts`;
  `fixCandidateCompatible`, `parseSemver`, `compareSemver`, `CRATE_NAME` and
  `CRATES_USER_AGENT` exported from `osv_advisory_scan.ts` — reviewer:
  unrequested — reason: shared with the retention check rather than copied (one
  owner per rule); behaviour unchanged.
- **unrequested** — every retained crate on a Rust PR now needs a successful
  index lookup, not only yanked ones — reviewer: unrequested — reason: the yanked
  flag is only known after the lookup, and an unknown registry result must fail.
- **unrequested** — `docs/audits/lib-sweep-coverage/top-up-5717.json` claims the
  two new modules — reviewer: unrequested — reason: the completeness checks
  require every new library module to be claimed.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Avoid over-engineering: file-local `errorText` copies —
  evidence: `worker/deno/lib/advisory_yanked_retention.ts:64`,
  `worker/deno/lib/advisory_introduced_packages.ts:35` — reason: fixed in this
  diff (both import `errorText` from `worker/deno/lib/default_branch_ancestry.ts`).
- **violation** — DRY: label built by hand beside an imported `packageKey` —
  evidence: `worker/deno/lib/advisory_yanked_retention.ts:103` — reason: fixed in
  this diff (`inline(packageKey(pkg))`).
- **violation** — A Code Change Owes a Docs Change: header said a retained crate
  "is rechecked only when it is yanked" — evidence:
  `worker/deno/lib/advisory_qualify.ts:9` — reason: fixed in this diff (it now
  says every retained crate is looked up, and a failed lookup or missing record
  fails).
- **clean** — no existing test expectation changed; the path-named-crate test
  only gained the index answer the new precondition needs, and still reaches
  its assertions. Failure-reason tests assert the cause, and refusal tests carry
  allowed controls. The sparse-index parser rejects omitted keys, naming them.
  Every new export has a production caller, and docs are updated. There are no
  workflow changes, hidden files or persisted-shape changes. Australian English
  is used throughout. Review-enforced rules checked: avoid over-engineering,
  dummy/"how" tests, documentation-drift tests. Optional notes also fixed: the
  `SIMPLE-ON-PURPOSE` marker, the `advisory_introduced_packages.ts` header
  scope, and `inline` on `eligibleAt`.

## Test Plan

- Added `worker/deno/tests/advisory_yanked_retention_test.ts`. It covers:
  - `retainedCrates` selection;
  - an unyanked crate (no replacement lookup);
  - no newer version (tracked, no-patch);
  - a 48h-old replacement (fails, naming it) and a 1h-old one (tracked, with
    its eligible time);
  - a next-major-only replacement, a yanked newer version and a prerelease
    (none offered);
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
- Added a case to `worker/deno/tests/cargo_lock_inventory_test.ts`:
  "checksumByPackage holds crates.io checksums, null when absent, and omits path
  crates".
- Added eight gate cases to `worker/deno/tests/advisory_qualify_test.ts`,
  driving `runAdvisoryQualify` (see the red run under Evidence). Existing cases
  are unchanged except that `makeDeps` gains a default index answer. The
  path-named-crate test is fed an index answer for `util`, a precondition the
  new check adds, and its assertions still reach the logic they guard.
- Targeted run on the head (`deno task test:unit` over these four files and
  `advisory_introduced_packages_test.ts`): 97 passed, 0 failed. The wider
  advisory set (eight files) passed 226/0 before the review fixes.
- `./quality.sh < /dev/null` on head 76973a425:
  `Result: PASSED (with skipped checks)`. Config integration was skipped (no
  `.config.json`), and checkov was skipped (not on PATH; the CI checkov job is
  authoritative).

Not done or not checked:

- The retained yanked finding files no tracking issue, and nothing escalates a
  possible compromise beyond failing the gate.
- There is no fleet template migration, no Dependabot reconciliation, and no
  emergency-exception command.
- Older sound releases are not offered as replacements.
- No owner-agreed deadline exists.
- The review fixes in 76973a425 were not re-reviewed.
- The production `fetchCrateIndex` wiring in
  `worker/deno/commands/advisory_qualify.ts` is a one-line pass-through that no
  command-level test reaches.
