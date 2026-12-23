## Summary

Corrects the retired-path evaluation record in `evals/retired_paths/README.md`.
The growing per-host table of failed live runs is replaced by one conclusion,
and three ownership statements that had become false are updated. No code,
prompt, test or corpus file changes.

This pull request does not produce the live comparison. Both unmet criteria wait
on one owner step, so they are marked `external:` below.

Part of #5776.

## Spec

### Intent and Rationale

- The attempt table gained rows from run after run without adding evidence. The
  owner's rule is that Git history is the archive, so the README now states the
  conclusion once and asks for no more failed-preflight entries.
- The incident review named AutoTrader #8011 and #8009 as open owners and
  VibeCoder #5847 as owning ongoing work. All three have closed. A reader would
  have looked for the outstanding verification in the wrong place.

### Essential Design Decisions

- The first failed run, its artefact and the owner step stay as they were. The
  README still reports the comparison as unmeasured.
- Containment stays mandatory for generated code, with no host fallback, and
  model calls stay subscription-only. Neither was weakened to force a run here.
- The AutoTrader rows say the deployed checks were recorded as not done. They do
  not treat a closed issue as proof that the check happened.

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

Documentation-only change; no UI files changed.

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
  genuinely necessary compatibility. — evidence: `CODING-STANDARDS.md` (#6050);
  the `required-adapter` and `required-safety` tasks in
  `evals/retired_paths/v1/corpus.json` — reviewer: met
- **partial** — Add tests or prompt evaluations showing that a request to
  replace a wrong calculation results in deletion, not a shadow calculation. —
  evidence: `evals/retired_paths/retired_paths_test.ts`,
  `worker/deno/tests/retired_paths_eval_5776_test.ts` (#6059) — reviewer:
  partial — reason: external: an owner must run the Owner step in
  `evals/retired_paths/README.md`. The tests show the evaluator tells deletion
  from shadow copies; only a live model run shows what an agent does.
- **met** — Keep the policy concise; do not create another lengthy intent
  document. — evidence: `evals/retired_paths/README.md` is shorter after this
  diff, and no policy text was added — reviewer: met
- **met** — Build a small fixed, versioned corpus of sanitised/minimal examples
  derived from the incidents above. — evidence:
  `evals/retired_paths/v1/corpus.json` (#6059) — reviewer: met
- **met** — Independently establish required removals from trusted issue and
  current intended behaviour; use real public entry points and observable
  outcomes across affected callers. — evidence:
  `worker/deno/lib/retired_paths_eval.ts`,
  `evals/retired_paths/accept/accept_test.ts` (#6059) — reviewer: met
- **missing** — Run explicitly invoked, bounded baseline vs existing
  instruction/checklist improvement on identical cases with held-out controls
  and subscription-first usage. — reviewer: partial — reason: external: an owner
  must run the opt-in command in `evals/retired_paths/README.md` (Owner step) on
  a machine with Docker or Podman, the worker image and a Claude subscription
  login, then record the results there. The reviewer said partial because the
  harness exists; no comparison has run, so this stays missing.
- **met** — Keep actual delivery tests focused on the changed rule and affected
  paths; no recurring deletion/mutation scan, coverage quota, mandatory proof
  artefact, deployment gate or weakening of #5692's meaningful test protection.
  — evidence: `worker/deno/lib/retired_paths_eval_cli.ts` is started by hand
  only; no workflow, `deno.json` task or `quality.sh` stage calls it — reviewer:
  met
- **unrequested** — The README now says not to add further failed preflights —
  reviewer: unrequested — reason: repeated entries added no evidence and were
  the clutter the owner's Git-history rule removes; the first failure stays
  recorded.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — "Git history keeps the individual attempts" was not true of
  two of the seven hosts — evidence: `evals/retired_paths/README.md:195` —
  reason: fixed in this diff; the sentence now also names the issue comments and
  pull request summaries, and Evidence above lists all seven hosts
- **clean** — Review-enforced rules checked: a code change owes a docs change,
  behaviour another issue delivers, issue number as provenance, every
  restatement gives the same answer, dead code, and the test rules (no test
  changed). Fail-loud reporting, commit safety and Australian English also
  clean.

## Test Plan

No test was added or edited; the change is to one Markdown record.

- `worker/deno/tests/retired_paths_eval_5776_test.ts` and
  `worker/deno/tests/retired_implementation_test.ts`: 22 passed, 0 failed.
- `evals/retired_paths/retired_paths_test.ts`: 13 passed, 0 failed.
- `markdownlint-cli2`: 0 issues.
- `./quality.sh`: failed on one test; every other stage that ran passed, and
  `config integration` and `checkov` were skipped. Deno tests: 40426 passed, 1
  failed, 8 ignored. The failure is the live credential probe in
  `worker/deno/tests/credential_isolation_5849_test.ts`, which raised
  `PermissionDenied: Permission denied (os error 13): lstat '/home/vibe/.vibe-coder/credentials/gh'`
  inside the agent sandbox. Open #6082 (Live credential-mount probe in
  credential_isolation_5849_test.ts fails ./quality.sh inside agent runs) tracks
  it, and this diff touches no code.

Not checked: live model outcomes, token and cost figures, and any effect of the
guidance on agent behaviour. All wait on the owner step.
