## Summary

A dependency-age incident is now keyed by repository, dependency, version and a
fingerprint of the failure's normalised age-failure lines. Before this change,
an open incident stood down every later age failure that named the dependency
until the eligibility date. It did so even when the resolver reported something
new, such as a new immature release, a changed constraint or a different
registry message. Now the same failure repeated on later PRs still stands down,
while a material registry or constraint change is diagnosed afresh. Native
selection outside Cargo, base-change rechecks with unchanged resolver output,
fleet-wide incident identity, broader audits and a fleet merge demonstration
remain outstanding.

Part of #5751.

## Spec

### Intent and Rationale

- The issue asks for "one verified incident/recheck state per affected
  dependency/constraint" and a "recheck after earliest eligibility or material
  registry/base change". The incident's dependency-only match could hold a stale
  verdict for up to 30 days after the registry or constraint changed.
- The resolver's own age-failure lines are the cheapest deterministic evidence
  of a material change. They need no registry call, and pnpm's text names the
  immature version, the range and the registry.

### Essential Design Decisions

- One normaliser, `normalisedDependencyAgeSignals`
  (`worker/deno/lib/ci_failure_classifier.ts`), feeds both the record path and
  the lookup path. It filters through `dependencyAgeSignalLines`, peels log
  prefixes, masks pnpm's clock-relative `(released N hours ago)` and any ISO
  date or timestamp, collapses whitespace, then deduplicates and sorts.
  `dependencyAgeSignalFingerprint` (`dependency_incident_ledger.ts`) hashes the
  result.
- A different fingerprint for the same dependency and version is a separate
  entry, not a replacement. Two PRs with different constraints each keep their
  own verified verdict.
- Persisted shape: the new `signalFingerprint` field is optional only for
  records written before it existed. Such records are read but ignored (never
  matched), so the first such failure is diagnosed afresh, and they are pruned
  at expiry. This applies the ledger's fail-open contract instead of keeping the
  replaced dependency-only rule.
- `recordDependencyIncident` takes the age-signal text as a required argument
  and refuses to record when that text has no age-failure line.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@2c303a92d46e — since
  2026-12-02T23:51:20Z (issue opened) — 6 overlapping, 0 cited by an owner, 3
  delivered by this issue. Classification: **partially superseded**. #5752
  (`3d6165ced692`), #5755 (`f3bbfe5c4a11`), #5778 (`d7c07313f8d5`) and #5858
  (`cb74d455ffa7`) delivered the age policy, dated routing, Cargo selection,
  transactional rollback and the incident ledger. #5765 (`54ba28fbc3f5`)
  delivered advisory qualification. The regression contracts in #5790, #5696,
  #5760 and #5769 are untouched. No `INTENT.md` exists. The commits were read
  from the recorded list and the earlier PR summary; a `gh issue view` in this
  run was refused by the API rate limit.
- pnpm 10's real messages, read from `resolving/npm-resolver/src/index.ts` on
  pnpm's `release/10` branch through the GitHub API, are
  `Version <v> (released
  <just now | N minute(s)/hour(s)/day(s) ago>) of <pkg> does not meet the
  minimumReleaseAge constraint`
  and `No matching version found for <dep> while
  fetching it from <registry>`.
  The tests use these shapes.
- The defined `spec-reviewer` and `standards-reviewer` agents failed with a
  model rate limit (HTTP 429). Both reviews ran as general-purpose sub-agents
  with the same brief.

## Evidence

This is a backend change. It is verified through the ledger API and through
`processPrCiFailure`, driven by `runPass`.

