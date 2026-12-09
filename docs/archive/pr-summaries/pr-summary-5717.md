# PR Summary — Issue #5717: non-regression qualification in the fleet Rust template

## Summary

The fleet `cargo-audit` workflow template
(`worker/deno/lib/workflow_definitions.ts`) ran plain `cargo audit` on every
pull request. In a Rust fleet repository, any advisory already on the base
branch therefore failed every PR, even when no upgrade was possible. That breaks
the owner's 3 December rule: "The PRs should not be failing if there's no viable
upgrade".

On a pull request with a committed `Cargo.lock`, the template now:

- checks out the base commit beside the candidate;
- scans both lockfiles with `cargo audit --json`;
- keys each finding as `<advisory> <crate>@<version> via <parent> -> <child>`,
  once per dependency edge on a path that reaches the affected crate, directly
  or transitively. The edges are read from `Cargo.lock` by a POSIX `awk`. A
  package is identified by name, version and source (a git revision included),
  as `cargoExposure` does: crates.io's default index is printed as nothing and
  any other source in parentheses. The repository's own crates (no `source`) are
  keyed by name alone, and an affected crate no package reaches is keyed
  `via none`;
- fails on any key the base lacks, so a new advisory, crate version, dependent,
  new path from a package that already reached the crate, or a dependent whose
  source or git revision changed, fails as new or increased exposure;
- fails closed on a failed or unreadable scan: an exit other than 0 or 1, JSON
  without the expected fields, or an exit status that disagrees with the
  findings. It also fails closed on a lockfile with findings whose dependency
  graph it cannot read (a missing package, a repeated package, a dangling or
  ambiguous dependency);
- passes an advisory already on the base with the same crate version and
  dependency edges, listing it in the step summary as existing exposure, not a
  clean scan.

A scheduled run of the `audit` job, and a repository with no committed
`Cargo.lock`, still run plain `cargo audit`, which reports every advisory.

