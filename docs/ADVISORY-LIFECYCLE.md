# Advisory lifecycle contract (Issue #5717)

## Wiring

Two worker commands apply the contract. `advisory-qualify` runs from
`.github/workflows/advisory-qualification.yml`, a reusable workflow
(`on: workflow_call`) that `.github/workflows/quality.yml` calls, so it is
covered by the one required check `gate`. `advisory-track` runs from
`.github/workflows/dependency-audit.yml`, which stays path-filtered on
`pull_request` and contributes no required check.

| Command            | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `advisory-qualify` | Read-only PR gate. Takes `--base-lock`, `--candidate-lock` and `--inventory` (and optionally `--summary-file`; for a `Cargo.lock`, `--manifest` takes comma-separated `Cargo.toml` paths of the candidate checkout), scans both lockfiles (`deno.lock` or `Cargo.lock`, the same kind on both sides) through OSV and applies `qualifyMergeCandidate`, the introduced-package check and the retained-yanked check. A `deno.lock` needs `--config` (its deno.json) and refuses `--minimum-age-hours`; a `Cargo.lock` needs `--minimum-age-hours` and refuses `--config`. Exits non-zero when qualification fails. |
| `advisory-track`   | Scheduled tracker. Takes `--repo` and `--locks` (`deno.lock` or `Cargo.lock` paths, plus `--cargo-minimum-age-hours` when any is a `Cargo.lock`), scans each lockfile and files, updates, promotes or closes one tracking issue per advisory and dependency (marker `vibe-advisory-track`). Fails closed: no writes when a scan fails.                                                                                                                                          |

```mermaid
flowchart TD
    PR["Pull request (non-draft)<br/>quality.yml, no paths filter"] --> G["gate<br/>(the one required check)"]
    G --> Q["advisory-qualification.yml<br/>matrix: worker/deno, container/deno-seed<br/>contents: read"]
    Q --> QC["advisory-qualify<br/>base lock vs candidate lock"]
    QC -->|"unchanged exposure,<br/>fixable or not"| P["Pass as tracked risk"]
    QC -->|"new or increased, unknown,<br/>scan failed, new version<br/>too young, yanked or unconfirmed,<br/>yanked pin unverified, new or<br/>unrecorded exposure, or replaceable"| F["Fail the PR"]
    S["Schedule or default-branch dispatch<br/>dependency-audit.yml"] --> T["advisory-tracking<br/>contents: read, issues: write"]
    T --> TC["advisory-track<br/>both lockfiles"]
    TC -->|"scan complete"| I["Create, update, promote,<br/>close tracking issues"]
    TC -->|"scan failed"| N["No writes"]
    S --> D["deno-audit<br/>second feed, disclosure detector"]
```

Behaviour of each job:

- `advisory-qualification` (in `advisory-qualification.yml`) runs on every
  non-draft pull request through `quality.yml`, whose `pull_request` trigger
  carries no `paths` filter and whose `gate` job `needs` it, so a release-bound
  PR is qualified against fresh advisory data even when no lockfile changed. The
  inventories run in parallel as a matrix. Each job checks out the candidate and
  the base commit (into `base/`) and compares the two lockfiles. `--config` is
  read from the base checkout (`base/<inventory>/deno.json`), so a PR's own edit
  to `minimumDependencyAge` cannot decide its own qualification.
- `advisory-tracking` runs only on the schedule, or on a manual dispatch from
  the default branch. Tracker runs share the job-level concurrency group
  `advisory-tracking` with `cancel-in-progress: false`, and the workflow-level
  group (keyed by event) cancels only superseded `pull_request` and `push`
  runs, so these workflow tracker jobs do not write at once or cancel each
  other partway through. Direct CLI invocations and alert-feed writers are
  outside that workflow concurrency group. `checkTrackingConcurrency` in `dependency_audit_workflow.ts`
  enforces both through `audit_config_test.ts`.
- `deno-audit` (plain `deno audit`) is retained as a second advisory feed, but
  runs only on the schedule and on manual dispatch. Its matrix runs the two
  inventories independently with `fail-fast: false`, so a worker audit failure
  does not skip the seed audit. It fails on unchanged
  exposure, so it is a between-merge disclosure detector and no longer a PR
  gate. Its failure notifier runs with `--outage-only`: an advisory finding
  files no generic issue (`advisory-tracking` tracks it per advisory), while an
  outage or an unclassifiable log still files one.
