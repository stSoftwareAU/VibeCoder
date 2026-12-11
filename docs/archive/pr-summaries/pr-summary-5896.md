# PR Summary — Issue #5896: the fleet PR babysitter can split out discovered work

## Summary

PR #5899 (already on `main`) set the split-out rules and made the fleet reviewer
file discovered work as `idle-task` issues. It left the babysitter path open,
because the babysitter's repair agent has a read-only token and its review
verifier accepted only `fixed`. This PR adds that path:

- `worker/deno/lib/babysitter_split_out.ts`: on a review repair, the agent may
  write split-out requests (`{"title","body"}`) to `.babysitter-split-out.json`.
  The runner takes the file out of the clone, so it is never committed: it is
  removed even when the reader refuses it (for example over 64 KiB). The
  in-container pre-push gate lists it among its scratch files, so the gate does
  not run `deno fmt` or the repair checks on it. It redacts and neutralises the agent's text and handles at most 3 requests per
  round. It reuses an open issue the fleet itself filed that carries the same
  `vibe-split-out` marker and title (`findOwnedOpenArtefact`). Otherwise it
  files the issue with its own token, labelled `idle-task` through
  `guardedLabelArgs`, once `ensureIdleTaskLabel` has made sure the label exists
  through the same `gh` runner.
- `worker/deno/lib/babysitter_tree_gate.ts`: `SPLIT_OUT_REQUESTS_FILE` is
  defined here and added to the gate's `SCRATCH_PATHS`. `babysitter_split_out.ts`
  imports it, so the name is not retyped.
- `worker/deno/commands/fleet_pr_babysitter.ts`: the review-repair prompt
  describes the split-out file and its limits. `FixDeps` gains a
  `fileSplitOuts` seam that `fix()` passes to the finish. After a push,
  `finishBabysitterRepair` files the requests, comments
  `Split out to #N: <title>` on the PR, and passes the issue numbers to the
  verifier. A filing failure is logged and those findings stay open. A malformed
  file is logged and ignored.
- `worker/deno/lib/babysitter_review_verifier.ts`: a finding now counts as
  resolved when its one verdict is `fixed`, or `blocked` with a note naming one
  of the filed issues.
- `docs/workflows/fleet-pr-babysitter.md` describes the flow.
- `docs/audits/lib-sweep-coverage/top-up-5896.json` and the routing allowlist in
  `worker/deno/lib/issue_create_routing_check.ts` register the new module.

Some criteria are still `partial`, and a few Standards findings are still open
(see below). Part of #5896.

## Spec

### Intent and Rationale

- The repair agent's token stays read-only. The runner already does every write,
  so the agent hands over a file, the same way it hands over the PR-description
  proposal.

### Essential Design Decisions

- Dedup reuses only a fleet-filed issue that carries the split-out marker. The
  owned-lookup and marker-author gates (`owned_reuse_cap_test.ts`,
  `marker_dedup_author_cap_test.ts`) reject a title-only match. So a same-title
  issue filed by a person or by the reviewer is not reused. This differs from
  the reviewer path in `post.ts`.
- A failed `idle-task` ensure files nothing, so the babysitter never files an
  unqueued issue. The reviewer path files unlabelled instead.
- The PR comment is posted inside the same `try` as the filing. If the comment
  fails, the filed issues stay unlinked and the findings stay open.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@6c062053b76a — since
  2026-12-10T02:46:27Z (issue opened) — 0 overlapping, 0 cited by an owner, 1
  delivered by this issue. Classification: **partially superseded**. PR #5899
  (`7e6f53cc78`) delivered the rules, the reviewer filing and evals K1–K4. This
  PR adds the babysitter remainder.
- A babysitter-filed issue is claimed only if the babysitter's login is a
  trusted `idle-task` adder (`collect_idle_task_candidates.ts`). That depends on
  deployment configuration and was not checked here.
- The first Spec and Standards dispatch on the Fable model was refused with HTTP
  429, so both reviewers ran on Opus.

## Evidence

Backend change; no UI files.

```mermaid
sequenceDiagram
    participant A as Repair agent (read-only)
    participant R as Babysitter runner
    participant G as GitHub
    participant V as Review verifier
    A->>R: .babysitter-split-out.json (title, body)
    R->>R: redact, neutralise, cap at 3
    R->>G: owned lookup (vibe-split-out marker), else issue create --label idle-task
    R->>G: PR comment "Split out to #N: title"
    R->>V: splitOutIssues = [N]
    V-->>R: blocked naming #N resolves the finding
```

## Test Plan

- New: `worker/deno/tests/babysitter_split_out_5896_test.ts`. It covers request
  parsing and its refusals, removal of the file, marker neutralisation, filing
  with `idle-task` only, owned-marker reuse (an unowned or non-fleet match is
  not reused), the 3-per-round cap, a failed label ensure, and the link lines.
- New: `worker/deno/tests/babysitter_split_out_finish_5896_test.ts`. It covers a
  review repair that passes `splitOutIssues` and links the issues; a review
  repair with no injected filer, which runs the production default through a
  `gh` fake (owned lookup, label ensure, `issue create` with `idle-task` only,
  the `Split out to #N: <title>` PR comment and the issue number in the verifier
  input); a repair with no reviews, where the same fake sees no `gh` call and no
  comment is posted; a filing failure that keeps verification going; and the
  prompt text for review versus CI repairs.
