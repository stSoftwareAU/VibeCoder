# PR Summary — Issue #5699

## Summary

`releaseToolVersions(tag)` now refuses a `tool-versions.json` whose `release`
field names a different release than the tag it was downloaded from. Both
names are compared with an optional leading `v` stripped, which is how
`.github/scripts/next-release-tag.sh` normalises tags. The refusal is a failed
`Result` that names both releases, and it happens before `gh attestation
verify` runs. Before this change, a mis-uploaded or swapped asset was accepted
as that tag's manifest, and `./run.sh upgrade` and setup's update-mode step
pinned the other release's tool versions without saying so. Closes #5699.

## Spec

### Intent and Rationale

- Build provenance (#5677) cannot catch this: the attestation binds the file's
  digest to `release-tag.yml` on `main`, not to a tag. A manifest attested for
  `1.0.7` still verifies when it sits on `1.0.8`. The tag check therefore has
  to live in the reader.
- The issue allowed "refuse (or at least warn)". This change refuses. A
  mismatch means the versions belong to another release, so a warning would
  still pin the wrong tools.

### Essential Design Decisions

- The comparison strips only the optional `v` prefix and then compares the
  strings exactly, not numerically. `1.0.08` and `1.0.8` are different tags,
  and the manifest is minted with `--release <tag>` from the same tag.
- The check runs before `verifyManifest`, so no attestation call is spent on a
  manifest that is refused anyway.
- Both callers already handle a failed lookup without change.
  `worker/deno/commands/upgrade.ts` refuses, writes nothing and quotes the
  reason. `worker/deno/setup/update_mode_setup.ts` falls back with a note that
  quotes the reason.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@76c4706c4046 — since
  2026-12-01T05:54:01Z (issue opened) — 6 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE. Classification: **actionable**. Five of
  the listed commits touch `run.sh` for unrelated launch behaviour. The sixth,
  #5689 (`0bfa794`), is the provenance PR the issue says leaves this unchanged.
  The new mismatch test failed on this base, which includes #5689. The
  INCOMPLETE entries (`MAJOR.MINOR.PATCH`, `release-tag.yml`,
  `tool-versions.json`) are a version shape, a workflow and an asset name, not
  repository-root files, so there was nothing further to check.

## Evidence

Backend/library change only; no UI files touched.

```mermaid
flowchart LR
    D["gh release download tag"] --> P["parseReleaseManifest"]
    P --> M{"bare(manifest.release)<br/>== bare(tag)?"}
    M -- no --> R["failed Result naming both releases<br/>(no attestation call)"]
    M -- yes --> V["gh attestation verify"] --> OK["kind: manifest + provenance"]
```

## Test Plan

Tests added in `worker/deno/tests/release_check_test.ts`:

- `releaseToolVersions - a manifest naming a different release is refused even
  when attested`: the issue's scenario. The lookup is for `1.0.8`, the asset
  names `1.0.7`, and the attestation fake verifies those exact bytes. The test
  asserts a failed `Result` whose message contains `describes release 1.0.7`
  and `1.0.8`, and that no attestation call was made. **Red on the unfixed
  base:** it failed at `assert(!result.ok)`, because the base returned a
  manifest. It passes after the fix.
- `releaseToolVersions - a v-prefixed manifest release matches the bare tag`
  and `releaseToolVersions - a v-prefixed tag matches a bare manifest release`
  are the matching controls for the `v`-prefix normalisation. Each asserts
  `kind: "manifest"`, the tools and `provenance: { verified: true }`.
- The existing `releaseToolVersions - returns all three recorded versions` test
  is the plain matching case and still passes.
- Test helper edit: `attestedRelease` gained the optional parameters `attested`
  (the bytes the attestation fake accepts) and `served` (the tag the release
  fake serves). Their defaults are the old hard-coded values (`MANIFEST_TEXT`,
  `1.0.8`), so existing callers behave exactly as before. No assertion was
  removed or changed.

Runs on the final head:

- `deno task test:unit tests/release_check_test.ts
  tests/release_integrity_docs_test.ts tests/release_manifest_test.ts
  tests/setup_update_mode_test.ts tests/upgrade_command_test.ts`: 119 passed,
  0 failed.
- `deno task test:unit tests/update_mode_docs_test.ts`: 19 passed, 0 failed.
- `deno fmt --check`, `deno lint` and `deno check` on the changed files and
  both callers: clean.
- `./quality.sh`: did not finish in this run. In the container's sequential
  mode, two runs, bounded at 600s and then 1500s, both stalled after the
  release-tag ruleset stage and printed nothing more before the bound stopped
  them. Every stage they reached passed both times: the chokepoint audits,
  completeness checks, mermaid, markdownlint, semgrep, gitleaks and the
  release-tag ruleset. The fmt, lint, type-check and test runs listed above
  stand in for the later stages on the changed files.

<!-- vibe-quality-gate-skipped reason="./quality.sh stalled after the release-tag ruleset stage in two bounded runs (600s, 1500s); every stage it reached passed, and targeted fmt/lint/check/tests on the changed files passed" -->

Pre-PR security self-check: no new input surface (the tag was already
validated). No new subprocess, path or dependency, and no secrets staged.

Not done or not checked: there is no `## Acceptance Criteria` heading in the
issue, so no Spec or Standards reviewers were dispatched. The full
`./quality.sh` did not complete (see above); the worker re-runs it before the
PR is raised.
