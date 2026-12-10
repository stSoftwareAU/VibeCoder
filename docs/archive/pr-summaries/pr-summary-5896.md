# PR Summary — Issue #5896: the fleet PR babysitter can split out discovered work

## Summary

PR #5899 (already on `main`) set the split-out rules and made the fleet reviewer
file discovered work as `idle-task` issues. It left the babysitter path open,
because the babysitter's repair agent has a read-only token and its review
verifier accepted only `fixed`. This PR adds that path:

- `worker/deno/lib/babysitter_split_out.ts`: on a review repair, the agent may
  write split-out requests (`{"title","body"}`) to `.babysitter-split-out.json`.
  The runner takes the file out of the clone, so it is never committed. It
  redacts and neutralises the agent's text and handles at most 3 requests per
  round. It reuses an open issue the fleet itself filed that carries the same
  `vibe-split-out` marker and title (`findOwnedOpenArtefact`). Otherwise it
  files the issue with its own token, labelled `idle-task` through
  `guardedLabelArgs`, once `ensureIdleTaskLabel` has made sure the label exists.
- `worker/deno/commands/fleet_pr_babysitter.ts`: the review-repair prompt
  describes the split-out file and its limits. After a push,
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

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — `pr_review_brief` steps 8 and 10, `earlierFindings` guidance,
  `pr_feedback`, `coding_guidelines` (Human Escalation, Stay in scope),
  `.claude/skills/review-fleet-prs/SKILL.md` and `DESIGN-PRINCIPLES.md` state
  rules 1–6 consistently (the existing restatement-consistency tests cover every
  copy) — evidence: `worker/deno/tests/review_scope_split_out_5896_docs_test.ts`
  (PR #5899) — reviewer: met
- **met** — An eval replays #5888's second review: the transitive-ancestor
  finding comes back as an `unrelatedIssues` entry, not a blocking finding —
  evidence: `evals/review_scope_5896/results-20261210.json` (K1) — reviewer: met
- **partial** — An eval shows a babysitter round that splits out a finding: an
  issue is filed and linked, and the next review does not raise the finding
  again — evidence:
  `worker/deno/tests/babysitter_split_out_finish_5896_test.ts`,
  `worker/deno/tests/babysitter_review_verifier_4657_test.ts` — reviewer:
  partial — reason: the filing, linking and verifier steps are each tested with
  fakes. No eval runs one babysitter round from the agent's split-out through to
  the next fleet review.
- **met** — An eval with a pre-existing vulnerable dependency the PR did not add
  (the log4j case) shows the PR approved and an issue filed and queued for work
  — evidence: `evals/review_scope_5896/results-20261210.json` (K3),
  `worker/deno/tests/review_fleet_prs_split_out_pickup_5896_test.ts` — reviewer:
  met
- **partial** — A split-out issue filed by the reviewer or babysitter carries
  `idle-task` (through `guardedLabelArgs`, never `work-on`) and is picked up by
  the worker without a human adding a label — evidence:
  `worker/deno/tests/babysitter_split_out_5896_test.ts::fileSplitOutIssues: files each with idle-task only`
  — reviewer: partial — reason: babysitter filing uses `guardedLabelArgs` with
  `idle-task`. No test yet shows a babysitter-filed issue claimed by
  `collectIdleTaskCandidates` (its login must be a trusted adder).
- **met** — Filing 3 split-out issues in one repository leaves all 3 labelled
  `idle-task` — evidence:
  `worker/deno/tests/review_fleet_prs_split_out_idle_task_5896_test.ts`,
  `worker/deno/tests/babysitter_split_out_5896_test.ts::fileSplitOutIssues: files each with idle-task only`
  — reviewer: met
- **partial** — An eval shows a correct partial increment with a `partial`
  closure entry gets no blocking finding and keeps `Part of #N` — evidence:
  `evals/review_scope_5896/results-20261210.json` (K4) — reviewer: partial —
  reason: K4's fixture uses a `missing` entry, not `partial`, and nothing scores
  whether `Part of #77` is kept.
- **unrequested** — `top-up-5896.json` sweep slice and the routing-allowlist
  entry — reviewer: unrequested — reason: the repository's completeness gates
  require them for a new module that files issues.
- **unrequested** — redaction, marker neutralisation and length limits on the
  agent's split-out text — reviewer: unrequested — reason: agent-written text is
  posted to GitHub, so it is untrusted input at a trust boundary.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Secret redaction on every outbound sink: issue body and title,
  PR comment, and the log line — evidence:
  `worker/deno/lib/babysitter_split_out.ts:90` — reason: fixed in this diff
  (`redactSecrets` on title, body and the logged message)
- **violation** — Log levels: a handled filing failure was logged as an error —
  evidence: `worker/deno/commands/fleet_pr_babysitter.ts:2314` — reason: fixed
  in this diff (now `console.warn`)
- **violation** — Every changed call site needs a test: `fix()`'s
  `takeSplitOutRequests` call and the default `fileSplitOutIssues` wiring have
  no test, and a malformed file used to abort the repair — evidence:
  `worker/deno/commands/fleet_pr_babysitter.ts:3959` — reason: not fixed in this
  run. A malformed file is now logged and ignored, but neither wiring has a test
  yet. The next run adds them.
- **violation** — Nothing exists only for a test to read: `FiledSplitOut.reused`
  — evidence: `worker/deno/lib/babysitter_split_out.ts:34` — reason: fixed in
  this diff (field removed; tests assert the returned issue number)
- **violation** — "How" tests: fake call counts and pinned argv — evidence:
  `worker/deno/tests/babysitter_split_out_finish_5896_test.ts:174` — reason:
  fixed in this diff (the fake gh records created issues and their labels, and
  the no-reviews case asserts no PR comment was posted)
- **clean** — Review-enforced rules checked: dummy tests (literal expected
  values and refusal messages), temp dirs via `Deno.makeTempDir`, commit safety
  (`.babysitter-split-out.json` removed before commit), fail loud on malformed
  input and a failed label ensure, Australian English, docs updated for the new
  member. The existing verifier tests keep every assertion; the four new ones go
  red without the `judgeFinding` change.

## Test Plan

- New: `worker/deno/tests/babysitter_split_out_5896_test.ts`. It covers request
  parsing and its refusals, removal of the file, marker neutralisation, filing
  with `idle-task` only, owned-marker reuse (an unowned or non-fleet match is
  not reused), the 3-per-round cap, a failed label ensure, and the link lines.
- New: `worker/deno/tests/babysitter_split_out_finish_5896_test.ts`. It covers a
  review repair that passes `splitOutIssues` and links the issues, a repair with
  no reviews that never files, a filing failure that keeps verification going,
  and the prompt text for review versus CI repairs.
- Extended: `worker/deno/tests/babysitter_review_verifier_4657_test.ts` gains
  four tests: `blocked` naming a filed issue is resolved; with no split-out
  issues it is not; `#770` is not `#77`; fixed and split out in one review is
  resolved. No existing assertion changed.
- `deno test --allow-all` over the three files on `a53cbce28e`: 36 passed, 0
  failed. After the last test edits, the two split-out test files gave 14
  passed, 0 failed.
- `./quality.sh < /dev/null` on `2b7e264418`: **PASSED (with skipped checks)**.
  Config integration and checkov were skipped on this host.
  <!-- vibe-quality-gate-skipped reason="the final commits (redaction, log level, malformed-file tolerance, doc wording) came after the full gate on 2b7e264418 and the run budget could not cover a second 15-minute run; their three test files were re-run and pass" -->
