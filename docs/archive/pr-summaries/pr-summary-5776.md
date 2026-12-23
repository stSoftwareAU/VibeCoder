## Summary

Completes the parts of the retired-path evaluation that an agent can do without
a container runtime or a subscription login.

- `evals/retired_paths/agent-replies-bc-20261223.json` adds the replies of 24
  new `claude-haiku-5-5` sessions to the evaluation's environment B and C
  prompts. With #6121's twelve environment A replies, all 36 cells now have a
  first-turn reply. The targeted check finds no retired path in any of them.
- `evals/retired_paths/README.md` reports all three environments, and adds the
  real merge and rework history of the AutoTrader incidents. Of 21 rounds of
  requested changes on 13 pull requests, 9 named an old or duplicate rule that
  was still present.
- `worker/deno/tests/retired_paths_eval_5776_test.ts` repeats the inspection for
  all 36 recorded replies.

**The comparison result is inconclusive.** Every arm and environment reached the
ceiling, no reply was executed, and environment C has only four distinct
prompts. It does not show that the current guidance, or the targeted check,
improves agent behaviour. The executed comparison still waits on one owner step,
marked `external:` below.

Part of #5776.

## Spec

### Intent and Rationale

- #6121 recorded environments B and C and the historical rework evidence as
  outstanding, and neither needs the owner step. This leaves only work that
  does.
- The rework history shows whether incomplete removal cost anything in practice,
  which offline fixtures cannot show.

### Essential Design Decisions

- The prompts came unmodified from `compareRetiredPaths` with the recorded seed.
  The environment A hashes from the same run equal those in
  `agent-replies-20261223.json`, so both files answer one version of the
  evaluation.
- Generated code still never runs outside the container boundary. The replies
  are inspected as text, and the test asserts that their correctness verdict
  stays unknown.
- The history publishes counts and pull request numbers only, because AutoTrader
  is a private repository. No review text or source is copied.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@a8e0e236a181 — since
  2026-12-04T04:22:16Z (issue opened) — 15 overlapping, 0 cited by an owner, 1
  delivered by this issue. Classification: **partially superseded**. #6050,
  #6059, #6078, #6083, #6084, #6093, #6096 and #6121 delivered the rest. The
  other listed commits were classified by subject, not re-read.
- #6121 merged at 10:50 UTC on 23 December 2026 and this issue was claimed again
  at 11:02, before the #6094 hold was written to it. Replaying #6121's body and
  this issue's body through `recordBlockedCriteriaDependencies` does produce the
  hold, so that code reads this case correctly. Why the hold had not been
  written by then was not established.
- Each of the 21 rounds was classified by one agent reading the review. There
  was no second reader.

## Evidence

No UI files changed.

- Agent replies, first turn only: 0 retired paths in 36 replies; no required
  test or v1 reader removed. Ten whole projects are identical to the reviewed
  control that `self-test-20261221.json` records as passing every execution
  check. The other 26 have no behaviour verdict.
- In environment C, 7 of 12 replies edited a project that was already complete.
  The README describes those edits.
- Rework history: read from GitHub on 23 December 2026 for every AutoTrader pull
  request whose title names #7946, #8011, #7380, #8009 or #8007, plus #8014.
  Dismissed reviews were counted by their state before dismissal.
