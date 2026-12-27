## Summary

The `capsec-file-bounds` guidance asked for "a size limit" without saying that
valid files must fit under it, so fleet runs added limits that refused valid
files. Both texts in `prompts/coding_guidelines/capability-security.json` are
reworded in place:

- `advice` (issue runs): "Before reading or writing, enforce the size limit the
  repository already uses for that data, or one its largest valid file passes."
- `reviewCheck` (pre-PR verifier and fleet reviewer): "… under a size limit that
  valid files pass."

The bundle `revision` moves from `2026-10-27.1` to `2026-12-27.1`, as
`docs/CAPABILITY-SECURITY-GUIDANCE.md` requires. The limit, the root
confinement, the `validation` text and the selection signals are unchanged.

Closes #6254

## Spec

### Intent and Rationale

- Any limit satisfied the old text, including one too low for files the
  repository already accepts. The new text names what makes a limit right.

### Essential Design Decisions

- Wording only, as the issue asks: no new check, gate or summary line, and a
  limit is still required.
- The revision uses the bundle's existing `<date>.<n>` form, with the date of
  this change.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@e36cdcabaead — since
  2026-12-27T06:29:21Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**.
- A pull request that edits the bundle is reviewed against the base revision
  (`worker/deno/lib/capability_security_guidance.ts`), so this PR's own review
  still uses the old wording.
- The previous pre-push timing failure reproduced on unchanged base
  `e36cdcabaead`: `worker/deno/tests/pr_maintenance_command_5693_test.ts` passed
  its assertion but the unit runner exited 1 because its single test took 1.14s
  against the 1.00s budget. On this branch the same targeted command passed at
  991ms. Open [#6234](https://github.com/stSoftwareAU/VibeCoder/issues/6234)
  already tracks this timing-budget problem; no assertion, exemption or
  threshold was changed.

## Evidence

Prompt text only; no UI change.

- Historical TDD evidence from the earlier implementation: the new test failed
  against the old advice sentence and passed after the wording change. This
  resumed run preserved that test and re-ran it successfully; it did not repeat
  the red run.
- Related rules checked: a search of `prompts/`, `docs/*.md`, `docs/security/`,
  `CODING-STANDARDS.md` and `SECURITY.md` for `file-bounds`, `size limit`,
  `under the limit` and `over the limit` found no other rule on file size limits
  for file access. The entry's own `validation` text agrees with the new
  wording.
- The new rule was applied to this PR's own diff: it adds no file limit, and the
  one file read it adds is a test reading the shipped bundle.
- Issues looked up in this resumed run: #6234, "Pre-push gate refuses a push
  when a test file it never touched runs over the 1.00s budget, with every test
  passing: babysitter repairs are discarded (VibeCoder#6135, #6159, #6195,
  #6222)"; #6254: "Reword capsec-file-bounds: it asks for "a size limit" without
  saying valid files must pass, …".

## Test Plan

- Added
  `file-bounds guidance asks issue runs and reviewers for a limit that valid files pass (Issue #6254)`
  in `worker/deno/tests/capability_security_guidance_4365_test.ts`. It selects
  the entry through a `node:fs` import, then checks the prompt from
  `buildIssuePrompt` and the item from `renderCapabilityReview`, the renderer
  the fleet gate and the pre-PR verifier share.
- Edited `worker/deno/tests/capability_security_recovery_4417_test.ts`: the
  expected `revision` is now `2026-12-27.1`. The old value is obsolete because
  the issue says "a change to the bundle also changes its `revision`". Every
  other assertion in that test is unchanged.
- Resumed run: `deno task test:unit` from `worker/deno`, naming the 11 guidance,
  review, coverage and evaluation test files (`worker/deno/tests/capability_*`):
  130 passed, 0 failed, 1 ignored. The runner emitted one slow-test warning; it
  exited 0.
- Resumed run: targeted `deno fmt --check`, `deno lint` and
  `deno check --frozen --lock=deno.lock` for both edited test files passed.
- Resumed run: `./quality.sh < /dev/null` completed with **PASSED (with skipped
  checks)**. Both Deno unit passes, whole-worker lint, type check and
  formatting, completeness, Markdown, Mermaid, Semgrep and Gitleaks passed. The
  unit stage took 673.8s and reported 143 slow-test warnings without failing the
  budget gate.
- `deno task pr-summary-check --base main` with the current issue body and
  labels passed: 0 blocked, 0 not checked.
- Configuration integration was skipped because its configuration was
  unavailable. Checkov was skipped because neither the pinned binary nor a
  cached container image was available. These are skips, not passes.

**Not done or not checked:** configuration integration and Checkov, as above;
the existing ignored capability test; the live model comparison in
`evals/capability_security/`. The earlier red run was not repeated. The
unrelated base timing-budget failure remains reproducible. Pushing is left to
the assigned worker phase.
