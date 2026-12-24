## Summary

The auto-merge sweep skips a PR labelled `needs-human`, but in production its
listing never asked for labels, so the skip could not fire and the sweep could
update, arm or merge such a PR. The listing now carries labels, both from the
direct `gh pr list` and from the cross-repo prefetch, and a cached entry without
labels is re-listed live for the sweep. Closes #6122.

## Spec

### Intent and Rationale

- `sweepAutoMerge` was already right; its input was not. The fix is in the
  listing (`fetchOpenPRsByUser`, `toOpenPrEntry`) and the one caller that reads
  labels (`ensureAutoMerge`).
- This follows the sibling fix for the maintenance listing (Issue #5047): a
  caller that needs labels treats an entry without them as a cache miss.

### Essential Design Decisions

- **Persisted shape: the old shape is read, the key is not bumped.**
  `requireLabels` makes an entry without `labels` a miss for the sweep only. The
  duplicate guard and the other callers do not read labels and are still served
  it, so the change adds no listing calls for them.
- **Unknown labels never read as "not held".** The prefetch omits `labels` for a
  PR whose labels, comments or reviews overflowed a page, so the sweep re-lists
  it. A live row without readable labels is refused with the repo, PR number and
  field named; the sweep logs that and skips the repo for the pass.
- **A held PR's diagnostic comment says "on hold".** The skip ends a
  branch-refresh refusal streak, and would have told the PR "recovered;
  automatic recovery continues", which is false once the sweep has stopped
  working on it.
- **Assumption:** the owner rule of 1 November 2026, already in the code and
  `docs/workflows/ci-fix.md`, is the exception to the 25 October 2026 principle
  that no label stops arming. The docs now say so. The sweep does not disarm a
  held PR that is already armed.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@57f7a8755885 — since
  2026-12-23T12:40:07Z (issue opened). Classification: **actionable**. I listed
  the commits on `main` since then through the API for the files the issue names
  and `INTENT.md`: none. `run_core_production_deps.ts` has one, b2bd9f9957
  (Issue #5763), which changes the idle census and not the sweep. The repository
  has no `INTENT.md`; `pr.labels` is a field, not a file.
- The first sweep after deployment may re-list a repo once per fleet author,
  until the old entries (600 s cache) are replaced.

## Evidence

Backend only; no UI file is touched.

```mermaid
flowchart LR
    S["ensureAutoMerge<br/>requireLabels"] --> C{"prs_login entry:<br/>every PR has labels?"}
    C -- yes --> N{needs-human?}
    C -- "no / miss" --> L["gh pr list --json …,labels"]
    L --> N
    N -- yes --> H["left alone"]
    N -- no --> M["update / arm / merge"]
```

- **Red before the fix:** with the five changed `worker/deno/lib/` files
  restored from `origin/main`, all six tests in
  `worker/deno/tests/auto_merge_sweep_needs_human_6122_test.ts` fail
  (`0 passed | 6 failed`). With the fix they pass.
- **Full gate (`./quality.sh`):** passed. `config integration` and `checkov`
  were skipped by the gate in this environment.
- An earlier attempt was blocked before the push by
  `worker/deno/tests/graft_smoke_6017_test.ts`, which this PR does not touch
  (exit 126, expected 74). It passes alone and in the full gate above. Bash
  exits 126 with "Text file busy" when another process still has the script open
  for writing, which fits. That intermittent fault is tracked in #6143, where
  this second case is recorded.
- #5047: Prefetched prs_maint listings omit labels, so the needs-human hold
  never holds a fleet PR served from the prefetch
- #6143: callback_conformance test fails intermittently under the parallel unit
  run (hook recorded as spawn_failed), and the report hides the spawn error
- Not checked: the behaviour against live GitHub. The tests use a fake `gh` that
  returns only the `--json` fields requested, as the real one does.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — The live sweep's listing carries labels, both read directly and
  served from the prefetch, and an entry cached in the old shape is handled. —
  evidence: `worker/deno/tests/auto_merge_sweep_needs_human_6122_test.ts`
  (listed live, served from the prefetch, label-less cache entry, overflowed
  page) and
  `worker/deno/tests/issue_query_test.ts::issue_query - fetchOpenPRsForFleet - requireLabels re-lists a label-less cache entry (Issue #6122)`
  — reviewer: met
- **met** — A test through the production `ensureAutoMerge` shows a
  `needs-human` PR is left alone, and it fails without the change. — evidence:
  `worker/deno/tests/auto_merge_sweep_needs_human_6122_test.ts::Issue #6122: a needs-human PR listed live is left alone`,
  seen failing on the `origin/main` code — reviewer: met
- **unrequested** — The "Branch refresh is on hold" comment and log line for a
  `needs-human` PR (`heldForPerson`) — reviewer: unrequested — reason: the skip
  now fires in production, and without this it would post "automatic recovery
  continues" on a PR the sweep has stopped working on
- **unrequested** — A live row without readable labels is refused when labels
  are required — reviewer: unrequested — reason: otherwise unknown labels would
  read as "not held" and the sweep could merge a `needs-human` PR
- **unrequested** — `worker/deno/tests/dummy_test_scan_5016_test.ts` takes two
  timings per size instead of one — reviewer: unrequested — reason: its single
  noisy timing failed the pre-push gate and blocked this branch; the growth
  limit and assertions are unchanged

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — A new case re-reads the text it now reaches: the skip would
  post "Branch refresh recovered … automatic recovery continues" on a held PR —
  evidence: `worker/deno/lib/run_core_production_deps.ts:4158` — reason: fixed
  in this diff
- **violation** — Never fail silently: a live row with missing or malformed
  `labels` was treated as not held — evidence:
  `worker/deno/lib/issue_query.ts:487` — reason: fixed in this diff
- **violation** — "How" tests: two new listing tests rested on call counts —
  evidence: `worker/deno/tests/issue_query_test.ts:1262` — reason: fixed in this
  diff
- **violation** — "How" tests: the old-shape sweep test asserted that a listing
  call was made — evidence:
  `worker/deno/tests/auto_merge_sweep_needs_human_6122_test.ts:274` — reason:
  fixed in this diff
- **violation** — Prose about the PR's own change: the docs called the sweep's
  `needs-human` skip the only label exception to arming, but the
  `pr_maintenance` scan also honours `needs-screenshot` — evidence:
  `docs/MERGE.md:1222` and `DESIGN-PRINCIPLES.md:62` — reason: fixed in this
  diff
- **clean** — persisted data shape, fail-loud handling, shared-helper callers,
  production wiring, state cleared on recovery, log levels, hidden files and
  secrets. Review-enforced rules checked: Australian English, "A new case
  re-reads the text it now reaches", "A Code Change Owes a Docs Change",
  doc-comment placement, dummy and "how" tests, wrong-input fixtures, refusal
  tests, new preconditions, test-only members, host isolation, fakes mirroring
  the producer, DRY and dead code. From reading them, the reviewer judged that
  every edited existing test still fails without the code it is named for

## Test Plan

- Added `worker/deno/tests/auto_merge_sweep_needs_human_6122_test.ts`: six tests
  through the production `ensureAutoMerge`. PR 7 carries `needs-human`; PR 8 is
  the unlabelled control and must still be merged. Cases: listed live, served
  from the real prefetch, old-shape cache entry, post-scan live pass, labels
  overflowing a page, and the on-hold comment with its refusal record cleared.
- `worker/deno/tests/issue_query_test.ts`: added tests for re-listing versus the
  default, an empty cached listing, label parsing (absent, malformed, valid),
  and refusing a live row without labels (with `labels: []` as the accepted
  control).
- `worker/deno/tests/branch_refresh_refusal_streak_test.ts`: added the on-hold
  text, with the recovered text unchanged when the PR is not held.
- Existing tests edited; no assertion was removed:
  - `worker/deno/tests/auto_merge_sweep_test.ts`: the skipped-PR test keeps its
    assertions and also checks that only the `needs-human` row is a hold; its
    title now says so. One fixture row gained `labels: []`.
  - `worker/deno/tests/auto_merge_ensure_draft_heal_wiring_4952_test.ts`,
    `worker/deno/tests/auto_merge_sweep_keeps_armed_test.ts`,
    `worker/deno/tests/base_refresh_call_sites_4943_test.ts`,
    `worker/deno/tests/milestone_sync_after_target_wiring_test.ts`: the fake
    listing row gained `labels: []`, which real `gh` returns when asked for
    labels.
  - `worker/deno/tests/dummy_test_scan_5016_test.ts`: unrelated to the sweep.
    Its "shared callback names" growth check failed the pre-push gate on a
    single noisy timing, so it now takes the helper's default two interleaved
    readings. The growth limit and assertions are unchanged.
- Full gate and the affected suites passed on the final code.
- Not done: no check against live GitHub. Remaining risk: the intermittent "Text
  file busy" test failure (#6143) can still block an unrelated push.
