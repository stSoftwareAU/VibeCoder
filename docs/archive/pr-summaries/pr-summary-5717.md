# PR Summary — Issue #5717: skip Dependabot alerts the advisory lifecycle already tracks

## Summary

Before this change, the `alert-feed` idle task filed its own issue for every new
high/critical Dependabot alert, deduplicating only against its own
`alert-fingerprint` markers. An advisory that the scheduled tracker
(`advisory-track`) already tracked therefore got a second issue. That duplicate
invites a `work-on` repair run on a no-fix advisory the lifecycle has
deliberately deferred.

The alert feed now skips such an alert. A Dependabot alert is skipped when an
open tracking issue (marker `vibe-advisory-track`), written by one of the
tracker's trusted logins, covers the same advisory and dependency:

- **Advisory:** one of the alert's advisory ids shares an id with the issue's
  aliases (`sharesAdvisory`, case-insensitive). The Dependabot parser now keeps
  every id the advisory names (`advisoryIds`: the GHSA id, the CVE id and each
  `identifiers[].value`; ids that differ only in case are kept once). A tracker
  whose aliases hold the CVE but no GHSA id therefore still matches. GitHub
  lists only GHSA and CVE identifiers, so a RUSTSEC-only tracker still does not
  match.
- **Dependency:** the alert's package maps to the issue's dependency key through
  the new `dependabotDependencyKey`. Dependabot `npm` maps to `npm:<package>`
  and `rust` to `crates.io:<crate>`. No other ecosystem matches.

The feed reads the tracker's own listing, `listTrackedAdvisories`. That listing
was moved out of `runAdvisoryTrack` and exported, and its behaviour and messages
are unchanged. The feed reads it only when an alert could match. A failed or
possibly truncated listing fails the run and files nothing, so an unread listing
can never produce a duplicate. Each skipped alert is noted in the run summary
with the covering issue number.

Earlier merged PRs #5765, #5782, #5794 and #5795 delivered the lifecycle, the
tracker, non-regression qualification, the introduced-version check and
yanked-pin retention. Every criterion is still partial (see below).

Part of #5717.

## Spec

### Intent and Rationale

- The issue asks for "one deduplicated issue per canonical upstream advisory and
  affected dependency" and to "Reuse existing issues/markers and feeds". The
  Dependabot feed was the remaining source of a second issue for a tracked
  advisory.
- The tracker's own listing and the shared alias matcher are called, not copied
  (one owner per rule). The tracker and the feed therefore agree on which issues
  count and how ids compare.

### Essential Design Decisions

- **Fail closed.** If the tracking-issue listing cannot be read, the whole
  alert-feed run fails, including code-scanning alerts that the lifecycle never
  covers. The alternative was to file anyway and risk the duplicate. The issue
  says errors fail closed. The cost is that a repository with 1000 or more open
  issues and an npm or rust alert gets no `alert-feed` filings until it falls
  below the limit.
- **Matched only where the lifecycle tracks.** Only npm and crates.io are
  matched, since those are the only ecosystems the tracker scans. The alert's
  GHSA, CVE and listed identifiers are all compared. The listing is read when
  any of them is a recognised id, so a CVE-only alert also fails closed on an
  unreadable listing. The fingerprint still uses only the alert number and GHSA
  id, so existing `alert-feed` issues keep deduplicating.
- **Only the tracker's trusted logins count** (`DEFAULT_TRUSTED_AUTHORS`, now
  exported). A marker planted in an issue by anyone else cannot suppress an
  alert.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@c10d98c0f517 — since
  2026-12-01T18:58:25Z (issue opened) — 7 overlapping, 0 cited by an owner, 1
  delivered by this issue — INCOMPLETE: `commands/notify_audit_failure.ts` is
  not a file at that path on main and no commit since the issue was opened
  touched it, so it was not checked. **Classification: partially superseded.**
  - #5765, #5782, #5794 and #5795 (all merged) delivered earlier parts.
    #5752/#5755/#5778 (Issue #5751) own version selection.
  - This diff does not touch the INCOMPLETE path
    (`worker/deno/commands/notify_audit_failure.ts`).
- I first considered making the Rust fleet `cargo-audit` template fix-aware. It
  would need the Cargo reverse-reachability exposure rule (`cargoExposure`,
  `qualifyMergeCandidate`) re-coded in workflow shell. That is a second copy of
  the rule in another language, so I left it for a design that keeps one owner.
- Dependabot names Cargo crates `rust`: this is the GitHub advisory database's
  ecosystem name. I did not observe a live alert in this run, because the `gh`
  API was rate-limited.
- Both reviewer agents failed on their configured model with
  `You've reached your Fable limit … (error type rate_limit, HTTP 429)`. I
  re-dispatched them on Opus with the same brief.

## Evidence

Backend only; there are no UI files.

