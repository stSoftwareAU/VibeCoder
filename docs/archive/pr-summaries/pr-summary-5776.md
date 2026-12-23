## Summary

Adds recorded evidence that agents asked to replace a wrong calculation delete
it, and closes a gap in the compatibility rule.

- `evals/retired_paths/agent-replies-20261223.json` holds the replies of twelve
  new `claude-haiku-5-5` sessions to the evaluation's own prompts. The targeted
  check finds a retired path in all six starting projects and in none of the
  twelve replies. Every task states that the old path must be physically
  removed, so this measures compliance with that request.
- `CODING-STANDARDS.md` and `prompts/coding_guidelines/prompt.md` now say that a
  kept compatibility path records what depends on it and the condition that
  retires it. The owner clarification asks for this and neither copy said it.
- `evals/retired_paths/README.md` replaces its table of failed live runs with
  one conclusion, and updates three ownership statements that had become false.

**The full live comparison is still outstanding.** No agent reply was executed,
and both guidance versions scored 6 of 6, so nothing here shows that the current
guidance performs better. The comparison waits on one owner step and is marked
`external:` below.

Part of #5776.

## Spec

### Intent and Rationale

- The evaluator's tests showed it can tell deletion from a shadow copy. They did
  not show what an agent does with such a request. The recorded replies do.
- The attempt table gained rows from run after run without adding evidence. The
  owner's rule is that Git history is the archive, so the README now states the
  conclusion once and asks for no more failed-preflight entries.
- The incident review named AutoTrader #8011 and #8009 as open owners and
  VibeCoder #5847 as owning ongoing work. All three have closed.

### Essential Design Decisions

- The prompts came unmodified from `compareRetiredPaths`, environment A, so the
  replies answer the same cases as the opt-in comparison. A focused test repeats
  the inspection from the recorded files without credentials.
- Containment stays mandatory for generated code, with no host fallback. The
  replies were therefore inspected as text and never built, type-checked or run,
  and the test asserts that their correctness verdict stays unknown.
- The replies are kept apart from the opt-in comparison because the sessions
  carried an agent system prompt and this repository's `AGENTS.md`, and their
  billing source is unknown.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@c9a2d16ebefe — since
  2026-12-04T04:22:16Z (issue opened) — 15 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **partially superseded**. #6050
  (`684ce0443fd4`), #6059, #6078, #6083, #6084, #6093 and #6096 delivered the
  policy, prompts, corpus, evaluator and owner runbook. The other listed commits
  were classified by subject and by the previous run's reading; they were not
  re-read in this run.
- #6094, the dependency that deferred the last run, closed on 23 December 2026
  through #6118. A merged `Part of` pull request whose unmet criteria are all
  `external:` now puts a hold on its issue. #6096 merged before that code
  existed, so #5776 had no hold and was claimed again.
- On 23 December 2026 the owner dropped the live baseline run as a requirement
  of #5847. No such decision is recorded for #5776, so its live run is still
  reported as unmet.

## Evidence

No UI files changed.

- Agent replies, 23 December 2026: six tasks, including both held-out controls,
  under each of two guidance versions; one sample per cell, no repair. Retired
  paths found: 0 of 6 replies in each arm. Required tests or v1 reader removed:
  none. Three whole projects (one baseline, two current) are identical to the
  reviewed control that `self-test-20261221.json` records as passing every
  execution check; the other nine have no behaviour verdict. Each session made
  one read and one write. Tokens and elapsed time are in the README.
- Live command on host `vibe-coder-56201`, 23 December 2026, with `--out` in a
  scratch directory: exit 2 at preflight, no model called, neither `docker` nor
  `podman` on PATH. `claude auth status --json` reported `loggedIn: false`. The
  artefact equals `evals/retired_paths/comparison-20261221.json` once
  `recordedAt` and `elapsedMs` are dropped.
