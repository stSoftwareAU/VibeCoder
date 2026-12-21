## Summary

Fixed the fleet secret scan so a URL starting inside a preceding URL's matched
authority is visited. Regression findings after allowed package or loopback
authorities now name the second non-package host.

Closes #5977.

## Spec

### Intent and Rationale

- The authority match consumed the next scheme, hiding its host. Resuming after
  the matched scheme's `://` fixes the walk without changing the URL pattern.

### Essential Design Decisions

- `hostsIn` retains host parsing, URL order and the `file://` exclusion. Its
  callers remain `scanWorkflowHunk` and `readableTarget`; the latter continues
  to judge a command target by its first URL.
- The per-command target checks and visible `run`/`script` block ownership are
  retained. The repair changes the URL walk, rather than those protections.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@684ce0443fd4 — since
  2026-12-15T23:43:16Z (issue opened) — 3 overlapping, 0 cited by an owner, 0
  delivered by this issue
- Classification: **actionable**. Read the three commits and associated PRs
  through GitHub: `b3dfda17582d` adds command-target checks, `2758a5a100c7`
  protects script-block rows, and `40477ea4e9c0` widens URL schemes while
  restarting only after `file://`. None fixes this issue. `INTENT.md` is absent
  from the checkout and its `main` contents endpoint returns HTTP 404. Rechecked
  on 21 December 2026: current GitHub main is still `684ce0443fd4`, and #5977
  has no newer owner instruction.

## Evidence

Backend scanner change; verified through `scanSecretExposure`, without executing
workflow commands or contacting their URL hosts.

- #5977: Fleet secret scan: a URL written directly after another URL's authority
  is never read.
- #6061: Fleet secret scan: quoted shell separators defeat the print-only
  exemption. This separately recorded command-reader defect remains outside the
  URL-walk repair.

## Test Plan

- `worker/deno/tests/fleet_review_secret_scan_test.ts`: added four generated
  adjacent-authority tests (`http`, `https`, `ftp`, `rsync`), each testing
  package, localhost, IPv4 and IPv6 loopback authorities across `;`, `&&` and
  `|`: 48 rejecting cases name `evil.example`, paired with 48 allowed controls.
- Added `adjacent URLs are read inside run and key-shaped script block rows`,
  `adjacent URLs in metadata, comments and print-only rows stay silent`,
  `single URLs keep port, package-host, loopback and file readings`, and
  `a network command still judges its target by the first URL` in that file.
  Existing `file://` adjacency and hostile-input cases also pass.
- Reproduction revalidated with the final tests over the unfixed production
  module from `origin/main@684ce0443fd4`: **177 passed, 7 failed**. The four
  generated adjacency tests and the block-row test saw no finding; the first-URL
  test stopped at the old row-wide refusal; the hostile `wss` case returned the
  old cause. With the repaired module, **184 passed, 0 failed**.
- Existing expectation changed: `URL_AUTHORITY wss scheme run` still refuses the
  same 50,000-scheme input. Reading the formerly skipped final `wss://` exposes
  its empty authority, so the cause is now `a host could not be read` rather
  than a non-package `wss` host. No assertions or tests were removed.
- `worker/deno/tests/secret_exposure_rules_5863_docs_test.ts`: **6 passed**. The
  focused `deno task test:unit` run passed **190 tests** in total. Targeted
  `deno fmt --check`, `deno lint` and frozen `deno check` passed for the scanner
  and its test file.
- Workflow corpus: scanned all **16 tracked workflow files** as complete
  additions, using the base scanner on `origin/main` contents and the repaired
  scanner on working-head contents. Both produced the same **4 findings**: one
  stored-secret read and three fail-closed variable-target refusals. Manual
  review of the **13 URL-bearing rows** found **0 new false positives and 0
  observed false negatives** for this repair; none contains adjacent
  authorities. The regression matrix supplies the positive cases.
- Supplementary quoted-print probes: **1 false positive on base, 2 at head**,
  with a single-URL echo silent on both. The existing separator splitter treats
  quoted semicolons as command boundaries; reading the second URL exposes one
  more instance. Tracked in #6061. The silent print-only regression uses colon
  adjacency, which does not trigger that separate command-reader defect.
- Archive Markdown and raw test-source strings are outside the workflow-path
  matcher. Test fixtures were exercised through the scanner suite rather than
  treating those files as workflows.
- Documentation sweep: the matching URL-reader descriptions in
  `CODING-STANDARDS.md` and `.claude/skills/review-fleet-prs/SKILL.md` now agree
  with the helper comment, including `file://`. Checked the overlapping
  command-target, script-row, metadata and printing exemptions. Applied the
  clarification to this diff's examples and summary; the quoted-print limitation
  is recorded above. Security and threat-model text does not separately describe
  this URL walk.
- `deno task check:manifests`: **948 passed, 0 failed, 1 ignored**.
- `timeout 1800 ./quality.sh < /dev/null`: **PASSED (with skipped checks)**,
  including both Deno unit-test passes (557.0 seconds), type check, lint,
  format, Markdown, Mermaid, semgrep and gitleaks checks.
- Skipped by the gate: configuration integration (no local `.config.json`) and
  Checkov (no installed binary or cached container image).
- `deno task pr-summary-check --base main` with the issue body and current
  labels passed: **0 blocked, 0 not checked**.

## Merge verification

- CI and fleet review are pending.

Not checked: live fleet PRs, configuration integration and Checkov. Remaining
risk: quoted-print false positives tracked in #6061.