```mermaid
flowchart TD
    A[Dependabot alerts] --> B{any npm/rust alert<br/>with a recognised id?}
    B -->|no| F[file untracked alerts as before]
    B -->|yes| L[listTrackedAdvisories<br/>trusted authors only]
    L -->|failed or truncated| X[run fails, nothing filed]
    L -->|ok| S{same key and<br/>shared advisory id?}
    S -->|yes| N[skip, note covering issue]
    S -->|no| F
```

- **Red run:** I wrote the new tests before the implementation. Against the
  unchanged production code, both test files failed at import because
  `dependabotDependencyKey` and `splitLifecycleTrackedAlerts` did not exist yet.
  Against the base, the Standards reviewer reports the behaviour tests "skips a
  tracked advisory", "rust alerts match", "a failed listing fails closed" and "a
  full listing page fails closed" as red.
- **Guard check:** I removed the ecosystem half of the listing guard
  temporarily. "an untracked ecosystem is filed even when the listing is
  unreadable" failed, the only failure in its file. With the guard restored, all
  pass.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Use complete inventories and fresh advisory data on every
  release-bound non-draft PR (unchanged lockfiles included) — evidence:
  `worker/deno/tests/audit_config_test.ts` (earlier PRs),
  `worker/deno/tests/alert_feed_template_test.ts::alert-feed lifecycle dedup - an alert with only a CVE id still reads the listing`
  — reviewer: partial — reason: VibeCoder's own workflow is migrated, but the
  reusable fleet patterns are not. The Rust fleet `cargo-audit` template still
  runs plain `cargo audit`.
- **partial** — File/reconcile one deduplicated issue per canonical upstream
  advisory and affected dependency in each affected repo — evidence:
  `worker/deno/lib/idle_task_templates/alert_feed_template.ts`,
  `worker/deno/tests/alert_feed_template_test.ts::alert-feed lifecycle dedup - a CVE-only tracker suppresses the alert`
  — reviewer: partial — reason: Dependabot is still read high/critical only and
  does not feed the tracker. The deadline is a placeholder. Ecosystems other
  than npm and Rust are never matched. An `alert-feed` issue filed before its
  tracking issue exists is never reconciled.
- **partial** — No available fix: report and create/update tracked issue, keep
  it open, defer repair execution with a recheck date — evidence:
  `worker/deno/lib/advisory_lifecycle.ts` (earlier PRs) — reviewer: partial —
  reason: no safe removal or replacement is ever proposed. Promotion sets no
  remediation deadline, and escalation is only text in the issue body.
- **partial** — Tests: repeated observations dedup, cross-feed aliases,
  unfixable finding passes advisory qualification but files issue — evidence:
  `worker/deno/tests/alert_feed_template_test.ts::alert-feed lifecycle dedup - a CVE-only tracker suppresses the alert`,
  `worker/deno/lib/alert_feeds/dependabot_alerts_test.ts::normaliseDependabotAlerts - collects GHSA, CVE and listed identifiers as advisory ids, one spelling each`
  — reviewer: partial — reason: the deadline transition cannot be tested because
  no deadline exists, and nothing is demonstrated on a representative Deno/Rust
  fleet repo.
- **partial** — A published patched version is not necessarily a suitable fix —
  evidence: `worker/deno/lib/advisory_fix_suitability.ts` (earlier PRs) —
  reviewer: partial — reason: no command reads an authorised emergency
  exception, and the existing override rules have not been reconciled with the
  owner.
- **partial** — First reconcile the standards and agree any numerical
  remediation deadlines with the owner; then implement the scanner/lifecycle
  against that single contract — evidence: `CODING-STANDARDS.md` (fix-aware,
  tracked-risk rule; earlier PRs) — reviewer: partial — reason: no issue comment
  shows the owner agreeing numerical remediation deadlines, and the contract
  defines none. Only the owner can supply them.
- **partial** — Non-regression qualification is mandatory, not merely a
  recommendation — evidence: `worker/deno/tests/advisory_qualify_test.ts`
  (earlier PRs) — reviewer: partial — reason: it is enforced in VibeCoder's
  required `gate` check only, not in the fleet templates. No unrelated PR has
  yet been shown merging while its tracking issue stays open.
- **unrequested** — `DEFAULT_TRUSTED_AUTHORS` exported from
  `worker/deno/lib/advisory_track.ts` and the extracted `listTrackedAdvisories`
  — reviewer: unrequested — reason: plumbing so the feed reuses the tracker's
  listing and trusted logins instead of copying them. The reviewer found both
  traceable.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — docs promised a RUSTSEC match the code cannot make — evidence:
  `docs/ADVISORY-LIFECYCLE.md`, `prompts/alert_feed/prompt.md`,
  `worker/deno/lib/alert_feeds/dependabot_alerts.ts` — reason: fixed in this
  diff. Each now says a tracker that lists the CVE but no GHSA id matches, and
  that GitHub lists no RUSTSEC id.
