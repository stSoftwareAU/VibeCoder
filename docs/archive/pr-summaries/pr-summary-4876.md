## Summary

Made budget skip records describe the checks used by each push path without
promising a full worker gate for existing PRs. Forwarded repository
configuration through the spelling command so configured pre-flight commands
reach its push helper. Updated the configuration manual and diagram.

Closes #4876.

Version bump: none for this change.

## Spec

### Intent and Rationale

- Agents must record skipped gates accurately, including checks that still run
  before a PR-side push.
- Keep the budget decision and the push-path record in the shared prompt
  builder.

### Essential Design Decisions

- Issue completion keeps the full-gate default. Removed redundant explicit
  `pushGuarantee: "full-gate"` arguments from both execute implementations;
  deleting those arguments cannot change the prompt because they equal the
  default.
- Feedback and spelling records exclude a full gate, describe configured
  pre-flight and changed-file checks. PR-review feedback records its independent
  fix verifier even without pre-flight configuration; inline and issue feedback
  and spelling record that no fix verifier runs.
- CI fixes describe the conditional worker gate attempt and configured
  pre-flight commands. Custom PR prompts describe the agent pre-push hook and
  the worker's later push verification; their prompt-time budget comes from
  `pr_feedback_timeout`, which also limits the run.
- The CI command resolves retry state under the configured work root, matching
  the run-core processor and keeping test state in the test's temporary root.
- The spelling command passes `repoConfigs: config.repoConfig` to its processor,
  matching the configuration its prompt describes.

### Undiscoverable Facts

- The CI command test uses its own temporary work root for its retry record.

## Evidence

Backend prompt and worker-flow change; no screenshot applies. Read and updated
`docs/CONFIGURATION.md`, section “The full gate is conditional on the budget
left (Issue #1138)”, including its push-path diagram. Also swept the repeated
caller comments and the shared builder's API documentation.

The configured spelling test failed before forwarding `repoConfigs`: the push
helper received `undefined` instead of the configured command. The shared
builder, command and production-callback assertions failed against the old
feedback record. The strengthened persistent-findings test confirms two verifier
attempts with a ShellCheck-only spec when no commands are configured, no
successful push and no review dismissal.

The corrected shared record reaches `buildQualityInstructions`, the standalone
feedback command and the production feedback callback. The run-core command,
priority dispatch and stall repair reuse that callback; they receive the same
corrected instructions without changing their dispatch behaviour.

```mermaid
flowchart LR
    A[Budget skip] --> B{Push flow}
    B -->|Issue completion| C[Worker full gate before PR]
    B -->|CI fix| D[Conditional worker gate and configured pre-flight]
    B -->|Feedback or spelling| E[Configured pre-flight or ShellCheck-only, and changed-file checks]
    B -->|PR-review feedback| F[Independent fix verifier even without pre-flight]
    B -->|Custom PR| G[Agent pre-push hook, then worker verifies push]
```

## Deno regression avoided

Kept implementation, checks and tests on Deno; no dependencies were added and
`deno.lock` is unchanged.

## Test Plan

- `worker/deno/tests/quality_gate_budget_test.ts` and
  `worker/deno/tests/repo_config_test.ts` cover fitting and refused budgets for
  each push record. The inaccurate no-checks assertion was replaced with the
  conditional verifier and changed-file guarantees; the full-gate exclusion
  remains pinned.
- `worker/deno/tests/pr_side_gate_guarantee_4876_test.ts` exercises real
  feedback, spelling and CI commands, capturing agent prompts. Spelling covers
  both absent and configured pre-flight commands and checks the spec passed to
  the push helper. The CI test asserts its retry record is in its temporary work
  root, and removes that root after the test. Feedback tests cover review, issue
  and `pr_review` comment types.
- The obsolete host retry-file cleanup was replaced: retry accounting remains
  required, now under the configured work root. Coverage:
  `worker/deno/tests/pr_side_gate_guarantee_4876_test.ts::prCiProcessorCommand - agent receives the CI push guarantee and dedicated budget (Issue #4876)`.
- `worker/deno/tests/run_core_production_deps_test.ts` captures feedback and
  custom PR prompt instructions from the production callbacks. Both use a 600 s
  reactive budget distinct from the 3600 s issue budget; feedback covers all
  three comment types. The custom PR test asserts the gate refusal and 600 s
  budget.
- `worker/deno/tests/pr_feedback_review_dismissal_3383_test.ts::review-fix verifier - persistent findings stay outstanding without push or dismissal, and the PR stays armed (Issue #4291)`
  now checks the prompt and ShellCheck-only pre-flight specs while retaining
  every existing assertion about verifier attempts, outstanding findings, pushes
  and dismissal.

The six reported mutation locations are addressed as follows (line numbers are
those in the notice):

| Reported mutation                                                   | Coverage or removal                                                                                                                  |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `commands/pr_ci_processor.ts:157` — remove `runBudgetSeconds`       | CI command test above fails its budget-refusal assertion when the property is removed.                                               |
| `commands/pr_ci_processor.ts:158` — remove `pushGuarantee`          | CI command test fails its conditional worker-gate assertion when the property is removed.                                            |
| `commands/pr_spelling_processor.ts:168` — remove `runBudgetSeconds` | Both spelling command tests fail their budget-refusal assertion when the property is removed.                                        |
| `lib/execute_claude_phase.ts:1181` — remove `pushGuarantee`         | Removed the redundant argument; the existing shared-builder default/full-gate equality test proves the same record for both budgets. |
| `lib/phases/execute_phase.ts:683` — remove `pushGuarantee`          | Removed the redundant property; issue completion still uses the tested full-gate default.                                            |
| `lib/run_core_production_deps.ts:2602` — remove `runBudgetSeconds`  | Production feedback callback test fails its budget-refusal assertion when the property is removed.                                   |

Each of the four retained properties was individually deleted and its named test
failed with an assertion error, then passed after restoration. Removing
spelling's new `repoConfigs` forwarding also made the configured-pre-flight test
fail. No untestable exemptions were used.

Validation for the review fix:

- PR-side command push-guarantee suite: 6 passed, including the isolated retry
  state assertion and all three feedback comment types.
- Production dependencies suite: 37 passed.
- Repository Deno formatter and linter: passed.
- Markdown lint: passed.
- Repository-wide Deno type check: passed.
- The configuration manual change is limited to the Issue #1138 budget section.

The previous test assertion that every feedback skip record mentions a verifier
is obsolete: only `pr_review` runs one. The remaining per-type guarantees are
covered by
`worker/deno/tests/pr_side_gate_guarantee_4876_test.ts::prFeedbackProcessorCommand - review prompt carries its push guarantee (Issue #4876)`
and the corresponding `issue` and `pr_review` cases, and by the matching
`worker/deno/tests/run_core_production_deps_test.ts::run-core review feedback callback records its push guarantee (Issue #4876)`
cases.
