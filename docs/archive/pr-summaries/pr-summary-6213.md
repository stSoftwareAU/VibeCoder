## Summary

The workflow audit told workers to pass a secret "only via a step-level `env:`",
so they renamed the step's `env:` key to the name the tool reads. The fleet
review's scan blocks that rename as "Secret read added", and its fix pointed at
`GITHUB_TOKEN` or owner approval. Both texts now give the same repair: keep the
`env:` row unchanged and set the tool's name on the command. Text only: what
either scan detects or blocks is unchanged.

Closes #6213

## Spec

### Intent and Rationale

- A renamed row reads a secret the base step already read, so neither old remedy
  fitted. Restoring the row and renaming on the command is the repair that
  passed on NEAT-AI#4420.

### Essential Design Decisions

- `SECRET_ON_COMMAND_ADVICE` in `worker/deno/lib/secret_exposure_text.ts` owns
  the shared clause, and both scans use it, so the two texts cannot drift apart.
- The example is `TOOL_NAME="$ROW_NAME" git …`, not the issue's `GH_TOKEN=…`.
  `redactSecrets` masks the value of a `GH_TOKEN=` assignment, so the posted fix
  would have read `GH_TOKEN="***REDACTED***"`.
- Assumption: the issue's example advice does not cover a step with no `env:`
  row (an inline `${{ secrets.X }}`). Any new row is blocked, so the audit now
  says so and gives the same two remedies as the fleet fix.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@cfa0d730a6bb — since
  2026-12-26T13:34:44Z (issue opened) — 1 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE: the two file names given without a
  directory were not checked. Both were checked by full path with `gh api`, as
  was `INTENT.md`: the only commit is ccc7509c94aa (#6216, for #6210), which
  changed the waiver sentence and not this one. Classification: **actionable**.
- Open PR #6222 (for #6211) edits other parts of `fleet_review_secret_scan.ts`.

## Evidence

Backend text change only; no UI.

- `worker/deno/tests/secret_env_row_advice_test.ts` was run before the change:
  the two advice-text tests failed (the posted fix lacked "restore that row
  unchanged"; the audit advice still said "step-level `env:`"). The two
  detection tests passed, as expected, because detection does not change. All
  four pass with the change.

Issue numbers cited in code:

- #6213: Audit advice and fleet secret scan contradict each other

## Test Plan

- Added `worker/deno/tests/secret_env_row_advice_test.ts`:
  - a renamed `env:` key is still blocked, and the fix, as `reviewBody` posts
    it, names the repair with nothing redacted;
  - keeping the row and setting `GH_TOKEN` on the command passes both scans,
    while the encoded base step is still flagged by the audit;
  - a secret read added to a step that read none is still blocked;
  - the audit's advice, after redaction, gives the same repair and says a
    renamed or new row is blocked.
- No existing test was edited. The new file passes together with
  `worker/deno/tests/fleet_review_secret_scan_test.ts`,
  `worker/deno/tests/secret_exfiltration_scanner_test.ts` and
  `worker/deno/tests/scanner_waiver_advice_test.ts`: 293 passed, 0 failed.
- `deno fmt`, `deno lint` and `deno check` pass on the changed files.
- `./quality.sh` passed on the code in this PR, with two checks skipped by the
  gate itself: config integration and checkov.
