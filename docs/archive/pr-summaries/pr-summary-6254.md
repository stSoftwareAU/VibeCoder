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

- Any limit satisfied the old text, including one too low for files the repository already accepts. The new text names what makes a limit right.

### Essential Design Decisions

- Wording only, as the issue asks: no new check, gate or summary line, and a limit is still required.
- The revision uses the bundle's existing `<date>.<n>` form, with the date of this change.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@e36cdcabaead — since 2026-12-27T06:29:21Z (issue opened) — 0 overlapping, 0 cited by an owner, 0 delivered by this issue. Classification: **actionable**.
- A pull request that edits the bundle is reviewed against the base revision, so this PR's own review still uses the old wording.

## Evidence

Prompt text only; no UI change.

- The new test failed against the old wording (the issue prompt lacked the new `advice` sentence) and passes with the change.
- Related rules checked: a search of `prompts/`, `docs/*.md`, `docs/security/`, `CODING-STANDARDS.md` and `SECURITY.md` for `file-bounds`, `size limit`, `under the limit` and `over the limit` found no other rule on file size limits for file access. The entry's own `validation` text agrees with the new wording.
- The new rule was applied to this PR's own diff: it adds no file limit, and the one file read it adds is a test reading the shipped bundle.
- `Issue #6254` is the only issue number the diff adds: "Reword capsec-file-bounds: it asks for "a size limit" without saying valid files must pass, …".

## Test Plan

- Added `file-bounds guidance asks issue runs and reviewers for a limit that valid files pass (Issue #6254)` in `worker/deno/tests/capability_security_guidance_4365_test.ts`. It selects the entry through a `node:fs` import, then checks the prompt from `buildIssuePrompt` and the item from `renderCapabilityReview`, the renderer the fleet gate and the pre-PR verifier share.
- Edited `worker/deno/tests/capability_security_recovery_4417_test.ts`: the expected `revision` is now `2026-12-27.1`. The old value is obsolete because the issue says "a change to the bundle also changes its `revision`". Every other assertion in that test is unchanged.
- Guidance, review, coverage and evaluation tests (11 `worker/deno/tests/capability_*` files): 130 passed, 0 failed, 1 ignored.
- Eight other test files that use the bundle, covering the pre-PR verifier and fleet review: 402 passed, 0 failed.
- `deno fmt --check`, `deno lint` and `deno task check` over the whole worker: passed.
- `./quality.sh` did not finish. It was stopped at 900s and again at 1750s. In the second run every stage that reported before the full `deno tests` stage passed, except `config integration` and `checkov`, which were skipped. The full `deno tests` suite has no result from this run.

<!-- vibe-quality-gate-skipped required="1930s" remaining="500s" -->

**Not done or not checked:** the full `deno tests` suite, as above. The live
model comparison in `evals/capability_security/` was not re-run; its recorded
result predates this wording.
