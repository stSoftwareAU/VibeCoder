# PR Summary — Issue #5939: cover nested lockfiles, known exploitation and Java in the advisory lifecycle

Closes #5939

Delivered in two parts. PR #6181 merged everything but the Deno fleet template,
which runs these commands from a pinned VibeCoder commit and so needed them on
`main` first. The second part adds that template.

## Summary

- `advisory-qualify --base-root … --candidate-root …` and
  `advisory-track --locks-root …` cover every `deno.lock` of a checkout, nested
  ones included.
- The fleet `cargo-audit` and `npm-audit` templates qualify and track every
  nested lockfile, and keep one issue per advisory and package across them.
- Every pull request audit compares with the merge candidate's own first parent.
  The event's `base.sha` could be older, which blamed a pull request for
  exposure the base branch already had.
- The fleet `java-dependency-check` template reads JSON reports, compares the
  candidate with its base and fails closed. It also collects the dependency jars
  first: Dependency-Check reads jars, so the old template scanned a plain
  checkout with nothing in it and always passed.
- Tracking issues record exposure (withheld in a public repository), how the
  issue may be handled, and whether CISA lists the advisory as exploited. A
  newly listed advisory escalates its own issue and comments once.

- Second part: the new `deno-audit` fleet template qualifies every `deno.lock` of
  a pull request against its exact base and tracks advisories on a schedule. The
  setup audit reports a repository's plain `deno audit` workflow as partial.

## Spec

### Intent and Rationale

- Closes the gaps PR #5915 marked partial, except adoption in a fleet repository.
- The Deno template runs VibeCoder's own commands instead of restating their
  rules in shell. The cost is that a fix there reaches a fleet repository only
  when the pinned commit is moved.

### Essential Design Decisions

- An exploited catalogue that cannot be read in full fails the run before any
  write, as every other failed feed does.
- A lockfile the base lacks is all new exposure, held to the canonical minimum
  age, because a pull request must not set its own.
- A nested lockfile's exposure keys carry its path, so moving a vulnerable
  lockfile fails as new exposure.
- No remediation deadline is added. The document records it as an open owner
  decision.

### Undiscoverable Facts

- The Maven and Gradle collection step was run for real on a two-module Maven
  build with a separate nested Gradle build. The Dependency-Check action itself
  was not run: it needs Docker and its published image.
- CISA's own site refused this environment, so the catalogue is read from CISA's
  GitHub mirror, whose `count` and entries were checked by hand.
- The Java template is not offered to a repository that already has a
  Dependency-Check workflow, because the setup audit counts that as present.

## Acceptance

| Criterion | State | Evidence |
| --- | --- | --- |
| Nested lockfile inventories | met for Deno, Cargo and npm | `advisory_inventories_5939_test.ts`, `audit_template_inventories_5939_test.ts` |
| Structured Java output | met in the template | "the Java check fails on new findings only", "a Java scan that is missing, malformed, partial or covers nothing fails" |
| Exact base and merge candidate, unchanged locks included | met | "every audit compares with the base the merge candidate was built on…"; `audit_template_ready_for_review_5717_test.ts` |
| Exposure, private handling, next review | met | "only a private repository's issue says how the package is reached"; `advisory_lifecycle_test.ts` |
| Active-exploitation escalation | met | "…escalates its own issue once, with no fix to adopt", "exploitation escalates the same issue once…" |
| Promotion of the same issue | already met | "a newly fixable advisory promotes the same issue"; `npm_audit_track_5717_test.ts` |
| Concurrent dedup | met | "two overlapping runs that both file an issue are reconciled to the oldest by the next run" |
| Safe permissions | already met | `audit_config_test.ts`; "track is the only job with a write scope" |
| Unchanged-exposure rule and #5878's exception | unchanged | `advisory_qualify_test.ts` |
| Deno fleet template | met | `deno_audit_template_5939_test.ts` runs its steps on a real merge with this checkout's commands |
| Adoption in a fleet repository | follow-up | needs writes to another repository |

## Evidence

```mermaid
flowchart LR
    C[Merge candidate] --> L[Every lockfile, nested too]
    B[Its first parent] --> L
    L --> Q{Exposure the base lacks?}
    Q -->|no| P[Pass as tracked risk]
    Q -->|yes, or scan incomplete| F[Fail]
    S[Scheduled scan] --> K[Match CVE ids with CISA's catalogue]
    K --> I[One issue per advisory: create, update, promote, escalate, close]
```

## Test Plan

- New: `advisory_inventories_5939_test.ts` (real directory trees) and
  `audit_template_inventories_5939_test.ts` (the rendered steps under bash, with
  real git merges for the base step).
- Second part: `deno_audit_template_5939_test.ts` and a setup audit test. The
  lockfiles in them list no package, so no advisory service was asked. The
  workflow has not run on GitHub. `workflow_auditor_test.ts`: the list of
  templates that need a root project file gains `deno-audit`.
  `ci_deno_parity_6017_test.ts`: four template steps install Deno now, not two.
- Extended: `advisory_track_test.ts`.
- Changed base tests:
  - `cargo_audit_template_5717_test.ts` and `npm_audit_template_5717_test.ts`:
    the two assertions that the base checkout uses `base.sha` are replaced by
    the test that runs the new step on a real merge.
  - `cargo_audit_template_5717_test.ts`: the scan failure now names the
    lockfile.
  - `npm_audit_track_5717_test.ts`: the exact issue body has three more lines.
  - `workflow_template_audit_conformance_test.ts`: the Java job may take 45
    minutes, since it builds and scans two trees.
