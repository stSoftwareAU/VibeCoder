## Summary

Recorded a second explicit, bounded attempt at the opt-in retired-path live
comparison and turned its external last step into an owner runbook in
`evals/retired_paths/README.md`. On host `vibe-coder-45830` the comparison again
exited 2 at containment preflight, and the agent run had no Claude subscription
login. All other criteria were delivered on `main` by #6050 and #6059. The live
comparison is still unmeasured.

Part of #5776.

## Spec

### Intent and Rationale

- Only the live baseline/current × A/B/C comparison remains. It needs both a
  supported container runtime and a subscription login, and this agent run had
  neither. The useful agent-doable part is therefore an exact owner step, not
  new code.
- The second artefact matched `comparison-20261221.json` apart from timings, so
  it was not committed; the README records the attempt instead.

### Essential Design Decisions

- Containment stays mandatory for generated code (no host fallback), and model
  calls stay subscription-only. Neither boundary was weakened to make the run
  possible here.
- The owner step names the four login conditions `provesSubscription` in
  `worker/deno/lib/capability_security_eval_provider.ts` requires, and a new
  dated `--out` file so the 21 December record is not overwritten.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@e09f11563abd — since
  2026-12-04T04:22:16Z (issue opened) — 13 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **partially superseded**. #6050
  (`684ce0443fd4`) and #6059 (`f30fba671`) delivered the policy, prompt
  delivery, corpus, evaluator and harness. The later commits (#6057, #6060 and
  others) do not contradict them, and the focused tests still pass on this head.
- Observed in this run on `vibe-coder-45830`: `docker` and `podman` absent from
  PATH, and `claude auth status --json` reported `loggedIn: false`,
  `authMethod: "none"`.

## Evidence

Documentation-only change; no UI files changed.

- The explicit live command
  (`lib/retired_paths_eval_cli.ts --live --model claude-haiku-5-5 --effort low --timeout-ms 60000 --seed 5776`)
  exited 2 with `No supported container runtime is available on linux.`. All 36
  cells were unknown and no model was invoked. Corpus SHA-256 was
  `dcf350d0…2b5f`, and the implementation hashes matched the committed artefact.
- The README section `Observed results, 21–22 December 2026` records the attempt
  and the owner step.
- Retried during the completion-check pass on the same host: the same command
  (with `--out` to a scratch file outside the tree) again exited 2 with the same
  preflight message. `docker` and `podman` were still absent, `sudo` needs a
  password, and `claude auth status --json` still reported `loggedIn: false`.
  The live-comparison criterion therefore stays **missing**.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Update VibeCoder's canonical agent instructions / skills / prompts
  so this applies to every repository it works on, including GRQ-VibeCoder where
  relevant. — evidence: `CODING-STANDARDS.md` and
  `prompts/coding_guidelines/prompt.md` (#6050);
  `worker/deno/tests/retired_implementation_test.ts` — reviewer: met
- **met** — Add a concise replacement/refactor checklist to PR execution and
  review, explicitly testing for dead code and old tests. — evidence:
  `prompts/issue/prompt.md`, `prompts/pr_review_brief/prompt.md` (#6050) —
  reviewer: met
- **met** — Ensure instructions do not conflict with existing safety, migration
  or backwards-compatibility rules; require an explicit documented exception for
  genuinely necessary compatibility. — evidence: `CODING-STANDARDS.md` (#6050);
  `required-adapter`/`required-safety` tasks in
  `evals/retired_paths/v1/corpus.json` — reviewer: met
- **met** — Add tests or prompt evaluations showing that a request to replace a
  wrong calculation results in deletion, not a shadow calculation. — evidence:
  `evals/retired_paths/retired_paths_test.ts` (#6059) — reviewer: met — reason:
  the reviewer notes this shows that the evaluator distinguishes the cases, not
  agent behaviour. The agent measurement is the missing live-comparison
  criterion below.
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
  and subscription-first usage. — reviewer: missing — reason: external: an owner
  must run the opt-in command in `evals/retired_paths/README.md` (Owner step) on
  a machine with Docker or Podman, the worker image and a Claude subscription
  login, then record the results there. Agent runs on `vibe-coder-81635` and
  `vibe-coder-45830` had no container runtime, and this run had no subscription
  login.
- **met** — Keep actual delivery tests focused on the changed rule and affected
  paths; no recurring deletion/mutation scan, coverage quota, mandatory proof
  artefact, deployment gate or weakening of #5692's meaningful test protection.
  — evidence: explicit CLI entry point only; no workflow references it —
  reviewer: met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — Documentation claims checked against head code
  (`provesSubscription`, CLI exit 2, preflight message, `--out` path). The
  blocked run is recorded as unknown, not as a pass, and no secrets or hidden
  files are added. Australian English. Review-enforced rules checked: named test
  exists, no result placeholders, no doc/head contradiction, no new provenance
  numbers, no other issue's behaviour described as present. Optional notes
  taken: the README claim is scoped to that host and run. The previous summary
  was replaced.

## Test Plan

- No test added or changed.
- `deno task test:unit tests/retired_implementation_test.ts tests/retired_paths_eval_5776_test.ts`
  (from `worker/deno`): 22 passed.
- `deno task test ../../evals/retired_paths/retired_paths_test.ts`: 13 passed.
- `npx --no-install markdownlint-cli2 evals/retired_paths/README.md`: 0 issues.

Not checked: live model outcomes, token and cost figures, and any guidance
effect. All of these wait on the owner step. Other hosts were not probed.
