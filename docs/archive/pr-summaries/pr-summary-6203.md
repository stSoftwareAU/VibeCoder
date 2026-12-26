## Summary

Narrowed PR-feedback guidance so a pending action outside the issue's acceptance
criteria preserves the summary and closing link. Trusted issue approval still
blocks the PR; actual blocked or external criteria retain their existing
treatment.

Closes #6203

## Spec

### Intent and Rationale

- Prevent approval findings from inventing unmet implementation criteria and
  changing a completed issue's closing link.

### Essential Design Decisions

- Keep `missing`, `blocked:` / `external:` reasons and non-blocking reviewer
  treatment for actual issue criteria. Explain other pending actions in
  `.pr_response_message` without rewriting the summary or closing link.
- Checked overlapping closure guidance, the issue prompt's criterion-scoped
  instructions, coding guidelines and standards. Qualified the prompt and
  manual's three-outcome finding rule to reference the pending-action exception.
- Applied the rule to this diff and summary: no invented approval criterion. The
  prompt, operator-doc section and regression pins agree on both cases.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@1e4104aa4be0 — since
  2026-12-26T03:01:18Z (issue opened) — NOT verified: `test_change_policy.ts` is
  named without a directory and is not a file at the root of main, so it was not
  checked
- Classification: **actionable**. Rechecked GitHub commit lists since issue
  creation for both named prompts, the resolved
  `.claude/skills/review-fleet-prs/scripts/test_change_policy.ts`, the operator
  manual and `INTENT.md`: no commits. Main remained
  `1e4104aa4be07df41d8e7e7678297b1ea6b8e9db`; `INTENT.md` returned HTTP 404.

## Evidence

- #6203: Narrow the PR-feedback rule for 'an action no agent can take': it has
  agents record a missing issue approval as an unmet criterion and swap 'Closes'
  for 'Part of' (two private fleet PRs).
- Read `awaitingApprovalProblem` in
  `.claude/skills/review-fleet-prs/scripts/test_change_policy.ts`: the finding
  requires trusted approval and explicitly preserves the link. Read the existing
  blocked-verdict handling in `worker/deno/lib/pr_feedback_verifier.ts` and the
  manual's dismissal guidance. Neither implementation changes.
- Prompt/documentation change; section-scoped drift tests protect the
  instruction. No visual surface changed.

```mermaid
flowchart TD
    A[Pending action] --> B{Issue acceptance criterion?}
    B -->|Yes| C[Record missing criterion and blocked or external reason]
    B -->|No| D[Preserve summary and closing link; explain in reply]
    D --> E[Trusted approval finding still blocks PR]
```

## Test Plan

- Added `worker/deno/tests/pr_feedback_pending_action_6203_docs_test.ts`: both
  criterion handling and pending trusted approval are pinned in their prompt and
  manual sections. Uses the live response filename constant.
- Before the wording change, the focused command failed all four tests against
  base wording: absent criterion scope, absent outside-action rule and absent
  operator section. After the change, all four passed.
- `deno task test:unit` targeting that file,
  `worker/deno/tests/pr_feedback_no_hand_back_4304_docs_test.ts` and
  `worker/deno/tests/pr_feedback_verifier_3784_test.ts`: **15 passed, 0
  failed**. Existing no-hand-back and verifier coverage is retained; no existing
  test or assertion was edited or removed.
- Targeted `deno check`, `deno lint` and `deno fmt --check` passed for the new
  test. Deno commands ran from `worker/deno`, with stdin redirected.
- `timeout 600 ./quality.sh < /dev/null`: **timed out (exit 124)** before a
  final verdict. Reported passes included completeness, workflow hygiene,
  Markdownlint, Mermaid, Semgrep and gitleaks; config integration and Checkov
  reported skipped. The full test run was still active before the timeout.

- `deno task pr-summary-check --base main` with the issue body and `idle-task`
  label: **passed**, 0 blocked and 0 not checked. Closure, two-axis review and
  reproduction were not applicable to this criteria-less, non-bug-labelled
  issue.

## Not checked / remaining risk

- Full quality-gate completion, config integration and Checkov remain
  unverified. Push and PR creation are left to the worker; this executor was not
  assigned a push.
- Production agent behaviour on the private fleet PRs was not replayed; the
  regression verifies the documented instruction, not a model's compliance.
