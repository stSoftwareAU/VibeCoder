## Summary

The CI-fix dependency-age incident record (#5778, #5858) stood down a later
failure whenever its age-signal lines merely named the recorded dependency. A
changed constraint, version or registry message, or a base-branch change to a
dependency input, could therefore be suppressed for up to 30 days with no new
diagnosis. This branch adds the material-change rechecks that record left
outstanding.

An incident is now keyed by repository, dependency, version and a SHA-256
fingerprint of the failure's normalised age-failure lines. Log timestamps, ISO
dates, JavaScript `Date.toString()` dates and pnpm's clock-relative "released N
hours ago" are masked, so the same failure on a later run or PR still stands
down; a different constraint, version
or registry message does not match, is diagnosed afresh and may record its own
incident. The incident also records the base branch and, when it can be read,
its head commit, read before the agent runs. A matching repeat is rechecked only
when the incident has that base commit and the failing PR targets the same base
branch: then a base change to a dependency-resolution input, or a comparison
that cannot be trusted (fail open), triggers a recheck. Otherwise the
fingerprint match alone stands down. Native selection for the other ecosystems,
a fleet-wide incident record and a live fleet demonstration remain outstanding.

Part of #5751.

## Spec

### Intent and Rationale

- Standing down is only safe while the evidence the verdict answered is
  unchanged. The incident record must not outlive the facts it was proved
  against, and an unrelated base commit must not buy a paid diagnosis either.
- The repeat-repair cost the issue targets is preserved: the same failure (same
  dependency, version, constraint and registry message) still stands down
  without an agent run, an attempt or a comment.

### Essential Design Decisions

- `normalisedDependencyAgeSignals` (`worker/deno/lib/ci_failure_classifier.ts`)
  reduces `dependencyAgeSignalLines` to what identifies the failure: log
  prefixes peeled, relative release age, ISO dates and JavaScript
  `Date.toString()` dates masked, whitespace collapsed, then deduplicated and
  sorted. The latter covers the moving publication cutoff in pnpm 10.20–10.26.
- `dependencyAgeSignalFingerprint` hashes those lines.
  `recordDependencyIncident` refuses a verdict whose signal text has no
  age-failure line, and keeps one entry per repository, dependency, version and
  fingerprint.
- `findOpenDependencyIncident` matches only when the dependency is a whole token
  on an age-signal line and the fingerprint is equal. Records written before the
  fingerprint existed are ignored (never match, never suppress) and expire
  within 30 days.
- The base head commit is read by `readBaseHeadSha` before any agent run, so a
  verdict never claims a base newer than the one it was proved against. An
  unsafe ref name or an API failure leaves it unset; the fingerprint still
  applies and only the base recheck is unavailable.
- `baseDependencyChangeCheck` compares the recorded commit with the base head.
  `isDependencyResolutionPath` counts a manifest or lockfile the bump scanner
  classifies, a Deno, pnpm, npm, Renovate or Cargo age configuration, or a
  workflow. Any failure, a status other than `ahead` or `identical`, an
  unreadable file count, 300 or more files, or a rejected request is treated as
  changed (fail open). A record proven on another base branch is not compared.
- Re-proving the same failure on a new base moves the incident to the new base
  commit with the new date (`rebased`), so later repeats stand down against that
  base. Expiry stays the only clear: the CI-fix lane never sees a passing check,
  and a material change is a non-match, not a clear.
- `DENO_CONFIG_FILES` and `PNPM_WORKSPACE_FILE` in
  `configured_dependency_age.ts` are exported so the path test shares the
  age-config file names instead of copying them.

### Undiscoverable Facts

- The incident ledger is host-local. A recheck on one host does not inform
  another.
- No CI script prints the `vibe-dependency-age:` line yet, so the record is
  written only from an agent's verdict.

## Evidence

Backend-only change, with no UI files.

```mermaid
flowchart TD
    A[Dependency-age CI failure] --> B{Open incident names the dependency<br/>on an age-signal line?}
    B -->|no| P[Ordinary paid diagnosis]
    B -->|yes| F{Normalised age-failure lines equal<br/>to the incident's?}
    F -->|no: material change| P
    F -->|yes| G{Incident has a base commit and the<br/>base branch is the same?}
    G -->|no| S[Stand down: no agent, no attempt]
    G -->|yes| H{Base changed a dependency input,<br/>or comparison untrusted?}
    H -->|yes| P
    H -->|no| S
    P -->|no change + verdict, same failure, new base| R[Incident moves to the new base]
```

Verification uses the production entry points: `findOpenDependencyIncident`,
`recordDependencyIncident` and `processPrCiFailure` through the same CI-fix
runner the worker uses. The GitHub compare answers come from a fake that holds
state for the old and the new base, and the tests assert the resulting
stand-down or recheck decision, not the requests the fake saw.

## Test Plan

- `worker/deno/tests/ci_failure_classifier_test.ts` (new tests):
  - `normalisedDependencyAgeSignals masks clock-relative text`;
  - `normalisedDependencyAgeSignals masks pnpm publication cutoffs`;
  - `normalisedDependencyAgeSignals handles hostile input`.
- `worker/deno/tests/dependency_incident_ledger_test.ts` (new tests):
  - a repeat of the same failure stands down despite timestamp and relative age;
    a changed constraint is rechecked and may record its own incident; a record
    written before fingerprints existed is ignored;
  - a pnpm publication cutoff change reuses the existing incident; a changed
    immature version still triggers a recheck;
  - `recordDependencyIncident` refuses signal text without an age-failure line;
  - `isDependencyResolutionPath` tells dependency inputs from unrelated files;
  - a matched incident recorded on a base is rechecked only when the base
    changed a dependency input; a failed comparison rechecks; a record without a
    base commit is never rechecked;
  - re-proving the same failure on a new base moves the incident to that base;
  - `baseDependencyChangeCheck` fails open on every untrusted answer, treats a
    renamed lockfile (the old path is listed separately) as a change, and
    refuses an unsafe ref or SHA; `readBaseHeadSha` accepts only a commit SHA.
- `worker/deno/tests/pr_ci_processor_human_gate_test.ts` (new tests):
  - `a repeat with a different relative age stands down but a new immature
    release is rechecked`;
  - `pnpm publication cutoff changes do not repeat paid repair`;
  - `the same age failure is rechecked once after a material base change, then
    stands down`.
    It runs the processor against a stateful compare fake that answers
    differently for the old and new base, and asserts four outcomes: the first
    failure is diagnosed, a source-only base change stands down, a base change
    that renames the lockfile is rechecked, and the repeat that follows stands
    down against the new base.
- Edited existing tests, recorded under TDD rule 3:
  - `findOpenDependencyIncident matches whole tokens within one repo`,
    `findOpenDependencyIncident prunes expired entries` and
    `recordDependencyIncident records, reuses and refuses` /
    `warns before replacing a corrupt ledger`.
  - Obsolete base behaviour: `recordDependencyIncident` took no signal text, and
    a lookup matched on a bare mention such as `no matching SERDE 1.0`,
    `serde_json 1.0 too young` or `left-pad`.
  - Remaining behaviour: the record now takes the age-failure signal text, and
    lookups are given a real pnpm age-failure line. The whole-token rule,
    repository scoping, expiry pruning and refusal rules are asserted exactly as
    before.
  - Covering path: the same tests in
    `worker/deno/tests/dependency_incident_ledger_test.ts`, with
    fingerprint-equal entries added for the look-alike (`serde_json`,
    `pin-project-lite`) negatives so only the whole-token rule can refuse them.
  - No test was removed.
- Earlier local runs (before the pnpm publication-cutoff review fix), from
  `worker/deno`: `deno test -A` over
  `tests/dependency_incident_ledger_test.ts`,
  `tests/pr_ci_processor_human_gate_test.ts` and
  `tests/ci_failure_classifier_test.ts`: 126 passed, 0 failed.
  `deno fmt
  --check`, `deno lint` and `deno check` over the changed files
  passed. Fresh CI is required for the publication-cutoff regression tests.
- The unrelated `tests/fleet_babysitter_chromium_check_4738_test.ts` ("watch
  announces its App identity once across two successful browser probes") failed
  once in an earlier pre-push parallel run. It passes alone (20 of 20, and the
  single test three times in a row), and the PR touches nothing it reads, so it
  is treated as a timing flake under load.

## Acceptance Criteria

- **partial** — Reuse one verified incident/recheck state per affected
  dependency/constraint, and recheck on a material registry or base change —
  evidence: `worker/deno/tests/dependency_incident_ledger_test.ts` and
  `worker/deno/tests/pr_ci_processor_human_gate_test.ts` (fingerprint match,
  material-change recheck, base-change recheck). The ledger remains host-local;
  without a recorded base commit, or on a different base branch, only the
  fingerprint match controls stand-down. Fleet-wide identity and these base
  recheck gaps remain outstanding under #5751.
- **missing** — Native resolution selects eligible direct and transitive
  versions across Deno/npm, Actions and other managed ecosystems — reason: this
  change covers the incident recheck only; native predecessor and parent
  selection for those ecosystems is later work under #5751
- **missing** — Pure optional bump PRs are withdrawn and recreated later, and
  the fleet-wide best-practices audit files deduplicated issues — reason: not
  part of this change; the incident record is host-local, and the live fleet
  demonstration (GRQ-AutoTrader#7859 replay) was not run

## Merge verification

Required CI and the routine code review run on the pushed head.

## Remaining work and risks

- Incident identity is host-local, not fleet-wide.
- A comparison that lists 300 or more files, or an untrusted answer, rechecks
  rather than standing down, which can cost one extra diagnosis on a busy base.
- Native predecessor and parent selection for Deno/npm, Actions and other
  ecosystems, withdrawal of pure bump PRs and a live fleet demonstration are not
  part of this change.
- The GRQ-AutoTrader#7859 live-registry replay was not run.