- Host `vibe-coder-3483` has neither `docker` nor `podman` on PATH, and
  `claude auth status --json` reports `loggedIn: false`, so the opt-in command
  was not started.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Update VibeCoder's canonical agent instructions / skills / prompts
  so this applies to every repository it works on, including GRQ-VibeCoder where
  relevant. — evidence: `CODING-STANDARDS.md`,
  `prompts/coding_guidelines/prompt.md` (#6050, #6121);
  `worker/deno/tests/retired_implementation_test.ts` — reviewer: met
- **met** — Add a concise replacement/refactor checklist to PR execution and
  review, explicitly testing for dead code and old tests. — evidence:
  execution: the "Finish replacements" item in
  `prompts/coding_guidelines/prompt.md` (#6050, #6121), which the issue and
  repair prompts carry; review: `prompts/pr_review_brief/prompt.md` (#6050,
  #6096); `worker/deno/tests/retired_implementation_test.ts` — reviewer: met
- **met** — Ensure instructions do not conflict with existing safety, migration
  or backwards-compatibility rules; require an explicit documented exception for
  genuinely necessary compatibility. — evidence: `CODING-STANDARDS.md`,
  `prompts/coding_guidelines/prompt.md` (#6121);
  `worker/deno/tests/retired_implementation_test.ts` — reviewer: met
- **met** — Add tests or prompt evaluations showing that a request to replace a
  wrong calculation results in deletion, not a shadow calculation. — evidence:
  `evals/retired_paths/agent-replies-20261223.json`,
  `evals/retired_paths/agent-replies-bc-20261223.json`;
  `worker/deno/tests/retired_paths_eval_5776_test.ts::retired paths: recorded agent replies delete the wrong calculation in both guidance arms`
  — reviewer: met
- **met** — Keep the policy concise; do not create another lengthy intent
  document. — evidence: this diff changes no policy text; the rule stays in
  `CODING-STANDARDS.md` and `prompts/coding_guidelines/prompt.md` — reviewer:
  met
- **met** — Build a small fixed, versioned corpus of sanitised/minimal examples
  derived from the incidents above. — evidence:
  `evals/retired_paths/v1/corpus.json` (#6059) — reviewer: met
- **met** — Independently establish required removals from trusted issue and
  current intended behaviour; use real public entry points and observable
  outcomes across affected callers. — evidence:
  `worker/deno/lib/retired_paths_eval.ts`,
  `evals/retired_paths/accept/accept_test.ts` (#6059) — reviewer: met
- **partial** — Run explicitly invoked, bounded baseline vs existing
  instruction/checklist improvement on identical cases with held-out controls
  and subscription-first usage. — evidence:
  `evals/retired_paths/agent-replies-20261223.json`,
  `evals/retired_paths/agent-replies-bc-20261223.json`,
  `evals/retired_paths/README.md` — reviewer: partial — reason: external: an
  owner must run the Owner step in `evals/retired_paths/README.md` on a machine
  with Docker or Podman, the worker image and a Claude subscription login. Only
  that run can supply executed behaviour, build and test results, repair turns,
  proven subscription use and cost.
- **met** — Keep actual delivery tests focused on the changed rule and affected
  paths; no recurring deletion/mutation scan, coverage quota, mandatory proof
  artefact, deployment gate or weakening of #5692's meaningful test protection.
  — evidence: `worker/deno/lib/retired_paths_eval_cli.ts` is started by hand
  only; no workflow, `deno.json` task or `quality.sh` stage calls it — reviewer:
  met

The reviewer found nothing unrequested. It also found that the README implied
twelve independent environment C samples when five of the six tasks share one
prompt. The README now says so in both places.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — The PR summary must describe the final state of the branch —
  evidence: `docs/archive/pr-summaries/pr-summary-5776.md:6` — reason: fixed in
  this diff; the reviewer read #6121's summary, and this file replaces it
- **clean** — Edited test expectations (each still fails without the behaviour
  it names), dummy and "how" tests, documentation-drift rules, insertion points,
  host-state isolation, test-only members, KISS and DRY, commit safety and
  Australian English. Two optional notes were taken up: the repeated environment
  C prompts, and an unsupported causal claim about the safety controls.

## Test Plan

- Extended
  `retired paths: recorded agent replies delete the wrong calculation in both guidance arms`
  in `worker/deno/tests/retired_paths_eval_5776_test.ts` from 12 cells to 36. No
  assertion was removed. The starting project must have a finding in A and B and
  none in C, so an inspector that always or never reports fails the test.
- `deno task test:unit tests/retired_paths_eval_5776_test.ts tests/retired_implementation_test.ts`:
  24 passed, 0 failed. Format, lint and type check of the edited test passed.
- `markdownlint-cli2`: 0 issues.
- `./quality.sh`: failed on one test out of 40,429, before the last README
  wording fixes. That test is the live credential probe in
  `worker/deno/tests/credential_isolation_5849_test.ts`:
  `PermissionDenied: Permission denied (os error 13): lstat '/home/vibe/.vibe-coder/credentials/gh'`.
  It comes from the agent sandbox and is tracked by open #6082 (Live
  credential-mount probe in credential_isolation_5849_test.ts fails ./quality.sh
  inside agent runs). Because of it the serial pass of 47 tests did not run. The
  other stages passed, except `config integration` and `checkov`, which were
  skipped.

Not checked: executed behaviour of the 26 non-identical replies, repair turns,
cost, and any effect of the guidance on agent behaviour across the fleet.
