# PR Summary — Issue #5717: Dependabot alert feed covers low and medium severity

## Summary

The Dependabot alert feed (`worker/deno/lib/alert_feeds/dependabot_alerts.ts`)
asked GitHub only for `severity=high,critical` and dropped any other severity in
code. Criterion 2 of the issue requires tracking "including low/medium
severity", and the issue names this feed as one that "only normalises
high/critical alerts".

This PR changes that:

- The fetcher now requests every open alert (`state=open&per_page=100`,
  paginated) and keeps the four severities GitHub documents for Dependabot: low,
  medium, high and critical.
- An alert with any other severity, an empty one included, is now a hard feed
  error naming the alert number and the value. Before, it was silently dropped.
  This follows criterion 1: "malformed results ... errors fail closed".
- The `alert-feed` idle task (`alert_feed_template.ts`) files medium and low
  alerts as `alert-feed` + `severity:medium` / `severity:low` issues, with their
  own emoji (🟡 / 🔵). It still skips an alert that an open advisory tracking
  issue already covers.
- The code-scanning feed is unchanged and stays high/critical.
- The prompt, the enable-feed issue text and every doc that described the
  Dependabot feed as high/critical only are updated.

Earlier merged PRs (#5765, #5782, #5794, #5795, #5805, #5874, #5881) delivered
VibeCoder's qualification gate, the tracker, fix suitability, yanked-pin
retention and the fleet Rust template. Several criteria remain partial (see
below).

Part of #5717.

## Spec

### Intent and Rationale

- Widening the existing feed reuses its fetcher, fingerprint dedup and
  advisory-tracker skip, as the issue asks ("extend, not duplicate"). No second
  low/medium path is added.
- The server-side severity filter is dropped, not extended to four values. A
  severity GitHub adds later then reaches the in-code check and fails loudly,
  instead of never being fetched.

### Essential Design Decisions

- **One unrecognised severity fails the whole Dependabot result**
  (`kind:
  "error"`, and the wrapper ends `ok:false`), so that run files no
  Dependabot issue at all. This is the fail-closed reading of criterion 1,
  chosen over filing the valid alerts and dropping the odd one.
- **Low and medium `alert-feed` issues carry no pickup label**, only
  `alert-feed` + `severity:*`, as high and critical ones already did. No agent
  run starts on them automatically. They wait for the normal label-driven
  `work-on` pickup, so widening the feed spends no agent tokens by itself.
- **The code-scanning feed stays high/critical.** The issue's low/medium
  requirement concerns dependency advisories; code-scanning severities are a
  different scale.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@0079321d5b54 — since
  2026-12-01T18:58:25Z (issue opened) — 7 overlapping, 0 cited by an owner, 2
  delivered by this issue — INCOMPLETE. **Classification: partially
  superseded.**
  - #5765, #5805 and #5881 (this issue) delivered earlier parts.
  - #5752 and #5755 (Issue #5751) moved minimum age to selection time.
  - The worker did not check two files, so I checked them with
    `gh api "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=2026-12-01T18:58:25Z&path=…"`.
    `worker/deno/commands/notify_audit_failure.ts` was touched only by #5765
    (this issue). `worker/deno/lib/quarantine_exemption.ts` was touched only by
    #5876, the superseding 9 December clarification itself.
  - `INTENT.md` has no commits since then.
  - No listed commit contradicts widening the feed.
- GitHub's REST Dependabot alerts API documents `security_advisory.severity` as
  `low`, `medium`, `high` or `critical`. The fixtures use that shape. No live
  alert feed was queried in this run.
- No owner comment supplies numerical remediation deadlines, so none is added.

## Evidence

Backend, prompt and docs change only; there are no UI files.

```mermaid
flowchart TD
    G["gh api dependabot/alerts?state=open (paginated)"] --> N{severity}
    N -->|low / medium / high / critical| T{covered by an open<br/>vibe-advisory-track issue?}
    N -->|anything else, or empty| E["kind: error → wrapper ok:false,<br/>nothing filed"]
    T -->|yes| S[skipped, tracker number noted]
    T -->|no| F{fingerprint already open?}
    F -->|yes| K[skipped]
    F -->|no| I["alert-feed + severity:&lt;level&gt; issue"]
```

- Six changed fetcher tests were run against main's `dependabot_alerts.ts`, with
  the tests kept: `FAILED | 22 passed | 6 failed`. At head the same file passes.
- Targeted run at head:
  `deno test -A lib/alert_feeds/dependabot_alerts_test.ts tests/alert_feed_template_test.ts tests/alert_feed_dedup_test.ts tests/alert_fingerprint_grammar_test.ts tests/alert_issue_body_untrusted_fence_test.ts tests/alert_feed_enable_issue_test.ts`
  gave `ok | 111 passed | 0 failed`.
- `./quality.sh < /dev/null` on the code head (before this summary was added):
  exit 0, `Result: PASSED (with skipped checks)`. Config integration and checkov
  were skipped because their tools are not installed in this container.
- Issue numbers this diff adds as provenance: #5717 (this issue).

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Use complete inventories and fresh advisory data on every
  release-bound non-draft PR (unchanged lockfiles included). Migrate VibeCoder's
  own audit workflow and reusable fleet patterns — evidence:
  `.github/workflows/advisory-qualification.yml`,
  `worker/deno/lib/alert_feeds/dependabot_alerts_test.ts::fetchDependabotAlerts - an unrecognised severity is an error, not a dropped alert`
  — reviewer: met — reason: departs from the reviewer, who judged VibeCoder's
  own workflows only. Three fleet templates still fall short: `npm-audit` runs
  `npm audit --audit-level=high`, `deno-quality` has no audit, and `cargo-audit`
  has no draft filter.
- **partial** — File/reconcile one deduplicated issue per canonical upstream
  advisory and affected dependency in each affected repo, including low/medium
  severity and confirmed no-fix cases — evidence:
  `worker/deno/tests/alert_feed_template_test.ts::alert-feed runTask - medium and low Dependabot alerts → one issue each, severity:medium / severity:low`,
  `worker/deno/lib/alert_feeds/dependabot_alerts_test.ts::normaliseDependabotAlerts - keeps low, medium, high and critical in order`
  — reviewer: partial — reason: low/medium alerts are now filed. Several gaps
  remain:
  - the Dependabot feed still files per-alert `alert-feed` issues, not lifecycle
    tracking issues, so it can duplicate a tracker filed later;
  - ecosystems other than npm/rust are never matched to a tracker;
  - a retained yanked crate is printed, not filed.
- **partial** — No available fix: report and create/update tracked issue, keep
  it open, defer repair execution with a recheck date — evidence:
  `worker/deno/tests/advisory_lifecycle_test.ts` (earlier PRs) — reviewer:
  partial — reason: OSV-tracked advisories defer, promote, escalate and close on
  fresh evidence. `alert-feed` issues, low/medium now included, have no deferred
  state, recheck date or promotion. No agent run starts on them automatically,
  since they carry no pickup label. The fleet Deno/npm lifecycle is still
  missing.
- **partial** — Tests: repeated observations dedup, cross-feed aliases,
  unfixable finding passes advisory qualification but files issue — evidence:
  `worker/deno/tests/cargo_audit_template_5717_test.ts`,
  `worker/deno/lib/alert_feeds/dependabot_alerts_test.ts::normaliseDependabotAlerts - an unrecognised severity throws, naming the alert and value`
  — reviewer: partial — reason: there is no demonstration on a representative
  Deno/Rust fleet repository, no Deno fleet coverage, and no test that unrelated
  PRs merge while the issue stays open.
- **partial** — A published patched version is not necessarily a suitable fix —
  evidence: `worker/deno/tests/advisory_fix_suitability_test.ts` (earlier PRs) —
  reviewer: met — reason: departs from the reviewer, who judged VibeCoder's own
  commands only. The fleet `cargo-audit` template's pull request job judges
  neither fix suitability nor minimum age, and its compatibility check is the
  semver rule, not Cargo's resolver.
- **partial** — First reconcile the standards and agree any numerical
  remediation deadlines with the owner — evidence: `CODING-STANDARDS.md`,
  `docs/ADVISORY-LIFECYCLE.md` — reviewer: partial — reason: the standards are
  reconciled, but no numerical remediation deadline has been agreed with the
  owner, and none is invented.
- **partial** — Non-regression qualification is mandatory, not merely a
  recommendation — evidence: `worker/deno/tests/advisory_qualify_test.ts`
  (earlier PRs), `worker/deno/tests/cargo_audit_template_5717_test.ts` —
  reviewer: met — reason: departs from the reviewer, who judged
  `qualifyMergeCandidate` only. Gaps remain in the fleet and in the
  demonstration:
  - the fleet Rust template does not fail a new too-young or yanked version with
    no advisory;
  - it never checks for a due suitable fix;
  - there is no Deno or npm fleet equivalent;
  - the "unrelated PRs merge" demonstration is not evidenced.
- **unrequested** — doc rewording in `docs/SECURITY-TREE-SWEEP.md` and
  `worker/deno/lib/alert_feeds/alert_feed_enable_issue.ts` — reviewer:
  unrequested — reason: the reviewer traced both to criterion 2. Each sentence
  said the feed holds high/critical alerts only, which this change makes false
  for Dependabot.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — The reviewer found no violation. Areas checked:
  - Australian English;
  - fail loud: an unrecognised severity throws and reaches `ok:false`;
  - docs owed by the change: a grep found every remaining "high/critical" hit is
    code scanning;
  - the new members `low` and `medium` are listed in the prompt, the
    IDLE-TASK-FRAMEWORK row and the emoji map;
  - new-case text re-read: titles and bodies print the severity as data;
  - the shared helper's only production caller, `alert_feed_template.ts`, is
    tested through `runTask`;
  - the `severity:` label prefix is allowed by `worker_label_guard.ts`;
  - failure-reason tests assert the cause text;
  - no persisted-shape change, since the fingerprint is unchanged;
  - no dummy or "how" tests, no absent named tests, no workflow or stub change;
  - "Check where you insert" (`SEVERITY_EMOJI` under its rewritten doc comment).

  Every edited test expectation fails without the code it names. Optional notes,
  not chased:
  - `AlertSeverity` is repeated in `alert_feed_template.ts`, kept aligned by
    `deno check`;
  - the 40-char slice can drop the closing quote;
  - the existing "high/critical alerts present" test title.

## Test Plan

- `worker/deno/lib/alert_feeds/dependabot_alerts_test.ts`:
  - **Edited:**
    `buildDependabotAlertsArgs - targets open alerts at every severity with pagination`.
    The removed assertion `path.includes("severity=high,critical")` is obsolete,
    because the issue asks for low/medium. It is replaced by
    `!path.includes("severity=")`. The `state=open`, `per_page=100` and
    `--paginate` assertions remain.
  - **Edited:**
    `normaliseDependabotAlerts - keeps low, medium, high and critical in order`,
    which replaces "filters mixed severities to high/critical". The removed
    expectations `[2, 4]` / `["high", "critical"]` asserted the high/critical
    filter the issue removes. The new literal expectation is `[1, 2, 3, 4]` with
    the four severities. The "drop `moderate`" behaviour is now an error, proved
    by the two throw tests below.
  - **Edited:** `fetchDependabotAlerts - returns low, high and critical alerts`.
    The expectation `[2, 3]` became `[1, 2, 3]`, because the low alert is now
    kept. The `--paginate` reached-the-runner assertion remains.
  - **Added:**
    `normaliseDependabotAlerts - an unrecognised severity throws, naming the alert and value`,
    with a control that the list without the entry normalises.
  - **Added:**
    `normaliseDependabotAlerts - an empty severity throws, naming the alert and value`.
  - **Added:**
    `fetchDependabotAlerts - an unrecognised severity is an error, not a dropped alert`.
  - These six fail against main's production file (22 passed, 6 failed) and pass
    at head.
- `worker/deno/tests/alert_feed_template_test.ts`:
  - **Added:**
    `alert-feed runTask - medium and low Dependabot alerts → one issue each, severity:medium / severity:low`.
    It drives the real `runTask` and asserts two issues filed, with labels and
    titles.
  - **Edited:** the stub prompt H1 fixture is reworded. It is fixture text, and
    the body fingerprint matches both headings. No assertion was removed.
- Result on the final code head: the targeted run gave
  `ok | 111 passed | 0 failed`. `./quality.sh` gave
  `Result: PASSED (with skipped checks)`, exit 0.

## Not done or not checked

- The criteria marked partial above stay open: fleet npm/Deno audit templates,
  the `cargo-audit` draft filter, the alert-feed defer/promote lifecycle, the
  fleet demonstration, and numerical deadlines.
- No live Dependabot feed was queried. The reviewers' first dispatch failed with
  HTTP 429 ("You've reached your Fable limit"). They were re-run on another
  model, and the verdicts above are from that run.
- The `severity:medium` / `severity:low` labels are assumed to exist in target
  repositories, as `severity:high` already was. Other scanners already file
  `severity:medium`. That they exist in every fleet repository was not checked.