- The seven later hosts the README counts: `vibe-coder-45830`,
  `vibe-coder-21465`, `vibe-coder-92938`, `vibe-coder-3380`, `vibe-coder-26598`
  (earlier README table), `vibe-coder-41398` (deferral comment on #5776) and
  `vibe-coder-56201` (this run).
- Issue states read with `gh issue view` in this run:
  - AutoTrader #8011: Verify automatic and on-demand IBKR cushion decisions
    across deployed AutoTrader and replay. Closed; its closing comment lists the
    post-release check and replay parity as not yet done.
  - AutoTrader #8009: Verify deployed IBKR Day P&L parity and reset evidence.
    Closed; its closing comment lists the matched-time comparison as not yet
    done.
  - #5847: Build a bounded offline reviewer accuracy benchmark from confirmed
    historical PR outcomes. Closed; its closing comment says no live run was
    made.
  - AutoTrader #8802 and #8808, and VibeCoder #5976, #5871, #5853, #5947 and
    #5948, are open, as the README says.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Update VibeCoder's canonical agent instructions / skills / prompts
  so this applies to every repository it works on, including GRQ-VibeCoder where
  relevant. — evidence: `CODING-STANDARDS.md`,
  `prompts/coding_guidelines/prompt.md` (#6050);
  `worker/deno/tests/retired_implementation_test.ts` — reviewer: met
- **met** — Add a concise replacement/refactor checklist to PR execution and
  review, explicitly testing for dead code and old tests. — evidence:
  `prompts/issue/prompt.md` (#6050), `prompts/pr_review_brief/prompt.md`
  (#6096); `worker/deno/tests/retired_implementation_test.ts` — reviewer: met
- **met** — Ensure instructions do not conflict with existing safety, migration
  or backwards-compatibility rules; require an explicit documented exception for
  genuinely necessary compatibility. — evidence: `CODING-STANDARDS.md`,
  `prompts/coding_guidelines/prompt.md`;
  `worker/deno/tests/retired_implementation_test.ts::Issue #5776: a compatibility exception records its dependency and retirement condition`
  — reviewer: met
- **met** — Add tests or prompt evaluations showing that a request to replace a
  wrong calculation results in deletion, not a shadow calculation. — evidence:
  `evals/retired_paths/agent-replies-20261223.json`;
  `worker/deno/tests/retired_paths_eval_5776_test.ts::retired paths: recorded agent replies delete the wrong calculation in both guidance arms`
  — reviewer: met
- **met** — Keep the policy concise; do not create another lengthy intent
  document. — evidence: one sentence added to each of two existing files,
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
  `evals/retired_paths/agent-replies-20261223.json` (environment A, both
  guidance versions, text inspection only) — reviewer: partial — reason:
  external: an owner must run the Owner step in `evals/retired_paths/README.md`
  on a machine with Docker or Podman, the worker image and a Claude subscription
  login. Environments B and C, the repair turn, executed behaviour, build and
  test results, proven subscription use and cost are outstanding. The reviewer
  also noted that no historical merge or rework evidence was gathered; the owner
  step does not supply that.
- **met** — Keep actual delivery tests focused on the changed rule and affected
  paths; no recurring deletion/mutation scan, coverage quota, mandatory proof
  artefact, deployment gate or weakening of #5692's meaningful test protection.
  — evidence: `worker/deno/lib/retired_paths_eval_cli.ts` is started by hand
  only; no workflow, `deno.json` task or `quality.sh` stage calls it — reviewer:
  met
- **unrequested** — The README now says not to add further failed preflights —
  reviewer: unrequested — reason: the previous spec review raised it; repeated
  entries added no evidence, and the first failure stays recorded. The latest
  review found nothing substantial.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Every worker commit carries a `Vibe-Coder-Run-Id` trailer —
  evidence: `CODING-STANDARDS.md:2324` — reason: fixed in this diff; the commit
  that lacked it was amended before it was pushed
- **clean** — Twinned rule changed in both copies, scope, tests, evidence claims
  recomputed from the artefact, KISS and DRY, documentation, Australian English
  and commit safety.

Left unfixed: the reviewer also reported that the worker's automatic formatter
commit `1a3a190124` has no issue number in its message, which the Commit
Messages section requires. It is already pushed, and the reviewer advised
against rewriting history for it alone.

## Test Plan

- Added
  `retired paths: recorded agent replies delete the wrong calculation in
  both guidance arms`
  to `worker/deno/tests/retired_paths_eval_5776_test.ts`. It also requires the
  same check to reject each starting project.
- Added
  `Issue #5776: a compatibility exception records its dependency and
  retirement condition`
  to `worker/deno/tests/retired_implementation_test.ts`. Red-checked: it failed
  with the old `CODING-STANDARDS.md` and with the old prompt.
- Those two files: 24 passed, 0 failed.
- `evals/retired_paths/retired_paths_test.ts`: 13 passed, 0 failed.
- The 177 test files that mention the coding guidelines or standards: 2103
  passed, 0 failed.
- `markdownlint-cli2` on the changed Markdown: 0 issues.
- `./quality.sh` was not re-run after these changes; the worker re-runs it. The
  earlier run on this branch failed only the live credential probe in
  `worker/deno/tests/credential_isolation_5849_test.ts`, with
  `PermissionDenied: Permission denied (os error 13): lstat '/home/vibe/.vibe-coder/credentials/gh'`
  inside the agent sandbox. Open #6082 (Live credential-mount probe in
  credential_isolation_5849_test.ts fails ./quality.sh inside agent runs) tracks
  it.

Existing rules checked before adding the sentence: **Dead code and dead tests**,
**Replacing a rule deletes the old one** and the API versioning rule in
`CODING-STANDARDS.md`, **Finish replacements** in the guidelines prompt, and the
replacement check in `prompts/pr_review_brief/prompt.md`. None asked for a
retirement condition and none conflicts. Applied to this diff, the new rule
finds nothing to record: the diff keeps no compatibility path.

Copies of the changed rule found and updated together: `CODING-STANDARDS.md` and
`prompts/coding_guidelines/prompt.md`. The frozen excerpt
`evals/retired_paths/v1/current.md` is evaluation data and stays at #6050's
wording.

Not checked: executed behaviour of the nine non-identical replies, environments
B and C, cost, historical merge or rework records, and any effect of the
guidance on agent behaviour across the fleet.