- The Dependabot alert feed (`worker/deno/lib/alert_feeds/dependabot_alerts.ts`)
  keeps the first patched version and the vulnerable range, and its finding
  shows them. The `alert-feed` idle task skips an alert when an open tracking
  issue (marker `vibe-advisory-track`) covers it: one of the alert's advisory
  ids (its GHSA id, CVE id or any listed identifier, so a tracker whose aliases
  hold the CVE but no GHSA id still matches; GitHub lists no RUSTSEC id, so a
  RUSTSEC-only tracker does not) shares an id with the issue's
  aliases (case-insensitive), and the alert's package maps
  to the issue's dependency key through `dependabotDependencyKey` (Dependabot
  `npm` to `npm:<package>`, `rust` to `crates.io:<crate>`; other ecosystems are
  never matched). Only issues by trusted Actions logins
  (`app/github-actions`, `github-actions[bot]`) and configured fleet maintenance
  accounts count, compared case-insensitively and read through
  `listTrackedAdvisories`, the function `advisory-track` uses. The scan summary
  names the tracking issue's number. The listing is read only when a Dependabot
  alert is npm or rust with a recognised advisory id; if it fails or reaches its
  1000-issue limit, the scan fails and files no issue. The legacy alert-fingerprint
  lookup also refuses failed, malformed and possibly truncated listings (200
  issues); an explicit empty array alone establishes an empty history.
- Qualification compares the resolved npm instance keys (including peer
  contexts), integrity and reverse-reachable dependency edges for each affected
  version, including direct specifier and workspace roots. A newly reachable
  path or changed instance is increased exposure even if the OSV query set
  is unchanged. Unresolvable graph references fail closed rather than silently
  treating the inventory as unchanged.
- JSR packages, and git and non-crates.io registry crates in a `Cargo.lock`,
  have no advisory feed. Both commands report how many there are as not covered
  by any feed, never as clean: `advisory-qualify` in its verdict and job
  summary, `advisory-track` in its result message.
