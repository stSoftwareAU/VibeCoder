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

- Intent revalidation: review — reviewed main@164f74f39cb4 — since
  2026-12-26T13:34:44Z (issue opened) — 1 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE: `fleet_review_secret_scan.ts` and
  `secret_exfiltration_scanner.ts` were named without directories and not
  checked. Rechecked both full source paths and `INTENT.md` through the GitHub
  API on current main: only ccc7509c94aa / PR #6216 overlaps; `INTENT.md` is
  absent (404). Classification: **actionable**. That commit corrects waiver
  advice, which this branch preserves; it does not supply the command assignment
  repair.
- The earlier pre-push unit failure was in the process-guard fixture, which
  failed to spawn its copied bash with `Text file busy (os error 26)`, before
  its process-name assertions. The archived worker log records this at
  2026-12-26 22:36 UTC. The unrelated fixture race is tracked in #6231.

## Evidence

Backend text change only; no UI.

- `worker/deno/tests/secret_env_row_advice_test.ts` was run with current main
  production files restored: the two advice-text tests failed (the posted fix
  lacked "restore that row unchanged"; the audit advice still said "step-level
  `env:`"). The two detection tests passed, as expected, because detection does
  not change. All four pass after restoring this branch’s production files.

Issue provenance:

- #6213: Audit advice and fleet secret scan contradict each other
- #6231: Process-guard fixture intermittently fails to spawn copied bash with
  Text file busy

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
- Related guidance checked: the native secret-exfiltration manual in
  `docs/GITHUB-ACTIONS-AUDIT-SCAN.md`, check 27 in
  `prompts/github_actions_audit/prompt.md`, the secret handling standards,
  `SECURITY.md` and `docs/THREAT-MODEL.md`. No surviving statement of the old
  repair was found outside historical summaries. The shared clause replaces both
  scanner copies; the rule was applied to this diff’s example, tests and
  summary, with no conflicting repair found.
- No detection logic, workflow, persisted data or dependency changes are made by
  this implementation. Review-output redaction remains in place.
- `timeout 1200 ./quality.sh < /dev/null`: passed, with config integration and
  Checkov skipped by the gate. Deno tests, lint, type check, formatting,
  completeness, Markdown, Semgrep and gitleaks passed.
- Investigated the prior pre-push failure using its archived worker log and the
  real executable-copy fixture in
  `worker/deno/tests/spawn_free_memory_guard_6103_test.ts`. A focused
  `deno task test:unit tests/spawn_free_memory_guard_6103_test.ts` run passed
  all 8 tests; this run did not reproduce the intermittent spawn failure.

- `deno task pr-summary-check --base origin/main` with the issue body and labels
  passed: 0 blocked, 0 not checked; criteria, review and bug-label reproduction
  gates were not applicable.

## Merge verification

CI and independent fleet review remain pending. Pushing belongs to the
completion phase.

## Remaining limitations

Config integration and Checkov were skipped by the local gate. The unrelated
intermittent executable-copy race remains tracked in #6231; a passing run does
not prove it eliminated. No live workflow or private-repository reproduction was
performed; the regression fixtures exercise the real scanners and posted
review-output functions.
