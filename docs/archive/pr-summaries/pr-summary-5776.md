## Summary

The shared PR review brief now tells review to look for tests or fixtures that
still assert superseded behaviour, not only retained code. Before this change
the review half of the replacement checklist named retained code only. The
existing #5776 prompt test pins the new clause. This run also tried the opt-in
retired-path live comparison on host `vibe-coder-26598`. Like every earlier
host, it exited 2 at containment preflight, and the host had no Claude
subscription login. `evals/retired_paths/README.md` records the attempt. The
live comparison is still unmeasured and needs the owner step already documented
in that README.

Part of #5776.

## Spec

### Intent and Rationale

- An independent Spec review found the review checklist did not ask for retained
  obsolete tests, although the criterion names "dead code and old tests". One
  clause in the existing replacement sentence of
  `prompts/pr_review_brief/prompt.md` closes that gap; no new rule was added.
- The live baseline/current × A/B/C comparison needs a supported container
  runtime and a subscription login. This host had neither, so the honest change
  is to record the attempt, not results.

### Essential Design Decisions

- The new clause sits beside the existing "Never request restoration solely
  because the previous implementation or its tests existed" and the
  safety-coverage carve-out. It asks review to find remnants and does not weaken
  either protection.
- Containment stays mandatory for generated code, with no host fallback, and
  model calls stay subscription-only. Neither boundary was weakened to make the
  run possible here.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@bfd5be2f34c9 — since
  2026-12-04T04:22:16Z (issue opened) — 15 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **partially superseded**. #6050
  (`684ce0443fd4`), #6059, #6078, #6083, #6084 and #6093 delivered the policy,
  prompt delivery, corpus, evaluator, harness, owner runbook and earlier attempt
  records. The other listed commits (#6079, #6065, #6060, #6057 and earlier) do
  not contradict them.
- Observed on `vibe-coder-26598` on 22 December 2026: `docker` and `podman` were
  absent from PATH, and `claude auth status --json` reported `loggedIn: false`
  and `authMethod: "none"`.

## Evidence

Prompt and documentation change; no UI files changed.

- From `worker/deno`, the explicit live command
  (`lib/retired_paths_eval_cli.ts --live --model claude-haiku-5-5 --effort low --timeout-ms 60000 --seed 5776`,
  with `--out` pointed at a scratch file outside the tree) printed the
  container-runtime preflight failure (Docker or Podman required, no host
  fallback) and exited 2. No model was invoked.
- A `jq` comparison with the committed `comparison-20261221.json` found the
  artefacts equal once `recordedAt` and every `elapsedMs` field were dropped.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Update VibeCoder's canonical agent instructions / skills / prompts
  so this applies to every repository it works on, including GRQ-VibeCoder where
  relevant. — evidence: `CODING-STANDARDS.md`,
  `prompts/coding_guidelines/prompt.md` (#6050);
  `worker/deno/tests/retired_implementation_test.ts` — reviewer: met
- **met** — Add a concise replacement/refactor checklist to PR execution and
  review, explicitly testing for dead code and old tests. — evidence:
  `prompts/issue/prompt.md` (#6050); `prompts/pr_review_brief/prompt.md`
  (retained tests clause, this diff);
  `worker/deno/tests/retired_implementation_test.ts::Issue #5776: shared review covers retained code and protects current contracts`
  — reviewer: met
- **met** — Ensure instructions do not conflict with existing safety, migration
  or backwards-compatibility rules; require an explicit documented exception for
  genuinely necessary compatibility. — evidence: `CODING-STANDARDS.md` (#6050);
  `required-adapter` and `required-safety` tasks in
  `evals/retired_paths/v1/corpus.json` — reviewer: met
- **partial** — Add tests or prompt evaluations showing that a request to
  replace a wrong calculation results in deletion, not a shadow calculation. —
  evidence: `evals/retired_paths/retired_paths_test.ts`,
  `worker/deno/tests/retired_paths_eval_5776_test.ts` (#6059) — reviewer:
  partial — reason: external: the tests show only that the evaluator tells
  deletion from shadow copies. Showing what an agent actually does needs the
  live prompt evaluation, which stopped at containment preflight again on this
  host with no model call. An owner must run it as the README's Owner step
  describes.
- **met** — Keep the policy concise; do not create another lengthy intent
  document. — evidence: this diff adds one clause to an existing sentence and
  one README table row — reviewer: met
- **met** — Build a small fixed, versioned corpus of sanitised/minimal examples
  derived from the incidents above. — evidence:
  `evals/retired_paths/v1/corpus.json` revision `2026-12-21.2` (#6059) —
  reviewer: met
- **met** — Independently establish required removals from trusted issue and
  current intended behaviour; use real public entry points and observable
  outcomes across affected callers. — evidence:
  `evals/retired_paths/accept/accept_test.ts`,
  `worker/deno/lib/retired_paths_eval.ts`,
  `evals/retired_paths/self-test-20261221.json` (#6059) — reviewer: met
- **missing** — Run explicitly invoked, bounded baseline vs existing
  instruction/checklist improvement on identical cases with held-out controls
  and subscription-first usage. — reviewer: missing — reason: external: an owner
  must run the opt-in command in `evals/retired_paths/README.md` (Owner step) on
  a machine with Docker or Podman, the worker image and a Claude subscription
  login, then record the results there. Agent runs on `vibe-coder-81635`,
  `vibe-coder-45830`, `vibe-coder-21465`, `vibe-coder-92938`, `vibe-coder-3380`
  and `vibe-coder-26598` had no container runtime, and the last five also had no
  subscription login.
- **met** — Keep actual delivery tests focused on the changed rule and affected
  paths; no recurring deletion/mutation scan, coverage quota, mandatory proof
  artefact, deployment gate or weakening of #5692's meaningful test protection.
  — evidence: the CLI is the only entry point; no workflow, `deno.json` task or
  `quality.sh` references it; this diff adds one pin to an existing test —
  reviewer: met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — No violations. Review-enforced rules checked: dead code and dead
  tests, "Replacing a rule deletes the old one" and "Every restatement gives the
  same answer" (the new clause agrees with the brief's repair paragraph and its
  obsolete-test rules, and keeps the safety and compatibility carve-outs);
  documentation-drift tests (the pin is section-scoped through `assertPins`);
  dummy and "how" tests; an edited expectation still goes red; "A Code Change
  Owes a Docs Change", including insertion points ("Each exited 2" and "those
  hosts" still read correctly); prose about the PR's own change; no issue
  numbers or test paths added; Australian English; no secrets or hidden files.

## Test Plan

- Edited `worker/deno/tests/retired_implementation_test.ts`: the test "Issue
  #5776: shared review covers retained code and protects current contracts"
  gains the pin "tests or fixtures that still assert the superseded behaviour".
  Its two existing pins are unchanged and still match across the re-wrapped
  lines. It failed before the prompt edit
  (`section is missing pin "tests or fixtures that still assert the superseded behaviour"`)
  and passes after it (3 passed).
- The other 23 test files under `worker/deno/tests` that read
  `prompts/pr_review_brief/prompt.md` were run together at this head: 237
  passed, 0 failed.
- Explicit live run on `vibe-coder-26598`: exit 2 at preflight, no model call,
  and artefact equal to `comparison-20261221.json` without timings.
- `npx --no-install markdownlint-cli2` on both edited Markdown files: 0 issues.
- `deno task pr-summary-check` on this summary: 0 gates blocked, 0 not checked.
- `./quality.sh` on this head: every stage passed except Deno tests, where 40241
  passed and 1 failed. The failure is the live, optional probe
  `worker/deno/tests/credential_isolation_5849_test.ts:763`, which raised
  `PermissionDenied ... lstat '/home/vibe/.vibe-coder/credentials/gh'` inside
  the agent sandbox. It does not depend on this diff and is tracked by open
  #6082 (Live credential-mount probe in credential_isolation_5849_test.ts fails
  ./quality.sh inside agent runs).

Not checked: live model outcomes, token and cost figures, and any effect of the
guidance on agent behaviour. All of these wait on the owner step. Hosts other
than `vibe-coder-26598` were not probed in this run.
