# PR Summary — Issue #5652

## Summary

Reworded the lead sentence of the **`timeout` command** bullet under
**Cross-Platform Bash Compatibility** in `prompts/coding_guidelines/prompt.md`.
It used to say "Do not rely on an inherited `$TIMEOUT_CMD` or a shared helper to
choose one", which ruled out a repo's own bounded-run helper and contradicted
"Call existing code — never copy it" (`prompts/issue/prompt.md:171`). It now
reads, as the issue proposed: "…installs it as `gtimeout`, and a host may have
neither. When the repo already has a helper that bounds a command, call it.
Otherwise do not rely on an inherited `$TIMEOUT_CMD`: the script picks the
bounding command itself — `timeout`, else `gtimeout`, else run the command
unbounded…". The bash snippet below the bullet is unchanged. The #3675
drift-test pin now matches the new sentence. Closes #5652.

## Spec

### Intent and Rationale

- Three fleet PRs in one repo were sent back for picking `timeout`/`gtimeout`
  inline when the repo already had a bounded-run helper. The bullet was the only
  place in the guidelines that said not to use a shared helper.
- The fix only rewords the sentence, with no new rule, gate or check, as the
  issue asked. "Call it" restates the existing "Call existing code" rule at the
  point where the guidelines contradicted it.

### Essential Design Decisions

- The `$TIMEOUT_CMD` warning stays (#3675's actual target: a variable nothing
  sets). Only the "shared helper" ban is gone.
- The "else run the command unbounded" fallback and the snippet stay as they
  are. The issue lists VibeCoder#5214 as related but does not ask for that
  clause to change.

### Undiscoverable Facts

- The three sent-back PRs are in a private fleet repo, and their run transcripts
  were not read (per the issue's own "Limits of this evidence").

## Evidence

Prompt and documentation change only (no runtime code, no UI files).

- Related existing rules checked: `prompts/issue/prompt.md:171` and
  `prompts/pr_feedback/prompt.md:68` ("Call existing code — never copy it"),
  which now agree with the bullet; KISS's "reuse what the codebase has" rung in
  the guidelines, which agrees. Two other places point at the bullet and needed
  no change: **Test Timeout Protection**'s "pick the bounding command as the
  **`timeout` command** bullet … shows" defers to it, and **Streaming Reads**'
  "Nothing sets a `$TIMEOUT_CMD` variable for you" agrees with it.
  `CODING-STANDARDS.md` has no `timeout`/`gtimeout` rule, so it has no twin to
  update.
- Applied the changed rule to this PR's own diff: the diff adds no shell code
  that bounds a command, so I found nothing to flag.
- Old-wording sweep: `grep -rn "shared helper to choose\|or a shared helper"`
  outside `docs/archive/` hits the new `assertFalse` in the test
  (`worker/deno/tests/timeout_cmd_portability_3675_test.ts:38`) and the dated
  eval snapshot `evals/capability_security/comparison-20261026.json` (lines
  45-89). That snapshot is a historical record of the rendered prompt as it was
  on 2026-10-26, so it still holds the old bullet and is deliberately not
  rewritten.
- Issue numbers cited: #3675: Coding guidelines point agents at a
  check_dependencies() / $TIMEOUT_CMD helper that does not exist. #4688: Rewrite
  #3084's 'call the existing owner' guidance (the "Call existing code" rule).
  #5652: this issue.

## Test Plan

- Edited `worker/deno/tests/timeout_cmd_portability_3675_test.ts`, first test
  (renamed to "coding guidelines timeout bullet calls a repo's own bounding
  helper, else picks the bounding command itself (Issues #3675, #5652)"):
  - The pin "Do not rely on an inherited `$TIMEOUT_CMD` or a shared helper to
    choose one" was removed. The issue makes it untrue: the bullet must "stop
    forbidding the repo's own helper". It is replaced by pins on "When the repo
    already has a helper that bounds a command, call it." and "Otherwise do not
    rely on an inherited `$TIMEOUT_CMD`: the script picks the bounding command
    itself". The second pin keeps the `$TIMEOUT_CMD` warning covered.
  - Added `assertFalse` that the section no longer contains "shared helper to
    choose one".
  - The `timeout`/`gtimeout`/unbounded-order pin, the snippet pin and the
    `check_dependencies` absence check are unchanged, as are the other two
    tests.
- TDD: before the prompt edit, the edited test failed
  (`section is missing pin
  "When the repo already has a helper that bounds a command, call it."`,
  2 passed, 1 failed). After the edit it passed: 3 passed, 0 failed.
- `coding_guidelines_twin_drift_test.ts` (10 passed),
  `coding_guidelines_v42_test.ts` (1 passed) and
  `coding_guidelines_layers_2574_test.ts` (12 passed) all pass under
  `worker/deno/tests/`. `deno fmt --check` and `deno lint` are clean on the
  edited test.
- `./quality.sh < /dev/null` on the final head: exit 0, "Result: PASSED (with
  skipped checks)". config integration and checkov were skipped as not
  applicable on this host; deno tests, lint, type check, fmt, markdownlint,
  mermaid, semgrep and gitleaks passed.

## Not checked

- I did not re-read the three private fleet PRs. The 30-day ledger check
  (`guidance.ts due`) for pattern `repo-bounding-helper-bypassed` can only run
  after this merges.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
