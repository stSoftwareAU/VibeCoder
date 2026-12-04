## Summary

Rust `Cargo.lock` inventories now go through the same fix-aware advisory
lifecycle as `deno.lock`. Part of #5717.

- **Cargo.lock inventory.** The new `parseCargoLockInventory`
  (`worker/deno/lib/cargo_lock_inventory.ts`) reads Cargo's generated lockfile
  (versions 3 and 4). It resolves each dependency reference as Cargo writes it:
  a reference's source is compared with the package source minus its `#<commit>`
  fragment (Cargo drops that fragment from references), and a reference with no
  source and a shared name and version picks the single path package, failing
  closed when that is ambiguous. It returns:
  - the crates.io packages;
  - a reverse-reachability exposure set for each package, built from dependency
    edges and checksums;
  - git and other-registry crates as not covered.

  It fails closed on anything outside the generated shape.
- **OSV scan covers crates.io.** `scanPackagesWithOsv` (renamed from
  `scanNpmPackagesWithOsv`) queries each package under its own ecosystem (`npm`
  or `crates.io`) and keys findings `crates.io:<crate>`.
  - Fix candidates get publication times and yanked flags from the crates.io
    versions API (`fetchCrateVersions`). It follows pagination, sends a
    descriptive User-Agent, reads each page through `readTextBounded` with a 1
    MiB cap and fails loud on a malformed or oversized body (the stream is
    cancelled).
  - A yanked fix is never a suitable fix.
  - A fix whose yanked status cannot be confirmed gives `unknown`.
- **Commands.** `advisory-qualify` and `advisory-track` accept a `Cargo.lock`.
  Cargo has no native minimum release age, so the age is passed explicitly
  (`--minimum-age-hours`, `--cargo-minimum-age-hours`). There is no default, and
  `--config` is refused for a `Cargo.lock`. The lockfile-kind and hours rules
  each have one owner in `worker/deno/lib/advisory_qualify.ts`.
  - `mod.ts` JSON-parses flag values, so `--minimum-age-hours 24` arrives as a
    number. `numericFlagText` accepts a number or a string for the two age flags
    and `--review-interval-hours`, and refuses any other type naming the flag.
- **Not done yet.** No workflow or fleet template runs these commands on a
  `Cargo.lock` yet. The other open items are listed under Acceptance Criteria.

## Spec

### Intent and Rationale