- **violation** — the run-summary note's ids were untested — evidence:
  `worker/deno/lib/idle_task_templates/alert_feed_template.ts` — reason: fixed
  in this diff. The CVE-only test asserts the full note, and "a hostile listed
  identifier is scrubbed in the note" was added. Each test failed when its
  behaviour was reverted.
- **violation** — "de-duplicated" kept ids that differ only in case — evidence:
  `worker/deno/lib/alert_feeds/dependabot_alerts.ts` — reason: fixed in this
  diff. Ids are now compared on `normaliseAdvisoryId`, and the test expects one
  spelling.
- **violation** — earlier pass: compound listing guard tested on one half, a
  "how" assertion on the listing call count, and a full-page test missing the
  truncation rule — evidence: `worker/deno/tests/alert_feed_template_test.ts` —
  reason: fixed in this diff.
- **clean** — one owner per rule (`sharesAdvisory`, `normaliseAdvisoryId`,
  `listTrackedAdvisories`); fail-closed listing guard on any recognised id;
  untrusted fields through `inlineAlertField`; malformed `identifiers` ignored;
  edited test expectations only add the new field, so no regression protection
  is lost; Australian English.

## Test Plan

- `worker/deno/tests/alert_feed_template_test.ts` — added tests that drive
  `createAlertFeedTemplate(...).runTask` against a stateful fake of the
  `gh issue` boundary (`makeIssueStore`). The fake accepts only the supported
  `create` and `list` shapes, stores created issues per repository and derives
  every listing from that state (`--label`, `--limit`). The tests assert the
  resulting issues in the affected repository, not recorded calls. Tracker
  bodies come from the real `renderTrackingMarker`.
  - "skips a tracked advisory, files the rest": allowed control in the same run.
  - "an untrusted tracker author does not suppress".
  - "a different package does not suppress".
  - "rust alerts match crates.io trackers".
  - "advisory ids match case-insensitively".
  - "a failed listing fails closed": asserts the `HTTP 502` cause and that the
    repository holds no issue afterwards.
  - "a full listing page fails closed": asserts `may be truncated`.
  - "a listing just under the page limit is trusted".
  - "an untracked ecosystem is filed even when the listing is unreadable" and
    "an unrecognised advisory id is filed even when the listing is unreadable".
  - Pure test "splitLifecycleTrackedAlerts - lowest issue number wins and order
    is kept".
  - The diff adds a `number,body,author` branch to `makeGhStub`, which existing
    fixtures never reach. The `dependabotAlert` helper now derives `advisoryIds`
    from the `ghsaId` a test passes, so existing tests that override only
    `ghsaId` keep their meaning. The only existing expectation that changed is
    noted under `dependabot_alerts_test.ts` below.
  - "a CVE-only tracker suppresses the alert": a rust alert with a GHSA and a
    CVE against a `crates.io:serde` tracker whose aliases are only
    `CVE-2026-1234` and `RUSTSEC-2026-0001`, with a control that is still filed.
    It failed before the change (both alerts were filed).
  - "a hostile listed identifier is scrubbed in the note": no `<!--` reaches the
    run summary. It fails when `inlineAlertField` is removed from the note.
  - "an alert with only a CVE id still reads the listing": `ghsaId` empty, a
    failing listing, and the run fails closed. It failed before the change (`ok`
    was true, because the listing was never read).
- `worker/deno/lib/alert_feeds/dependabot_alerts_test.ts`: "collects GHSA, CVE
  and listed identifiers as advisory ids, one spelling each" and "absent or
  malformed advisory ids yield only what is present". Both failed before the
  field existed. "maps every field" now also expects `advisoryIds`. This adds to
  the expectation and removes nothing from it.
- `worker/deno/tests/advisory_identity_test.ts::dependabotDependencyKey maps Dependabot ecosystems to lifecycle keys`
  covers npm, `Rust` (case), pip and an empty package.
- `worker/deno/tests/advisory_track_test.ts` passes unchanged, so moving the
  listing into `listTrackedAdvisories` kept every message and its ordering.
- `deno test --no-check -A` over `tests/alert_feed_template_test.ts`,
  `tests/alert_feed_dedup_test.ts`, `tests/advisory_track_test.ts`,
  `tests/advisory_identity_test.ts`,
  `lib/alert_feeds/dependabot_alerts_test.ts`,
  `tests/alert_fingerprint_grammar_test.ts` and
  `tests/alert_issue_body_untrusted_fence_test.ts` (stdin from `/dev/null`): 132
  passed, 0 failed. `deno check`, `deno lint` and `deno fmt` are clean on the
  changed TypeScript files.
- `./quality.sh < /dev/null` (before the `advisoryIds` increment; the worker
  re-runs it on this head): passed (exit 0), including deno tests, lint, type
  check, fmt, semgrep, gitleaks and markdownlint. Two checks were skipped by the
  gate itself: config integration (no `.config.json`) and checkov (no checkov on
  PATH; the CI checkov job stays authoritative).