A new scheduled `track` job, the only job with `issues: write` (the pull request
job stays read-only), reconciles one tracking issue per advisory and crate under
VibeCoder's `vibe-advisory-track` marker: it files, updates (once, not on every
run), closes a duplicate into the oldest issue, and closes an issue whose
advisory is gone. It assesses each fix before it promotes anything: an issue is
`actionable` (with one promotion comment) only when a patched version that
`cargo audit` lists is published and not yanked in the crates.io sparse index
and is semver-compatible with every affected resolved version. No listed patched
version, or none that is compatible and not yanked, is `deferred`. A missing or
unreadable patched list, a range the template cannot read, or an index that does
not answer is `unknown`, kept apart from `deferred`: the issue is created if
absent, an existing one is left as it is, and the run fails. An advisory-named
fix is not held back by the minimum dependency age (Issue #5878). It trusts only
issues by the workflow's own author, and changes nothing when the scan fails or
is unreadable. `docs/ADVISORY-LIFECYCLE.md` describes
both in place of the old "still runs plain `cargo audit`" line.

Earlier merged PRs (#5765, #5782, #5794, #5795, #5805, #5874) delivered
VibeCoder's own qualification gate, the tracker, fix suitability and yanked-pin
retention. Every criterion remains partial (see below).

Part of #5717.

## Spec

### Intent and Rationale

- Fleet repositories cannot run VibeCoder's `advisory-qualify`. Repository
  Isolation forbids a cross-repo shared action for a gate, so the template does
  the comparison itself with the tools a runner already has (`cargo-audit`,
  `jq`, `awk`, `comm`).
- `cargo audit --json` is structured output. Its exit codes were observed on
  cargo-audit 0.22.2: 0 clean, 1 with findings, 2 with empty stdout for a
  missing or unparsable lockfile. Anything else fails closed.

### Essential Design Decisions

- **Edge-aware and source-aware.** Exposure includes every dependency edge on a
  path to the affected crate, so a new dependent or a new path fails, as
  `advisory-qualify`'s reverse-reachable edge set requires. Packages are keyed
  by name, version and source, so a changed git revision or registry is new
  exposure, and a dependency that names no single package fails closed. The
  `cargoExposure` instance checksum is not compared: Cargo itself refuses a
  registry package whose checksum differs, and git packages carry none.
- **The pull request job does not judge fix suitability or minimum age.** The
  base-exposure pass does not depend on whether a fix exists. This matches
  VibeCoder's own gate today, because no remediation deadline is defined, so no
  fix is "due". Tracking is the `track` job's: it records the patched versions
  `cargo audit` lists and verifies a fix before promoting (published, not
  yanked, compatible with every affected resolved version; state `actionable`),
  with `deferred` for no such fix and `unknown` for an unreadable patched list or
  an index that does not answer. It applies no minimum age to an advisory-named
  fix. It runs weekly with the schedule, so a newly disclosed advisory is
  tracked at the next scheduled run, not at the pull request.
- **No committed `Cargo.lock`, so no comparison.** Plain `cargo audit` generates
  a lockfile in that case (observed: exit 0 in a `Cargo.toml`-only crate). The
  step keeps that behaviour rather than generating base and candidate lockfiles
  itself. A nested `base/` checkout inside a Cargo workspace root can make Cargo
  refuse the nested package.
- VibeCoder's own `.github/workflows/cargo-audit.yml` is unchanged. The
  repository has no `Cargo.lock`, so its steps never run.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@c6c89d8b82ea — since
  2026-12-01T18:58:25Z (issue opened) — 7 overlapping, 0 cited by an owner, 2
  delivered by this issue — INCOMPLETE: `commands/notify_audit_failure.ts` is
  not a file at that path on main and no commit since the issue was opened
  touched it, so it was not checked. **Classification: partially superseded.**
  #5765 and #5805 (this issue) delivered earlier parts. #5752, #5755 and #5873
  (Issue #5751) moved minimum age to selection time. None of the listed commits
  touched `worker/deno/lib/workflow_definitions.ts`. The notifier lives at
  `worker/deno/commands/notify_audit_failure.ts`, which this diff does not
  touch.
- cargo-audit's behaviour was observed on 0.22.2 (the pinned
  `CARGO_AUDIT_VERSION`) against a lockfile holding `smallvec 1.6.0`
  (RUSTSEC-2021-0003). `worker/deno/tests/fixtures/cargo_audit/` holds those
  real JSON outputs. The fake `cargo` in the test mirrors that observed
  contract.
- `lock_dependents` (before it printed edges) was run against a real
  `Cargo.lock` generated by `cargo generate-lockfile` (`demo` →
  `parking_lot_core 0.8.0` → `smallvec 1.6.0`). It printed `demo` and
  `parking_lot_core@0.8.0`, and exited 2 for a crate the lockfile lacks. It now
  prints the edges of that walk. That run used mawk; GitHub's Ubuntu runners use
  their own `awk`, and the script uses POSIX awk only.
- No owner comment supplies numerical remediation deadlines, so none is added.

## Evidence

Backend and CI-template change only; there are no UI files.

```mermaid
flowchart TD
    E{event} -->|schedule| P[plain cargo audit: every advisory]
    E -->|pull_request| L{Cargo.lock committed?}
    L -->|no| P
    L -->|yes| S["cargo audit --json on candidate,<br/>and on base/Cargo.lock if present"]
    S -->|exit not 0/1, unreadable JSON,<br/>unreadable graph| F[fail closed]
    S --> K["key: advisory crate@version<br/>via each parent -> child edge"]
    K --> C{key not on base?}
    C -->|yes| N[fail: new or increased exposure]
    C -->|no| T[pass: listed as existing exposure]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Use complete inventories and fresh advisory data on every
  release-bound non-draft PR (unchanged lockfiles included). Migrate VibeCoder's
  own audit workflow and reusable fleet patterns — evidence:
  `worker/deno/tests/cargo_audit_template_5717_test.ts::Issue #5717: a candidate scan error fails closed`,
  `.github/workflows/advisory-qualification.yml` — reviewer: partial — reason:
  VibeCoder's own workflows are migrated and the fleet `cargo-audit` template
  fails closed, but the fleet `npm-audit` template still runs
  `npm audit --audit-level=high`, `deno-quality` has no audit, and `cargo-audit`
  has no draft filter.
- **partial** — File/reconcile one deduplicated issue per canonical upstream
  advisory and affected dependency in each affected repo, including low/medium
  severity and confirmed no-fix cases — evidence:
  `worker/deno/tests/advisory_track_test.ts` (earlier PRs),
  `worker/deno/tests/cargo_audit_template_5717_test.ts::Issue #5717: unchanged exposure with no published fix is tracked by one new deferred issue`,
  `worker/deno/tests/cargo_audit_template_5717_test.ts::Issue #5717: a repeated observation keeps the one issue unchanged and files no second`
  — reviewer: partial — reason: VibeCoder and the fleet Rust template file and
  dedupe issues, but the Dependabot feed is not widened to low/medium, the fleet
  template tracks every severity cargo-audit reports without judging severity,
  and a retained yanked crate is printed, not filed.
- **partial** — No available fix: report and create/update tracked issue, keep
  it open, defer repair execution with a recheck date — evidence:
  `worker/deno/tests/advisory_track_test.ts` (earlier PRs) — reviewer: partial —
  reason: defer, recheck, promote and close-on-fresh-evidence are tested on
  VibeCoder, and the fleet Rust template defers, promotes and closes (no dated
  recheck: it reassesses every scheduled run), but active-exploitation
  escalation and safe removal/replacement proposals are not implemented, and no
  fleet repository has a Deno or npm lifecycle.
- **partial** — Tests: repeated observations dedup, cross-feed aliases,
  unfixable finding passes advisory qualification but files issue — evidence:
  `worker/deno/tests/cargo_audit_template_5717_test.ts` — reviewer: partial —
  reason: no demonstration on a representative Deno/Rust fleet repository, no
  Deno fleet coverage, no test that unrelated PRs merge while the issue stays
  open, and the awk was run under mawk only.
- **partial** — A published patched version is not necessarily a suitable fix —
  evidence: `worker/deno/tests/advisory_fix_suitability_test.ts` (earlier PRs) —
  reviewer: partial — reason: VibeCoder's commands judge age, compatibility and
  the security-fix exemption; the fleet `cargo-audit` template's pull request
  job judges neither fix suitability nor minimum age; its scheduled `track` job
  promotes only a published, non-yanked, semver-compatible patched version
  (`worker/deno/tests/cargo_audit_template_5717_test.ts::Issue #5717: a fix that is yanked, incompatible or unpublished is not suitable`,
  `::Issue #5717: an unknown fix is tracked separately, fails the run and never promotes or edits an issue`)
  and applies no age to an advisory-named fix. Compatibility is the semver
  rule, not Cargo's resolver, and the parent constraints of the resolved graph
  are not read.
- **partial** — First reconcile the standards and agree any numerical
  remediation deadlines with the owner — evidence: `CODING-STANDARDS.md`,
  `docs/ADVISORY-LIFECYCLE.md` — reviewer: partial — reason: the standards are
  reconciled, but no numerical remediation deadline has been agreed with the
  owner, and none is invented.
- **partial** — Non-regression qualification is mandatory, not merely a
  recommendation — evidence:
  `worker/deno/tests/cargo_audit_template_5717_test.ts::Issue #5717: a new path from a package that already reaches the crate fails`,
  `worker/deno/tests/cargo_audit_template_5717_test.ts::Issue #5717: unchanged exposure on the base passes as existing exposure`
  — reviewer: partial — reason: the fleet Rust template now compares
  reverse-reachable dependency edges by name, version and source, and its
  scheduled `track` job tracks the unchanged exposure it passes, but it does not
  fail a new too-young or yanked version with no advisory, never checks for a
  due suitable fix, and has no Deno or npm fleet equivalent.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Never Fail Silently: inside `audit_keys`, which runs in a
  command substitution where `set -e` is off, the `jq` findings assignment and
  the key-printing `printf | sed` went unchecked — evidence:
  `worker/deno/lib/workflow_definitions.ts` (`audit_keys`) — reason: fixed in
  this diff; each now ends `|| return 1`, with a comment saying why.
- **violation** — twinned rule: the awk `lock_dependents` restates
  `cargoExposure`'s reverse-reachable edge set with no test that fails when they
  disagree — evidence: `worker/deno/lib/workflow_definitions.ts`,
  `worker/deno/lib/cargo_lock_inventory.ts` — reason: fixed in this diff by "the
  template's dependency edges match advisory-qualify's cargoExposure" and "the
  template's edges match cargoExposure for non-default sources", which feed
  registry and git-sourced lockfiles to both and compare the edges. Only the
  default crates.io index is abbreviated to nothing; no other source is dropped.
- **violation** — every outcome of an added branch needs a test: transitive
  reach, the ambiguous bare-name refusal and `via none` were unreached —
  evidence: `worker/deno/tests/cargo_audit_template_5717_test.ts` — reason:
  fixed in this diff (an earlier review round).
- **violation** — the load-bearing `EVENT_NAME` expression was not validated —
  evidence: `worker/deno/tests/cargo_audit_template_5717_test.ts` — reason:
  fixed in this diff by "the audit step receives the event name" (an earlier
  review round).
- **clean** — reviewer-checked:
  - POSIX awk (a `function` after `END` is valid) and bash/BSD shell
    portability;
  - a test for every branch outcome, no "how" or dummy tests;
  - Australian English in new prose; comments and `docs/ADVISORY-LIFECYCLE.md`
    match the code;
  - any `SIMPLE-ON-PURPOSE:` marker is one line with an "upgrade when" condition
    (the head's cargo-audit template carries none).

## Test Plan

- New: `worker/deno/tests/cargo_audit_template_5717_test.ts`. It parses the real
  rendered `cargo-audit` template and runs its "Audit dependencies" step, and
  its "Track advisories" step, under bash, with a fake `cargo` (and, for
  tracking, a stateful fake `gh` and a fake `curl` serving the crates.io sparse
  index) on `PATH`
  built from observed cargo-audit 0.22.2 output. It covers:
  - existing base exposure passing;
  - new exposure against a clean base;
  - increased exposure naming only the new advisory;
  - a new direct and a new transitive dependent failing;
  - a new edge `app -> smallvec` from a package that already reached `smallvec`
    through `mid` failing, naming only the new edge;
  - a dependent with the same name and version whose git revision changed
    failing, with a same-revision control passing, and the same change of source
    between git and crates.io failing; `cargoExposure`'s tokens differ for the
    git case too;
  - the template's edges equalling `cargoExposure`'s for registry and
    git-sourced lockfiles (only the default crates.io index is abbreviated);
  - a repeated package, an ambiguous bare-name dependency and a finding from a
    source the lockfile lacks failing closed;
  - bumping the repository's own crate passing, and dropping a dependent
    passing;
  - an affected crate keyed `via none`;
  - a PR adding the lockfile;
  - candidate and base scan errors;
  - unreadable, inconsistent and field-less JSON, with a passing control;
  - unreadable and dangling dependency graphs failing closed;
  - remediation, and both lockfiles clean;
  - scheduled and lockless runs taking plain `cargo audit`;
  - the base checkout step's settings, and the rendered `EVENT_NAME`;
  - tracking, asserted on the resulting issues (number, state, body marker,
    comments) held by the stateful fake GitHub boundary, which validates the
    repository flag, verbs, flags, bodies and an open issue to edit, comment on
    or close, applies creates, edits, comments and closes, and rejects the
    rest: unchanged no-fix exposure creating one `deferred` issue; the same scan
    repeated leaving the issue as it was; a verified compatible fix promoting
    the same issue to `actionable` once with one comment, then settling; a
    yanked-only or incompatible-major-only fix staying `deferred`, a
    re-published fix promoting and a later yank returning to `deferred`; a
    missing patched list, an unreadable range and an index that does not answer
    each being `unknown` (created if absent, never edited, never promoted, run
    failing); duplicates closing into the oldest issue; a fixed advisory
    closing its issue while another ecosystem's tracker and a foreign author's
    issue stay open; a foreign author's marker not standing in for the tracker;
    a write GitHub rejects failing the step and changing no issue; the fake
    rejecting malformed invocations; a failed scan, unreadable result and unsafe
    crate name changing no issue;
  - only the scheduled `track` job holding `issues: write`.
- Required-check guidance:
  `worker/deno/tests/required_status_check_guidance_test.ts` asserts
  `checkNamesFromWorkflow` leaves out a job whose `if:` limits it to `schedule`,
  and that the cargo-audit template's guidance lists only `Cargo Audit / audit`,
  not the scheduled `track` job.
- Fixtures: `worker/deno/tests/fixtures/cargo_audit/vulnerable_smallvec.json`
  and `worker/deno/tests/fixtures/cargo_audit/clean.json`, captured from real
  cargo-audit 0.22.2 runs.
- Red on base: the base template has no "Audit dependencies" step, so every
  behaviour test fails against `main`'s
  `worker/deno/lib/workflow_definitions.ts`.
- Ran
  `deno task test:unit tests/cargo_audit_template_5717_test.ts
  tests/workflow_template_audit_conformance_test.ts
  tests/workflow_definitions_test.ts tests/issue_4683_cargo_install_pins_test.ts
  tests/setup_workflow_sync_test.ts`
  `tests/required_status_check_guidance_test.ts` on the working tree of the PR
  #5881 review-fix that follows `8e76c162b`: 220 passed, 0 failed. `deno lint` and `deno fmt --check` on the two changed
  TypeScript files, and `markdownlint-cli2` on `docs/ADVISORY-LIFECYCLE.md`, are
  clean.
- Red on the previous head: with `7eed69592`'s template, "a dependent whose git
  revision changes is new exposure, as in cargoExposure" fails (the run exits 0,
  passing the changed revision as existing exposure).
- Red on the previous head: the twin test "the template's dependency edges match
  advisory-qualify's cargoExposure" fails against `cd64f3460a`'s template.
- Red on the previous head: with `cd64f3460a`'s template, the new test "a new
  path from a package that already reaches the crate fails" fails (the run exits
  0), as do the edited key assertions. The earlier head test file had 34 tests: 34
  passed, 0 failed on the head's template, and 15 passed, 19 failed against
  `cd64f3460a`'s template (many of those failures cover the later `track` job).
- `./quality.sh < /dev/null` last ran in full on the earlier head `fffe5922a1`:
  passed (deno tests 1244.2s); config integration and checkov were skipped on
  this host. It was not re-run for the review fix that rewrote the tracking
  tests and verified fixes: that fix ran `deno fmt --check`, `deno lint`,
  `deno check` and the unit tests named above, and CI runs the full gate on the
  pushed head.
- The lifecycle tests this PR added in an earlier push were rewritten against a
  stateful fake GitHub boundary (they asserted logged request text and call
  counts); they are branch-only tests, not tests on `main`.
- No test on `main` was edited or removed. This branch's own tests were updated
  to the `via <parent> -> <child>` key: the new-dependent test now also expects
  the new `app -> newdep@0.2.0` edge, and the transitive test expects both
  `app -> mid@2.0.0` and `mid@2.0.0 -> smallvec@1.6.0`.

Not done or not checked:

- No Deno fleet audit template, no Dependabot low/medium widening, and no
  remediation deadlines.
- The `track` job was run only against a stateful fake `gh` and a fake
  crates.io index, not a live repository or the real index: this run can write
  only to VibeCoder. It tracks at the next weekly scheduled run, not at the pull
  request. Its compatibility check is semver (same major, or same minor below
  1.0, or the exact version below 0.1) over the patched ranges `cargo audit`
  prints (`>=`, `>`, `<=`, `<`, `=`, `^` and bare versions, comma-separated);
  any other range is `unknown`. The parent requirements in `Cargo.toml` are not
  read, so a fix a parent's requirement forbids is still promoted to `actionable`
  for a human to adopt.
- The awk was run under mawk only, not gawk or BSD awk.
- This push edited two existing tests' helpers: the edge-parity test no longer
  drops sources (it abbreviates only the default crates.io index), and its
  `lock_dependents` call passes the source. Their assertions are kept.