- OSV range events must be non-empty, include an `introduced` event and name
  exactly one recognised event kind per event, following the
  [OSV schema](https://github.com/ossf/osv-schema/blob/main/validation/schema.json).
  Malformed events fail the scan instead of qualifying as confirmed no-patch.
- `Cargo.lock` is scanned through the OSV `crates.io` ecosystem. Cargo has no
  native minimum release age, so the caller passes it explicitly
  (`--minimum-age-hours` for `advisory-qualify`, `--cargo-minimum-age-hours` for
  `advisory-track`) and there is no default. A yanked crates.io fix version is
  never a suitable fix: it is reported with reason `incompatible`. A crates.io
  fix whose yanked status cannot be confirmed gives `unknown`.
- In `Cargo.lock` exposure, a path crate (no `source`: a workspace member or
  local path crate) is identified by its name alone. Bumping the repository's
  own crate version therefore leaves unchanged exposure unchanged, while a new
  crate that depends on an affected one is still increased exposure. Registry
  and git crates keep `name@version (source)`.
- The CLI JSON-parses flag values, so a numeric flag such as
  `--minimum-age-hours 24` arrives as a number. Both commands accept a number
  or a string for `--minimum-age-hours`, `--cargo-minimum-age-hours` and
  `--review-interval-hours`, and refuse any other type naming the flag.

### Least privilege

- The PR job (`advisory-qualification.yml`) has `contents: read` only and no
  token with write access to issues.
- Issue writes happen only in the scheduled, trusted `advisory-tracking` job
  (and the existing `deno-audit` failure notifier), never in a job that runs PR
  code.
- Neither `advisory-qualification.yml` (which has no trigger but
  `workflow_call`) nor `dependency-audit.yml` has a `pull_request_target`
  trigger.
- `worker/deno/tests/audit_config_test.ts` checks these properties against the
  real workflows and `quality.yml`, using
  `worker/deno/lib/dependency_audit_workflow.ts`.

### Not done yet

- The Dependabot alert feed does not feed this lifecycle: it reads low, medium,
  high and critical alerts, and files its own `alert-feed` issue for any alert the
  lifecycle does not track. OSV supplies lifecycle findings; scheduled
  `deno audit` is an independent disclosure detector.
- VibeCoder itself has no `Cargo.lock`, so its own workflows list only the two
  Deno inventories. The fleet `dependency-qualification` template supports Deno
  and Rust repositories with a root lockfile. The older `cargo-audit` template
  still runs plain `cargo audit`; the new sync instructions require replacing
  unconditional PR vulnerability gates when adopting qualification.
- A retained yanked crate is qualified as described under
  [Retained yanked crates](#retained-yanked-crates), but its tracked registry
  finding is printed only and no tracking issue is filed for it, because
  `advisory-track` does not read it. `deno.lock` (npm) has no yanked concept, so
  a retained `deno.lock` package is not checked for it.
- Replacement eligibility is judged from Cargo's own inputs, not by running
  Cargo's resolver. A release is eligible when every direct dependent's
  requirement allows it, it offers every feature they request, and each
  dependency it needs is already met by a version in the candidate lockfile. A
  release that needs another package, a different version of a locked one or a
  dependency this check cannot read is unknown, which fails with the reason
  rather than claiming it eligible or excluded. Build and target-specific
  dependencies count as needed. The features a repository crate's own
  `[features]` table asks of the pin (`dep/feature` through the default
  features) count as requested; a feature off by default, or a weak
  `dep?/feature`, that names the pin is unknown. A feature a release asks of a
  locked dependency (its own `features = [...]`, or `dep/feature` through its
  enabled features) must be offered by a locked version that meets the
  requirement, read from that version's index entry, and so on through that
  version's enabled dependencies; the defaults a release's edge keeps count
  too, since another dependent may have turned a locked package's defaults off,
  so a package those defaults switch on that the lockfile lacks makes the
  release unknown. Where the lockfile's version lacks the feature, the release
  is unknown, since Cargo would have to move that package. The features a
  crates.io parent's `[features]` table asks of the pin (`dep/feature`,
  `dep?/feature`) count when that parent's own features are active: they are
  resolved from the parent's dependents in the lockfile (its requested
  features, its defaults, and its table's chains). A parent whose dependents are
  not recorded or whose requests are unreadable leaves the release unknown. A
  parent's table that never names the pin needs no such record.
- `Cargo.lock` records no features. Both commands additionally run native
  `cargo metadata --locked --format-version 1`, first with default features
  and then with `--all-features`. Their exposure tokens retain resolved
  feature activation, dependency kinds, targets and reverse paths in each
  scope. Paths and workspace package versions are normalised out. Increased
  exposure in either scope fails qualification, including on unchanged
  lockfiles. Missing/malformed metadata or failed native resolution fails
  closed. Cargo execution requires `--allow-run=cargo` and the adjacent
  manifests and source targets; these commands do not compile build scripts.
- There is no numerical remediation deadline, because the policy defines none.
- `assessFixSuitability` accepts an authorised emergency exception, but no
  command reads one yet, so no command can currently grant one.

Tracker failures redact credentials and open with the registered worker marker
`Advisory tracking failed:`; feed failures use `Alert feed failed:`. Quoted
external errors therefore cannot choose their failure classification.
The standalone fleet entry point uses `Dependency qualification failed:` for
discovery, policy and qualification errors under the same registered category.
An unknown fix assessment remains tracked as `unknown`, and the command
returns failure with the registry or assessment cause. Recording that issue
does not turn an unknown assessment into a successful qualification.

Before writing, the tracker requires a recognised repository visibility
(`PUBLIC`, `PRIVATE` or `INTERNAL`) and a complete issue listing with valid
numbers, bodies, authors and labels on recognised tracking issues. Legacy
adoption also requires a valid GitHub creation date. Unknown visibility and omitted required fields
fail the run before any issue changes.

`advisory-track` includes configured `service_accounts` and `fleet_pr_authors`
alongside Actions writers. `--trusted-author` accepts a comma-separated explicit
replacement list. VibeCoder's scheduled workflow supplies both Actions login
forms and `VibeCoderST`, the legacy fleet writer. Its workflow validator checks
the effective CLI value using the same argument parser as the worker, including
line continuations and repeated flags; quoted examples and unreachable commands
cannot satisfy the requirement.

Before scanning, `advisory-track` pins the current default-branch revision
through GitHub and compares the local lockfiles and Deno age configurations
byte-for-byte with that immutable snapshot. It re-reads the default-branch ref
before issue writes and refuses a changed revision. Independent inventory
scans run in parallel; every result must complete before reconciliation.

The modules live in `worker/deno/lib/`. All I/O is injected: the OSV scanner
receives its network access as dependencies, `crates_sparse_index.ts` receives
its network access as a `fetchImpl` parameter, `advisory_qualify.ts` receives its
file readers and writers, and `advisory_track.ts` receives a `gh` runner. The
native Cargo reader uses the existing bounded, credential-filtered command
runner for `cargo metadata`. The identity, suitability and lifecycle modules
do no I/O and read no environment.

| Module                            | Responsibility                                                                      |
| --------------------------------- | ----------------------------------------------------------------------------------- |
| `advisory_identity.ts`            | Advisory id normalisation, the `ecosystem:package` key, cross-feed grouping         |
| `advisory_fix_suitability.ts`     | Chooses the fix that the repository's minimum dependency age allows                 |
| `advisory_lifecycle.ts`           | Tracking-issue marker, body, reconciliation and merge qualification                 |
| `advisory_qualify.ts`             | `advisory-qualify` command: scans base and candidate locks, reports verdict         |
| `advisory_track.ts`               | `advisory-track` command: reconciles scans with tracking issues via `gh`            |
| `dependency_audit_workflow.ts`    | Pure checks of the workflow invariants, run by `audit_config_test.ts`               |
| `deno_lock_inventory.ts`          | Reads the npm packages and uncovered JSR entries from `deno.lock`                   |
| `cargo_lock_inventory.ts`         | Reads crates.io packages and uncovered git/other crates from `Cargo.lock`           |
| `cargo_resolved_exposure.ts`      | Native Cargo feature/activation resolution and normalised exposure tokens          |
| `osv_advisory_scan.ts`            | Scans npm and crates.io packages through OSV and fails closed                       |
| `advisory_introduced_packages.ts` | Fails newly introduced package versions that are too young, yanked or unconfirmable |
| `advisory_yanked_retention.ts`    | Retained yanked crates.io pins: identity, replacement search, tracked risk          |
| `crates_sparse_index.ts`          | Reads each crate's checksum and yanked flag from the crates.io sparse index         |

## Identity and cross-feed aliasing

`normaliseAdvisoryId` trims the id, rejects anything over 64 characters and
returns a canonical form or `null`:

- CVE ids (`CVE-YYYY-NNNN` or longer) and RUSTSEC ids are upper-cased.
- GHSA ids keep an upper-case `GHSA-` prefix and lower-case the three
  four-character groups. Each group uses only the characters
  `23456789cfghjmpqrvwx`.

`dependencyKey(ecosystem, packageName)` returns `ecosystem:package`. It
lower-cases the ecosystem, trims both parts, and throws when either is empty.

`mergeObservations` groups observations that share a dependency key and at least
one recognised advisory id. Grouping is transitive: if A shares an id with B and
B with C, all three form one group. Each group reports:

- sorted, de-duplicated aliases, resolved versions, inventories, sources and
  source URLs;
- the highest severity, ranked `unknown` < `low` < `moderate` < `high` <
  `critical`;
- `knownExploited` when any member sets it.

Malformed input throws. An observation with no recognised advisory id throws in
`mergeObservations`. Unrecognised aliases alongside a recognised one are
ignored. `sharesAdvisory` reports whether two alias lists have a recognised id
in common.

## Suitable fix

`assessFixSuitability` takes the patch status, the candidate patch versions, and
the repository's own minimum dependency age in hours. The caller must pass that
minimum; the module supplies no default of its own. `null` or `0` means no
minimum, and a negative or non-finite value throws.

The rules run in this order, and the first that applies decides:

1. Patch status `unknown` gives `unknown`.
2. Status `no-patch` with no candidates gives `no-suitable-fix`
   (`reason: "no-patch"`). With candidates listed, it gives `unknown`.
3. Status `patched` with no candidates gives `unknown`.
4. The highest eligible semantic version wins; publication time breaks a tie
   between equal versions. Eligible means compatible, with a verified
   publication date no later than the scan, and old enough for any configured
   minimum. The result is `suitable` with `via: "age-eligible"`. A later
   backport does not outrank a higher eligible version.
5. An authorised scoped exception gives `suitable` with
   `via: "authorised-exception"`. The exception needs a `scope` equal to the
   dependency key and exact candidate `version`, non-blank `authorisedBy` and `evidenceUrl`, and an
   `evidenceUrl` starting with `https://`. It waives the age rule only: the
   candidate must still be compatible, have a valid semantic version and have
   a verified publication date no later than the scan.
6. A candidate whose compatibility, semantic version or publication date is
   unknown, or whose publication date is in the future, gives `unknown`. This check precedes rule 7,
   so an indeterminate candidate is never reported as a no-fix result.
7. Compatible candidates that are too young give `no-suitable-fix` with
   `reason: "too-young"`. The result names the soonest such candidate and sets
   `eligibleAt` to its publication time plus the minimum age.
8. Otherwise every remaining candidate is incompatible. The result is
   `no-suitable-fix` with `reason: "incompatible"`, the newest such candidate,
   and `eligibleAt: null`.

## Tracking state and marker

There is one tracking issue per advisory and dependency. The worker finds it
again by the marker on the body's first line:

```text
<!-- vibe-advisory-track key="npm:left-pad" aliases="GHSA-7p2c-4hm3-jw9x" state="deferred" first-seen="2026-12-01T00:00:00.000Z" recheck="2026-12-10T00:00:00.000Z" -->
```

Historical aliases from matching trusted issues are retained when a feed
omits an old identifier. Their transitive links also reconcile findings that
arrive under different identifiers into the same issue.

The tracker also adopts trusted legacy alert-feed issues whose first line is
the generated Dependabot fingerprint and whose header identifies the same npm
or Rust package. It reads the package from the generated header before the
untrusted advisory fence, never from the advisory summary. GitHub's `createdAt`
becomes the first-seen evidence; missing or invalid dates fail the listing.
Adoption alone supplies no inventory coverage and cannot authorise closure.
The next affected scan migrates the same issue to the canonical marker.

The original fields are `key`, `aliases` (comma-separated, normalised),
`state`, `first-seen` and `recheck` (empty when no review date applies). New
markers append `coverage`, a comma-separated list of SHA-256 digests of the
inventory paths scanned. Digests preserve the coverage check without publishing
private inventory paths. Old markers remain readable; while affected, their
next verified scan migrates them in place. An absent coverage field is unknown
and cannot authorise resolution. Original values are quote-free and at most
200 characters; the optional coverage list is bounded to 16,384 characters. `parseTrackingMarker` reads only the
first line, tolerates a trailing carriage return, and returns `null` for any
malformed marker. The writer refuses to emit an unreadable marker; a trusted
issue whose first-line marker is unreadable fails listing rather than silently
filing a duplicate.

Markers may also append `owned-labels`, containing only permitted tracking
labels that were absent before the tracker added them. Old markers without it
claim no label ownership. Label reconciliation preserves pre-existing shared
labels and removes only obsolete owned labels. The tracker applies `security`
and the current known `severity:*`; a suitable fix adds the permitted
`idle-task` pickup label. Known exploitation, or critical severity without a
suitable fix, adds `escalated` for mitigation review without scheduling a futile
repair. Reserved pickup-priority labels and `needs-human` are not applied.

`stateFor` maps the suitability to a state:

- `actionable`: a suitable fix exists.
- `deferred`: no suitable fix yet (too young, incompatible or no patch).
- `unknown`: the fix status cannot be determined.

`recheckFor` sets the review date for a deferred advisory. Too-young advisories
are reviewed on their `eligibleAt` date. Others are reviewed one
`reviewIntervalHours` after the scan, which must be finite and above zero.
Actionable and unknown advisories carry no review date.
The shared discovery deferral owner recognises anchored canonical tracking
markers. Deferred and unknown advisories stay out of paid repair execution
until a deterministic scan promotes the same issue to actionable; a review
date passing alone does not make a fix viable. Reassessment still runs on each
fresh tracking scan, including after a minimum-age threshold crosses.

`reconcileAdvisories` decides the actions for a scan:

- A failed scan returns `{ ok: false, reason }` with no actions.
- In a complete scan, each group matches the tracked issues with the same
  dependency key that share an alias. The lowest issue number is kept.
- With no match, the action is `create`.
- With a match, where the group is actionable and the kept issue is not, the
  action is `promote`. The same issue moves to actionable, from deferred or
  unknown.
- Otherwise the action is `update`, which refreshes the state, review date and
  escalation in place.
- Other matches of the same group are `close-duplicate`, pointing at the kept
  issue.
- After creating an issue, the tracker makes one bounded listing and
  reconciliation pass using the same verified scan. Concurrent creations
  converge on the lowest-numbered open issue; their earliest first-seen and
  historical aliases are preserved. A missing creation on readback fails
  loudly instead of filing another issue. Workflow concurrency remains the
  primary exclusion for scheduled and manual tracker runs. This readback is
  convergence, not an atomic GitHub issue-creation transaction.
- A tracked issue that no group claims is `close-resolved` only when a
  complete default-branch scan covers every inventory digest in its marker.
  Legacy markers without coverage remain open and are reported as not checked
  for resolution. A narrower scan cannot overwrite a broader tracker or close
  its duplicates.

Escalation applies when `knownExploited` is set, or when severity is `critical`
and the state is not actionable. `needsEscalation` owns this trigger for both
the body text and the permitted labels.

```mermaid
stateDiagram-v2
    [*] --> deferred: create, no suitable fix yet
    [*] --> actionable: create, suitable fix
    [*] --> unknown: create, fix status unknown
    deferred --> actionable: promote
    unknown --> actionable: promote
    deferred --> closed: close-resolved or close-duplicate
    actionable --> closed: close-resolved or close-duplicate
    unknown --> closed: close-resolved or close-duplicate
    closed --> [*]
```

`update` changes an open issue in place and is not drawn.

## Issue body fields

`renderTrackingIssueBody` writes the marker on line one, then these bullets in
order:

- `Advisory aliases`, `Dependency`, `Affected resolved versions`.
- `Inventories`: in a public repository this reads
  `withheld in a public repository`, and the inventories are not listed.
- `Exposure`: graph evidence in private repositories; withheld in public ones.
  `Assessed default-branch revision` records the verified snapshot.
- `Severity`, `Sources`, `Source URLs`, `First seen`.
- `Verified fixed version`: `<version> via <via>` when suitable; `unknown`;
  `none` for no-patch; otherwise
  `none suitable yet (<reason>; candidate <version> published <date>, eligible <date>)`.
- `Fix available since`: the publication date of the suitable fix, else `n/a`.
- `Remediation deadline`:
  `per canonical policy — no numerical deadline is defined yet`.
- `Next review`: the review date, or `next scan`.
- `Escalation`, only when escalation applies:
  `owner review for mitigation is required even without a suitable fix.`

Free-text values pass through `scrubUntrustedText`, and newlines are collapsed
so each value stays on one bullet.

## Merge qualification

`qualifyMergeCandidate({ base, candidate })` compares a fresh scan of the base
with a fresh scan of the exact PR candidate. Each scan is either
`{ kind: "complete", findings }` (advisory groups, each with a fix suitability)
or `{ kind: "failed", reason }`. It returns `pass` or `fail`, and both carry
`trackedRisks`.

The rules:

- A failed base scan fails with `base advisory scan failed: <reason>`. A failed
  candidate scan fails with `candidate advisory scan failed: <reason>`. Both
  reasons appear when both failed.
- For each candidate finding:
  - `unknown` fails with `unknown fix status for <key> (<aliases>): <reason>`.
  - `suitable` and `no-suitable-fix` findings are unchanged exposure when a base
    finding has the same dependency key, shares an advisory alias, and lists
    every resolved version and every inventory of the candidate finding.
    Unchanged exposure passes and is listed as a tracked risk. Anything else
    fails with
    `new or increased exposure for <key> (<aliases>): <versions> not on the base`,
    so a suitable fix on new or increased exposure still fails.
  - A tracked risk with a `suitable` fix is reported as "suitable fix available,
    not yet due — no remediation deadline is defined by policy; the tracking
    issue is promoted to actionable". The policy is to enforce due eligible
    fixes and defines no numerical remediation deadline, so the merge gate does
    not invent one; the scheduled tracker promotes the issue to actionable
    instead.
- A finding only on the base, which the PR removed, is fine.
- The verdict is `pass` only when there are no reasons.

An advisory the PR does not make worse, fixable or not, is therefore reported,
not blocking. Free text in reasons passes through `scrubUntrustedText` with
newlines collapsed.

### Newly introduced package versions

`runAdvisoryQualify` also runs the check in
`worker/deno/lib/advisory_introduced_packages.ts` alongside
`qualifyMergeCandidate`. The verdict passes only when every check passes (the
retained-yanked check is described below), and each reason from this check is
printed as a `failure: <reason>` line.

A version counts as introduced when its ecosystem, name and version are in the
candidate lockfile but not on the base lockfile. Packages already on the base
are never re-checked by this check. An unchanged `deno.lock` therefore makes no
registry lookups, while an unchanged `Cargo.lock` still makes index lookups for
its retained crates, described under
[Retained yanked crates](#retained-yanked-crates). Registry data is looked up
once per distinct package name.
An introduced version fails when:

- It is younger than the minimum dependency age (`deno.lock`:
  `minimumDependencyAge` from the base `deno.json`, where its exclude globs give
  0; `Cargo.lock`: `--minimum-age-hours`). The reason is
  `newly introduced <eco>:<name>@<version> is younger than the <h>h minimum dependency age: published <ISO>, eligible <ISO>`.
  A version exactly `<h>` hours old passes.
- It is yanked on crates.io, checked even when no age requirement applies. The
  reason is `<eco>:<name>@<version> is yanked on crates.io`.
- Its registry record cannot be confirmed, which fails closed. The reasons are
  `registry lookup failed for <eco>:<name>@<version>: <cause>`,
  `registry has no record of <eco>:<name>@<version>` and
  `registry publication time for <eco>:<name>@<version> is not a valid timestamp`.

An npm package with no age requirement (none configured, or excluded so the age
is 0) needs no lookup and passes. JSR packages and git or non-crates.io crates
are not covered, because they are already reported as not covered by any feed.

### Retained yanked crates

A retained crate is a crates.io crate whose `name@version` is in both the base
and the candidate `Cargo.lock`. `runAdvisoryQualify` runs the check in
`worker/deno/lib/advisory_yanked_retention.ts` alongside the newly-introduced
check, for `Cargo.lock` only and only when both OSV scans completed. `deno.lock`
runs make no index requests.

Each retained crate is looked up in the crates.io sparse index
(`https://index.crates.io/`, read by `worker/deno/lib/crates_sparse_index.ts`)
once per distinct name, for the checksum and yanked flag of each version. The
check fails when:

- The lookup fails: `crates.io index lookup failed for crates.io:<name>@<version>: <cause>`.
- The index has no record of the version: `crates.io index has no record of crates.io:<name>@<version>`.

A version that is not yanked in the index needs nothing more. A yanked retained
crate qualifies for retention only with a verified identity: a `Cargo.lock`
checksum must be present on both the base and the candidate, equal on both, and
equal to the index `cksum`. Otherwise it fails with one of:

- `retained yanked <label> has no Cargo.lock checksum, so its identity cannot be verified`
- `retained yanked <label> has a different checksum on the base and the candidate`
- `retained yanked <label> checksum does not match the crates.io index: possible compromise, escalate`

Where `<label>` is the crate's `crates.io:<name>@<version>` label.

With a verified identity, the crate's exposure is compared with the rule
`qualifyMergeCandidate` applies to new or increased exposure: every candidate
exposure token must already be on the base. Otherwise it fails with one of:

- `retained yanked <label> has new or increased exposure in the candidate`
- `retained yanked <label> has no recorded exposure, so its exposure cannot be compared`

Only when the identity and exposure checks pass is a replacement sought. The
check looks for an eligible replacement using the crates.io versions API
(`fetchCrateVersions`) and `assessFixSuitability`. The versions listing must
agree with the sparse index on all version keys and yanked flags; missing or
contradictory evidence fails. Every stable, unyanked version, newer or older, is
a candidate only where the actual Cargo graph allows it
(`cargo_candidate_eligibility.ts`); the pinned version's major and minor decide
nothing. The lockfile gives each direct dependent of the crate. A repository
crate's request is read from its `Cargo.toml` (the files passed with
`--manifest`, including `[workspace.dependencies]` inheritance, renamed
dependencies, `features` and the package's own `[features]` table), and a crates.io dependent's from its sparse-index
`deps` (dev-dependencies of a published crate do not count). The release must:

- satisfy every requirement the lockfile's pinned version satisfies, so an
  exact `=1.6.0` excludes 1.6.1 and `>=1, <3` allows 2.0.0;
- offer every feature those requests name (the index's `features` and
  `features2` tables, an optional dependency counting as its own feature); a
  release without one is excluded whatever its version;
- need only dependencies that the candidate lockfile already meets: its
  non-dev, non-optional dependencies, plus the optional ones the requested and
  default features switch on, and each feature it asks of such a locked
  dependency must exist in a locked version meeting its requirement.

A dependent with no manifest, no readable requirement or feature list, a git or
other-registry source, or a failed index lookup, or a release whose index entry
lacks the dependency list or feature table it needs, or whose dependency the
lockfile does not meet, leaves the release unknown, which fails with
`Cargo requirements not resolved for candidate <v>: <reason>`. A release that
the graph excludes does not stop retention from qualifying, and one that it
allows fails the gate naming it.
The minimum age is the gate's configured age. Then:

- A suitable replacement fails the gate:
  `retained yanked <label> has an eligible replacement <v> published <p>: update to it`.
- No suitable replacement passes, with the line
  `tracked registry finding (passes, not a clean scan): <label> is yanked on crates.io and retained unchanged from the base with a verified checksum and unchanged exposure — no eligible replacement: <reason>, candidate <c> published <p>, eligible <e>, recheck <r>`.
  `<r>` comes from `recheckFor`, the rule a deferred tracking issue uses: the
  too-young candidate's eligible time, otherwise one
  `DEFAULT_REVIEW_INTERVAL_HOURS` (168 hours) after the scan. This finding is
  printed only. No tracking issue is filed for it, because
  `advisory-track` does not read it.
- An unknown result fails: `cannot confirm whether retained yanked <label> has an eligible replacement: <reason>`.
- A failed versions lookup fails: `replacement lookup failed for retained yanked <label>: <cause>`.

Cost: every Rust PR now makes one sparse-index request per distinct retained
crate name, and one crates.io API request per yanked retained crate.

## Lockfile inventory

`parseDenoLockInventory(text)` reads `deno.lock` versions `4` and `5` and
returns `{ packages, uncoveredJsr }`.

- `npm` keys are `name@version` or `@scope/name@version`. A peer suffix after
  `_` (for example `foo@1.2.3_bar@4.5.6`) is removed. Packages are de-duplicated
  and sorted.
- `jsr` keys go to `uncoveredJsr`, sorted. No advisory feed covers JSR, so these
  are reported as not scanned and never as clean.
- Invalid JSON, a missing or unsupported version, a non-object section or an
  unparseable key throws an `Error` that names the cause.

## OSV scanner

`scanPackagesWithOsv(packages, { inventory, minimumAgeHoursFor }, deps)`
returns a `QualificationScan`. `deps` holds the `fetch` for `api.osv.dev`, a
`fetchTimeData` for the npm registry `time` map, a `fetchCrateVersions` for the
crates.io versions API, and `now`. `fetchCrateVersions` returns the publication
time and yanked flag of each version, follows pagination, and fails loudly on a
malformed body or a count mismatch. `defaultOsvScanDeps()` supplies the real
ones. Tests inject all four.

- Packages are sent to `POST /v1/querybatch` in chunks of at most 1000. The
  result count must equal the query count. An empty `{}` entry means no
  vulnerabilities.
- Each distinct advisory id is fetched once from `GET /v1/vulns/<id>`.
- **Fails closed.** A network rejection, a non-2xx status, a malformed body, a
  `next_page_token` (pagination is not supported) or a missing `results` field
  returns `failed` with a reason naming the cause. A partial result is never
  `complete`.
- An advisory whose id and aliases include no id that `normaliseAdvisoryId`
  recognises (for example a `MAL-` malicious-package record) fails the scan,
  naming the id and the package. A possibly compromised artefact must not pass.
- One observation is made per package version and advisory, with source `osv`,
  the advisory id and its aliases, and the lockfile as inventory.
- Fixed boundaries identify patched release lines. Candidates include those
  boundaries and compatible later versions in the npm or crates.io registry.
  Every compatible candidate is queried against fresh OSV data, and a version
  with any advisory is excluded. Candidate verification errors fail the scan.
  Verification is reused only within that scan, never across scans. A version that
  does not parse is kept as a candidate with unknown compatibility, so it
  surfaces as `unknown`.
  Patch status is `patched` with any candidate, `no-patch` when an affected
  entry has ranges but no candidate, and `unknown` when no affected entry has
  ranges or none names the package.
- A candidate is compatible when it is greater, not a prerelease, and in the
  same major (or the same major and minor for `0.x`). A yanked crates.io version
  is never compatible (`compatible: false`), and a candidate with an OSV
  advisory is excluded. Publication dates come from the npm
  registry `time` map or the crates.io versions API, fetched only when the patch
  status is `patched`; a failed lookup gives `unknown`, with the reason
  `publication dates unavailable for <package>:
  <registry error>` so the cause
  is named in the qualification report.
- Observations merge with `mergeObservations`. A group takes the suitability of
  an `unknown` member if there is one, else of a `suitable` member, else the
  first `no-suitable-fix`. The most demanding member decides.

## Repository-owned fleet entry point

`worker/deno/fleet_advisory.ts` dispatches through the same qualification,
tracking and native Cargo owners as the worker commands. `inventory` lists
tracked `deno.lock` and `Cargo.lock` files through git, unions base and candidate
paths on a PR, and reports exact excluded paths separately. `qualify` reads the
Deno age configuration or Cargo age policy from the base checkout. `track` is
available in the standalone process only for a scheduled or manual run on the
configured default branch. The workflow token remains the authority for writes.

The optional repository file `quality/dependency-audit.json` accepts:

- `exclude`: exact repository-relative lockfile paths, for example a committed
  test fixture. No wildcard exclusions are accepted. Absence means none.
- `cargoMinimumAgeHours`: the repository's explicit Cargo minimum; Cargo
  qualification refuses an absent value.
- `trustedAuthors`: an explicit replacement list of reporting and legacy fleet
  logins. Absence retains the Actions defaults.

Unreadable or malformed policy and failed inventory reads fail the gate. An
empty discovered inventory is a failure, not a claim of clean dependencies.
`quality/fleet-advisory.js` is the self-contained snapshot for committing into
each affected repository. It has no runtime import from VibeCoder. Rebuild it
from the source with Deno's native bundler, using the pinned toolchain:

```bash
deno bundle --no-config --no-lock --platform=deno \
  worker/deno/fleet_advisory.ts -o quality/fleet-advisory.js
```

The source modules remain the policy owners and their shared tests cover both
worker commands and fleet dispatch. The snapshot lets each repository commit,
review and run its own gate without a shared reusable action.

Keep the snapshot unminified so source scanners can analyse individual functions.
The gate-specific Gitleaks exceptions match the exact minified and unminified
PEM-header validation constant sequences, matching the finding rather than its
whole line or file. A native scanner contract test verifies that a generated
private key sharing that line is still refused. Its explicit unit-budget
exception pays for the real external engine; the global timing budget is unchanged.

`setup workflow-sync` offers `dependency-qualification` to Deno or Rust
repositories with a root `deno.lock` or `Cargo.lock`. The issue body supplies an
immutable source URL and SHA-256 for the snapshot and tells the implementing PR
to commit it locally. Repositories with only nested projects are not selected
by this catalogue entry yet. Once installed, discovery includes nested tracked
inventories and unions the base and candidate paths; exclusions come from the
base policy. Adding or removing a whole inventory currently fails closed when
the corresponding checkout cannot be read.

The template runs on every non-draft PR without lockfile path filters. The
matrix has `fail-fast: false`; a stable `qualification` job checks both
discovery and matrix success so missing, skipped or failed work cannot make
that required check green. PR jobs have read-only tokens. Scheduled and
default-branch manual reporting has `issues: write` and a non-cancelling shared
concurrency group. There is no post-merge validation job.

`fleet_advisory_workflow.ts` assesses the supported YAML structure and reachable
commands rather than accepting a tool name in a comment. The auditor also
checks that the repository's local snapshot is present and non-empty; it does
not verify its contents or hash. Unknown file reads fail the audit. Both missing
and partial sync requests include the snapshot, policy and migration steps.
Required-check guidance names the stable aggregate job instead of reporting
jobs or changing matrix names.

## Optional refresh transaction

A refused pre-refresh checkpoint is reported as `rejected_by_checkpoint`.
It never invokes the updater or increments the broken-script streak. Existing
script failures remain recorded until a later script run succeeds (or the
script is removed); refusal does not establish script health.

The existing `runBumpDeps` path checkpoints pending tracked and non-ignored
untracked work in a commit carrying the worker run ID before invoking the
repository's native bump script. This
includes deliberate PR dependency changes. The age audit refuses unknown npm,
JSR and crates.io publication dates as well as immature releases, retaining a
redacted registry error cause when one was supplied. A script, age or commit rejection
restores the saved graph; an unreadable working tree, changed HEAD during
restoration or failed restoration stops the run. A script that commits or changes HEAD
also fails before its graph can bypass the age audit; those commits are
preserved for diagnosis. Ignored files, other branches,
stashes, reflogs and local configuration are not cleaned or reset.

The optional bump remains its own commit. The existing quality fallback reverts
that commit and runs the same quality gate once. Passing the restored graph
permits substantive delivery; required remediation, unknown results and
unrelated failures still have to pass their required checks. A generic bump
script does not describe independent update groups, so this path rolls its
changes back together rather than guessing which transitive edits can be kept.

After script, age, commit or quality fallback, the rejection report reads
resolved versions from tracked Deno/Cargo lockfiles in the restored checkout.
Quality fallback measures again after any later deliberate commits, rather
than reporting an old snapshot as the retained result. JSR and non-registry
Cargo entries are included as inventory data, without claiming advisory
coverage. Repositories without these lockfiles are explicitly not checked by
this version report; native gates still decide whether their graph qualifies.
An unreadable or malformed retained lockfile fails the report. Public reports
redact secrets before abridging long output and escape code-fence content.

```mermaid
flowchart LR
    A[Deliberate working graph] --> S[Checkpoint]
    S --> U[One optional native refresh]
    U -->|script or age rejection| R[Restore saved graph]
    U --> B[Separate bump commit]
    B --> Q[Required gates]
    Q -->|failure| V[Revert bump and revalidate]
    R --> G[Required gates]
    V -->|passes| P[Substantive delivery]
    V -->|fails| F[Remain blocked]
```