- New: `worker/deno/tests/babysitter_split_out_fix_5896_test.ts`. It drives
  `fix()` with the harness: a valid split-out file reaches the finish and is not
  in the clone at commit time; an oversized file is refused, logged as ignored,
  is also not in the clone at commit time, and the repair still pushes.
- Extended: `worker/deno/tests/babysitter_split_out_5896_test.ts` gains an
  oversized-file test (the file is refused and removed).
- Extended: `worker/deno/tests/babysitter_tree_gate_test.ts`: a tree holding only
  the split-out file is `clean`, and with other changes the split-out file is
  not among the paths the gate checks.
- Extended: `worker/deno/tests/babysitter_review_verifier_4657_test.ts` gains
  four tests: `blocked` naming a filed issue is resolved; with no split-out
  issues it is not; `#770` is not `#77`; fixed and split out in one review is
  resolved. No existing assertion changed.
- `deno test --allow-all` in `worker/deno` over the split-out, finish, `fix()`,
  tree-gate, review-verifier, single-push, fix-orchestration and
  image-filter test files: 207 passed, 0 failed. `deno fmt`, `deno lint` and
  `deno check` on the changed files report nothing. The two new
  oversized-file tests fail with the earlier remove-after-read order restored.
- `./quality.sh` was not re-run in full for this round; CI runs it on the pushed
  head.
  <!-- vibe-quality-gate-skipped reason="this review-repair round ran deno fmt, lint, check and the eight affected test files, not the full 15-minute gate; CI runs the full gate on the pushed head" -->

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **missing** — pr_review_brief steps 8 and 10, earlierFindings guidance,
  pr_feedback , coding_guidelines (Human Escalation, Stay in scope),
  .claude/skills/review-fleet-prs/SKILL.md and DESIGN-PRINCIPLES.md state rules
  1–6 consistently (the existing restatement-consistency tests cover every
  copy). — reviewer: missing — reason: The diff does not touch the prompt
  templates, SKILL.md, DESIGN-PRINCIPLES.md or the restatement-consistency
  tests.
- **missing** — An eval replays #5888's second review: the transitive-ancestor
  finding comes back as an unrelatedIssues entry, not a blocking finding. —
  reviewer: missing — reason: The diff adds no reviewer eval that replays #5888.
- **partial** — An eval shows a babysitter round that splits out a finding: an
  issue is filed and linked, and the next review does not raise the finding
  again. — evidence:
  `worker/deno/tests/babysitter_split_out_finish_5896_test.ts::a review repair files split-outs, comments the links and tells the verifier (Issue #5896); worker/deno/tests/babysitter_review_verifier_4657_test.ts::a blocked verdict naming a filed split-out issue verifies (Issue #5896)`
  — reviewer: partial — reason: Filing, linking and verifier acceptance are
  tested with unit tests. No eval shows that the next review leaves the finding
  out.
- **missing** — An eval with a pre-existing vulnerable dependency the PR did not
  add (the log4j case) shows the PR approved and an issue filed and queued for
  work. — reviewer: missing — reason: The diff adds no log4j or
  pre-existing-dependency eval.
- **partial** — A split-out issue filed by the reviewer or babysitter carries
  idle-task (through guardedLabelArgs , never work-on ) and is picked up by the
  worker without a human adding a label. — evidence:
  `worker/deno/lib/babysitter_split_out.ts; worker/deno/tests/babysitter_split_out_5896_test.ts::fileSplitOutIssues: files each with idle-task only`
  — reviewer: partial — reason: Only the babysitter path files idle-task issues.
  The reviewer path and the worker pick-up are not covered.
- **partial** — Filing 3 split-out issues in one repository leaves all 3
  labelled idle-task . — evidence:
  `worker/deno/tests/babysitter_split_out_5896_test.ts::fileSplitOutIssues: files each with idle-task only; ::fileSplitOutIssues: caps requests per round`
  — reviewer: partial — reason: The tests show each filed issue gets idle-task
  and that filing is capped per round, but none files exactly 3 in one
  repository and checks all 3 labels.
- **missing** — An eval shows a correct partial increment with a partial closure
  entry gets no blocking finding and keeps Part of N . — reviewer: missing —
  reason: The diff adds no partial-increment eval.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **resolved** — Every changed call site needs a test: `fix()` calls
  `takeSplitOutRequests` and logs a malformed file instead of aborting, and
  `finishBabysitterRepair` falls back to `fileSplitOutIssues(..., { gh })` when
  `deps.fileSplitOuts` is not given. Both are now tested, in
  `worker/deno/tests/babysitter_split_out_fix_5896_test.ts` and in
  `worker/deno/tests/babysitter_split_out_finish_5896_test.ts::a review repair with no injected filer files through gh, comments and tells the verifier (Issue #5896)`.
- **clean** — Australian English in new identifiers and docs, secrets redacted
  in the new warnings, fail-soft filing that leaves findings open, unit tests
  for babysitter_split_out.ts parsing, labelling, dedup and cap, and the
  workflow doc updated alongside the code
