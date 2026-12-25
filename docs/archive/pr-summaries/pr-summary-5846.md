# PR summary for issue #5846

## Summary

Closes #5846

The design principles now record the owner's intent: improve in small steps,
keep the fleet working, find faults early, and have one provider write and
another review. The reviewer guide points to it.

The completion report now shows which provider wrote and which reviewed each
pull request, as different, same, mixed or unknown. It says why when it cannot
tell. No review, routing, approval, merge or deployment behaviour changes.

## Spec

### Intent and Rationale

- Independent review across providers is something the owner pays for, and
  nothing showed whether it was happening.

### Essential Design Decisions

- Two existing records are read: the lifecycle ledger and the reviewer's round
  directories. No new telemetry is written.
- A failed launch that reported no tokens is not counted, so a fallback is
  credited to the provider that did the work.
- When one assignment opened several pull requests on several providers, each is
  unknown.
- The reader for `posted.jsonl` moved from the reviewer's cost script to
  `review_run_record.ts`, so both use one copy.

### Undiscoverable Facts

- A repaired pull request is always unknown. The ledger's repair event names no
  provider, and an older worker refuses a whole ledger that holds an unknown
  field, so adding one would not be a small, reversible change.
- The report has not been run on live fleet records in this change.

## Evidence

- The end-to-end test writes ledgers and review rounds to disk, collects a
  snapshot from them with a stubbed GitHub, and reads the pairs in the report.
- With no sources, both pull requests are unknown and the coverage notes say
  which source was missing.

## Test Plan

- `tests/pr_provider_pairing_5846_test.ts`
- The existing completion report and reviewer cost tests pass unchanged.
