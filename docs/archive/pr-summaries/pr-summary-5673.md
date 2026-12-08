# PR Summary — Issue #5673

## Summary

The supply-chain gate read each action's version from a leading
`# owner/action@vX.Y.Z` comment, which Dependabot never rewrites, so every pin
bump recorded the old version against the new SHA in
`docs/audits/dependency-inventory.md` and the gate stayed green. The gate now
requires and reads the trailing same-line comment
(`uses: owner/action@<sha> # vX.Y.Z`) that Dependabot does rewrite. A new
`action-pin-comment-drift` rule fails when a leading comment left above a pin
disagrees with it. All 60 SHA pins under `.github/workflows/` now use the
trailing form, and the inventory is unchanged. `.github/dependabot.yml`,
`CONTRIBUTING.md`, `docs/SUPPLY-CHAIN-GATE.md` and the ci-fix prompt's
"Supply-chain gate failures" section now say the same.

Closes #5673.

## Spec

### Intent and Rationale

- Took fixes 1 and 2 from the issue, plus the `dependabot.yml` wording from
  fix 3. The trailing comment is the only one a Dependabot bump keeps current,
  so the gate reads that one. This needs no network and no diff against a base
  ref, which the worker's shallow checkout may lack.
- Fix 3's diff-based "SHA changed but comment did not" rule was not built. With
  the trailing form, Dependabot changes the SHA and the comment together. A
  stale leading comment, which is what this issue's failures came from, is
  caught without a diff by `action-pin-comment-drift`.

### Essential Design Decisions

- `pinCommentVersion` in `worker/deno/lib/supply_chain_gate.ts` owns the
  inventory's version. It reads only the trailing comment, through
  `trailingVersion` in `worker/deno/lib/workflow_hygiene_check.ts`, now exported
  so the gate and the hygiene check read comments the same way. The gate also
  uses `leadingVersion` from the same file.
- The trailing comment must be exactly a version token (`/^v?\d[\w.+-]*$/`, such
  as `v7.0.1`, `v1` or `8.1.3`), bare or as `owner/action@<version>`, with
  nothing after it. A prose comment, one naming a different action, or a version
  followed by other text (`# v0.36.0 pinned for the release job`) does not
  count. Dependabot's `VersionCommenter` recognises a comment only when it ends
  with the version and leaves any other comment as it is on a bump, so accepting
  trailing text would let the SHA move under a stale version. The finding says
  that text after the version is the reason.
- The trailing-comment reader accepts quoted `uses:` values (`'owner/a@<sha>'`
  or `"owner/a@<sha>"`) followed by a comment, which `extractUsesValue` already
  supported.
- Behaviour change outside the gate: the shared qualified-comment reader
  (`PIN_COMMENT_RE` in `workflow_hygiene_check.ts`) now keeps `+` build
  metadata, so `# owner/a@v8.1.3+build.1` reads as `v8.1.3+build.1` where main
  read `v8.1.3`. This changes the version that `collectActionPins` hands to the
  workflow hygiene check's `version-comment-drift` rule and to
  `action_advisory_scanner.ts` (the tag it passes to `resolveTag`). A leading
  `# owner/a@v8.1.3+build.1` above a trailing `# v8.1.3+build.1` is no longer
  reported as drift, and `+build.1` against `+build.2` now is. No workflow in
  this repository carries build metadata today.
- A leading comment that agrees with the trailing one is allowed. One that
  disagrees is a finding, never silently ignored. The comment is searched for in
  the same three lines above the pin that the hygiene check already uses.

### Undiscoverable Facts

- Observed on Dependabot's own commit `fd7789782` in PR #5196 (fetched with
  `gh api`): it rewrote `… # v8.1.1` to `… # v8.1.3` on the `uses:` line and
  left the leading `# peter-evans/create-pull-request@v8.1.1` above it
  unchanged. That pair is fixture (a) in the tests.
- In the commits the issue cites, Dependabot's `d63d9de33` and the hand fix in
  `ba1ec7d30`, the same codeql-action leading comments stayed at `v4.39.1` after
  the pin moved to the `v4.39.4` SHA.

## Evidence

Backend/CLI only, with no UI files. Workflow changes only move each version
comment onto the `uses:` line; no SHA or version changed.

```mermaid
flowchart LR
    D[Dependabot bump] -->|rewrites| T["uses: a@sha # vNEW"]
    D -.never touches.-> L["# a@vOLD (leading)"]
    T --> G{supply-chain gate}
    L --> G
    G -->|no trailing version| F1[action-pin-comment]
    G -->|leading ≠ trailing| F2[action-pin-comment-drift]
    G -->|reads trailing only| I[dependency-inventory.md]
```

- Real-tree run of `supply-chain-gate --repo ../..` on the head: "no findings",
  15 workflow files and 67 `uses:` references. The regenerated inventory is
  byte-identical to the committed one.
