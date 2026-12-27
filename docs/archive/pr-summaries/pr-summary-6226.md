## Summary

Permit the completion recovery turn to fix own-line breaches found by its
Standards reviewer, with relevant tests and re-review. Keep verdict-only
recovery read-only and report unresolved breaches truthfully.

Closes #6226

## Spec

### Intent and Rationale

- The completion note required Standards review while forbidding fixes to
  breaches first discovered during that turn. Both step-2 variants now share the
  same exception; documentation items retain their restriction.

### Essential Design Decisions

- Keep existing code-fix, unmet-criterion and pre-PR verifier permissions. No
  gate, turn count or auto-merge behaviour changes.
- Verdict-only recovery reports an unresolved own-line breach and its required
  fix; this does not settle the independent-review finding.
- Related rules checked: the issue prompt's independent-review and pre-PR
  verifier rules, the review block template, the standing-violation reason gate,
  and the workflow manual's recovery and verdict-rendering sections.
- Applied the rule to this diff: both step-2 variants, their comments and tests,
  the verdict prompt, the verdict reason comment, this summary and both manual
  passages agree on the newly discovered breach case. No own-line breach found.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@683780213bb9 — since
  2026-12-26T22:25:20Z (issue opened) — NOT verified:
  `closure_verdict_recovery.ts` is named without a directory and is not a file
  at the root of main, so it was not checked; `container_manifest.ts` is named
  without a directory and is not a file at the root of main, so it was not
  checked; `guidance.ts` is named without a directory and is not a file at the
  root of main, so it was not checked; `summary_rule_gate_retry.ts` is named
  without a directory and is not a file at the root of main, so it was not
  checked
- Classification: actionable. Rechecked via GitHub commits API using the full
  paths for both recovery modules, `worker/deno/lib/container_manifest.ts`,
  `.claude/skills/review-fleet-prs/scripts/guidance.ts`, the workflow manual and
  `INTENT.md`: no commits since opening. Main remained at
  `683780213bb91efc5cec8bf587b8328604109854`; `INTENT.md` returned HTTP 404.
- Graft tools were absent from the session tool catalogue. Targeted reads and
  searches supplied code context. The issue has no acceptance-criteria or
  definition-of-done heading; no reviewer sub-agents were dispatched.

## Evidence

- Backend prompt change; no visual surface changed.
- `worker/deno/lib/summary_rule_gate_retry.ts` still commits recovery output,
  runs the quality gate and reruns completion.
  `worker/deno/lib/closure_verdict.ts` retains unresolved reasons, and
  `worker/deno/lib/independent_review_gate.ts` continues refusing reasons that
  are neither fixed nor filed.
- #6226: Completion note has the run dispatch the Standards reviewer but forbids
  fixing what it reports, so own-line breaches ship as "not fixed" after #5148
  (VibeCoder#6028 and a private fleet PR).

```mermaid
flowchart LR
    R[Recovery Standards review] --> F[Fix newly found own-line breach]
    F --> T[Relevant tests and Standards re-review]
    T --> S[Record actual fix]
    V[Verdict-only question] --> U[Report unresolved breach and required fix]
    U --> G[Existing independent-review finding]
```

## Test Plan

- Added real-builder regressions in
  `worker/deno/tests/summary_rule_gate_retry_test.ts` and
  `worker/deno/tests/closure_verdict_prompt_test.ts`: the initial run against
  unchanged main production code failed both new tests (30 passed, 2 failed).
  Both recovery-note variants pass at head, preserving the documentation rule
  and absence of code-fix items when no standing violation was supplied.
- Removed the new recovery test's mock-call-count assertion after pre-PR
  verifier item 1 identified its coupling to the fixture. The rendered reason,
  required fix and independent-review failure/success assertions remain. Updated
  the verifier-exception locator and the standing-code-fix permission sentence
  to remove their obsolete exclusivity; their fix-or-dispute, documentation and
  code-fix checks remain.
- Added
  `worker/deno/tests/closure_verdict_recovery_test.ts::closure verdict recovery - unresolved own-line findings survive rendering and still fail independent review`:
  the unresolved reason survives rendering and fails the specific
  neither-fixed-nor-filed rule; the same fixture with a fixed reason passes.
  This pins existing gate behaviour, rather than claiming a new gate fix.
- Verifier item 1 follow-up:
  `deno task test:unit tests/closure_verdict_recovery_test.ts < /dev/null`
  passed, 11 tests and zero failures. Targeted `deno fmt --check`, `deno lint`
  and `git diff --check` passed. The full quality gate was not rerun in this
  follow-up; the worker reruns it after this commit.
- Targeted `deno task test:unit`: passed, 165 tests across the three edited test
  files above plus `worker/deno/tests/closure_verdict_test.ts`,
  `worker/deno/tests/completion_phase_summary_rule_retry_test.ts`,
  `worker/deno/tests/completion_phase_closure_render_test.ts`,
  `worker/deno/tests/completion_phase_summary_incomplete_test.ts`,
  `worker/deno/tests/standing_violation_3196_test.ts`,
  `worker/deno/tests/standing_violation_3613_test.ts`,
  `worker/deno/tests/standing_violation_routing_test.ts` and
  `worker/deno/tests/independent_review_gate_test.ts`.
- Targeted `deno fmt --check`, `deno lint` and `deno check --frozen`: passed for
  the six changed TypeScript files. `git diff --check`: passed.

- First `./quality.sh < /dev/null` run: both test passes succeeded, but the
  aggregate gate failed its timing rule:
  `FAIL: every test in tests/pr_maintenance_command_5693_test.ts (1, 1.05s) is over the 1.00s unit-test budget`.
  A targeted rerun through `deno task test:unit` passed (1 test, 669 ms). This
  unchanged test is `worker/deno/tests/pr_maintenance_command_5693_test.ts`.
- Final `./quality.sh < /dev/null` rerun: passed with skipped checks. Both full
  Deno passes, lint, type check, formatting, completeness, workflow hygiene,
  Mermaid, Markdown lint, semgrep, gitleaks and the other registered static
  checks passed. No code or timing threshold changed between runs.
- `deno task pr-summary-check --base main --issue-body-file /tmp/issue-6226-body.md --labels top-priority ../../docs/archive/pr-summaries/pr-summary-6226.md`:
  passed; zero blocked or unchecked gates.
- The full gate reported config integration skipped because `.config.json` was
  unavailable, and Checkov skipped because no pinned binary or container route
  was installed. These were not passes.

## Limitations

CI and merge review remain pending. Config integration and Checkov were skipped
as described above. Live fleet recovery sessions and the thirty-day recurrence
measurement were not run. Prompt regression tests establish the instructions
emitted, rather than guaranteeing that a model follows them. Push was not
assigned.