- The earlier PR (#5765) left "Rust and cargo inventories are not scanned". OSV
  already serves RustSec advisories under the `crates.io` ecosystem, so
  extending the one scanner reuses the existing grouping, suitability and
  qualification logic instead of adding a second scanner.
- No TOML library is installed. A small parser for Cargo's own generated subset
  avoids a new dependency, and it fails closed.

### Essential Design Decisions

- **The Cargo minimum age is an explicit flag with no default.** The owner said
  not to hard-code 24 hours for every repository, and Cargo has no setting to
  read, so the caller must state it. A missing or negative value refuses the run
  before any scan or issue write.
- **Yanked handling stays inside the suitability contract.** A yanked fix is
  passed as `compatible: false`, so the reason recorded is `incompatible`, and
  `docs/ADVISORY-LIFECYCLE.md` says so. An unconfirmed yanked status is
  `compatible: null`, which gives `unknown`, even when the minimum age is 0.
- **Path crates (no `source`) are the repository's own code.** They are exposure
  roots but are neither scanned nor counted as uncovered. Git and other-registry
  crates are counted as not covered, never as clean.
- **A path crate is named by its name alone in exposure tokens.** With
  `name@version`, bumping the repository's own crate version changed every token
  beneath it, so each existing advisory failed qualification as new exposure.
  Registry and git crates keep `name@version (source)`, and a new crate
  depending on an affected one still fails. An edge token is `[parent, target]`
  without Cargo's raw dependency string: the raw string resolves to exactly one
  target, and Cargo writes it as `name version` when a name is ambiguous, which
  would bring the path crate's version back.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@21c1d590f9b9 — since
  2026-12-01T18:58:25Z (issue opened) — 6 overlapping, 0 cited by an owner, 1
  delivered by this issue. Classification: **partially superseded**.
  - #5765 delivered the Deno lifecycle and is kept as is.
  - #5752 and #5755 put the minimum-age selection rule in `CODING-STANDARDS.md`
    and reworded the notifier's advice. Neither contradicts this change.
  - The record's INCOMPLETE item is at
    `worker/deno/commands/notify_audit_failure.ts`. This PR does not touch it.
- The crates.io response shape was observed live on 4 December 2026:
  `versions[]` with `num`, `created_at` and `yanked`, plus `meta.total` and a
  relative `meta.next_page`. `api.osv.dev` was blocked by this host's egress
  proxy (HTTP 403), so the OSV `crates.io` ecosystem name comes from the OSV
  schema documentation.
- The `Cargo.lock` fixture shapes are copied from real fleet lockfiles
  (GRQ-AutoTrader, NEAT-AI-Forests). The parser read GRQ-AutoTrader's lockfile
  without error: 343 crates.io packages and 0 uncovered.
- `worker/deno/tests/workflow_definitions_test.ts` carries the same one-line
  fixture fix as open PR #5778. Without it the completeness stage of
  `./quality.sh` fails on main.

## Evidence

This change is backend and CLI only; there is no UI change. Issue numbers this
diff cites:

- #5717: Implement fix-aware dependency audit and deduplicated CVE issue
  lifecycle across the fleet

```mermaid
flowchart TD
    L{"lock basename<br/>(lockKind)"} -->|deno.lock| D["parseDenoLockInventory<br/>age from deno.json"]
    L -->|Cargo.lock| C["parseCargoLockInventory<br/>age from --minimum-age-hours"]
    L -->|other| X["fail: unsupported lockfile"]
    D --> O["scanPackagesWithOsv<br/>npm + crates.io"]
    C --> O
    O -->|npm fix| N["npm time map"]
    O -->|crates.io fix| R["crates.io versions API<br/>yanked → not suitable<br/>unconfirmed → unknown"]
    O --> Q["qualifyMergeCandidate /<br/>tracking-issue reconcile"]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Use complete inventories and fresh advisory data on every
  release-bound non-draft PR (unchanged lockfiles included) — evidence:
  `worker/deno/tests/cargo_lock_inventory_test.ts`,
  `worker/deno/tests/advisory_qualify_test.ts` — reviewer: partial — reason: the
  fleet `cargo-audit` template in `worker/deno/lib/workflow_definitions.ts`
  still runs plain `cargo audit`. No fleet template calls `advisory-qualify` or
  `advisory-track`. Cargo features are not compared. The Dependabot feed runs
  outside the lifecycle.
- **partial** — File/reconcile one deduplicated issue per canonical upstream
  advisory and affected dependency in each affected repo — evidence:
  `worker/deno/tests/advisory_track_test.ts` (a Cargo.lock files an issue keyed
  `crates.io:smallvec`) — reviewer: partial — reason: the remediation deadline
  is always "none defined", and Dependabot alerts are not reconciled into the
  same issues.
- **partial** — No available fix: report and create/update tracked issue, keep
  it open, defer repair execution with a recheck date — evidence:
  `worker/deno/tests/advisory_lifecycle_test.ts`,
  `worker/deno/tests/osv_advisory_scan_test.ts` — reviewer: partial — reason:
  `osv_advisory_scan.ts` hard-codes `knownExploited: false`, so escalation never
  fires from real data. With no deadline, a fix on unchanged exposure is never
  due before merge.
- **partial** — Tests: repeated observations dedup, cross-feed aliases,
  unfixable finding passes advisory qualification but files issue — evidence:
  `worker/deno/tests/advisory_qualify_test.ts`,
  `worker/deno/tests/osv_advisory_scan_test.ts` — reviewer: partial — reason:
  the emergency exception is tested only in pure code. A too-young new crate and
  a yanked pin are not detected. There is no demonstration on a Deno/Rust fleet
  repo.
- **partial** — A published patched version is not necessarily a suitable fix —
  evidence: `worker/deno/tests/osv_advisory_scan_test.ts` (crates.io too-young,
  yanked, older non-yanked eligible, unconfirmed yanked status) — reviewer:
  partial — reason: no command can grant the emergency exception, and a
  too-young newly introduced crate or a yanked resolved pin is not a finding.
- **missing** — First reconcile the standards and agree any numerical
  remediation deadlines with the owner; then implement the scanner/lifecycle
  against that single contract — reviewer: missing — reason:
  `docs/ADVISORY-LIFECYCLE.md` and `SECURITY.md` state that no numerical
  deadline is defined. Nothing records an owner-agreed deadline, and an agent
  cannot make that agreement.
- **partial** — Non-regression qualification is mandatory, not merely a
  recommendation — evidence: `worker/deno/tests/advisory_qualify_test.ts`
  (unchanged vulnerable crate passes as a tracked risk, also across a
  workspace-version bump; a newly added vulnerable crate or new dependent fails)
  — reviewer: partial — reason: a too-young newly introduced version, a yanked
  pin and a due-but-unapplied suitable fix are not failure conditions yet.
- **unrequested** — the `deno.jsonc` fixture in
  `worker/deno/tests/workflow_definitions_test.ts` — reviewer: unrequested —
  reason: the same fix as open PR #5778. Without it `./quality.sh` fails on
  main. An escaped block-comment assertion keeps the block-comment coverage.
- **unrequested** — `docs/audits/lib-sweep-coverage/top-up-5717.json` gains
  `cargo_lock_inventory.ts` — reviewer: unrequested — reason: the completeness
  checks require each new library module to be claimed.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Never Fail Silently: an unknown yanked status was read as "not
  yanked" — evidence: `worker/deno/lib/osv_advisory_scan.ts` — reason: fixed in
  this diff (an unconfirmed status is `compatible: null`, so the result is
  `unknown`; tested at minimum age 0)
- **violation** — An edited expectation must still go red: the block-comment
  JSONC fixture was lost — evidence:
  `worker/deno/tests/workflow_definitions_test.ts` — reason: fixed in this diff
  (an escaped block-comment assertion was added)
- **violation** — The PR summary contradicted the diff (the base copy) —
  evidence: `docs/archive/pr-summaries/pr-summary-5717.md` — reason: fixed in
  this diff (replaced)
- **violation** — "How" tests: call-count assertions on a `gh` recorder —
  evidence: `worker/deno/tests/advisory_track_test.ts` — reason: fixed in this
  diff (`h.untouched()` outcome assertions)
- **violation** — "How" tests: a call counter on the fetch fake in
  "fetchCrateVersions rejects an invalid crate name without a request" —
  evidence: `worker/deno/tests/osv_advisory_scan_test.ts` — reason: fixed in
  this diff (the counter is gone; the fake rejects with "must not be called", so
  the "invalid crate name" rejection alone proves no request was made)
- **violation** — Never Fail Silently: the commands read a JSON-parsed number
  flag as absent — evidence: `worker/deno/commands/advisory_qualify.ts`,
  `worker/deno/commands/advisory_track.ts` — reason: fixed in this diff
  (`numericFlagText`; tests drive `parseArgs` into each command)
- **violation** — Every outcome of a new branch needs a test: a flag given with
  no value in `advisory-track` was untested — evidence:
  `worker/deno/commands/advisory_track.ts` — reason: fixed in this diff
  (no-value cases for `--cargo-minimum-age-hours` and `--review-interval-hours`;
  the accepted interval is 72, not the 168 default)
- **violation** — Dead code / Never Fail Silently: an unreachable `?? node`
  fallback for an instance token — evidence:
  `worker/deno/lib/cargo_lock_inventory.ts` — reason: fixed in this diff
  (`byId.get(node)!`)
- **violation** — DRY: the `--minimum-age-hours` refusal text was written twice
  — evidence: `worker/deno/commands/advisory_qualify.ts` — reason: fixed in this
  diff (`MINIMUM_AGE_HOURS_REFUSAL`)
- **violation** — Fake the service, do not assert the request — evidence:
  `worker/deno/tests/osv_advisory_scan_test.ts` — reason: fixed in this diff
  (the fakes answer by ecosystem, refuse a missing User-Agent with 403 and serve
  page 2 only at the returned `next_page`)
- **violation** — Every outcome of a new branch needs a test — evidence:
  `worker/deno/lib/advisory_qualify.ts`,
  `worker/deno/lib/cargo_lock_inventory.ts` — reason: fixed in this diff
  (refusal tests for every parser, flag and crates.io throw path; the "no
  exposure recorded" guard is a documented invariant guard)
- **violation** — DRY: the lockfile-kind and hours rules were stated three times
  — evidence: `worker/deno/lib/advisory_track.ts` — reason: fixed in this diff
  (`lockKind`, `unsupportedLockMessage` and `parseMinimumAgeHours` in
  `worker/deno/lib/advisory_qualify.ts`)
- **violation** — Vet every regex on untrusted text — evidence:
  `worker/deno/lib/cargo_lock_inventory.ts` — reason: fixed in this diff (one
  50,000-character hostile case per pattern)
- **clean** — checked and found compliant:
  - path confinement of the crate name (allow-list, encoding, `next_page` must
    start with `?`);
  - no new outbound sink needing redaction;
  - no workflow change;
  - no test-only production member;
  - Australian English;
  - issue-number provenance;
  - the edited `app` and edge-token expectations fail against the old token
    shape, and the new `parseArgs` and version-bump tests fail on the base code;
  - the Cargo.lock regexes each have a hostile-input test;
  - `docs/ADVISORY-LIFECYCLE.md` documents the path-crate token and numeric flag
    rules.

  Review-enforced rules checked: "Check where you insert", "A named test must
  exist", dummy and "how" tests, and documentation-drift scoping.

## Test Plan

- **New tests:**
  - `worker/deno/tests/cargo_lock_inventory_test.ts` (27 tests): packages,
    uncovered, exposure, cycles, each refusal, one hostile regex case per
    pattern, and the strings Cargo writes for a git reference without its commit
    fragment and for a source-less reference to a path crate that shares its
    name and version with a registry crate.
  - `worker/deno/tests/osv_advisory_scan_test.ts` adds crates.io tests:
    - ecosystem isolation;
    - too-young, yanked and older eligible fixes;
    - unconfirmed yanked status at minimum age 0;
    - mixed npm and crates.io packages;
    - `fetchCrateVersions` pagination and each of its refusals, including an
      endless body that is rejected at the cap with its stream cancelled.
  - `worker/deno/tests/advisory_qualify_test.ts` adds:
    - Cargo.lock pass and fail;
    - the flag refusals (`--config` for deno.lock, `--minimum-age-hours`
      missing, negative, non-numeric or misplaced);
    - a basename mismatch;
    - an unsupported lockfile, including through `scanLockText` directly;
    - a bump of only the workspace crate's version passing as a tracked risk,
      also when Cargo names the path crate with its version, and a bump plus a
      new workspace crate depending on the affected crate still failing;
    - `parseArgs([...])` driven into `advisoryQualifyCommand.execute`:
      `--minimum-age-hours 24` and `0` scan and pass, `-1` and a flag with no
      value are refused naming the flag;
    - a Cargo.lock whose advisory has a fix published 12 hours before `now`:
      `too-young` at `--minimum-age-hours 24`, a suitable fix at `0`.
  - `worker/deno/tests/advisory_track_test.ts` adds:
    - a Cargo.lock filing;
    - a missing or negative Cargo age refused with no issue writes;
    - the command-level `--cargo-minimum-age-hours` validation;
    - an unsupported basename;
    - `parseArgs([...])` driven into `advisoryTrackCommand.execute`:
      `--cargo-minimum-age-hours 24` and `0` reach the scan, while `-1` and no
      value are refused. `--review-interval-hours` of `0` or with no value is
      refused, and `72` reaches the scan.
    - a Cargo.lock whose fix is 12 hours old: the filed issue is `deferred` with
      a recheck at the eligibility time for `--cargo-minimum-age-hours 24` and
      `actionable` for `0`.
- **Edited tests:**
  - The `advisory_qualify_test.ts` lock paths `base.lock` and `cand.lock` became
    `base/deno.lock` and `cand/deno.lock`, because the parser is now chosen by
    basename. The assertions are unchanged.
  - The JSR "not covered" assertions in `advisory_qualify_test.ts` and
    `advisory_track_test.ts` now expect the generic wording, which names both
    JSR and git and other-registry crates. The counts are unchanged and still
    discriminate (2 against 1).
  - The `osv_advisory_scan_test.ts` call rename and the `vuln()` ecosystem
    parameter leave the assertions unchanged.
  - Request-body, URL and User-Agent assertions were removed. The fake now
    models each rule, so a wrong ecosystem, a missing header or wrong pagination
    fails the outcome assertion.
  - In `advisory_track_test.ts`, the "unsupported lock basename" test no longer
    proves that no read-only `gh` call happens; `h.untouched()` proves that no
    issue is written.
  - `workflow_definitions_test.ts`: the line-comment fixture is the same as in
    PR #5778, and an added escaped block-comment assertion restores the lost
    coverage.
  - `cargo_lock_inventory_test.ts` "exposure for a transitive crate includes the
    workspace root edge": the root's token changed from `app@0.1.0` to `app`,
    the new name-only identity for a path crate, and the edge token no longer
    carries the raw string `aead`. It still asserts the root edge and instance
    are present.
  - `osv_advisory_scan_test.ts` "fetchCrateVersions rejects an invalid crate
    name without a request": the call counter was removed; the rejection message
    is the outcome.
- **Red check:** with the three production files reverted to `86038df5` and the
  new tests kept, four tests fail: the version-bump qualification test, both
  `parseArgs` command tests, and the edited root-edge expectation. With the raw
  string back in the edge token, the qualified path-crate bump test fails. The
  no-value `advisory-track` cases fail against the command at `86038df5`. All
  pass with the fix.
- **CLI reproduction:**
  `deno run … mod.ts advisory-qualify --base-lock
  b/Cargo.lock --candidate-lock c/Cargo.lock --minimum-age-hours <h>
  --inventory Cargo.lock`
  prints `advisory-qualify verdict: pass` for 24 and 0 and
  `--minimum-age-hours must be a non-negative number of hours` for -1.
- **Targeted run on the head:** `deno test` over the qualify (32), track (26),
  Cargo inventory (27), OSV (42), lifecycle (44), deno-lock inventory (8) and
  workflow-definitions test files: all passed, 0 failed.
- **Unit suite on the head:** `deno task test:unit` run in full exited 0, so the
  earlier pre-push refusal (`deno task test:unit` exiting 1 at `c62e7be9`) does
  not reproduce on this head; its log was not available, so the failing test was
  not identified. `deno fmt --check`, `deno lint` and `deno check mod.ts` also
  passed.
- **Full gate:** `./quality.sh` was not run as a whole on this head; the worker
  runs it.
- **Not checked:**
  - no live OSV call (egress returned HTTP 403);
  - no workflow run in Actions;
  - no fleet-repo demonstration.