- Corpus run of the new `findUnpinnedUses` over the base-branch workflows found
  55 `action-pin-comment` findings, exactly the 55 pins that had only a leading
  comment. There were 0 findings on the 5 pins whose leading and trailing
  comments agreed, so 0 false positives and 0 false negatives. Over Dependabot's
  raw `cargo-upgrade.yml` at `fd7789782` it reports one
  `action-pin-comment-drift` at line 50, naming both `v8.1.1` and `v8.1.3`.
- Provenance cited in this PR: #5673: Supply-chain gate trusts a leading version
  comment that Dependabot never updates, so each action bump records the wrong
  version in the dependency inventory.

## Test Plan

- `worker/deno/tests/supply_chain_gate_test.ts`. New tests:
  - `a stale leading comment against a bumped trailing comment is drift, and the inventory reads the trailing version`,
    using the observed Dependabot shape;
  - `a leading-only comment no longer satisfies the pin-comment rule`;
  - `a trailing version comment passes and the inventory records it`;
  - `a trailing owner/action@version comment passes`;
  - `agreeing leading and trailing comments pass`;
  - `a trailing comment naming a different action is not a version`;
  - `trailing prose that is not a version is rejected`;
  - `a version followed by other text is not a version comment Dependabot rewrites`:
    bare and qualified versions followed by prose are `action-pin-comment`
    findings and record no inventory version, while the plain forms pass and
    record `v0.36.0`;
  - `quoted pin (<quote>) with <version> passes and …` and
    `quoted pin (<quote>) rejects a different action's …`, generated for single
    and double quotes: quoted pins with bare and qualified trailing versions
    pass and keep their inventory version;
  - `qualified and bare comments retain build metadata` and
    `different build metadata is drift`;
  - `re-wrapped uses lines read the trailing comment and the three-line leading reach`.
    This covers a `- if:` line before `uses:`, drift within reach, a leading
    comment out of reach, and another action's comment above.
- Edited existing tests in the same file:
  - `CLEAN_WORKFLOW` and `accepts a 40-hex SHA with a version comment` now use
    trailing comments. The issue makes the leading-only form a finding, so the
    old fixture would now be refused. Every assertion is kept.
  - `accepts a version comment up to three lines above` is removed, because the
    issue makes that behaviour wrong. The re-wrapped test now covers the
    three-line reach, applied to drift.
- `worker/deno/tests/ci_fix_prompt_v4_test.ts`: new
  `ci_fix - an action-pin-comment-drift finding is fixed by deleting the stale leading comment (Issue #5673)`.
  It failed before the prompt edit and passes after.
  `renderInventoryStaleFailure` now takes optional annotations, and the Issue
  #2467 test is unchanged.
- `worker/deno/tests/workflow_hardening_test.ts`: the setup-deno cache check's
  regex now allows a trailing `# …` after the exact `actions/cache` SHA. Only
  the comment is new; the test still requires that exact SHA as the whole ref.
- Red/green: with the base-branch `supply_chain_gate.ts` and
  `workflow_hygiene_check.ts` restored and the new tests kept, the run gave
  "FAILED | 31 passed | 19 failed", including the drift, leading-only, trailing
  and re-wrapped tests. The text-after-the-version test failed on `8b0a411ff`
  ("FAILED | 0 passed | 1 failed") and passes on the head.
- On the current head,
  `deno test -A tests/supply_chain_gate_test.ts tests/workflow_hygiene_check_test.ts`
  gave "ok | 85 passed | 0 failed". Adding `ci_fix_prompt_v4_test.ts`,
  `workflow_hardening_test.ts` and `action_advisory_scanner_test.ts` gave "ok |
  117 passed | 0 failed", and the real-tree gate reported "no findings".
- Merging `main` brings in a leading-only `actions/attest-build-provenance` pin
  in `release-tag.yml` (Issue #5677), which this gate refuses. The merge must
  move that comment onto the `uses:` line as `# v4.2.2`; with that edit the
  merged tree's real-tree gate reported "no findings" over 68 `uses:` references
  and an unchanged inventory.
- The full `./quality.sh` was last run on `c455a1613` ("Result: PASSED (with
  skipped checks)"); later commits were checked with the targeted runs above and
  CI.
- Related rules checked: `CONTRIBUTING.md` "One pinned SHA carries one version
  comment" (updated). The issue prompt's `action-pins` rule already requires a
  trailing version comment, so it agrees. The `workflow_hygiene_check.ts` header
  still says either form is accepted, which stays true for that hygiene check. I
  applied the new rule to this PR's own diff: none of the workflow files it
  edits keeps a leading `# owner/action@v…` comment.

Not checked: the next live Dependabot PR has not run against the new gate. The
behaviour rests on the observed `fd7789782` commit.