```mermaid
flowchart TD
    F[Undated dependency-age CI failure] --> N[normalisedDependencyAgeSignals → SHA-256]
    N --> L{Open incident: same repo, dependency token and fingerprint?}
    L -->|yes| S[Stand down: no agent run, no attempt]
    L -->|names dependency, fingerprint differs or absent| I[Log: evidence changed] --> P[Paid diagnosis]
    L -->|no| P
    P -->|no change + vibe-dependency-age verdict| R[recordDependencyIncident with the same fingerprint]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Canonical security rule, coding standards, injected guidelines,
  CI-fix and reviewer prompts agree; no automatic quarantine bypass or routine
  waiting for newest release. Use configured age, not hard-coded universal 24h.
  — evidence: PR #5752 (`3d6165ced692`), PR #5858 (`cb74d455ffa7`),
  `worker/deno/tests/configured_dependency_age_test.ts`,
  `prompts/ci_fix/prompt.md` — reviewer: partial — reason: the reviewer judged
  only this diff ("mostly not this diff's job"). The prompts, standards and
  configured-age reading landed in #5752 and #5858 on the default branch, and
  this diff keeps the CI-fix prompt in step with the code.
- **partial** — Native resolution selects eligible direct and transitive
  versions across Rust, Deno/npm, Actions and other managed ecosystems; retain
  eligible lock graph or roll back optional bumps if necessary. Never downgrade
  into a prohibited advisory or use an unverified/yanked release as a supposed
  fix. Use age-aware repo scripts and deterministic checks; avoid duplicated
  resolver logic. — evidence: `worker/deno/tests/cargo_age_selection_test.ts`,
  `worker/deno/tests/bump_refresh_transaction_test.ts` — reviewer: missing —
  reason: this diff does not touch selection. Cargo selection and rollback are
  on main from #5858. Deno/npm still has audit-and-rollback only, with no
  predecessor or parent search.
- **partial** — Deterministically classify known age-only failures separately
  from unknown registry failure, scanner failures, and real test failures;
  downstream skipped-setup noise must not drive repairs. Reuse one verified
  incident/recheck state per affected dependency/constraint; no repeated model
  calls, PR churn, generic needs-human escalation, or CI reruns while no
  eligible version can change the outcome. Recheck after earliest eligibility or
  material registry/base change. Pure optional bump PRs can be
  withdrawn/recreated later; preserve substantive work. — evidence:
  `worker/deno/tests/dependency_incident_ledger_test.ts::a changed constraint is rechecked and may record its own incident`,
  `worker/deno/tests/pr_ci_processor_human_gate_test.ts::Issue #5751 - a repeat with a different relative age stands down but a new immature release is rechecked`
  — reviewer: partial — reason: a material registry or constraint change is now
  rechecked. Still outstanding: a base-branch change that leaves the resolver
  output unchanged, fleet-wide (not host-local) incidents, and withdrawal of
  pure bump PRs.
- **partial** — Best-practices/workflow audit finds violations fleet-wide and
  files deduplicated issues; normal reviewed rollout, no direct protected-branch
  edits. Test too-young latest with aged predecessor, transitive/parent
  downgrade, no suitable version/yanked graph, older eligible fix, unknown age,
  different configured ages, threshold crossing, and no repeated paid repair.
  Preserve all quality and security gates. — evidence:
  `worker/deno/tests/pr_ci_processor_human_gate_test.ts`,
  `worker/deno/tests/dependency_age_workflow_scanner_test.ts` — reviewer:
  partial — reason: this diff adds a no-repeated-paid-repair test across a
  material change. The audit still detects only native Deno zero-age workflow
  bypasses, and the selection test matrix is Cargo-only.
- **met** — This issue owns age-selection and retry mechanics; #5717 owns
  advisory qualification and CVE issue lifecycle. — evidence: the diff touches
  no advisory or CVE code (`worker/deno/lib/advisory_qualify.ts` unchanged) —
  reviewer: met
- **missing** — Implement this before considering the work complete; demonstrate
  unrelated PRs can merge on successful policy qualification while the separate
  remediation issue stays open. — reviewer: missing — reason: the tracked-risk
  pass is on main from #5765, but no fleet merge demonstration was performed in
  this run.
- **unrequested** — Hostile-input tests for the two new masking regexes. —
  reviewer: unrequested — reason: the coding standards require one hostile case
  per regex run on untrusted log text.
- **unrequested** — An info log when an incident names the dependency but does
  not match. — reviewer: unrequested — reason: it records why a paid diagnosis
  ran despite an open incident, for operators.
