## Summary

Keep closure-verdict criteria, evidence, findings and reasons up to 2,000
characters. Longer fields end with `…` within that cap; label neutralisation
still runs afterwards. Updated the operator manual and security bounds record.

Closes #6227

## Spec

### Intent and Rationale

- Ordinary review entries exceeded the old 300-character limit and lost their
  endings. A shared truncation helper gives both sanitisation paths the same
  larger bound and visible cut marker.

### Essential Design Decisions

- Keep the existing 100,000-character reply bound and 100-entry cap per axis.
  Sanitisation still precedes truncation and label neutralisation follows it.
- Preserve the unresolved-violation handling delivered by PR #6230.
- Length follows the existing JavaScript string-length convention; the marker
  consumes one position within the 2,000-character bound.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@b893a18da97c — since
  2026-12-26T22:25:22Z (issue opened) — 1 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE: `closure_verdict.ts` is named without a
  directory and is not a file at the root of main, so it was not checked;
  `pr_feedback_drift_check.ts` is named without a directory and is not a file at
  the root of main, so it was not checked
- Classification: actionable. Completed the missing GitHub commits-API checks
  with `worker/deno/lib/closure_verdict.ts`,
  `worker/deno/lib/pr_feedback_drift_check.ts`,
  `worker/deno/tests/closure_verdict_test.ts` and `INTENT.md`. The only overlap
  was `4642c17a93fe19ee510daa8c6581ee4e1dee3b64` (PR #6230): its API diff and PR
  body change violation guidance, leaving the field cap unchanged. Current
  main's root `INTENT.md` returned HTTP 404; none exists locally.
- Graft tools were absent from the session catalogue; targeted reads supplied
  context. No acceptance-criteria or definition-of-done heading exists in the
  issue, so no reviewer sub-agents were dispatched.

## Evidence

- Backend renderer change; no visual surface changed. Production parsing and
  rendering are exercised directly by
  `worker/deno/tests/closure_verdict_test.ts`.
- The new 500-character regression failed against unchanged base production code
  (46 passed, 1 failed): parsed criteria, evidence, findings and reasons were
  only 300 characters. It passes after the fix.
- #6227: Closure-verdict renderer cuts every field at 300 characters with no
  marker, so PR summaries and reviewer notes stop mid-sentence (VibeCoder#5901,
  #6028 and a private fleet PR).

## Test Plan

- Added
  `worker/deno/tests/closure_verdict_test.ts::closure verdict - 500-character fields survive parsing and rendering whole`.
  It checks parsed values and full rendered Spec and Standards entries.
- Added
  `worker/deno/tests/closure_verdict_test.ts::closure verdict - field boundaries keep whole text or mark the cut within 2,000 characters`.
  Cases at 1,999, 2,000 and 2,001 characters check parsed values and exact
  entries through direct rendering and parse-then-render. The cut case expects
  1,999 original characters plus `…`; the others retain their complete text.
- Existing hostile-field bounds move from 300 to 2,000 as requested by the
  issue: “Raise the per-field cap”. Label-forgery fillers move to the new
  boundary. No assertions were removed; whole-reply and entry-count tests remain
  unchanged. No new precondition or regex was added.
- `deno task test:unit tests/closure_verdict_test.ts tests/closure_verdict_recovery_test.ts tests/closure_verdict_prompt_test.ts`
  from `worker/deno`: passed, 70 tests. The latter two existing files protect
  recovery and the violation guidance preserved from PR #6230.
- Targeted `deno fmt --check`, `deno lint`, `deno check`, and
  `git diff --check`: passed.
- Documentation sweep checked the operator manual, source comments, prompts,
  README and archived limit references. Historical PR summaries retain their
  original delivery evidence. No separate implementation of this cap found.

- `timeout 1200 ./quality.sh < /dev/null`: passed with skipped checks. Full Deno
  tests, lint, type check, formatting, Markdown lint, Mermaid, completeness,
  Semgrep and gitleaks passed. Config integration was skipped
  (`deno or .config.json not available`); Checkov was skipped because neither
  the pinned binary nor a container runtime with its pinned image was present.
- `deno task pr-summary-check --base origin/main --issue-body-file <saved-body> --labels top-priority <summary>`:
  passed with zero blocked and zero unchecked gates; closure, independent-review
  and reproduction gates were not applicable to this issue's headings/labels.

## Merge verification

CI and merge review remain pending.

## Limitations

Live fleet PR summaries were not regenerated. Config integration and Checkov
were skipped as recorded above; CI and merge review remain pending. Push was not
assigned.
