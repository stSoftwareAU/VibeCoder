## Summary

Recorded a third explicit, bounded attempt at the opt-in retired-path live
comparison in `evals/retired_paths/README.md`. On host `vibe-coder-21465` the
comparison exited 2 at containment preflight, the same as on `vibe-coder-81635`
and `vibe-coder-45830`. This agent run also had no Claude subscription login,
the same as on `vibe-coder-45830`; login was not checked on `vibe-coder-81635`.
The README now counts every 22 December invocation: a run and a retry on
`vibe-coder-45830`, and one run on `vibe-coder-21465`. Everything else the issue
asks for was delivered on `main` by #6050, #6059 and #6078. The live comparison
is still unmeasured and needs the owner step already documented in the README.

Part of #5776.

## Spec

### Intent and Rationale

- The live baseline/current × A/B/C comparison is the only work left. It needs a
  supported container runtime and a subscription login, and this host had
  neither. Writing results into a new `comparison-YYYYMMDD.json` without a real
  run would be fabricated evidence, so the honest change is to record this
  attempt.

### Essential Design Decisions

- Containment stays mandatory for generated code, with no host fallback, and
  model calls stay subscription-only. Neither boundary was weakened to make the
  run possible here.
- This run's artefact matched `comparison-20261221.json` apart from timings
  (`recordedAt` and the `elapsedMs` fields), so it was not committed. The README
  records the attempt instead.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@a186a00b7abf — since
  2026-12-04T04:22:16Z (issue opened) — 14 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **partially superseded**. #6050
  (`684ce0443fd4`), #6059 and #6078 delivered the policy, prompt delivery,
  corpus, evaluator, harness and owner runbook. The other listed commits (#6065,
  #6060, #6057 and earlier) do not contradict them.
- Observed in this run on `vibe-coder-21465`: `docker` and `podman` were absent
  from PATH, `/var/run/docker.sock` did not exist, and
  `claude auth status
  --json` reported `loggedIn: false` and
  `authMethod: "none"`.

## Evidence

Documentation-only change; no UI files changed.

- From `worker/deno`, the explicit live command
  (`lib/retired_paths_eval_cli.ts --live --model claude-haiku-5-5 --effort low --timeout-ms 60000 --seed 5776`,
  with `--out` pointed at a scratch file outside the tree) printed
  `retired-paths: partial; 36 matched cells` and
  `No supported container runtime is available on linux.`, then exited 2. No
  model was invoked. Corpus SHA-256 was `dcf350d0…2b5f`.
- A field-by-field comparison with the committed `comparison-20261221.json`,
  ignoring `recordedAt` and the `elapsedMs` fields, found the two artefacts
  equal.
- Issue numbers this summary adds: #6082: Live credential-mount probe in
  credential_isolation_5849_test.ts fails ./quality.sh inside agent runs
  (PermissionDenied on lstat). I filed it in this run.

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
  `worker/deno/lib/retired_paths_eval.ts` (#6059) — reviewer: partial — reason:
  external: the tests show only that the evaluator tells deletion from shadow
  copies. Showing what an agent actually does needs the live prompt evaluation,
  and an owner must run it as the README's Owner step describes.
- **met** — Keep the policy concise; do not create another lengthy intent
  document. — evidence: this diff adds no policy text — reviewer: met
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
  and subscription-first usage. — reviewer: partial — reason: external: an owner
  must run the opt-in command in `evals/retired_paths/README.md` (Owner step) on
  a machine with Docker or Podman, the worker image and a Claude subscription
  login, then record the results there. The reviewer said `partial` because the
  runner exists. It is recorded as `missing` because the criterion is the run
  itself, and no cell has been measured. Agent runs on `vibe-coder-81635`,
  `vibe-coder-45830` and `vibe-coder-21465` had no container runtime, and the
  last two also had no subscription login. A recheck on `vibe-coder-21465` in
  the completion pass found the same: no `docker` or `podman` on PATH, no
  `/var/run/docker.sock`, and `loggedIn: false`.
- **met** — Keep actual delivery tests focused on the changed rule and affected
  paths; no recurring deletion/mutation scan, coverage quota, mandatory proof
  artefact, deployment gate or weakening of #5692's meaningful test protection.
  — evidence: the CLI is the only entry point; no workflow, `deno.json` task or
  `quality.sh` references it — reviewer: met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Prose about the PR's own change: "Two further explicit
  invocations" undercounted the 22 December runs because it left out the retry
  on `vibe-coder-45830`, and it claimed an artefact match for a run whose
  artefact was never compared — evidence: `evals/retired_paths/README.md:188` —
  reason: fixed in this diff; the README now names the run and the retry, and
  limits the match claim to the two artefacts that were compared
- **violation** — PR summary not refreshed: the summary on the base described
  the earlier PR — evidence: `docs/archive/pr-summaries/pr-summary-5776.md:1` —
  reason: fixed in this diff; this summary replaces it
- **clean** — Review-enforced rules checked: named tests exist, no result
  placeholders, the only new issue number (#6082) is listed under Evidence, no
  other issue's behaviour described as present, insertion context still reads
  correctly, and blocked runs are recorded as unknown, not as passes. No secrets
  or hidden files are added. Australian English throughout.

## Test Plan

- No test added or changed.
- `deno task test ../../evals/retired_paths/retired_paths_test.ts` (from
  `worker/deno`): 13 passed.
- `npx --no-install markdownlint-cli2 evals/retired_paths/README.md`: 0 issues.
- `deno task pr-summary-check` on this summary: 0 gates blocked, 0 not checked.
- `./quality.sh` on the head, inside this agent run: every stage passed except
  `deno tests`. The parallel pass reported 40203 passed and 1 failed. The
  failure was the live probe in
  `worker/deno/tests/credential_isolation_5849_test.ts:763`, which threw
  `PermissionDenied` on `lstat '/home/vibe/.vibe-coder/credentials/gh'`. That
  test runs only when the process can see a credential mount, and this diff
  changes no code. The failure is therefore pre-existing and depends on the
  agent context, so I filed it as #6082. The serial pass of 47 tests was not run
  because the parallel pass failed.

Not checked: live model outcomes, token and cost figures, and any effect of the
guidance. All of these wait on the owner step. Hosts other than
`vibe-coder-21465` were not probed in this run.
