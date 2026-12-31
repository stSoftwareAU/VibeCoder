## Summary

The pre-PR verifier now runs on a lane worktree of a shallow clone. Git keeps
the `shallow` file in the common git directory, so `git clone --shared` of a
linked worktree dropped the boundary. The verifier's three-dot diff then failed
on the missing parent, the pass returned `not_checked`, and the PR was raised
unverified.

- `verifyInCheckout` copies the shallow boundary into the disposable checkout
  straight after the clone. If the boundary cannot be read or copied, the pass
  is `not_checked` and the reason names the cause.
- The read-only base tree is now cloned from the issue checkout instead of from
  the disposable checkout.
- The copy already existed inside `defaultCheckoutTree`. It is now
  `copyShallowBoundary` in `worker/deno/lib/git_checkout_tree.ts`, and both
  callers use it.

Closes #6309

## Spec

### Intent and Rationale

- `ensureHistoryDepth` could not help: the worktree already has a merge base, so
  nothing is deepened. The boundary was lost later, in the clone.

### Essential Design Decisions

- The issue's proposed copy, applied alone, would have broken read-only runs.
  Once the disposable checkout is shallow, a clone of it fetches only what its
  own refs reach, so a base that has moved is absent
  (`fatal: unable to read tree` in a git 2.47.3 trial). The base tree therefore
  comes from the issue checkout.
- A checkout that already has its own boundary, as a clone of a shallow primary
  does, keeps it.
- `security_fix_discrimination.ts` changes by a comment only. It resolves its
  merge base in the issue checkout and reads single commits in its clone, so the
  lost boundary does not affect it. A new test pins that.
- `defaultCheckoutTree` now reads the shallow path after `git init` rather than
  before. The message and exit code of a failure there are unchanged.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@05805a425e24 — since
  2026-12-28T17:54:05Z (issue opened) — 1 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. The overlapping
  commit `425a3c6a686a` (#6326) only exports `replyObject` from
  `pre_pr_verifier.ts`.
- That the six fleet runs in the issue failed this way is the issue's inference.
  Their worker logs were not read here either.

## Evidence

Backend only, no UI file changed. The new test failed against the unfixed code
with the reason the issue reports:

```text
the model was not asked (status=not_checked: could not read the diff for capability guidance: error: Could not read d4fc8618… error: could not parse commit d4fc8618…
```

```mermaid
flowchart LR
    W["Lane worktree<br/>(shallow file in common git dir)"] -->|"git clone --shared"| C["Disposable checkout<br/>(boundary dropped)"]
    W -->|copyShallowBoundary| C
    C --> D["git diff base...head"] --> M["Verifier model"]
    W -->|"git clone --shared (read-only runs)"| B["Base tree"] --> M
```

Issue numbers the diff cites as provenance:

- #6309: Pre-PR verifier never runs on a lane worktree of a shallow clone (this
  issue)

## Test Plan

Red and green runs used `deno task test:unit` from `worker/deno`. No existing
test was edited.

- `worker/deno/tests/pre_pr_verifier_3395_test.ts`
  - "runPrePrVerifier checks a lane worktree of a shallow clone whose base has
    not moved (Issue #6309)": red on the unfixed code, green now. It asserts
    that the model is asked, the result is `checked`, and the diff in the
    checkout lists only `a.ts`.
  - "runPrePrVerifier is not checked when the shallow boundary cannot be read
    (Issue #6309)": red on the unfixed code, green now. It covers git exiting
    128 and git failing to spawn, and asserts each cause.
  - "runPrePrVerifier readOnly gives the model the moved base tree of a deepened
    lane worktree (Issue #6309)": green before and after. It guards the
    read-only path described under Essential Design Decisions.
- `worker/deno/tests/security_fix_discrimination_test.ts`
  - "discrimination: a linked worktree of a shallow clone is checked fail/pass
    (Issue #6309)": green before and after. It pins that this clone needs no
    change.
- Existing coverage of the other `copyShallowBoundary` outcomes: the two #4059
  tests in `pre_pr_verifier_3395_test.ts` use a shallow primary clone, the older
  verifier tests use a full one, and
  `worker/deno/tests/babysitter_tree_gate_test.ts` covers `defaultCheckoutTree`.
- Every unit test file that names one of the changed modules or a module that
  imports `git_checkout_tree.ts` directly: 1100 passed, 0 failed.
  `worker/deno/tests/container_image_change_filter_test.ts` is an integration
  suite, so the unit task skipped it and it was not run.
- `deno fmt --check`, `deno lint`, `deno task check` and
  `deno task check:manifests`: passed.
- `./quality.sh` did not finish. It was stopped at a 1500 s limit with 18 stages
  passed, two skipped (config integration, checkov) and none failed. Its full
  Deno test run had not reported a result.

<!-- vibe-quality-gate-skipped required="1680s" remaining="1200s" -->

**Full quality gate not completed: not enough run budget for a second attempt.**
The checks above were run instead.
