# PR Summary — Issue #5717: Dependabot alert feed covers low and medium severity; audit templates re-run when a draft is marked ready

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
- The fleet `cargo-audit`, `npm-audit` and `java-dependency-check` workflow
  templates, and VibeCoder's own `.github/workflows/cargo-audit.yml`, now list
  `types: [opened, synchronize, reopened, ready_for_review]`. GitHub's default
  types leave out `ready_for_review`, so a pull request opened as a draft and
  later marked ready kept only its draft-time advisory result. Now it gets a
  fresh audit when it becomes release-bound, unchanged lockfile included
  (criterion 1).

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
- **Drafts are still audited, not skipped.** The fleet templates have no
  aggregating `gate` job like VibeCoder's `quality.yml`. A job skipped with
  `if: !draft` reports success to a required check, which auto-merge could act
  on before the ready-time run starts. Auditing drafts costs CI minutes only.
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
- New `worker/deno/tests/audit_template_ready_for_review_5717_test.ts`: run
  against the pre-change `workflow_definitions.ts` and `cargo-audit.yml`, with
  the test kept, it gave `FAILED | 3 passed | 4 failed`. The 3 that pass are the
  no-draft-skip guards. At head it passes 7 of 7.
- Issue numbers this diff adds as provenance: #5717 (this issue).

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Use complete inventories and fresh advisory data on every
  release-bound non-draft PR (unchanged lockfiles included). Migrate VibeCoder's
  own audit workflow and reusable fleet patterns — evidence:
  `.github/workflows/advisory-qualification.yml`,
  `.github/workflows/cargo-audit.yml`,
  `worker/deno/tests/audit_template_ready_for_review_5717_test.ts::Issue #5717: cargo-audit audits a draft afresh when it is marked ready`,
  `worker/deno/lib/alert_feeds/dependabot_alerts_test.ts::fetchDependabotAlerts - an unrecognised severity is an error, not a dropped alert`
  — reviewer: partial — reason: a draft marked ready is now audited afresh by
  `cargo-audit` and `npm-audit`. The reviewer named `java-dependency-check` as
  having the same gap, and it was given the same fix afterwards (not
  re-reviewed). Still outstanding:
  - the `npm-audit` template still runs a plain `npm audit --audit-level=high`,
    which is not structured, not fix-aware, not compared with the base, and
    ignores low/medium;
  - there is no Deno fleet audit template; `deno-quality` has no audit step.
- **partial** — File/reconcile one deduplicated issue per canonical upstream
  advisory and affected dependency in each affected repo, including low/medium
  severity and confirmed no-fix cases — evidence:
  `worker/deno/tests/alert_feed_template_test.ts::alert-feed runTask - medium and low Dependabot alerts → one issue each, severity:medium / severity:low`,
  `worker/deno/lib/alert_feeds/dependabot_alerts_test.ts::normaliseDependabotAlerts - keeps low, medium, high and critical in order`
  — reviewer: partial — reason: low/medium alerts are now filed. Still
  outstanding:
  - the Dependabot feed files per-alert `alert-feed` issues, not lifecycle
    tracking issues, so a tracker filed later can duplicate them;
  - ecosystems other than npm/Rust are never matched to a tracker;
  - a retained yanked crate is printed, not filed.
- **partial** — No available fix: report and create/update tracked issue, keep
  it open, defer repair execution with a recheck date — evidence:
  `worker/deno/tests/advisory_lifecycle_test.ts` (earlier PRs) — reviewer:
  partial — reason: defer, promote, escalate and close-on-fresh-evidence exist
  only for VibeCoder's OSV tracker (and the fleet Rust `track` job).
  `alert-feed` issues have no deferred state, recheck date or promotion, and
  fleet Deno/npm repositories have no lifecycle.
- **partial** — Tests: repeated observations dedup, cross-feed aliases,
  unfixable finding passes advisory qualification but files issue — evidence:
  `worker/deno/tests/cargo_audit_template_5717_test.ts`,
  `worker/deno/tests/audit_template_ready_for_review_5717_test.ts`,
  `worker/deno/lib/alert_feeds/dependabot_alerts_test.ts::normaliseDependabotAlerts - an unrecognised severity throws, naming the alert and value`
  — reviewer: partial — reason: no demonstration on VibeCoder or on a
  representative Deno/Rust fleet repository, no test that unrelated PRs merge
  while the issue stays open, and no Deno fleet coverage.
