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
- fails on any advisory, crate and version the base lacks, and on a failed or
  unreadable scan (exit other than 0 or 1, JSON without the expected fields, or
  an exit status that disagrees with the finding list);
- passes an advisory already on the base at the same crate version, listing it
  in the step summary as a tracked risk, not a clean scan.

A scheduled run, and a repository with no committed `Cargo.lock`, still run
plain `cargo audit`, which reports every advisory. `docs/ADVISORY-LIFECYCLE.md`
now describes this in place of the old "still runs plain `cargo audit`" line.

Earlier merged PRs (#5765, #5782, #5794, #5795, #5805, #5874) delivered
VibeCoder's own qualification gate, the tracker, fix suitability and yanked-pin
retention. Every criterion remains partial (see below).

Part of #5717.

## Spec

### Intent and Rationale

- Fleet repositories cannot run VibeCoder's `advisory-qualify`. Repository
  Isolation forbids a cross-repo shared action for a gate, so the template does
  the comparison itself with the tools a runner already has (`cargo-audit`,
  `jq`, `comm`).
- `cargo audit --json` is structured output. Its exit codes were observed on
  cargo-audit 0.22.2 in this run: 0 clean, 1 with findings, 2 with empty stdout
  for a missing or unparsable lockfile. Anything else fails closed.

### Essential Design Decisions

- **The comparison is narrower than `advisory-qualify`, and says so.** It keys
  exposure on advisory, crate and version, not on dependency paths, so a new
  dependent of an already-affected crate passes. The template marks this with a
  `SIMPLE-ON-PURPOSE:` line, and the step summary and the doc name the narrower
  key rather than VibeCoder's "unchanged exposure" term.
- **Fix suitability and minimum age are not judged here,** and the template
  files no tracking issue. A tracked-risk pass is unconditional on fix
  availability. This matches VibeCoder's own gate today, because no remediation
  deadline is defined, so no fix is "due".
- **No committed `Cargo.lock`, so no comparison.** Plain `cargo audit` generates
  a lockfile in that case (observed: exit 0 in a `Cargo.toml`-only crate). The
  step keeps that behaviour, so lockless repositories are not newly blocked.
- VibeCoder's own `.github/workflows/cargo-audit.yml` is unchanged. The
  repository has no `Cargo.lock`, so its steps never run.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@26cd124a455f — since
  2026-12-01T18:58:25Z (issue opened) — 7 overlapping, 0 cited by an owner, 2
  delivered by this issue — INCOMPLETE: `commands/notify_audit_failure.ts` is
  not a file at that path on main and no commit since the issue was opened
  touched it, so it was not checked. **Classification: partially superseded.**
  #5765 and #5805 (this issue) delivered earlier parts; #5752, #5755 and #5873
  (Issue #5751) moved minimum age to selection time. None of them touched
  `worker/deno/lib/workflow_definitions.ts`. The notifier lives at
  `worker/deno/commands/notify_audit_failure.ts`, which this diff does not
  touch.
- The GitHub API rate limit was exhausted during this run, so the listed commits
  were not re-read through `gh api`. The classification rests on the worker's
  record and on reading `main` locally.
- cargo-audit's behaviour was observed on 0.22.2 (the pinned
  `CARGO_AUDIT_VERSION`) against a lockfile holding `smallvec 1.6.0`
  (RUSTSEC-2021-0003). The fixtures under
  `worker/deno/tests/fixtures/cargo_audit/` are those real outputs.
- No owner comment supplies numerical remediation deadlines, so none is added.

## Evidence

Backend and CI-template change only; there are no UI files.

```mermaid
flowchart TD
    E{event} -->|schedule| P[plain cargo audit: every advisory]
    E -->|pull_request| L{Cargo.lock committed?}
    L -->|no| P
    L -->|yes| S["cargo audit --json on candidate,<br/>and on base/Cargo.lock if present"]
    S -->|exit not 0/1, unreadable JSON| F[fail closed]
    S --> C{advisory + crate@version<br/>not on base?}
    C -->|yes| N[fail: new or changed exposure]
    C -->|no| T[pass: listed as tracked risk]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Use complete inventories and fresh advisory data on every
  release-bound non-draft PR (unchanged lockfiles included). Migrate VibeCoder's
  own audit workflow and reusable fleet patterns — evidence:
  `worker/deno/tests/cargo_audit_template_5717_test.ts::Issue #5717: a candidate scan error fails closed`,
  `.github/workflows/advisory-qualification.yml` — reviewer: partial — reason:
  the Rust fleet template now qualifies against the base and fails closed, but
  there is no Deno fleet audit template, and the Rust comparison does not apply
  the full contract (paths, suitability, age).
- **partial** — File/reconcile one deduplicated issue per canonical upstream
  advisory and affected dependency in each affected repo, including low/medium
  severity and confirmed no-fix cases — evidence:
  `worker/deno/tests/advisory_track_test.ts` (earlier PRs) — reviewer: partial —
  reason: not touched here. The Dependabot feed still reads high and critical
  only, the deadline field is a placeholder, and the fleet Rust template files
  no tracking issue.
- **partial** — No available fix: report and create/update tracked issue, keep
  it open, defer repair execution with a recheck date — evidence:
  `worker/deno/tests/advisory_track_test.ts` (earlier PRs) — reviewer: partial —
  reason: no remediation deadline is set on promotion, and a fleet Rust
  unfixable finding passes the PR with no issue filed.
- **partial** — Tests: repeated observations dedup, cross-feed aliases,
  unfixable finding passes advisory qualification but files issue — evidence:
  `worker/deno/tests/cargo_audit_template_5717_test.ts` — reviewer: partial —
  reason: no deadline-transition test (policy defines no deadline), and no
  demonstration on a representative Deno/Rust fleet repository. The new tests
  run the real template step against a fake `cargo` built from observed output.
- **partial** — A published patched version is not necessarily a suitable fix —
  evidence: `worker/deno/tests/advisory_fix_suitability_test.ts` (earlier PRs) —
  reviewer: partial — reason: VibeCoder's side covers all six cases; the fleet
  Rust template does not judge suitability or minimum age.
- **partial** — First reconcile the standards and agree any numerical
  remediation deadlines with the owner — evidence: `docs/ADVISORY-LIFECYCLE.md`
  — reviewer: partial — reason: no owner comment agrees numerical deadlines, and
  the contract defines none.
- **partial** — Non-regression qualification is mandatory, not merely a
  recommendation — evidence:
  `worker/deno/tests/cargo_audit_template_5717_test.ts::Issue #5717: unchanged exposure on the base passes as tracked risk`,
  `worker/deno/tests/cargo_audit_template_5717_test.ts::Issue #5717: increased exposure fails and names only the new advisory`
  — reviewer: partial — reason: the fleet Rust template now passes base exposure
  and fails new exposure, but compares no dependency paths. There is no Deno
  fleet form, and no unrelated fleet PR has yet been shown merging under it.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — DRY / twinned rule: the template's shell comparison is a
  second, narrower copy of `qualifyMergeCandidate`, and labelled its pass with
  the owner's "unchanged exposure" term — evidence:
  `worker/deno/lib/workflow_definitions.ts` — reason: fixed in this diff. The
  summary heading now names the narrower key ("already on the base branch at the
  same crate version"), and a `SIMPLE-ON-PURPOSE:` line marks the cut. A fleet
  repository cannot call `advisory-qualify` under Repository Isolation.
- **violation** — prose about the PR's own change claimed "unchanged exposure"
  for a path-blind comparison — evidence: `docs/ADVISORY-LIFECYCLE.md` — reason:
  fixed in this diff. The bullet now says it compares no dependency paths and
  that a new dependent of an affected crate passes.
- **violation** — "how" assertions on the fake's recorded calls in the scheduled
  test — evidence: `worker/deno/tests/cargo_audit_template_5717_test.ts` —
  reason: fixed in this diff. The test now asserts exit codes only; the
  vulnerable-base case would pass on the pull-request path, so the exit code
  proves which path ran.
- **violation** — the per-entry field guard in the jq predicate had no test —
  evidence: `worker/deno/tests/cargo_audit_template_5717_test.ts` — reason:
  fixed in this diff. A case with `package.version` deleted now fails closed.
- **violation** — tests skipped silently when `jq` or `bash` was missing —
  evidence: `worker/deno/tests/cargo_audit_template_5717_test.ts` — reason:
  fixed in this diff. The skip is removed, so a missing tool fails the tests.
- **clean** — reviewer-checked: named tests exist; the base checkout step's
  `if`, `ref` and `persist-credentials` are asserted; "Check where you insert"
  (review-enforced) holds; dummy-test rule 1 (review-enforced) holds; fail-loud
  paths exit non-zero; bash 3.2 and BSD portability; temp-dir isolation;
  Australian English; no hidden paths staged.

## Test Plan

- New: `worker/deno/tests/cargo_audit_template_5717_test.ts`. It parses the real
  rendered `cargo-audit` template, then runs its "Audit dependencies" step under
  bash with a fake `cargo` on `PATH`. The fake mirrors the observed cargo-audit
  0.22.2 contract: JSON plus exit 0 or 1, or exit 2 with empty stdout for a
  missing lockfile. It covers:
  - unchanged base exposure passing as a tracked risk;
  - new exposure against a clean base;
  - increased exposure, naming only the new advisory;
  - a PR that adds the lockfile;
  - candidate and base scan errors;
  - unreadable, inconsistent or field-less JSON, with a passing control;
  - remediation;
  - both lockfiles clean;
  - scheduled and lockless pull-request runs taking plain `cargo audit`;
  - the base checkout step's settings.
- Fixtures: `worker/deno/tests/fixtures/cargo_audit/vulnerable_smallvec.json`
  and `worker/deno/tests/fixtures/cargo_audit/clean.json`, captured from real
  cargo-audit 0.22.2 runs in this session.
- Red on base: the base template has no "Audit dependencies" step
  (`git show origin/main:worker/deno/lib/workflow_definitions.ts` contains no
  such name), so every behaviour test fails there.
- Ran
  `deno task test:unit tests/cargo_audit_template_5717_test.ts
  tests/workflow_template_audit_conformance_test.ts
  tests/workflow_definitions_test.ts`
  on the final head: 107 passed, 0 failed. On the first commit, the wider set
  (adding `tests/issue_4683_cargo_install_pins_test.ts`,
  `tests/workflow_hardening_test.ts` and `tests/setup_workflow_sync_test.ts`)
  gave 182 passed, 0 failed.
- `./quality.sh < /dev/null` on head `b7f29ef52e`: passed (deno tests 1444.7s);
  config integration and checkov skipped, as no `.config.json` or checkov is on
  this host.
- No existing test was edited or removed.

Not done or not checked:

- No Deno fleet audit template, no Dependabot low/medium widening, and no
  remediation deadlines.
- No live demonstration on a fleet repository: this run can write only to
  VibeCoder.
- Dependency-path comparison in the fleet Rust template.
