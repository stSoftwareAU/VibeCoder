## Summary

The milestone resolution gate can now verify a Node repository whose
`./quality.sh` fails on this host for every tree, the default branch tip
included. When `quality.sh` fails on the resolved tree (and did not time out),
the gate runs the same script on the default branch tip (`HEAD^2`) in a
temporary detached worktree. It accepts the resolution only when the failure is
provably the tip's own and the resolved tree passed every step the tip passed.
The failing step, and every step after it, is left to the milestone PR's CI in
`suiteLeftToCi`. Every other failure is still refused. Closes #5957.

This redoes the closed PR #6000 from `main`. It keeps that PR's default-tip
worktree and credential hand-off, and fixes its outstanding review findings: a
matching `❌` step label is no longer enough, a step that never ran is no longer
counted as verified, and the credential tests now assert outcomes, not mock
calls.

## Spec

### Intent and Rationale

- The affected repository has no `deno.json(c)` or `Cargo.toml`, so its
  `quality.sh` is the whole verification (Issue #5731). On the fleet host the
  script fails at Cypress for any tree, so before this change every resolution
  was refused, cycle after cycle.
- Comparing the whole output was ruled out in the issue's diagnosis: asset
  hashes, paths and the milestone's new content differ on every run. So the rule
  compares three things, with tree paths masked: the `❌` failing-step lines,
  the failure diagnostics (unmarked lines with a failure word), and the `✅`
  passed-step lines.

### Essential Design Decisions

- Fail closed (`decideSharedQualityFailure` in
  `worker/deno/lib/resolution_gate_default_tip.ts`). It accepts only when all of
  these hold:
  - the tip exits non-zero with the same code;
  - every merged `❌` line is on the tip;
  - the merged run has at least one diagnostic, and every one of them is on the
    tip (an extra `FAIL dropped.test.js` behind a shared `❌ Tests failed` is
    refused, and so is a bare stage line);
  - the merged run has at least one `✅` line and every `✅` step the tip passes
    (digits masked).
- An unexecuted step is not proof. On acceptance `quality.sh` is not recorded as
  passed. The detail names the `✅` steps that verified the tree, and the
  failing step and every step after it go into `suiteLeftToCi`, so the sync
  note, the conflict comment and the commit message say `TESTS LEFT TO CI`.
  Those three texts are reworded so they are true for this case too (they used
  to name only the unreachable module host).
- The tip runs from a worktree beside the clone, created with
  `core.hooksPath=/dev/null` and removed in `finally`; cleanup failures are
  appended to the detail. The tip run gets the resolved clone's declared
  `quality_credentials` through `credentialDir`.
- Assumption: the fleet's `quality.sh` scripts mark steps with `✅` and `❌`. A
  script that does not is refused, as before.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@f91221e0b187 — since
  2026-12-15T02:00:01Z (issue opened) — NOT verified:
  `milestone_resolution_gate.ts` is named without a directory, and it is not a
  file at the root of main. Classification: **actionable**. The worker's check
  was unverified, and the GitHub API was rate-limited during this run, so I did
  not list commits with `gh api`. Instead I read
  `git diff 6a216fce origin/main -- worker/deno/lib/milestone_resolution_gate.ts`,
  which is empty, so the file is unchanged on main since PR #6000's base.
- From the diagnosis comment on the issue: on the merged tree every stage before
  Cypress passed, and the default tip fails identically at Cypress (exit 1,
  Cypress binary not installable on the host).
- Owner triage (19 December): do not treat matching step labels or an unexecuted
  later check as proof, and keep fail-closed handling.
- The agent sandbox's git guard shim drops a `-m` argument when a line after a
  newline is over about 1024 characters, which made two sync tests fail only
  under that shim. The resolution commit message's one-line paragraph is kept at
  994 characters.

## Evidence

Backend only; there is no UI change. The diagram shows the gate's new branch:

```mermaid
flowchart TD
    Q["quality.sh on resolved tree"] -->|exit 0| P["passed"]
    Q -->|timed out| R1["refused: check-timed-out"]
    Q -->|non-zero| T["quality.sh on HEAD^2 worktree"]
    T -->|"cannot run / times out / no budget / not a merge"| R2["refused"]
    T --> D{"same exit, ❌ ⊆ tip, diagnostics ⊆ tip (≥1), ✅ ⊇ tip (≥1)"}
    D -->|no| R3["refused, reason names the line"]
    D -->|yes| A["passed: ✅ steps verified; failing step onward in suiteLeftToCi"]
```

## Reproduction

- **symptom** — the resolution gate refused every resolution of a Node
  repository whose `quality.sh` fails at Cypress on the host, the default tip
  included, so the milestone was held for good
- **status** — `verified` — with `origin/main`'s
  `worker/deno/lib/milestone_resolution_gate.ts` restored, the regression test
  failed (`AssertionError: Values are not equal`, the status was `failed`); it
  passes on the head
- **regression test** —
  `worker/deno/tests/milestone_resolution_gate_default_tip_5957_test.ts::verifyResolvedTree - a quality.sh failure the default branch tip also has is accepted and left to CI (Issue #5957)`

## Test Plan

- `worker/deno/tests/milestone_resolution_gate_default_tip_5957_test.ts` (new,
  24 tests). Each test below builds a real merge commit and a real worktree:
  - accepted and left to CI;
  - the same `❌` label with an extra `FAIL` line is refused, and accepted
    without it;
  - a bare long `❌` line with no diagnostic is refused;
  - a `✅` step the tip passes but the tree lacks is refused;
  - no `✅` step is refused;
  - digit-only `✅` differences are accepted;
  - the tip passing, differing exit codes, a missing `❌`, a non-merge HEAD, a
    timeout on either side and a spent budget are each refused.
  - It also has pure `decideSharedQualityFailure` cases with literal expected
    values, a 100,000-character hostile line for the failure-word regex, and two
    credential tests whose fake spawn answers by the token it receives. The tip
    gets the clone's credentials (passed), and with no credentials the run is
    refused.
- `worker/deno/tests/untrusted_gate_spawn_test.ts`: the Issue #5957 test now
  asserts the command's stdout, which depends on the token it was given, with
  `credentialDir` set and omitted.
- `worker/deno/tests/milestone_gate_repair_land_unverified_4326_test.ts`: the
  pinned literals follow the reworded escalation text. "The repository's type
  check passed, but", "did NOT run" and "(Issue #4422)" became "The checks that
  ran passed, but", "did NOT complete" and "(Issues #4422, #5957)", because the
  old text is false for a Node tree with no type check. The same Issue #4422
  fixtures and the passed-case negative assertion are kept. A new case asserts
  that an Issue #5957 `suiteLeftToCi` does not mention "module host".
- Ran
  `deno task test:unit tests/milestone_resolution_gate_default_tip_5957_test.ts tests/untrusted_gate_spawn_test.ts tests/milestone_gate_repair_land_unverified_4326_test.ts tests/milestone_conflict_triage_test.ts tests/milestone_sync_conflict_report_test.ts tests/milestone_sync_agent_judgement_test.ts tests/milestone_resolution_gate_test.ts`
  on the final head: 184 passed, 0 failed.
- `./quality.sh` was started on the head. Every stage up to the release-tag
  ruleset passed (semgrep, gitleaks, markdownlint, mermaid, completeness), but
  the run hit my 900 s `timeout` before it finished, so the gate did not
  complete.

<!-- vibe-quality-gate-skipped reason="./quality.sh did not finish within the 900s bound this run allowed; every stage before the unit suite passed" -->

Not checked: the fix was not run against the private repository's real
`quality.sh` output, so the `✅`/`❌` marking assumption is untested there.
Because of the API rate limit, the commit history of the named file was not
listed with `gh api`.
