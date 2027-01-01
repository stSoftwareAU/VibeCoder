## Summary

When a child PR for the same issue merged into its parent PR's head branch, it
replaced `pr-summary-<N>.md`, and the worker rebuilt the parent's whole
description from the child's summary. The body sync now finds out which PR wrote
the summary at the head. If a merged child PR did, the parent's description is
kept and the child's summary is added below it under `# Stacked PR #<n>`.
Otherwise the body is rebuilt as before. If the lookup fails, the body is left
unchanged and a warning names the cause.

Closes #6564

## Spec

### Intent and Rationale

- A parent's description must cover its whole diff. A child's summary covers
  only the child's part and can call the parent's work "already on the base
  branch".
- The check sits in `buildSyncedPrBodyCandidate`, which the reconcile pass, the
  fix-run syncs, the babysitter and the review-fix verifier all use, so they
  agree.

### Essential Design Decisions

- The summary at the remote head is read first. If it differs from the
  checkout's, the checkout holds the run's own rewrite, so the body is rebuilt
  and history is not consulted. Leading and trailing whitespace is ignored in
  that comparison, because the babysitter's `gh` runner trims its output.
- The child's section never widens what the PR closes: an unmet criterion in the
  child withholds the close, and a child's `Closes #N` becomes `Part of #N` when
  the parent leaves the issue open.
- The merged-PR closers read only a body's first `## Acceptance Criteria` block.
  The child's `partial` and `missing` entries are therefore added to that block
  under `Unmet in stacked PR #<n>:`, so its `blocked:` and `external:` holds are
  still recorded. Where there is no block and the child's summary is only
  linked, the child's section carries its own. The closure parser is unchanged.
- If the combined body would be too long, the child's section links the summary
  file instead of including its text, so the parent's own text is not cut.
- Adoption of a marker-less body (Issue #3804) still rebuilds without the
  lookup. Only the last commit to change the summary is checked, as the issue
  proposes, so if two children merge between syncs only the later one's summary
  is added.

### Undiscoverable Facts

- `Intent revalidation: unverified — reviewed main@e6cdf911051f — since 2027-01-01T07:02:56Z (issue opened) — NOT verified: pr-summary-185.md is named without a directory and is not a file at the root of main, so it was not checked`.
  That file belongs to GRQ-FX-validation. I queried `main` for commits since the
  issue opened to `pr_body_reconcile.ts`, `pr_body_sync.ts` and `INTENT.md` and
  found none. Classification: **actionable**.
- GitHub's real replies match the lookup: `commits?path=…&sha=db3bf0de` returns
  `db3bf0de` first, and `commits/db3bf0de…/pulls` returns #199, merged, with
  #197's head branch as its base. The test fixture copies that shape.

## Evidence

Backend only, so there is no screenshot.

```mermaid
flowchart TD
    D["Summary digest differs from the one in the body"] --> H{"Summary at the remote head<br/>is the checkout's?"}
    H -- no --> R["Rebuild the body from the summary"]
    H -- yes --> C["Last commit to change the summary,<br/>and the PRs linked to it"]
    C --> M{"Merged PR based on<br/>this PR's head branch?"}
    M -- no --> R
    M -- yes --> A["Keep the body, add the child's section,<br/>record the new digest"]
    H -. lookup fails .-> U["Body unchanged, warning logged"]
    C -. lookup fails .-> U
```

- **Red on base:** with `worker/deno/lib` from `origin/main`,
  `worker/deno/tests/pr_body_stacked_child_6564_test.ts` gives 14 failed, 4
  passed. The four that pass are the parent's later rewrite, the PRs that are
  not stacked children, the later child's unmet criterion (the base reads it by
  rebuilding from that child's summary alone) and the verifier case. At the head
  all 18 pass.
- **Babysitter path:** before the comparison ignored surrounding whitespace, the
  babysitter test failed with the parent's text replaced by the child's.
- **Closure block:** before the child's entries were added to the first block,
  the three unmet-criteria tests failed, with the other 15 passing.
- **Covering tests:** the 66 test files that name the touched modules, the
  library sweep or the PR summary checks: 1207 passed, 0 failed.
- **Full gate:** `./quality.sh` was not re-run on this head. Format, lint and
  type checks were run on the changed code.

**Guards the append path keeps:** worker-marker ownership, the remote-head
ancestry check, the committed-head check, the length limit, the withheld close,
neutralised closing keywords and markers, companion narrowing (Issue #6281),
branch evidence images, and the milestone, bump, tier, assignment and draft
markers, which stay in the kept body.

**Callers on a failed lookup:** the sync reports `skipped` with
`summary author could not be read`. The babysitter treats that as a failure and
dismisses no review. The verifier keeps the live body.

## Test Plan

Added `worker/deno/tests/pr_body_stacked_child_6564_test.ts`. Most cases run the
real reconcile pass and the real sync against a fake `gh`:

- The child's section is added below the parent's text and above the footer,
  with one edit; a second pass makes no edit and no checkout.
- The parent's later rewrite rebuilds the body from its summary.
- An unmerged PR, a PR merged into another base, and the PR itself are not
  treated as stacked children.
- The child's `blocked:` and `external:` entries are still read by
  `findMissingCriteria`, which the closers use: past the parent's own all-met
  block, from a second child after an all-met first child, and when the child's
  summary is too long to include, with and without a parent block.
- Lookup failures: the commits or pulls read fails, the commit list is empty,
  the pulls reply is not a list, an entry lacks `number`, `base.ref` or
  `merged_at`, or the head is not a full SHA. Each leaves the body unchanged and
  logs the cause.
- The babysitter: the real `finishBabysitterRepair`, on a real git clone with
  its own `gh` runner over a fake `gh` process, keeps the parent's text and adds
  the child's section.
- The verifier's candidate for the checkout's own rewrite is rebuilt even while
  the commits read fails.
- Closing decisions, a second child, bundle companions, the bump note and
  markers across a later rebuild, the over-long body, evidence images, a body
  with no digest marker, a section already present with a stale digest, and the
  verifier's candidate.

Existing tests edited. No assertion was removed or weakened:

- `worker/deno/tests/pr_body_sync_test.ts`: head SHAs are now valid 40-hex
  values, because a malformed head stops the sync; the fake `gh` answers the new
  summary read with 404.
- `worker/deno/tests/fleet_pr_babysitter_test.ts`: the fake answers the new
  read, and the new skip reason joins the list that blocks dismissal.
- `worker/deno/tests/draft_pr_self_heal_4952_test.ts`,
  `worker/deno/tests/pr_body_reconcile_test.ts` and
  `worker/deno/tests/pr_feedback_verifier_3784_test.ts`: fakes answer the new
  reads, with a valid head SHA where one was missing.
- `worker/deno/tests/pr_feedback_review_dismissal_3383_test.ts`: the matched
  `--json` field list now includes `headRefOid`.

Not checked: the new code has not run against a live stacked PR.
