## Summary

The fleet reviewer's test-change policy told a PR to "link the issue" even when
the PR already linked the right one and that issue only lacked a trusted
person's approval. No push can clear that, so the fleet spent repair rounds on
it. The finding now names the missing label and says not to relink. The
"requirement quote is not found" finding is no longer raised when there is no
usable issue text to search. Closes #6101.

## Spec

### Intent and Rationale

- Only the finding text and the quote finding change. The trust rule from #5686
  is untouched: the PR is still sent back, and service accounts stay untrusted
  authors.
- `resolveGoverningIssues` returns these links in a new `awaitingApproval` list,
  separate from `problems`, so `checkNote` never matches on message text.

### Essential Design Decisions

- `awaitingApproval` holds a link only when a label alone would fix it: a
  same-repo issue by an untrusted author with no `work-on` or `top-priority`
  label added by a trusted login that is not a fleet worker.
- Today's "link the issue" wording, with its reason appended, stays for a
  cross-repo issue (labels are never read there) and for an issue an untrusted
  account edited after its approval. This is an assumption: the issue asks only
  about a missing approval.
- When several links await approval, one finding names them all. Links refused
  for another reason are appended as "Other links not used".
- An `expected-value` change with no quote at all still gets its own finding.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@7f5e35b15281 — since
  2026-12-22T14:57:12Z (issue opened) — NOT verified:
  `collect_idle_task_candidates.ts` is named without a directory and is not a
  file at the root of main, so it was not checked.
- Classification: **actionable**. Checked by hand with `gh api`: there are no
  commits on `main` since the issue was opened to `test_change_policy.ts`,
  `worker/deno/lib/collect_idle_task_candidates.ts` or
  `milestone_completion_test.ts`, and the repository has no `INTENT.md`.

## Evidence

Reviewer script and tests only; no UI file changes. For a PR that closes #4733,
filed by a fleet account and not approved, the review now posts this one
finding:

- problem:
  `the linked issue #4733 was filed by an account that is not a trusted author, and no trusted person has approved it`
- fix:
  `A trusted person must add work-on or top-priority to #4733. The link is correct: do not relink it or file another issue, and no push clears this`

```mermaid
flowchart TD
    A[Any usable governing issue?] -- yes --> Q[Quote checked against its text]
    A -- no --> B[Any link awaiting approval?]
    B -- yes --> C[Finding: a trusted person must add the label]
    B -- no --> D[Finding: link the issue, as before]
```

## Test Plan

Results on the final code:

- `worker/deno/tests/review_fleet_prs_test_policy_4655_test.ts`,
  `worker/deno/tests/review_fleet_prs_test_policy_wiring_4655_test.ts` and
  `worker/deno/tests/milestone_completion_test.ts`: 327 passed, 0 failed.
- `./quality.sh`: **failed** on one test; the other stages that ran passed
  (config integration and checkov were skipped). Its parallel test pass had
  40271 passed and 1 failed: the live credential-mount probe in
  `worker/deno/tests/credential_isolation_5849_test.ts`, with
  `PermissionDenied ... lstat '/home/vibe/.vibe-coder/credentials/gh'`. It fails
  the same way when that file is run alone. This diff does not touch it, and
  #6082 (open) already tracks it for agent runs. An earlier gate run hit its
  900s limit.
- That failure made the gate skip its serial pass, so it was run separately with
  `deno task test:unit --serial-only`: 1020 passed, 0 failed.

Before the fix, the new and changed tests were run against the unfixed policy
script: 16 failed and 254 passed across the policy and milestone test files.

New tests in `worker/deno/tests/review_fleet_prs_test_policy_4655_test.ts`, all
named `awaiting approval: …`:

- One unapproved link gives exactly the new finding, though its quote is
  verbatim in the issue. The same fixture with a trusted label is approved.
- Two unapproved links give one finding naming both.
- Another unusable link is appended to the problem.
- A cross-repo issue, and an issue edited after approval, keep the link wording
  and raise no quote finding.
- Beside a usable issue, a quote only the unapproved issue holds is still
  reported as not found. This one also passes on the old code: it pins behaviour
  that must not change.

New test in `worker/deno/tests/milestone_completion_test.ts`: a rollup whose
only link is unapproved asks for approval, not a relink.

Existing tests edited:

- The "not by a trusted author" checks for same-repo issues now assert the exact
  `awaitingApproval` list, because #6101 asks for "a separate list of issues
  awaiting approval". Each still asserts that the issue is not usable, or (the
  two rollup tests) the exact usable list.
- `governing issues: an untrusted author is rejected by a problem` is renamed to
  match.
- The cross-repo checks keep their `problems` assertions and also assert that
  nothing awaits approval.
- `negative: no usable governing issue` keeps its assertions and gains a quoted
  case that expects today's link finding and nothing else.
- The rollup control with no linked issue also asserts that no quote finding is
  raised.

Not done: the live reviewer was not run against a real PR. PRs already sent back
still need a trusted person to add the label.

#5686: Test-change policy trusts fleet service-account issues through
author_association #6082: Live credential-mount probe in
credential_isolation_5849_test.ts fails ./quality.sh inside agent runs
(PermissionDenied on lstat)
