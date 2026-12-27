## Summary

Documented how to diagnose a private milestone gate refusal and distinguish
missing evidence from an unsuccessful repair. The reported fallback remains
unfixed; no production code or tests changed.

Part of #6214

## Spec

### Intent and Rationale

- The public category does not identify the failing assertion or explain why
  repairs stopped. Existing bounded repairs already handle ordinary failures.
- Preserve verification, repair limits, host budgets and push guards until the
  original failure can be diagnosed.

### Essential Design Decisions

- The later same-milestone refusal is corroborating evidence, not a reproduction
  of the three reported attempts. It does not justify changing the Cargo guard.
- Keep private repository identifiers, revisions, paths and agent replies out of
  this public record. No private raw logs are committed.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@683780213bb9 — since
  2026-12-26T17:04:14Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: actionable. The initial clean
  implementation branch matched that revision; no root INTENT.md exists.
- Both published host names failed SSH lookup with
  `Temporary failure in name
  resolution`; SSH to the known underlying host
  address timed out. The local private archive's issue-run excerpts include
  activity from the named hosts but omit the original milestone-sync attempts.
  Historical health records and GitHub milestone comments did not recover their
  diagnostics.
- A later attempt on the same milestone at 13:23 UTC on 26 December failed
  `deno task test:unit` with 178 failed tests. Its retained output lists failed
  tests without their underlying assertion diagnostics. Repair round 1 was
  withheld by the Cargo host budget. This is consistent with the explicit
  mixed-tree guard in `worker/deno/lib/milestone_merge_only.ts`.

## Evidence

- Documentation only; no visual surface changed.
- `worker/deno/lib/milestone_merge_gate.ts::checkMergedTree` reports the
  non-zero check as `tree-check-failed` and retains bounded output.
- `worker/deno/lib/milestone_gate_repair.ts::runGateWithRepair` and
  `repairGatedResolution` already offer up to two repairs, refuse unchanged or
  still-failing trees and require verification before an amended merge is
  delivered. `worker/deno/lib/milestone_branch_sync.ts::judgeSyncFailure`
  classifies the resulting gate refusal for recovery bookkeeping.

## Reproduction

- **symptom** — three milestone sync attempts ended with the merge gate refusing
  the merged tree because the repository's check failed.
- **status** — `not-run` — reason: the original commands, assertion diagnostics,
  merged revisions and repair outcomes could not be recovered through the
  accessible logs or GitHub records. No regression fixture or fix is claimed.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **missing** — the merge gate refused the merged tree (the repository's check
  failed) — reviewer: missing — reason: the original failing command, assertion
  diagnostics, merged revisions and repair outcomes remain unavailable;
  diagnosis documentation does not deliver the incident's regression test or
  fix.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — Scoped documentation, Australian English and source accuracy
  checked; the summary retains Part of #6214, reports the missing fix and
  separates passing existing tests from the unrun reproduction and timed-out
  full gate.

## Test Plan

- Existing suites only; none added, removed or weakened. Ran
  `deno task test:unit tests/milestone_gate_repair_test.ts tests/milestone_merge_gate_test.ts tests/milestone_sync_gate_repair_test.ts tests/milestone_merge_only_4326_test.ts`
  from `worker/deno`: passed, 160 tests, zero failures. Reran the same suites
  with stdin from `/dev/null` in this completion pass: 160 passed, zero
  failures. These pass on unchanged base production code and do not reproduce
  the incident.
- Existing coverage includes
  `worker/deno/tests/milestone_sync_gate_repair_test.ts::syncMilestoneBranchWithDefault - a clean merge's compiler failure is repaired before delivery`
  and `persistent clean-merge failure stops after two repairs without delivery`
  in the same file. Gate and merge-only coverage is in
  `worker/deno/tests/milestone_gate_repair_test.ts`,
  `worker/deno/tests/milestone_merge_gate_test.ts` and
  `worker/deno/tests/milestone_merge_only_4326_test.ts`.

- `timeout 300 ./quality.sh < /dev/null`: timed out (exit 124). Completed checks
  included completeness, source targets, Mermaid, markdownlint, Semgrep,
  gitleaks, workflow hygiene and release-tag ruleset. Configuration integration
  and Checkov were reported skipped. The gate did not finish; no overall pass is
  claimed. No retry was made for this documentation-only change. Dedicated
  lint/type commands were not run; production is unchanged.

- `deno task pr-summary-check --base main` with the saved issue body and current
  labels: passed, zero blocked and zero unchecked gates.

## Remaining Limitations

The failing command, diagnostic, merged revisions and repair stop reason for
12:29:53 and 12:48:19 UTC on vibe-coder-89495, and 13:15:54 UTC on
vibe-coder-66253, remain unverified. No production fix, new regression test,
private-repository replay or push was performed.