- **unrequested** — Fingerprint-less (older) records are ignored. — reviewer:
  unrequested — reason: the persisted-data rule requires handling the old shape,
  and ignoring it keeps the fail-open contract without the replaced rule.
- **unrequested** — `recordDependencyIncident` refuses text with no age-failure
  line. — reviewer: unrequested — reason: there is no evidence to key the
  incident on, so recording would create an entry nothing can match.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — DRY: one owner per rule (the age-signal line test was
  restated) — evidence: `worker/deno/lib/ci_failure_classifier.ts:351` — reason:
  fixed in this diff (`normalisedDependencyAgeSignals` now iterates over
  `dependencyAgeSignalLines`)
- **violation** — Replacing a rule deletes the old one (old records kept the
  dependency-only match) — evidence:
  `worker/deno/lib/dependency_incident_ledger.ts:298` — reason: fixed in this
  diff (fingerprint-less records are ignored; test renamed and asserts null plus
  a positive control)
- **clean** — Regexes on untrusted log text (no overlapping quantifiers, a
  hostile case per pattern asserting output); like-with-like normalisation on
  both sides; persisted-shape old-record test; each new branch outcome tested;
  docs and prompt match the code; no behaviour assertion removed.
  Review-enforced rules checked: Australian English, change only what the issue
  changes, blocking self-review findings on changed lines.

## Test Plan

- `worker/deno/tests/ci_failure_classifier_test.ts`, new tests:
  - `ci_failure_classifier - normalisedDependencyAgeSignals masks clock-relative text`
  - `ci_failure_classifier - normalisedDependencyAgeSignals handles hostile input`
    (one long-digit-run case per new regex, asserting the exact output).
- `worker/deno/tests/dependency_incident_ledger_test.ts`, new tests:
  - `a repeat of the same failure stands down despite timestamp and relative age`
  - `a changed constraint is rechecked and may record its own incident`
  - `a record written before fingerprints existed is ignored, so the failure is diagnosed afresh`
    seeds the old on-disk shape, then records the same text as a positive
    control.
  - `recordDependencyIncident refuses signal text without an age-failure line`
- `worker/deno/tests/pr_ci_processor_human_gate_test.ts`: new test
  `Issue #5751 - a repeat with a different relative age stands down but a new immature release is rechecked`.
  PR 1 runs the agent and records the incident, PR 2 stands down, and PR 3
  (version 3.0.0) runs the agent again. On the base code PR 3 would have stood
  down.
- Existing ledger tests were edited only to pass the new required signal-text
  argument, using real pnpm lines. All assertions are kept:
  - In `findOpenDependencyIncident matches whole tokens within one repo`,
    records with fingerprints equal to the `serde_json` and `pin-project-lite`
    lookups were added, so whole-token matching is the only rule that refuses
    them. With `mentionsToken` temporarily changed to a substring match, the
    test failed (13 passed, 1 failed); it passes after restoring.
  - `prunes expired entries`, `records, reuses and refuses` and
    `warns before replacing a corrupt ledger` keep the same protection.
- Existing processor incident tests are unchanged and pass.
- Focused run, `deno task test:unit` over the three test files above: 119
  passed, 0 failed.
- Full gate, `./quality.sh < /dev/null`, on the final code commit `8b0d2f76ea`:
  passed (exit 0). Config integration and Checkov were reported as SKIPPED
  (`.config.json` absent, Checkov not installed); every other stage passed.

## Merge verification

Required CI and the routine code review are pending.

## Remaining work and risks

Not done in this PR:

- native predecessor and parent selection for Deno/npm and other non-Cargo
  ecosystems;
- a recheck on base-branch change when the resolver output is unchanged;
- fleet-wide (not host-local) incident identity;
- withdrawal of pure bump PRs;
- broader workflow-audit detection;
- a live fleet merge demonstration.

Not verified:

- the masks against a real pnpm run (pnpm is not installed here; the shapes come
  from pnpm's source);
- any wording pnpm may print outside `just now` / `N unit(s) ago`. Unmasked
  wording would fail open, costing a fresh diagnosis per repeat.
