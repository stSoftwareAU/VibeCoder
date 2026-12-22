## Summary

Ran the opt-in retired-path live comparison twice more on host
`vibe-coder-92938`. Both runs exited 2 at containment preflight, the same result
as on every earlier host, and neither had a Claude subscription login. In
`evals/retired_paths/README.md`, the 22 December attempts now sit in one compact
table (host, invocations, runtime, login) instead of a paragraph that grows with
every run. The new host is in that table with two runs. Everything else the issue asks
for was delivered on `main` by #6050, #6059, #6078 and #6083. The live
comparison is still unmeasured and needs the owner step already documented in
the README.

Part of #5776.

## Spec

### Intent and Rationale

- The live baseline/current × A/B/C comparison is the only work left. It needs a
  supported container runtime and a subscription login, and this host had
  neither. Writing results without a real run would be fabricated evidence, so
  the honest change is to record this attempt.
- Each earlier run lengthened one README paragraph. A table keeps the attempt
  log concise, as the issue's "Keep the policy concise" asks, and loses none of
  the recorded facts.

### Essential Design Decisions

- Containment stays mandatory for generated code, with no host fallback, and
  model calls stay subscription-only. Neither boundary was weakened to make the
  run possible here.
- Both runs' artefacts matched `comparison-20261221.json` apart from timings
  (`recordedAt` and the `elapsedMs` fields), so neither was committed.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@c1d35b968624 — since
  2026-12-04T04:22:16Z (issue opened) — 15 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **partially superseded**. #6050
  (`684ce0443fd4`), #6059, #6078 and #6083 delivered the policy, prompt
  delivery, corpus, evaluator, harness, owner runbook and earlier attempt
  records. The other listed commits (#6079, #6065, #6060, #6057 and earlier) do
  not contradict them.
- Observed on `vibe-coder-92938` in both runs, the second on 22 December 2026
  after the completion checks: `docker` and `podman` were absent
  from PATH, `/var/run/docker.sock` did not exist, and
  `claude auth status --json` reported `loggedIn: false` and
  `authMethod: "none"`.

## Evidence

Documentation-only change; no UI files changed.

- From `worker/deno`, the explicit live command
  (`lib/retired_paths_eval_cli.ts --live --model claude-haiku-5-5 --effort low --timeout-ms 60000 --seed 5776`,
  with `--out` pointed at a scratch file outside the tree) printed
  `retired-paths: partial; 36 matched cells`, `isolation not provisioned` and
  `No supported container runtime is available on linux.`, then exited 2. No
  model was invoked. The result was the same both times it was run.
- For each run, a `jq` comparison with the committed `comparison-20261221.json`
  found the artefacts equal once `recordedAt` and every `elapsedMs` field were
  dropped.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Update VibeCoder's canonical agent instructions / skills / prompts
  so this applies to every repository it works on, including GRQ-VibeCoder where
  relevant. — evidence: `CODING-STANDARDS.md`,
  `prompts/coding_guidelines/prompt.md` (#6050);
  `worker/deno/tests/retired_implementation_test.ts` — reviewer: met
- **met** — Add a concise replacement/refactor checklist to PR execution and
  review, explicitly testing for dead code and old tests. — evidence:
  `prompts/issue/prompt.md`, `prompts/pr_review_brief/prompt.md` (#6050) —
  reviewer: met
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
  live prompt evaluation. It was retried after the completion checks and again
  stopped at containment preflight with no model call. An owner must run it as
  the README's Owner step describes. The reviewer re-checked the diff after the
  retry and kept `partial`.
- **met** — Keep the policy concise; do not create another lengthy intent
  document. — evidence: this diff adds no policy text and restructures the
  attempt log as a table — reviewer: met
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
  login, then record the results there. After the retry, the reviewer re-checked
  the diff and said `missing`: the criterion is the run itself, and no cell has
  been measured. Agent runs on `vibe-coder-81635`,
  `vibe-coder-45830`, `vibe-coder-21465` and `vibe-coder-92938` (two runs) had no
  container runtime, and the last three also had no subscription login.
- **met** — Keep actual delivery tests focused on the changed rule and affected
  paths; no recurring deletion/mutation scan, coverage quota, mandatory proof
  artefact, deployment gate or weakening of #5692's meaningful test protection.
  — evidence: the CLI is the only entry point; no workflow, `deno.json` task or
  `quality.sh` references it — reviewer: met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — PR summary not refreshed: the copy on the base described the
  earlier PR and did not mention `vibe-coder-92938` — evidence:
  `docs/archive/pr-summaries/pr-summary-5776.md:3` — reason: fixed in this diff;
  this summary replaces it
- **clean** — Review-enforced rules checked in the README hunk: its claims match
  the head (`recordedAt`, `elapsedMs`, 36 cells, and the preflight message in
  `worker/deno/lib/container_runtime.ts`), the artefact-match claim is limited
  to the four runs actually compared, blocked runs are recorded as unknown and
  not as passes, and the "Owner step" paragraph after the insertion still reads
  correctly. The diff names no missing tests, adds no issue numbers, describes
  no other issue's behaviour as present, has no result placeholders, adds no
  secrets or hidden files, and uses Australian English.

## Test Plan

- No test added or changed.
- Second explicit live run on `vibe-coder-92938` after the completion checks:
  exit 2 at preflight, no model call, and artefact equal to
  `comparison-20261221.json` without timings.
- `deno task test ../../evals/retired_paths/retired_paths_test.ts` (from
  `worker/deno`): 13 passed.
- `npx --no-install markdownlint-cli2 evals/retired_paths/README.md`: 0 issues.
- `deno task pr-summary-check` on this summary: 0 gates blocked, 0 not checked.
- `./quality.sh` was cut off by its 600-second bound while running the Deno test
  stage. Every stage before that passed, including markdownlint, mermaid,
  semgrep and gitleaks. The rest of the run was not long enough to restart the
  full suite for a change that is documentation only.

<!-- vibe-quality-gate-skipped reason="full Deno test stage exceeded the 600s bound in this run; earlier stages passed; documentation-only diff" -->

Not checked: live model outcomes, token and cost figures, and any effect of the
guidance. All of these wait on the owner step. Hosts other than
`vibe-coder-92938` were not probed in this run.