- **partial** — A published patched version is not necessarily a suitable fix —
  evidence: `worker/deno/tests/advisory_fix_suitability_test.ts` (earlier PRs) —
  reviewer: partial — reason: VibeCoder's own commands judge suitability. The
  fleet `cargo-audit` pull request job judges neither fix suitability nor
  minimum age, its compatibility check is the semver rule rather than Cargo's
  resolver, and npm/Deno have no equivalent.
- **partial** — First reconcile the standards and agree any numerical
  remediation deadlines with the owner — evidence: `CODING-STANDARDS.md`,
  `docs/ADVISORY-LIFECYCLE.md` — reviewer: partial — reason: the standards are
  reconciled, but no owner comment sets a numerical remediation deadline, and
  none is invented.
- **partial** — Non-regression qualification is mandatory, not merely a
  recommendation — evidence: `worker/deno/tests/advisory_qualify_test.ts`
  (earlier PRs), `worker/deno/tests/cargo_audit_template_5717_test.ts` —
  reviewer: partial — reason: still outstanding:
  - the fleet Rust template does not fail a newly introduced too-young or yanked
    version with no advisory, and never checks for a due suitable fix;
  - the `npm-audit` template fails on unchanged existing exposure;
  - Deno has no fleet equivalent;
  - "unrelated PRs merge" is not demonstrated.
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
  - no dummy or "how" tests, no absent named tests, no stub change;
  - "Check where you insert" (`SEVERITY_EMOJI` under its rewritten doc comment).

  Every edited test expectation fails without the code it names. Optional notes,
  not chased:
  - `AlertSeverity` is repeated in `alert_feed_template.ts`, kept aligned by
    `deno check`;
  - the 40-char slice can drop the closing quote;
  - the existing "high/critical alerts present" test title.
- **clean** — A second dispatch, over the `ready_for_review` diff, found no
  violation. Areas checked:
  - Australian English;
  - one owner for `PULL_REQUEST_AUDIT_TYPES`. The review saw its `cargo-audit`
    and `npm-audit` uses; the `java-dependency-check` use was added afterwards,
    at the spec reviewer's request, and was not re-reviewed;
  - VibeCoder's own `cargo-audit.yml` holds a twinned list that YAML cannot
    import, pinned by a test against the same literal;
  - tests assert parsed YAML;
  - red/green: the type-list tests are red before the change, and the
    no-draft-skip tests are guards;
  - the doc comment gives the reason, and `docs/ADVISORY-LIFECYCLE.md` is
    updated;
  - no `pull_request_target`, and permissions are unchanged.

  It made two optional notes, and both were acted on. The guard now checks every
  job and step `if` for `draft`, and the doc sentences moved into their own
  bullet.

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
- `worker/deno/tests/audit_template_ready_for_review_5717_test.ts` (**Added**):
  - `Issue #5717: <id> audits a draft afresh when it is marked ready`, for
    `cargo-audit`, `npm-audit` and `java-dependency-check`. Each asserts the
    literal `pull_request.types` list and that the schedule stays. Red before
    the change.
  - `Issue #5717: <id> does not skip the pull request audit on a draft`, for the
    same three. Each asserts that no job or step `if` mentions `draft`. These
    are guards: they pass before and after.
  - `Issue #5717: VibeCoder's own cargo-audit workflow audits a draft afresh when it is marked ready`.
    Red before the change.
- Result on the final code head: the targeted run gave
  `ok | 111 passed | 0 failed`. `./quality.sh` gave
  `Result: PASSED (with skipped checks)`, exit 0.

## Not done or not checked

- The criteria marked partial above stay open: fix-aware fleet npm/Deno audit
  templates, the alert-feed defer/promote lifecycle, the fleet demonstration,
  and numerical deadlines.
- No live workflow run was observed for the `ready_for_review` change. The
  evidence is the parsed template and workflow YAML.
- No live Dependabot feed was queried. The reviewers' first dispatch failed with
  HTTP 429 ("You've reached your Fable limit"). They were re-run on another
  model, and the verdicts above are from that run.
- The `severity:medium` / `severity:low` labels are assumed to exist in target
  repositories, as `severity:high` already was. Other scanners already file
  `severity:medium`. That they exist in every fleet repository was not checked.
