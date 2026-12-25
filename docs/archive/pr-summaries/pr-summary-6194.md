## Summary

`advisory-track` (which the `deno-audit` template runs) and the `npm-audit`
template both key tracking issues `npm:<package>`, and each closed the ones only
the other found. The marker now ends with a `tracker="…"` field, and each
tracker reconciles its own issues only.

- **Writers.** `advisory-track` writes `tracker="advisory-track"`; the templates
  write `tracker="npm-audit"` and `tracker="cargo-audit"`.
- **Older issues.** A marker without the field is still read. Its tracker comes
  from a body line only one writer produces: `- Verified fixed version:` for
  `advisory-track`, `- Fix suitability:` for the templates. The tracker's next
  update writes the field.
- **Still to do.** `deno-audit` runs `advisory-track` from the pinned
  `DENO_ADVISORY_TOOL_COMMIT`, which predates this change. The pin can only move
  to a commit on `main`, so that follows this merge.

Part of #6194

## Spec

### Intent and Rationale

- Two writers shared one marker with nothing saying which of them filed an
  issue, so "not in my scan" was read as "resolved". Naming the tracker removes
  the ambiguity at its source.

### Essential Design Decisions

- An advisory both trackers find has one issue per tracker. A shared issue would
  be rewritten in turn by two body formats and two fix assessments, and closed
  by whichever tracker stopped finding it first.
- `tracker` is the last field on purpose. Older readers expect `-->` straight
  after `recheck`, so they ignore the new markers instead of closing the issues.
- Persisted shape: the old marker is read, not converted. An older issue with
  neither identifying line (a hand-edited body) can still be updated or closed
  by any tracker that reads its key, as before.
- `advisoryTrackingReader` is unchanged because it is also the workflow
  auditor's detection pattern; changing it would file a sync issue in every
  repository that already has a `track` job.
- `listTrackedAdvisories` still returns every tracker's issues, because the
  `alert-feed` task counts them all. Only `runAdvisoryTrack` filters.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@5a02cd7653cc — since
  2026-12-25T08:24:07Z (issue opened). Checked by hand through the commits API:
  no later commit on `main` touches `advisory_lifecycle.ts`,
  `advisory_track.ts`, `workflow_definitions.ts` or `ADVISORY-LIFECYCLE.md`, and
  the repository has no `INTENT.md`. Classification: **actionable**.
- The issue says #6183 fixed the `crates.io:` fault and quotes "Adopting the
  Deno template". Both are in PR #6195, still open, so neither is on `main` and
  that sentence could not be edited here. Its advice to avoid `npm-audit` goes
  out of date once this merges and the pin moves.
- Every version of both writers on `main` since each began filing issues has
  written its identifying line (checked through the contents API).

## Evidence

Backend change; no UI file is touched.

```mermaid
flowchart LR
    I["Open issue with an npm: marker"] --> F{"tracker field?"}
    F -->|"names this tracker"| R["Reconcile: update or close"]
    F -->|"names another"| L["Leave alone"]
    F -->|"absent"| B{"Body line of one writer?"}
    B -->|"this tracker's"| R
    B -->|"the other's"| L
    B -->|"neither"| R
```

- **Red, then green.** Against the unfixed code, "each tracker leaves open the
  issue only the other finds, and closes its own" failed: the lodash and
  minimist issues were closed and lodash was filed again. It passes now.
- **Pinned tool, one-off run, not committed.** With `advisory-track` taken from
  the pinned commit `729a5da6` and the new `npm-audit` template, that same test
  passes. The other three #6194 tests in the file fail there, because the pinned
  command does not write the field.
- `./quality.sh`: passed on the final code. `checkov` (not installed here) and
  `config integration` (no `.config.json`) were skipped.
- Issues cited: #6183: Adopt the Deno advisory workflow in one fleet repository
  and record the first runs; #6194: this issue.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — With both templates in one repository, a run of one leaves open
  the issues only the other finds. — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts::Issue #6194: each tracker leaves open the issue only the other finds, and closes its own`
  — reviewer: partial — reason: met for issues that carry the new field, even
  with the pinned tool; still to do is moving `DENO_ADVISORY_TOOL_COMMIT` to a
  `main` commit holding this change, because until then a `deno-audit` run
  closes `npm-audit` issues filed in the older format and not yet rewritten
- **met** — Issues already filed in the current marker format are still read. —
  evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts::Issue #6194: an issue filed before the marker named its tracker stays with its writer`
  — reviewer: met
- **unrequested** — an advisory both trackers find now has two open issues, one
  per tracker — reviewer: unrequested — reason: follows from each tracker owning
  its issues; sharing one would bring the closing fault back
- **unrequested** — the field and filter also cover `cargo-audit` and its
  `crates.io:` issues — reviewer: unrequested — reason: both templates render
  the same helper, so a separate npm-only path would be extra code

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — a list left incomplete by a new member: the header's list of
  what the marker holds omitted the tracker — evidence:
  `worker/deno/lib/advisory_track.ts:13` — reason: fixed in this diff
- **violation** — "only its own issues" was claimed without the unknown-tracker
  exception — evidence: `worker/deno/commands/advisory_track.ts:4`,
  `docs/ADVISORY-LIFECYCLE.md:556` — reason: fixed in this diff
- **clean** — dummy and "how" tests, edited expectations still go red, tests
  able to fail on the wrong input, nothing only for tests, fakes mirror
  producers, changed call sites tested, shared-helper callers, insertion points,
  Australian English, persisted shape, twinned TypeScript and jq readers, regex
  safety, redaction. Its optional notes were taken too: a test-only distinction
  was removed, and a cargo test and a sentence on older installed templates were
  added

The reviewers read the first commit. The fixes above came after and were not
sent back to them.

## Test Plan

On the final code, `deno task test:unit` over the five test files below: 188
passed, 0 failed.

- `worker/deno/tests/npm_audit_track_5717_test.ts`: four #6194 tests run the
  real `runAdvisoryTrack` and the real rendered `npm-audit` step over one issue
  store. They cover issues only one side finds, an advisory both find, and
  older-format issues being updated or closed by their own tracker only.
- `worker/deno/tests/cargo_audit_template_5717_test.ts`: a new test leaves
  `advisory-track`'s `crates.io:` issues open, with a control that is closed.
- `worker/deno/tests/advisory_lifecycle_test.ts`: older markers still parse, and
  a table covers each way a tracker is attributed.
- `worker/deno/tests/advisory_track_test.ts`: an issue naming another tracker is
  neither updated nor closed.
- `worker/deno/tests/alert_feed_template_test.ts`: an alert covered by an
  `npm-audit` issue is still skipped.
- `worker/deno/tests/support/fake_osv.ts`: the fake OSV feed, moved out of
  `advisory_track_test.ts` so two files share it.

**Existing expectations changed.** No test was removed. Marker expectations in
the lifecycle, npm and cargo tests now include the `tracker` field, because the
issue requires the marker to say which workflow filed it. Key, aliases, state,
first-seen and review date are still asserted. One negative npm check moved from
`recheck="" -->` to `recheck=""`, since the old text could no longer match any
marker.

**Not checked.** No run against real GitHub issues or a fleet repository.
